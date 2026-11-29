import { effectiveBlend } from "../brush/paint.ts";
import type { Bounds } from "../core/geometry.ts";
import type { LayerBlend } from "../core/layers.ts";
import { compareEntries } from "../core/store.ts";
import type { Entry } from "../core/store.ts";
import { createAlphaFilter, isWebGLRenderer, pixiLayerBlendMode } from "../foundry/compat.ts";
import { createBackdropBlendFilter, destroyBackdropFilter, isAdvancedBlend } from "./backdrop-blend.ts";
import type { SegmentSpec } from "./compose.ts";
import { SpriteSet } from "./sprites.ts";
import { TileCache } from "./tiles.ts";
import type { TextureBudget, TileFrame } from "./tiles.ts";

/**
 * Runtime PIXI segment implementations for compiled {@link SegmentSpec}s:
 *   - {@link PassSegment}: legacy passthrough layer (exact Root algorithm)
 *   - {@link FlatSegment}: Canvas2D tile program including entries that need its layer effects
 *   - {@link BlendSegment}: plane-level blended tile program (native GPU or BackdropBlendFilter)
 *   - {@link HotSegment}: active/live layer (tiles + optional live sprites + isolated AlphaFilter)
 */

export interface SegmentContext {
  budget: TextureBudget;
  getItems(lid: string): readonly Entry[];
  getProgramItems(lid: string): readonly Entry[];
  getMasks(lid: string): readonly Entry[];
  advancedBlend(): boolean;
}

export interface RenderSegment {
  readonly spec: SegmentSpec;
  readonly container: PIXI.Container;
  readonly tiles: TileCache | null;
  readonly sprites: SpriteSet | null;
  readonly storedCount: number;
  readonly spriteCount: number;
  put(entry: Entry, transient: boolean): void;
  remove(id: string): void;
  invalidateItem(bounds: Bounds, entry?: Entry, lid?: string): void;
  invalidateAll(): void;
  applyStyle(alpha: number, blend: LayerBlend): void;
  isReadyForView(view: Bounds, tier: number): boolean;
  frame(f: TileFrame, now: number): void;
  destroy(): void;
}

/* -------------------------------------------- */
/*  PassSegment (legacy Root equivalence)       */
/* -------------------------------------------- */

export class PassSegment implements RenderSegment {
  readonly spec: Extract<SegmentSpec, { kind: "pass" }>;
  readonly container: PIXI.Container;
  readonly tiles: TileCache;
  readonly sprites = new SpriteSet();
  readonly #stored = new Map<string, Entry>();
  #firstBlend: Entry | undefined;

  constructor(spec: Extract<SegmentSpec, { kind: "pass" }>, budget?: TextureBudget) {
    this.spec = spec;
    this.container = new PIXI.Container();
    this.container.name = `canvas-scribble:${spec.id}`;
    this.container.eventMode = "none";
    this.container.interactiveChildren = false;
    this.tiles = new TileCache({ budget });
    this.container.addChild(this.tiles.container);
    this.container.addChild(this.sprites.container);
  }

  get storedCount(): number {
    return this.#stored.size;
  }

  get spriteCount(): number {
    return this.sprites.size;
  }

  put(entry: Entry, transient = false): void {
    const id = entry.item.id;
    if (this.#routeStored(id, entry.state === "stored" && !transient ? entry : undefined)) return;
    this.sprites.put(entry);
  }

  #routeStored(id: string, entry?: Entry): boolean {
    const tiles = this.tiles;
    const before = this.#stored.get(id);
    if (!before && !entry) return false;
    const oldFirst = this.#firstBlend;
    const cached = (e: Entry, first?: Entry) => !first || compareEntries(e, first) < 0;
    if (entry) this.#stored.set(id, entry);
    else this.#stored.delete(id);

    const blends = entry && effectiveBlend(entry.item) !== "normal";
    if (oldFirst?.item.id === id && (!blends || compareEntries(oldFirst, entry!) !== 0)) {
      this.#firstBlend = undefined;
      for (const candidate of this.#stored.values()) {
        if (effectiveBlend(candidate.item) !== "normal" && (!this.#firstBlend || cached(candidate, this.#firstBlend)))
          this.#firstBlend = candidate;
      }
    } else if (blends && cached(entry, oldFirst)) this.#firstBlend = entry;

    let discardRasters = false;
    const first = this.#firstBlend;
    if (first !== oldFirst) {
      for (const other of this.#stored.values()) {
        if (other.item.id === id) continue;
        const was = cached(other, oldFirst);
        if (was === cached(other, first)) continue;
        if (was) {
          tiles.cancelHandoff(other.item.id);
          tiles.remove(other.item.id);
          this.sprites.put(other);
          discardRasters = true;
        } else {
          this.#cache(other);
        }
      }
    }
    const wasCached = before && cached(before, oldFirst);
    const isCached = entry && cached(entry, first);
    if (isCached) this.#cache(entry, wasCached ? before : undefined);
    else if (wasCached) {
      tiles.cancelHandoff(id);
      tiles.remove(id);
      if (entry) discardRasters = true;
    }
    if (discardRasters) tiles.discardRasters();
    return !!isCached;
  }

  #cache(entry: Entry, before?: Entry): void {
    const id = entry.item.id;
    if (this.sprites.retire(id)) this.tiles.stageHandoff(id, entry.bounds);
    if (before) this.tiles.update(entry, before);
    else this.tiles.add(entry);
  }

  remove(id: string): void {
    this.#routeStored(id);
    this.sprites.remove(id);
  }

  invalidateItem(bounds: Bounds): void {
    this.tiles.invalidateBounds(bounds);
  }

  invalidateAll(): void {
    this.tiles.invalidateAll();
  }

  applyStyle(alpha: number, blend: LayerBlend): void {
    const isCanvas = !isWebGLRenderer();
    this.tiles.setSpriteStyle(alpha, pixiLayerBlendMode(blend, isCanvas));
  }

  isReadyForView(view: Bounds, tier: number): boolean {
    return this.tiles.isReadyForView(view, tier);
  }

  clear(): void {
    this.#stored.clear();
    this.#firstBlend = undefined;
    this.sprites.clear();
    this.tiles.clear();
  }

  frame(f: TileFrame, now: number): void {
    this.tiles.frame(f);
    this.sprites.dropRetired((id) => !this.tiles.isHandingOff(id));
    this.sprites.frame({ now, scale: f.tier, tolerance: 0, view: f.view, deadline: f.deadline });
  }

  destroy(): void {
    this.sprites.destroy();
    this.tiles.destroy();
    if (!this.container.destroyed) this.container.destroy({ children: true });
  }
}

/* -------------------------------------------- */
/*  FlatSegment (Canvas2D program)              */
/* -------------------------------------------- */

export class FlatSegment implements RenderSegment {
  readonly spec: Extract<SegmentSpec, { kind: "flat" }>;
  readonly container: PIXI.Container;
  readonly tiles: TileCache;
  readonly sprites = null;
  readonly #ctx: SegmentContext;

  constructor(spec: Extract<SegmentSpec, { kind: "flat" }>, ctx: SegmentContext) {
    this.spec = spec;
    this.#ctx = ctx;
    this.container = new PIXI.Container();
    this.container.name = `canvas-scribble:${spec.id}`;
    this.container.eventMode = "none";
    this.container.interactiveChildren = false;
    this.tiles = new TileCache({ budget: ctx.budget, kind: "program" });
    this.tiles.setProgram({
      ops: spec.ops,
      getItems: ctx.getProgramItems,
      getMasks: ctx.getMasks,
      appendableLid: spec.appendableLid,
      hasAnyContent: () => spec.lids.some((lid) => ctx.getProgramItems(lid).length > 0),
    });
    this.container.addChild(this.tiles.container);
  }

  get storedCount(): number {
    let n = 0;
    for (const lid of this.spec.lids) n += this.#ctx.getItems(lid).length;
    return n;
  }

  get spriteCount(): number {
    return 0;
  }

  put(): void {}
  remove(): void {}

  invalidateItem(bounds: Bounds, entry?: Entry, lid?: string): void {
    if (entry && lid && this.tiles.tryAppendInPlace(entry, lid)) return;
    this.tiles.invalidateBounds(bounds);
  }

  invalidateAll(): void {
    this.tiles.invalidateAll();
  }

  applyStyle(): void {
    // Flat segments are always normal, 100% opaque at the outer level.
  }

  isReadyForView(view: Bounds, tier: number): boolean {
    return this.tiles.isReadyForView(view, tier);
  }

  frame(f: TileFrame, now: number): void {
    this.tiles.frame(f, now);
  }

  destroy(): void {
    this.tiles.destroy();
    if (!this.container.destroyed) this.container.destroy({ children: true });
  }
}

/* -------------------------------------------- */
/*  BlendSegment (plane-level GPU blend)        */
/* -------------------------------------------- */

export class BlendSegment implements RenderSegment {
  readonly spec: Extract<SegmentSpec, { kind: "blend" }>;
  readonly container: PIXI.Container;
  readonly tiles: TileCache;
  readonly sprites = null;
  readonly #ctx: SegmentContext;
  #backdropFilter: PIXI.Filter | null = null;
  #alpha: number;
  #blend: LayerBlend;

  constructor(spec: Extract<SegmentSpec, { kind: "blend" }>, ctx: SegmentContext) {
    this.spec = spec;
    this.#ctx = ctx;
    this.#alpha = spec.alpha;
    this.#blend = spec.blend;
    this.container = new PIXI.Container();
    this.container.name = `canvas-scribble:${spec.id}`;
    this.container.eventMode = "none";
    this.container.interactiveChildren = false;
    this.tiles = new TileCache({ budget: ctx.budget, kind: "program" });
    this.tiles.setProgram({
      ops: spec.ops,
      getItems: ctx.getProgramItems,
      getMasks: ctx.getMasks,
      appendableLid: null,
      hasAnyContent: () => spec.lids.some((lid) => ctx.getProgramItems(lid).length > 0),
    });
    this.container.addChild(this.tiles.container);
    this.applyStyle(spec.alpha, spec.blend);
  }

  get storedCount(): number {
    let n = 0;
    for (const lid of this.spec.lids) n += this.#ctx.getItems(lid).length;
    return n;
  }

  get spriteCount(): number {
    return 0;
  }

  put(): void {}
  remove(): void {}

  invalidateItem(bounds: Bounds): void {
    this.tiles.invalidateBounds(bounds);
  }

  invalidateAll(): void {
    this.tiles.invalidateAll();
  }

  applyStyle(alpha: number, blend: LayerBlend): void {
    this.#alpha = alpha;
    this.#blend = blend;
    const webgl = isWebGLRenderer();
    const useBackdrop = webgl && isAdvancedBlend(blend) && this.#ctx.advancedBlend();
    if (useBackdrop) {
      if (!this.#backdropFilter) this.#backdropFilter = createBackdropBlendFilter(blend, alpha);
      else
        (this.#backdropFilter as PIXI.Filter & { setBlend?(b: LayerBlend, a: number): void }).setBlend?.(blend, alpha);
      if (this.#backdropFilter) {
        this.tiles.setSpriteStyle(1, pixiLayerBlendMode("normal", false));
        this.container.filters = [this.#backdropFilter];
        return;
      }
    }
    if (this.#backdropFilter) {
      destroyBackdropFilter(this.#backdropFilter);
      this.#backdropFilter = null;
      this.container.filters = null;
    }
    // Non-overlapping tiles: alpha and blendMode directly on each tile sprite (0 extra render pass).
    this.tiles.setSpriteStyle(this.#alpha, pixiLayerBlendMode(this.#blend, !webgl));
  }

  isReadyForView(view: Bounds, tier: number): boolean {
    return this.tiles.isReadyForView(view, tier);
  }

  frame(f: TileFrame, now: number): void {
    this.tiles.frame(f, now);
  }

  destroy(): void {
    if (this.#backdropFilter) {
      destroyBackdropFilter(this.#backdropFilter);
      this.#backdropFilter = null;
      this.container.filters = null;
    }
    this.tiles.destroy();
    if (!this.container.destroyed) this.container.destroy({ children: true });
  }
}

/* -------------------------------------------- */
/*  HotSegment (active / live / preview layer)  */
/* -------------------------------------------- */

export class HotSegment implements RenderSegment {
  readonly spec: Extract<SegmentSpec, { kind: "hot" }>;
  readonly container: PIXI.Container;
  readonly tiles: TileCache;
  readonly sprites = new SpriteSet();
  readonly #ctx: SegmentContext;
  #alphaFilter: PIXI.AlphaFilter | null = null;
  #backdropFilter: PIXI.Filter | null = null;
  #alpha: number;
  #blend: LayerBlend;

  constructor(spec: Extract<SegmentSpec, { kind: "hot" }>, ctx: SegmentContext) {
    this.spec = spec;
    this.#ctx = ctx;
    this.#alpha = spec.alpha;
    this.#blend = spec.blend;
    this.container = new PIXI.Container();
    this.container.name = `canvas-scribble:${spec.id}`;
    this.container.eventMode = "none";
    this.container.interactiveChildren = false;
    this.tiles = new TileCache({ budget: ctx.budget, kind: "program" });
    const getItems = spec.compositeTransient ? ctx.getProgramItems : ctx.getItems;
    this.tiles.setProgram({
      ops: spec.ops,
      getItems,
      getMasks: ctx.getMasks,
      appendableLid: spec.compositeTransient ? null : spec.lid,
      hasAnyContent: () => getItems(spec.lid).length > 0,
    });
    this.container.addChild(this.tiles.container);
    this.container.addChild(this.sprites.container);
    this.applyStyle(spec.alpha, spec.blend);
  }

  get storedCount(): number {
    return this.#ctx.getItems(this.spec.lid).length;
  }

  get spriteCount(): number {
    return this.sprites.size;
  }

  put(entry: Entry, transient: boolean): void {
    if (this.spec.compositeTransient) return;
    const id = entry.item.id;
    if (entry.state === "stored" && !transient) {
      if (this.sprites.retire(id)) this.tiles.stageHandoff(id, entry.bounds);
      return;
    }
    this.tiles.cancelHandoff(id);
    this.sprites.put(entry);
  }

  remove(id: string): void {
    this.tiles.cancelHandoff(id);
    this.sprites.remove(id);
  }

  invalidateItem(bounds: Bounds, entry?: Entry, lid?: string): void {
    if (entry && lid && this.tiles.tryAppendInPlace(entry, lid)) return;
    this.tiles.invalidateBounds(bounds);
  }

  invalidateAll(): void {
    this.tiles.invalidateAll();
  }

  applyStyle(alpha: number, blend: LayerBlend): void {
    this.#alpha = alpha;
    this.#blend = blend;
    const webgl = isWebGLRenderer();
    const useBackdrop = webgl && isAdvancedBlend(blend) && this.#ctx.advancedBlend();
    if (useBackdrop) {
      if (!this.#backdropFilter) this.#backdropFilter = createBackdropBlendFilter(blend, alpha);
      else
        (this.#backdropFilter as PIXI.Filter & { setBlend?(b: LayerBlend, a: number): void }).setBlend?.(blend, alpha);
      if (this.#backdropFilter) {
        this.#alphaFilter = null;
        this.tiles.setSpriteStyle(1, pixiLayerBlendMode("normal", false));
        this.container.alpha = 1;
        this.container.filters = [this.#backdropFilter];
        return;
      }
    }
    if (this.#backdropFilter) {
      destroyBackdropFilter(this.#backdropFilter);
      this.#backdropFilter = null;
    }

    const pixiBlend = pixiLayerBlendMode(blend, !webgl);
    const needsFilter = alpha < 1 || blend !== "normal";
    if (needsFilter) {
      // Isolated opacity + blend across both tiles and live sprites via PIXI.AlphaFilter.
      const f = this.#alphaFilter ?? createAlphaFilter(alpha, pixiBlend);
      if (f) {
        f.alpha = alpha;
        f.blendMode = pixiBlend;
        this.#alphaFilter = f;
        this.tiles.setSpriteStyle(1, pixiLayerBlendMode("normal", !webgl));
        this.container.alpha = 1;
        this.container.filters = [f];
        return;
      }
      // Fallback when AlphaFilter is unavailable (e.g. Node stubs).
      this.tiles.setSpriteStyle(alpha, pixiBlend);
      this.container.alpha = 1;
      this.container.filters = null;
      return;
    }
    this.#alphaFilter = null;
    this.container.filters = null;
    this.container.alpha = 1;
    this.tiles.setSpriteStyle(1, pixiLayerBlendMode("normal", !webgl));
  }

  isReadyForView(view: Bounds, tier: number): boolean {
    return this.tiles.isReadyForView(view, tier);
  }

  frame(f: TileFrame, now: number): void {
    this.tiles.frame(f, now);
    this.sprites.dropRetired((id) => !this.tiles.isHandingOff(id));
    this.sprites.frame({ now, scale: f.tier, tolerance: 0, view: f.view, deadline: f.deadline });
  }

  destroy(): void {
    if (this.#backdropFilter) {
      destroyBackdropFilter(this.#backdropFilter);
      this.#backdropFilter = null;
    }
    this.#alphaFilter = null;
    this.container.filters = null;
    this.sprites.destroy();
    this.tiles.destroy();
    if (!this.container.destroyed) this.container.destroy({ children: true });
  }
}

export function buildSegment(spec: SegmentSpec, ctx: SegmentContext): RenderSegment {
  switch (spec.kind) {
    case "pass":
      return new PassSegment(spec, ctx.budget);
    case "flat":
      return new FlatSegment(spec, ctx);
    case "blend":
      return new BlendSegment(spec, ctx);
    case "hot":
      return new HotSegment(spec, ctx);
  }
}
