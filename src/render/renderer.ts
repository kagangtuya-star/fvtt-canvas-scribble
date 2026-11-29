import { liveStrokeDirtyBounds } from "../brush/incremental.ts";
import type { StoreView } from "../core/display.ts";
import type { Bounds } from "../core/geometry.ts";
import { BASE_LAYER_ID, sanitizeTree } from "../core/layers.ts";
import type { LayerBlend, LayerTree } from "../core/layers.ts";
import { lifeAlpha } from "../core/lifetime.ts";
import type { MapSpace, ScreenSpace, Viewport } from "../core/space.ts";
import { compareEntries, liveChangeFrom } from "../core/store.ts";
import type { Entry, ItemStore, StoreEvent } from "../core/store.ts";
import type { MapLayer, ScribbleItem } from "../core/types.ts";
import { compilePlane, segmentSignature } from "./compose.ts";
import type { SegmentSpec } from "./compose.ts";
import { drawLasers } from "./laser.ts";
import { MediaLayer } from "./media-layer.ts";
import { buildSegment, PassSegment } from "./segments.ts";
import type { RenderSegment, SegmentContext } from "./segments.ts";
import { SpriteSet } from "./sprites.ts";
import { stats } from "./stats.ts";
import { MIN_TIER, TextureBudget, tierFor } from "./tiles.ts";
import type { TileFrame } from "./tiles.ts";

/**
 * Display of every item of the viewed scene.
 *
 *   map "below"  → PlaneView in the primary group, under tokens (fog applies), holds wet media at bottom
 *   map "above"  → PlaneView in the primary group, over tokens and tiles (fog applies)
 *   map "top"    → PlaneView in the interface group (drawn over fog)
 *   screen       → ScreenRoot containers in the overlay group, one per anchor (not bound to the stage)
 *
 * Each map plane compiles its LayerTree into bottom-to-top RenderSegments:
 *   - Unmodified default planes compile to a single PassSegment mounted directly on the
 *     plane container (exact zero-change equivalence with the legacy Root).
 *   - Multi-layer planes use FlatSegment / BlendSegment / HotSegment with double-buffered
 *     segment swaps (no flicker), 1.5 s hot-layer cooldown hysteresis, and one shared TextureBudget.
 */

export interface RenderHost {
  readonly store: ItemStore;
  /** What is shown: the store with local previews on top (defaults to `store`). */
  readonly display?: StoreView;
  /** Server time (ms). */
  now(): number;
  map(): MapSpace | null;
  screen(): ScreenSpace;
  viewport(): Viewport;
  /** Device pixels per CSS pixel of the canvas renderer. */
  resolution(): number;
  /** Item filter: viewed level, hidden authors… */
  shows(item: ScribbleItem): boolean;
  /** Effective map plane (world policy may push players' marks under the fog). */
  layerOf(item: ScribbleItem): MapLayer;
  mediaView?(bounds: Bounds): void;
  /** Layer system hooks (optional for legacy/test hosts: defaults to 3 virtual base layers). */
  layerTree?(): LayerTree;
  localHiddenLayers?(): ReadonlySet<string>;
  isGMViewer?(): boolean;
  activeDrawLayerId?(): string;
  editingMaskLayerId?(): string | null;
  previewLayerState?(): { id: string; op?: number; blend?: LayerBlend } | null;
  mediaOpacity?(): number;
  mediaVisible?(): boolean;
  advancedBlend?(): boolean;
}

export interface RenderTargets {
  /** Parent and sort data for map roots in the primary group. */
  primary: PIXI.Container & { sortDirty?: boolean };
  /** Parent for the "top" map root (the module's interface layer). */
  top: PIXI.Container;
  /** Parent for screen roots (the overlay group). */
  overlay: PIXI.Container;
  ticker: PIXI.Ticker;
}

/** Sort layers inside the primary group (tiles 500, drawings 600, tokens 700, weather 1000). */
export const SORT_LAYER = { below: 650, above: 750 } as const;

/** Raster time per frame for non-urgent work (ms). */
const FRAME_BUDGET_MS = 6;
const SWEEP_INTERVAL_MS = 200;
/** Screen rasters are refreshed after a resize beyond this relative density change. */
const SCREEN_RESCALE_TOLERANCE = 0.12;
/** Cooldown (ms) before a hot layer merges back into a FlatSegment after its last transient ends. */
const HOT_COOLDOWN_MS = 1500;

type PrimarySortable = PIXI.Container & { elevation?: number; sortLayer?: number; sort?: number };

const DEFAULT_TREE = sanitizeTree([]);
const EMPTY_HIDDEN: ReadonlySet<string> = new Set();

interface RoutedEntry {
  entry: Entry;
  lid: string;
  transient: boolean;
}

/* -------------------------------------------- */
/*  ScreenRoot (viewport-anchored sprites)      */
/* -------------------------------------------- */

class ScreenRoot {
  readonly container: PIXI.Container;
  readonly sprites = new SpriteSet();
  readonly lasers = new Map<string, Entry>();
  #laserGraphics: PIXI.Graphics | null = null;

  constructor(name: string) {
    this.container = new PIXI.Container();
    this.container.name = `canvas-scribble:${name}`;
    this.container.eventMode = "none";
    this.container.interactiveChildren = false;
    this.container.addChild(this.sprites.container);
  }

  get empty(): boolean {
    return !this.sprites.size && !this.lasers.size;
  }

  put(entry: Entry): void {
    if (entry.item.kind === "laser") {
      this.lasers.set(entry.item.id, entry);
      return;
    }
    this.sprites.put(entry);
  }

  remove(id: string): void {
    this.lasers.delete(id);
    this.sprites.remove(id);
  }

  clear(): void {
    this.lasers.clear();
    this.sprites.clear();
    this.#laserGraphics?.clear();
  }

  drawLasers(now: number): void {
    if (!this.lasers.size) {
      if (this.#laserGraphics) this.#laserGraphics.visible = false;
      return;
    }
    if (!this.#laserGraphics) {
      this.#laserGraphics = new PIXI.Graphics();
      this.#laserGraphics.eventMode = "none";
      this.container.addChild(this.#laserGraphics);
    }
    const live = new Set<string>();
    const items: ScribbleItem[] = [];
    for (const e of this.lasers.values()) {
      items.push(e.item);
      if (e.state === "live") live.add(e.item.id);
    }
    this.#laserGraphics.visible = true;
    drawLasers(this.#laserGraphics, items, now, live);
  }

  destroy(): void {
    this.sprites.destroy();
    if (!this.container.destroyed) this.container.destroy({ children: true });
  }
}

/* -------------------------------------------- */
/*  PlaneView (compiled segment pipeline)       */
/* -------------------------------------------- */

class PlaneView {
  readonly plane: MapLayer;
  readonly container: PIXI.Container;
  readonly #budget: TextureBudget;
  readonly #host: RenderHost;
  readonly #media: MediaLayer | null;

  /** All routed entries on this plane, keyed by item id. */
  readonly #entries = new Map<string, RoutedEntry>();
  /** Sorted stored (non-mask, non-transient) entries per layer id. */
  readonly #storedByLayer = new Map<string, Entry[]>();
  /** Full drawing order for programs that must include transient marks. */
  readonly #programByLayer = new Map<string, Entry[]>();
  /** Sorted mask entries per layer id, including live mask strokes. */
  readonly #masksByLayer = new Map<string, Entry[]>();
  readonly #expiring = new Map<string, RoutedEntry>();
  #lastFrameTime: number | undefined;
  /** Active laser trails on this plane. */
  readonly lasers = new Map<string, Entry>();
  #laserGraphics: PIXI.Graphics | null = null;

  /** Currently displayed segments. */
  #segments: RenderSegment[] = [];
  /** Double-buffered replacement segments warming up until visible tiles are ready. */
  #nextSegments: RenderSegment[] | null = null;
  #nextSignature = "";
  #signature = "";
  #directPass: PassSegment | null = null;
  #dirtyCompile = false;
  /** Hot-layer hysteresis timestamps (lid → performance.now() when last transient/preview ended). */
  readonly #hotUntil = new Map<string, number>();

  constructor(plane: MapLayer, host: RenderHost, budget: TextureBudget, media: MediaLayer | null = null) {
    this.plane = plane;
    this.#host = host;
    this.#budget = budget;
    this.#media = media;
    this.container = new PIXI.Container();
    this.container.name = `canvas-scribble:${plane}`;
    this.container.eventMode = "none";
    this.container.interactiveChildren = false;
    if (media) this.container.addChild(media.container);
    // Start in the exact default PassSegment layout so single-layer scenes never allocate extra containers.
    const baseSpec: Extract<SegmentSpec, { kind: "pass" }> = {
      kind: "pass",
      id: `pass:${BASE_LAYER_ID[plane]}`,
      lid: BASE_LAYER_ID[plane],
      alpha: 1,
      blend: "normal",
      lids: [BASE_LAYER_ID[plane]],
      maskLids: [],
    };
    const pass = new PassSegment(baseSpec, budget);
    this.#directPass = pass;
    this.#segments = [pass];
    this.#signature = segmentSignature([baseSpec]);
    this.container.addChild(pass.tiles.container);
    this.container.addChild(pass.sprites.container);
  }

  get storedCount(): number {
    let n = 0;
    for (const seg of this.#segments) n += seg.storedCount;
    return n;
  }

  get spriteCount(): number {
    let n = 0;
    for (const seg of this.#segments) n += seg.spriteCount;
    return n;
  }

  get tileCount(): number {
    let n = 0;
    for (const seg of this.#segments) n += seg.tiles?.textureCount ?? 0;
    return n;
  }

  get segmentCount(): number {
    return this.#segments.length;
  }

  #tree(): LayerTree {
    return this.#host.layerTree?.() ?? DEFAULT_TREE;
  }

  #resolveLid(item: ScribbleItem): string {
    const tree = this.#tree();
    if (item.lid) {
      const node = tree.get(item.lid);
      if (node && node.plane === this.plane && (item.role === "mask" || node.kind === "layer")) return node.id;
    }
    return BASE_LAYER_ID[this.plane];
  }

  #getItems = (lid: string): readonly Entry[] => this.#storedByLayer.get(lid) ?? [];
  #getProgramItems = (lid: string): readonly Entry[] => this.#programByLayer.get(lid) ?? [];
  #getMasks = (lid: string): readonly Entry[] => this.#masksByLayer.get(lid) ?? [];

  #rebuildLayerList(lid: string, isMask: boolean): void {
    const list: Entry[] = [];
    const stored: Entry[] = [];
    for (const rec of this.#entries.values()) {
      if (rec.lid !== lid) continue;
      const entryIsMask = rec.entry.item.role === "mask";
      if (entryIsMask !== isMask) continue;
      list.push(rec.entry);
      if (!isMask && rec.entry.state === "stored" && !rec.transient) stored.push(rec.entry);
    }
    const setList = (target: Map<string, Entry[]>, entries: Entry[]) => {
      if (entries.length) target.set(lid, entries.sort(compareEntries));
      else target.delete(lid);
    };
    setList(isMask ? this.#masksByLayer : this.#programByLayer, list);
    if (!isMask) setList(this.#storedByLayer, stored);
  }

  *#allSegments(): Generator<RenderSegment> {
    yield* this.#segments;
    if (this.#nextSegments) yield* this.#nextSegments;
  }

  #inSegment(seg: RenderSegment, rec: RoutedEntry): boolean {
    return (rec.entry.item.role === "mask" ? seg.spec.maskLids : seg.spec.lids).includes(rec.lid);
  }

  #inProgram(seg: RenderSegment, rec: RoutedEntry): boolean {
    if (!this.#inSegment(seg, rec) || seg.spec.kind === "pass") return false;
    return seg.spec.kind !== "hot" || seg.spec.compositeTransient || (rec.entry.state === "stored" && !rec.transient);
  }

  put(entry: Entry, transient = false): void {
    const id = entry.item.id;
    if (entry.item.kind === "laser") {
      this.lasers.set(id, entry);
      return;
    }
    const prev = this.#entries.get(id);
    const lid = this.#resolveLid(entry.item);
    const isMask = entry.item.role === "mask";
    const rec = { entry, lid, transient };
    this.#entries.set(id, rec);
    if (entry.state !== "live" && entry.item.expiresAt !== null) this.#expiring.set(id, rec);
    else this.#expiring.delete(id);

    const changedLayer = prev && (prev.lid !== lid || prev.entry.item.role !== entry.item.role);
    if (changedLayer) {
      this.#rebuildLayerList(prev.lid, prev.entry.item.role === "mask");
    }
    this.#rebuildLayerList(lid, isMask);

    if (entry.state !== "stored" || transient) {
      this.#hotUntil.set(lid, performance.now() + HOT_COOLDOWN_MS);
    }

    // Fast path: direct default PassSegment with no custom layers.
    if (
      this.#directPass &&
      !this.#nextSegments &&
      !entry.item.style.atop &&
      !isMask &&
      !changedLayer &&
      lid === this.#directPass.spec.lid &&
      this.#tree().isDefaultPlane(this.plane)
    ) {
      this.#directPass.put(entry, transient);
      return;
    }

    let liveDirty: Bounds | null | undefined;
    this.#dirtyCompile = true;
    for (const seg of this.#allSegments()) {
      const prevInProg = prev ? this.#inProgram(seg, prev) : false;
      const nextInProg = this.#inProgram(seg, rec);
      if (prev && changedLayer && this.#inSegment(seg, prev)) seg.remove(id);
      if (prev && !changedLayer && prevInProg && nextInProg && prev.entry.state === "live" && entry.state === "live") {
        if (liveDirty === undefined)
          liveDirty = liveStrokeDirtyBounds(prev.entry.item, entry.item, liveChangeFrom(prev.entry, entry), MIN_TIER);
        if (liveDirty) {
          if (!isMask) seg.put(entry, transient);
          seg.invalidateItem(liveDirty);
          continue;
        }
      }
      if (prev && prevInProg) seg.invalidateItem(prev.entry.bounds);
      if (!this.#inSegment(seg, rec)) continue;
      if (!isMask) seg.put(entry, transient);
      if (nextInProg) {
        const append = !prev && !isMask && entry.state === "stored" && !transient ? entry : undefined;
        seg.invalidateItem(entry.bounds, append, lid);
      }
    }
  }

  remove(id: string): void {
    this.lasers.delete(id);
    const prev = this.#entries.get(id);
    if (!prev) return;
    this.#entries.delete(id);
    this.#expiring.delete(id);
    const isMask = prev.entry.item.role === "mask";
    this.#rebuildLayerList(prev.lid, isMask);

    for (const seg of this.#allSegments()) {
      seg.remove(id);
      if (this.#inProgram(seg, prev)) seg.invalidateItem(prev.entry.bounds);
    }
    if (!this.#directPass || this.#nextSegments || isMask) this.#dirtyCompile = true;
  }

  markCompileDirty(): void {
    this.#dirtyCompile = true;
  }

  /** Recompile the style on the next frame; matching programs reuse their tiles. */
  applyPreview(preview: { id: string; op?: number; blend?: LayerBlend } | null): void {
    if (!preview) {
      this.#dirtyCompile = true;
      return;
    }
    const tree = this.#tree();
    const node = tree.get(preview.id);
    if (!node || node.plane !== this.plane) return;
    this.#hotUntil.set(node.id, performance.now() + HOT_COOLDOWN_MS);
    this.#dirtyCompile = true;
  }

  clear(): void {
    this.lasers.clear();
    this.#entries.clear();
    this.#storedByLayer.clear();
    this.#programByLayer.clear();
    this.#masksByLayer.clear();
    this.#expiring.clear();
    this.#lastFrameTime = undefined;
    this.#hotUntil.clear();
    this.#laserGraphics?.clear();
    this.#destroyNext();
    if (this.#directPass) {
      this.#directPass.clear();
    } else {
      for (const seg of this.#segments) seg.destroy();
      this.#segments = [];
      this.#signature = "";
      this.#dirtyCompile = true;
    }
  }

  #recompile(nowMs: number): void {
    this.#dirtyCompile = false;
    const tree = this.#tree();
    const hasTransient = new Set<string>();
    const transformedLayers = new Set<string>();
    const hotLayers = new Set<string>();
    for (const rec of this.#entries.values()) {
      if (rec.transient) transformedLayers.add(rec.lid);
      if (rec.entry.state !== "stored" || rec.transient) {
        hasTransient.add(rec.lid);
        this.#hotUntil.set(rec.lid, nowMs + HOT_COOLDOWN_MS);
      }
    }
    for (const [lid, until] of this.#hotUntil) {
      if (until > nowMs) hotLayers.add(lid);
      else this.#hotUntil.delete(lid);
    }
    const preview = this.#host.previewLayerState?.() ?? null;
    const specs = compilePlane(tree, this.plane, {
      itemsByLayer: this.#programByLayer,
      masksByLayer: this.#masksByLayer,
      hasTransient,
      transformedLayers,
      hotLayers,
      localHidden: this.#host.localHiddenLayers?.() ?? EMPTY_HIDDEN,
      isGM: this.#host.isGMViewer?.() ?? true,
      preview,
    });
    const sig = segmentSignature(specs);
    if (sig === this.#signature) {
      this.#destroyNext();
      this.#applyStyles(this.#segments, specs);
      return;
    }
    if (this.#nextSegments && sig === this.#nextSignature) {
      this.#applyStyles(this.#nextSegments, specs);
      return;
    }

    // Check if compiling back to the default single PassSegment.
    const isSingleDefaultPass =
      specs.length === 1 &&
      specs[0]!.kind === "pass" &&
      specs[0]!.lid === BASE_LAYER_ID[this.plane] &&
      tree.isDefaultPlane(this.plane);

    this.#destroyNext();
    const ctx: SegmentContext = {
      budget: this.#budget,
      getItems: this.#getItems,
      getProgramItems: this.#getProgramItems,
      getMasks: this.#getMasks,
      advancedBlend: () => this.#host.advancedBlend?.() ?? false,
    };
    const next = specs.map((spec) => buildSegment(spec, ctx));
    // Populate sprites/stored items in the new segments.
    for (const rec of this.#entries.values()) {
      for (const seg of next) {
        if (rec.entry.item.role !== "mask" && this.#inSegment(seg, rec)) {
          seg.put(rec.entry, rec.transient);
        }
      }
    }

    if (!this.#segments.length || isSingleDefaultPass) {
      this.#signature = sig;
      this.#swapIn(next, isSingleDefaultPass);
    } else {
      // Double-buffer: warm up new segments off-visible until visible tiles are built.
      for (const seg of next) seg.container.visible = false;
      this.#nextSegments = next;
      this.#nextSignature = sig;
    }
  }

  #applyStyles(segments: RenderSegment[], specs: readonly SegmentSpec[]): void {
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!;
      if (spec.kind !== "flat") segments[i]?.applyStyle(spec.alpha, spec.blend);
    }
  }

  #swapIn(next: RenderSegment[], directPass: boolean): void {
    // Detach old segment containers (keep media at index 0 and laser graphics if present).
    if (this.#directPass) {
      this.container.removeChild(this.#directPass.tiles.container);
      this.container.removeChild(this.#directPass.sprites.container);
      this.#directPass.destroy();
      this.#directPass = null;
    } else {
      for (const seg of this.#segments) {
        this.container.removeChild(seg.container);
        seg.destroy();
      }
    }
    this.#segments = next;
    if (directPass && next.length === 1 && next[0] instanceof PassSegment) {
      const pass = next[0]!;
      this.#directPass = pass;
      this.container.addChild(pass.tiles.container);
      this.container.addChild(pass.sprites.container);
    } else {
      this.#directPass = null;
      for (const seg of next) {
        seg.container.visible = true;
        this.container.addChild(seg.container);
      }
    }
    if (this.#laserGraphics) {
      this.container.removeChild(this.#laserGraphics);
      this.container.addChild(this.#laserGraphics);
    }
  }

  #destroyNext(): void {
    if (!this.#nextSegments) return;
    for (const seg of this.#nextSegments) seg.destroy();
    this.#nextSegments = null;
    this.#nextSignature = "";
  }

  frame(f: TileFrame, now: number): void {
    const last = this.#lastFrameTime;
    this.#lastFrameTime = now;
    if (last !== undefined && last !== now) {
      for (const rec of this.#expiring.values()) {
        if (lifeAlpha(rec.entry.item, last) === lifeAlpha(rec.entry.item, now)) continue;
        for (const seg of this.#allSegments()) if (this.#inProgram(seg, rec)) seg.invalidateItem(rec.entry.bounds);
      }
    }
    const perfNow = performance.now();
    // Check if any hot cooldown expired.
    for (const until of this.#hotUntil.values()) {
      if (until <= perfNow) {
        this.#dirtyCompile = true;
        break;
      }
    }
    if (this.#dirtyCompile) this.#recompile(perfNow);

    // Advance double-buffered next segments first; swap once all visible tiles are ready.
    if (this.#nextSegments) {
      let allReady = true;
      for (const seg of this.#nextSegments) {
        seg.frame(f, now);
        if (!seg.isReadyForView(f.view, f.tier)) allReady = false;
      }
      if (allReady) {
        const ready = this.#nextSegments;
        this.#nextSegments = null;
        this.#signature = this.#nextSignature;
        this.#nextSignature = "";
        this.#swapIn(ready, false);
      }
    }

    for (const seg of this.#segments) seg.frame(f, now);
    this.#drawLasers(now);
  }

  #drawLasers(now: number): void {
    if (!this.lasers.size) {
      if (this.#laserGraphics) this.#laserGraphics.visible = false;
      return;
    }
    if (!this.#laserGraphics) {
      this.#laserGraphics = new PIXI.Graphics();
      this.#laserGraphics.eventMode = "none";
      this.container.addChild(this.#laserGraphics);
    }
    const live = new Set<string>();
    const items: ScribbleItem[] = [];
    for (const e of this.lasers.values()) {
      items.push(e.item);
      if (e.state === "live") live.add(e.item.id);
    }
    this.#laserGraphics.visible = true;
    drawLasers(this.#laserGraphics, items, now, live);
  }

  destroy(): void {
    this.#destroyNext();
    if (this.#directPass) {
      this.#directPass.destroy();
      this.#directPass = null;
    } else {
      for (const seg of this.#segments) seg.destroy();
    }
    this.#segments = [];
    this.#entries.clear();
    this.#storedByLayer.clear();
    this.#masksByLayer.clear();
    if (this.#media && this.#media.container.parent === this.container) {
      this.container.removeChild(this.#media.container);
    }
    if (!this.container.destroyed) this.container.destroy({ children: true });
  }
}

/* -------------------------------------------- */
/*  SceneRenderer                               */
/* -------------------------------------------- */

export class SceneRenderer {
  readonly #host: RenderHost;
  readonly #targets: RenderTargets;
  readonly budget = new TextureBudget();
  readonly #map: Record<MapLayer, PlaneView>;
  readonly #screenRoot: PIXI.Container;
  readonly #screen = new Map<string, ScreenRoot>();
  /** Wet-media paint (fed by the session's media controller, mounted at bottom of `below` plane). */
  readonly media = new MediaLayer();
  /** Plane or screen root each item is displayed in. */
  readonly #where = new Map<string, PlaneView | ScreenRoot>();
  readonly #off: () => void;
  readonly #tick = () => this.#frame();
  #frameNo = 0;
  #lastSweep = 0;
  #hidden = false;
  #destroyed = false;
  #editingTextId: string | null = null;
  #transient: ReadonlySet<string> = new Set();
  #groundElevation = NaN;
  /** Called after each frame (debug overlay). */
  onFrame: ((info: { tier: number; ms: number }) => void) | null = null;

  constructor(host: RenderHost, targets: RenderTargets) {
    this.#host = host;
    this.#targets = targets;
    this.#map = {
      below: new PlaneView("below", host, this.budget, this.media),
      above: new PlaneView("above", host, this.budget),
      top: new PlaneView("top", host, this.budget),
    };
    const below = this.#map.below.container as PrimarySortable;
    below.sortLayer = SORT_LAYER.below;
    const above = this.#map.above.container as PrimarySortable;
    // Above every token and overhead tile, still below weather (sort layer 1000 at infinite elevation).
    above.elevation = Infinity;
    above.sortLayer = SORT_LAYER.above;
    targets.primary.addChild(below);
    targets.primary.addChild(above);
    targets.primary.sortDirty = true;
    targets.top.addChild(this.#map.top.container);
    this.#screenRoot = new PIXI.Container();
    this.#screenRoot.name = "canvas-scribble:screen";
    this.#screenRoot.eventMode = "none";
    this.#screenRoot.interactiveChildren = false;
    targets.overlay.addChild(this.#screenRoot);
    this.#off = this.#items.on((e) => this.#onStore(e));
    for (const entry of this.#items.values()) this.#route(entry);
    this.syncLayers();
    targets.ticker.add(this.#tick, this, PIXI.UPDATE_PRIORITY.NORMAL);
  }

  get #items(): StoreView {
    return this.#host.display ?? this.#host.store;
  }

  /** Hide or show every scribble for this client. */
  set hidden(value: boolean) {
    this.#hidden = value;
    for (const plane of Object.values(this.#map)) plane.container.visible = !value;
    this.#screenRoot.visible = !value;
  }

  get hidden(): boolean {
    return this.#hidden;
  }

  /** Notify renderer that layer metadata, visibility, or hierarchy changed. */
  syncLayers(): void {
    this.media.opacity = this.#host.mediaOpacity?.() ?? 1;
    this.media.container.visible = this.#host.mediaVisible?.() ?? true;
    for (const plane of Object.values(this.#map)) plane.markCompileDirty();
  }

  /** Real-time opacity/blend slider drag preview without rebuilding tiles. */
  setLayerPreview(preview: { id: string; op?: number; blend?: LayerBlend } | null): void {
    for (const plane of Object.values(this.#map)) plane.applyPreview(preview);
  }

  /** Re-route every item (the item filter, level or layer plane changed). */
  refresh(): void {
    for (const plane of Object.values(this.#map)) plane.clear();
    for (const root of this.#screen.values()) root.clear();
    this.#where.clear();
    for (const entry of this.#items.values()) this.#route(entry);
    this.syncLayers();
  }

  /** Exclude the locally edited item from sprites AND flattened cache tiles. */
  setEditingText(id: string | null): void {
    const before = this.#editingTextId;
    this.#editingTextId = id;
    if (before && before !== id) {
      const entry = this.#items.get(before);
      if (entry) this.#route(entry);
    }
    if (id) this.#unroute(id);
  }

  /** Items being transformed are drawn as sprites; tiles are rebuilt once when the set clears. */
  setTransient(ids: ReadonlySet<string> | null): void {
    const before = this.#transient;
    this.#transient = ids ?? new Set();
    for (const id of new Set([...before, ...this.#transient])) {
      const entry = this.#items.get(id);
      if (entry) this.#route(entry);
    }
  }

  #targetFor(item: ScribbleItem): PlaneView | ScreenRoot {
    if (item.mode === "map") return this.#map[this.#host.layerOf(item)] ?? this.#map.top;
    const anchor = item.anchor ?? [0, 0];
    const key = `${anchor[0]},${anchor[1]}`;
    let root = this.#screen.get(key);
    if (!root) {
      root = new ScreenRoot(`screen ${key}`);
      this.#screen.set(key, root);
      this.#screenRoot.addChild(root.container);
    }
    return root;
  }

  #onStore(e: StoreEvent): void {
    if (this.#destroyed) return;
    switch (e.type) {
      case "add":
      case "update":
        this.#route(e.entry);
        break;
      case "remove":
        this.#unroute(e.entry.item.id);
        break;
      case "reset":
        for (const plane of Object.values(this.#map)) plane.clear();
        for (const root of this.#screen.values()) root.clear();
        this.#where.clear();
        break;
    }
  }

  #route(entry: Entry): void {
    const id = entry.item.id;
    if (id === this.#editingTextId || !this.#host.shows(entry.item)) {
      this.#unroute(id);
      return;
    }
    const target = this.#targetFor(entry.item);
    const before = this.#where.get(id);
    if (before && before !== target) before.remove(id);
    if (target instanceof PlaneView) target.put(entry, this.#transient.has(id));
    else target.put(entry);
    this.#where.set(id, target);
  }

  #unroute(id: string): void {
    const target = this.#where.get(id);
    if (!target) return;
    target.remove(id);
    this.#where.delete(id);
  }

  /* -------------------------------------------- */
  /*  Frame                                       */
  /* -------------------------------------------- */

  #frame(): void {
    if (this.#destroyed) return;
    const t0 = performance.now();
    const deadline = t0 + FRAME_BUDGET_MS;
    const host = this.#host;
    const now = host.now();
    const frame = ++this.#frameNo;
    if (now - this.#lastSweep > SWEEP_INTERVAL_MS || now < this.#lastSweep) {
      this.#lastSweep = now;
      this.#items.sweep(now);
    }
    if (this.#hidden) return;
    const res = host.resolution();
    const vp = host.viewport();
    let tier = 0;

    // Map planes.
    const map = host.map();
    for (const plane of Object.values(this.#map)) plane.container.visible = !!map;
    this.media.container.visible = !!map && (host.mediaVisible?.() ?? true);
    this.media.opacity = host.mediaOpacity?.() ?? 1;
    if (map) {
      const f = map.frame;
      for (const plane of Object.values(this.#map)) {
        plane.container.position.set(f.sceneX, f.sceneY);
        plane.container.scale.set(map.sx, map.sy);
      }
      this.#syncGround();
      tier = tierFor(map.cssPerUnit() * res * Math.max(1, map.sy / map.sx));
      const view: Bounds = map.visibleBounds(vp, 96);
      host.mediaView?.(view);
      const tf: TileFrame = { view, tier, frame, deadline };
      for (const plane of Object.values(this.#map)) plane.frame(tf, now);
    }

    // Screen roots (positions follow the viewport every frame).
    const screen = host.screen();
    const unit = screen.cssPerUnit();
    for (const [key, root] of this.#screen) {
      if (root.empty) {
        root.destroy();
        this.#screen.delete(key);
        continue;
      }
      const [ax, ay] = key.split(",").map(Number) as [number, number];
      const a = screen.anchorPoint([ax, ay]);
      root.container.position.set(a.x - vp.left, a.y - vp.top);
      root.container.scale.set(unit);
      root.sprites.frame({ now, scale: unit * res, tolerance: SCREEN_RESCALE_TOLERANCE, view: null, deadline });
      root.drawLasers(now);
    }

    stats.lastFrameMs = performance.now() - t0;
    this.onFrame?.({ tier, ms: stats.lastFrameMs });
  }

  /** "below" sits on the ground of the viewed level (v14 levels raise the background elevation). */
  #syncGround(): void {
    const primary = this.#targets.primary as PIXI.Container & { background?: { elevation?: number } };
    const ground = primary.background?.elevation ?? 0;
    if (ground === this.#groundElevation) return;
    this.#groundElevation = ground;
    (this.#map.below.container as PrimarySortable).elevation = Number.isFinite(ground) ? ground : 0;
    this.#targets.primary.sortDirty = true;
  }

  /** Counters for the debug overlay. */
  debugInfo(): Record<string, number> {
    let tiles = 0;
    let stored = 0;
    let sprites = 0;
    let lasers = 0;
    let segments = 0;
    for (const plane of Object.values(this.#map)) {
      tiles += plane.tileCount;
      stored += plane.storedCount;
      sprites += plane.spriteCount;
      lasers += plane.lasers.size;
      segments += plane.segmentCount;
    }
    for (const root of this.#screen.values()) {
      sprites += root.sprites.size;
      lasers += root.lasers.size;
    }
    return {
      tiles,
      stored,
      sprites,
      lasers,
      segments,
      screenRoots: this.#screen.size,
      mediaChunks: this.media.size,
    };
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#off();
    this.#targets.ticker.remove(this.#tick, this);
    for (const plane of Object.values(this.#map)) plane.destroy();
    for (const root of this.#screen.values()) root.destroy();
    this.media.destroy();
    this.#screen.clear();
    this.#where.clear();
    if (!this.#screenRoot.destroyed) this.#screenRoot.destroy({ children: true });
  }
}
