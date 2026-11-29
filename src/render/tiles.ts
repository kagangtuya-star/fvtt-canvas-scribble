import { compositeItem, effectiveBlend } from "../brush/paint.ts";
import { boundsIntersect } from "../core/geometry.ts";
import type { Bounds } from "../core/geometry.ts";
import { compareEntries } from "../core/store.ts";
import type { Entry } from "../core/store.ts";
import { clamp } from "../core/util.ts";
import { CanvasTexture } from "./canvas-texture.ts";
import type { Op } from "./compose.ts";
import { executeOps, renderMask } from "./composite2d.ts";
import { stats } from "./stats.ts";

/**
 * Tiled raster cache for permanent map items and compiled layer programs.
 *
 * Supports three modes:
 *  - `"items"` (default): flat item list with in-place append (legacy PassSegment)
 *  - `"program"`: compiled Canvas2D Op program (FlatSegment / BlendSegment / HotSegment)
 *  - `"mask"`: layer mask alpha tiles (used by clipRaster for live mask previews)
 *
 * Multiple TileCache instances can share a single global {@link TextureBudget}
 * so VRAM across all planes and segments stays bounded by one LRU policy.
 */

export const TILE_CANVAS = 512;
export const TILE_PAD = 2;
export const TILE_INNER = TILE_CANVAS - 2 * TILE_PAD;
export const MIN_TIER = 1 / 16;
export const MAX_TIER = 8;

/** Default global VRAM budget across all tile caches (128 MiB ≈ 128 × 512² RGBA tiles). */
export const DEFAULT_TEXTURE_BUDGET_BYTES = 128 * 1024 * 1024;
const TILE_BYTES = TILE_CANVAS * TILE_CANVAS * 4;

export interface BudgetEntry {
  bytes: number;
  used: number;
  evict(): void;
}

/** Global LRU texture budget shared across every segment's TileCache. */
export class TextureBudget {
  readonly #entries = new Set<BudgetEntry>();
  #bytes = 0;
  maxBytes: number;

  constructor(maxBytes: number = DEFAULT_TEXTURE_BUDGET_BYTES) {
    this.maxBytes = Math.max(16 * TILE_BYTES, maxBytes);
  }

  get bytes(): number {
    return this.#bytes;
  }

  get count(): number {
    return this.#entries.size;
  }

  add(entry: BudgetEntry): void {
    if (this.#entries.has(entry)) return;
    this.#entries.add(entry);
    this.#bytes += entry.bytes;
  }

  remove(entry: BudgetEntry): void {
    if (!this.#entries.delete(entry)) return;
    this.#bytes = Math.max(0, this.#bytes - entry.bytes);
  }

  /** Evict least-recently-used textures from previous frames until within `maxBytes`. */
  evict(frame: number): void {
    if (this.#bytes <= this.maxBytes) return;
    const victims = [...this.#entries].filter((e) => e.used < frame).sort((a, b) => a.used - b.used);
    for (const v of victims) {
      if (this.#bytes <= this.maxBytes) break;
      v.evict();
    }
  }
}

/** The cache tier for a display density: next power of two (sharp), clamped. */
export function tierFor(devicePxPerUnit: number): number {
  const exp = Math.ceil(Math.log2(Math.max(1e-6, devicePxPerUnit)) - 0.04);
  return clamp(2 ** exp, MIN_TIER, MAX_TIER);
}

/** Tile indices covering `bounds` at `tier`. */
export function tileRange(bounds: Bounds, tier: number): [x0: number, y0: number, x1: number, y1: number] {
  const size = TILE_INNER / tier;
  return [
    Math.floor(bounds[0] / size),
    Math.floor(bounds[1] / size),
    Math.floor(bounds[2] / size),
    Math.floor(bounds[3] / size),
  ];
}

interface TileRaster {
  tex: CanvasTexture | null;
  sprite: PIXI.Sprite | null;
  /** Last entry composited (append check). */
  last: Entry | null;
  budgetEntry: BudgetEntry | null;
}

const emptyRaster = (): TileRaster => ({ tex: null, sprite: null, last: null, budgetEntry: null });

interface Tile {
  key: string;
  tier: number;
  bounds: Bounds;
  /** Whether the latest content has been built (possibly still staged). */
  ready: boolean;
  front: TileRaster;
  staged: TileRaster | null;
  used: number;
}

export interface TileFrame {
  /** Visible area in space units (already padded). */
  view: Bounds;
  tier: number;
  frame: number;
  /** `performance.now()` deadline for raster work. */
  deadline: number;
}

export type TileCacheKind = "items" | "program" | "mask";

export interface ProgramSource {
  ops: readonly Op[];
  getItems(lid: string): readonly Entry[];
  getMasks(lid: string): readonly Entry[];
  appendableLid: string | null;
  hasAnyContent(): boolean;
}

export interface MaskSource {
  fill: "reveal" | "hide";
  getMasks(): readonly Entry[];
}

export class TileCache {
  readonly container: PIXI.Container;
  readonly kind: TileCacheKind;
  readonly #budget: TextureBudget | null;
  readonly #tiles = new Map<string, Tile>();
  readonly #entries = new Map<string, Entry>();
  readonly #handoffs = new Map<string, Bounds>();
  #sorted: Entry[] | null = null;
  #program: ProgramSource | null = null;
  #mask: MaskSource | null = null;
  #shownTier = 0;
  /** Per-cache fallback budget when no shared TextureBudget is attached. */
  #maxTextures = 64;
  #spriteAlpha = 1;
  #spriteBlend: number | string | null = null;

  constructor(opts?: { budget?: TextureBudget; kind?: TileCacheKind }) {
    this.container = new PIXI.Container();
    this.container.eventMode = "none";
    this.container.interactiveChildren = false;
    this.kind = opts?.kind ?? "items";
    this.#budget = opts?.budget ?? null;
  }

  get size(): number {
    return this.#entries.size;
  }

  get shownTier(): number {
    return this.#shownTier;
  }

  /** Number of tiles holding a texture. */
  get textureCount(): number {
    let n = 0;
    for (const { front, staged } of this.#tiles.values()) n += Number(!!front.tex) + Number(!!staged?.tex);
    return n;
  }

  /** Attach or update a Canvas2D compositing program (for `"program"` caches). */
  setProgram(program: ProgramSource): void {
    this.#program = program;
  }

  /** Attach or update a mask source (for `"mask"` caches). */
  setMaskSource(source: MaskSource): void {
    this.#mask = source;
  }

  /** Set alpha and blend mode directly on all tile sprites (0 extra GPU passes for non-overlapping tiles). */
  setSpriteStyle(alpha: number, blendMode?: number | string): void {
    this.#spriteAlpha = alpha;
    if (blendMode !== undefined) this.#spriteBlend = blendMode;
    for (const { front, staged } of this.#tiles.values()) {
      for (const sprite of [front.sprite, staged?.sprite]) {
        if (!sprite) continue;
        sprite.alpha = alpha;
        if (this.#spriteBlend !== null) sprite.blendMode = this.#spriteBlend;
      }
    }
  }

  #ordered(): Entry[] {
    if (!this.#sorted) this.#sorted = [...this.#entries.values()].sort(compareEntries);
    return this.#sorted;
  }

  /* -------------------------------------------- */
  /*  Content changes                             */
  /* -------------------------------------------- */

  /** Stage the destination tiles while the old item sprite is still visible. */
  stageHandoff(id: string, bounds: Bounds): void {
    const previous = this.#handoffs.get(id);
    this.#handoffs.set(id, bounds);
    if (previous) this.#invalidateHandoff(previous);
    this.invalidateBounds(bounds);
  }

  cancelHandoff(id: string): void {
    const bounds = this.#handoffs.get(id);
    if (!bounds) return;
    this.#handoffs.delete(id);
    this.#invalidateHandoff(bounds);
  }

  #invalidateHandoff(bounds: Bounds): void {
    for (const tile of this.#tilesTouching(bounds)) {
      tile.ready = false;
      if (tile.staged && !this.#touchesHandoff(tile)) {
        this.#releaseTexture(tile.staged);
        tile.staged = null;
      }
    }
  }

  isHandingOff(id: string): boolean {
    return this.#handoffs.has(id);
  }

  #touchesHandoff(tile: Tile): boolean {
    for (const bounds of this.#handoffs.values()) if (boundsIntersect(bounds, tile.bounds)) return true;
    return false;
  }

  add(entry: Entry): void {
    const previous = this.#entries.get(entry.item.id);
    if (previous) {
      this.update(entry, previous);
      return;
    }
    this.#entries.set(entry.item.id, entry);
    this.#sorted = null;
    for (const tile of this.#tilesTouching(entry.bounds)) {
      if (!tile.ready) continue;
      this.#append(tile, entry);
    }
  }

  /** Fast-path in-place append for a programmatic cache's topmost appendable layer. */
  tryAppendInPlace(entry: Entry, lid: string): boolean {
    if (this.kind !== "program" || !this.#program || this.#program.appendableLid !== lid) return false;
    if (effectiveBlend(entry.item) !== "normal") return false;
    let allAppended = true;
    for (const tile of this.#tilesTouching(entry.bounds)) {
      if (!tile.ready) continue;
      if (!this.#append(tile, entry)) allAppended = false;
    }
    return allAppended;
  }

  #append(tile: Tile, entry: Entry): boolean {
    const raster = tile.front;
    if (
      tile.tier !== this.#shownTier ||
      tile.staged ||
      this.#touchesHandoff(tile) ||
      (raster.last && compareEntries(entry, raster.last) <= 0)
    ) {
      tile.ready = false;
      return false;
    }
    // Append in place: newest item goes on top of the tile.
    this.#ensureTexture(tile, raster);
    this.#composite(tile, raster, entry);
    raster.last = entry;
    raster.tex!.upload();
    return true;
  }

  update(entry: Entry, previous: Entry): void {
    this.#entries.set(entry.item.id, entry);
    this.#sorted = null;
    this.invalidateBounds(previous.bounds);
    this.invalidateBounds(entry.bounds);
  }

  remove(id: string): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#entries.delete(id);
    this.#sorted = null;
    this.invalidateBounds(entry.bounds);
  }

  /** Drop every item (scene reset). */
  clear(): void {
    this.#entries.clear();
    this.#sorted = null;
    this.#finishHandoffs(false);
    this.invalidateAll();
  }

  /** Mark tiles intersecting `bounds` dirty so they rebuild on the next frame. */
  invalidateBounds(bounds: Bounds): void {
    for (const tile of this.#tilesTouching(bounds)) tile.ready = false;
  }

  /** Redraw everything (e.g. the visibility filter or layer attributes changed). */
  invalidateAll(): void {
    for (const tile of this.#tiles.values()) tile.ready = false;
  }

  /** Discard stale pictures when cached items switch to individual sprites. */
  discardRasters(): void {
    for (const tile of this.#tiles.values()) this.#releaseTile(tile);
    this.#tiles.clear();
    this.#shownTier = 0;
  }

  *#tilesTouching(bounds: Bounds): Generator<Tile> {
    for (const tile of this.#tiles.values()) {
      if (boundsIntersect(tile.bounds, bounds)) yield tile;
    }
  }

  /** Whether every tile covering `view` at `tier` is built and ready (for double-buffered segment swaps). */
  isReadyForView(view: Bounds, tier: number): boolean {
    if (!this.#hasContent()) return true;
    const [x0, y0, x1, y1] = tileRange(view, tier);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 400) return true;
    for (let iy = y0; iy <= y1; iy++) {
      for (let ix = x0; ix <= x1; ix++) {
        const tile = this.#tiles.get(`${tier}:${ix}:${iy}`);
        if (!tile?.ready || tile.staged) return false;
      }
    }
    return true;
  }

  /**
   * Paint the coverage of ready tiles (at `shownTier`) into `dstCtx` for `bounds`
   * (used by `clipRaster` for live alpha-lock and mask previews).
   */
  drawCoverageTo(
    dstCtx: CanvasRenderingContext2D,
    bounds: Bounds,
    view: { scale: number; ox: number; oy: number },
  ): boolean {
    const tier = this.#shownTier;
    if (!tier) return false;
    const [x0, y0, x1, y1] = tileRange(bounds, tier);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 64) return false;
    let any = false;
    for (let iy = y0; iy <= y1; iy++) {
      for (let ix = x0; ix <= x1; ix++) {
        const tile = this.#tiles.get(`${tier}:${ix}:${iy}`);
        if (!tile?.front.tex) continue;
        const dx = tile.bounds[0] * view.scale + view.ox;
        const dy = tile.bounds[1] * view.scale + view.oy;
        const dw = (tile.bounds[2] - tile.bounds[0]) * view.scale;
        const dh = (tile.bounds[3] - tile.bounds[1]) * view.scale;
        dstCtx.drawImage(tile.front.tex.canvas, TILE_PAD, TILE_PAD, TILE_INNER, TILE_INNER, dx, dy, dw, dh);
        any = true;
      }
    }
    return any;
  }

  #hasContent(): boolean {
    if (this.kind === "program") return !!this.#program?.hasAnyContent();
    if (this.kind === "mask") return !!this.#mask;
    return this.#entries.size > 0;
  }

  /* -------------------------------------------- */
  /*  Frame update                                */
  /* -------------------------------------------- */

  /** Build and show tiles for the view. Returns `true` when work remains. */
  frame(f: TileFrame, now?: number): boolean {
    if (!this.#hasContent()) {
      this.#hideAll();
      return false;
    }
    const target = this.#visibleTiles(f.tier, f.view, f.frame);
    if (!this.#shownTier) this.#shownTier = f.tier;
    const shown = this.#shownTier === f.tier ? target : this.#visibleTiles(this.#shownTier, f.view, f.frame);
    this.#maxTextures = Math.max(64, (target.length + shown.length) * 2);

    // Build: target tier first (nearest to the centre first), then dirty tiles of the shown tier.
    const cx = (f.view[0] + f.view[2]) / 2;
    const cy = (f.view[1] + f.view[3]) / 2;
    const dist = (t: Tile) => Math.hypot((t.bounds[0] + t.bounds[2]) / 2 - cx, (t.bounds[1] + t.bounds[3]) / 2 - cy);
    const queue = target.filter((t) => !t.ready).sort((a, b) => dist(a) - dist(b));
    if (shown !== target) queue.push(...shown.filter((t) => !t.ready));
    if (this.#handoffs.size) {
      // Finish the visible handoff before spending the budget on unrelated tiles or a new tier.
      const first = new Set(shown.filter((t) => !t.ready && this.#touchesHandoff(t)));
      queue.sort((a, b) => Number(first.has(b)) - Number(first.has(a)));
    }
    let built = 0;
    for (const tile of queue) {
      if (built > 0 && performance.now() > f.deadline) break;
      const raster = this.#touchesHandoff(tile) ? (tile.staged ??= emptyRaster()) : tile.front;
      this.#build(tile, raster, now);
      built++;
    }

    if (this.#shownTier !== f.tier && (!this.#handoffs.size || target.length) && target.every((t) => t.ready)) {
      this.#shownTier = f.tier;
    }
    const visible = this.#shownTier === f.tier ? target : shown;
    // An empty visible list can mean the viewport exceeded the tile-count guard.
    // Keep visible sprites in that case until the cache can show their replacements.
    if (
      this.#handoffs.size &&
      (visible.length
        ? visible.every((t) => !this.#touchesHandoff(t) || (t.ready && t.staged))
        : ![...this.#handoffs.values()].some((b) => boundsIntersect(b, f.view)))
    ) {
      this.#finishHandoffs(true);
    }

    if (this.kind !== "mask") {
      // Display only the shown tier's visible tiles. Dirty tiles keep their previous picture until rebuilt.
      const on = new Set(visible);
      for (const tile of this.#tiles.values()) {
        if (tile.front.sprite) tile.front.sprite.visible = on.has(tile);
      }
    }

    this.#evict(f.frame);
    stats.tiles = this.#budget ? this.#budget.count : this.textureCount;
    return queue.length > built || this.#shownTier !== f.tier;
  }

  #finishHandoffs(publish: boolean): void {
    for (const tile of this.#tiles.values()) {
      if (!tile.staged) continue;
      if (publish && tile.ready) {
        this.#releaseTexture(tile.front);
        tile.front = tile.staged;
      } else {
        // Offscreen and other tiers can rebuild on demand once the sprite is gone.
        this.#releaseTexture(tile.staged);
        tile.ready = false;
      }
      tile.staged = null;
    }
    this.#handoffs.clear();
  }

  #visibleTiles(tier: number, view: Bounds, frame: number): Tile[] {
    const [x0, y0, x1, y1] = tileRange(view, tier);
    const count = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (count > 400) return [];
    const list: Tile[] = [];
    for (let iy = y0; iy <= y1; iy++) {
      for (let ix = x0; ix <= x1; ix++) {
        const key = `${tier}:${ix}:${iy}`;
        let tile = this.#tiles.get(key);
        if (!tile) {
          const size = TILE_INNER / tier;
          tile = {
            key,
            tier,
            bounds: [ix * size, iy * size, (ix + 1) * size, (iy + 1) * size],
            ready: false,
            front: emptyRaster(),
            staged: null,
            used: frame,
          };
          this.#tiles.set(key, tile);
        }
        tile.used = frame;
        if (tile.front.budgetEntry) tile.front.budgetEntry.used = frame;
        if (tile.staged?.budgetEntry) tile.staged.budgetEntry.used = frame;
        list.push(tile);
      }
    }
    return list;
  }

  #build(tile: Tile, raster: TileRaster, now?: number): void {
    if (this.kind === "program" && this.#program) {
      const s = tile.tier;
      const view = { scale: s, ox: TILE_PAD - tile.bounds[0] * s, oy: TILE_PAD - tile.bounds[1] * s };
      this.#ensureTexture(tile, raster);
      raster.tex!.clear();
      const drew = executeOps(raster.tex!.ctx, raster.tex!.canvas, this.#program.ops, {
        view,
        tileBounds: tile.bounds,
        width: TILE_CANVAS,
        height: TILE_CANVAS,
        now,
        getItems: this.#program.getItems,
        getMasks: this.#program.getMasks,
      });
      tile.ready = true;
      const appLid = this.#program.appendableLid;
      raster.last = appLid
        ? (this.#program
            .getItems(appLid)
            .filter((e) => boundsIntersect(e.bounds, tile.bounds))
            .at(-1) ?? null)
        : null;
      if (!drew) {
        this.#releaseTexture(raster);
        return;
      }
      raster.tex!.upload();
      stats.tileBuilds++;
      return;
    }

    if (this.kind === "mask" && this.#mask) {
      const s = tile.tier;
      const view = { scale: s, ox: TILE_PAD - tile.bounds[0] * s, oy: TILE_PAD - tile.bounds[1] * s };
      this.#ensureTexture(tile, raster);
      const nonEmpty = renderMask(
        raster.tex!.ctx,
        this.#mask.fill,
        this.#mask.getMasks(),
        view,
        tile.bounds,
        TILE_CANVAS,
        TILE_CANVAS,
      );
      tile.ready = true;
      raster.last = null;
      if (!nonEmpty) {
        this.#releaseTexture(raster);
        return;
      }
      stats.tileBuilds++;
      return;
    }

    // Legacy "items" mode.
    const items = this.#ordered().filter((e) => boundsIntersect(e.bounds, tile.bounds));
    tile.ready = true;
    raster.last = items.at(-1) ?? null;
    if (!items.length) {
      this.#releaseTexture(raster);
      return;
    }
    this.#ensureTexture(tile, raster);
    raster.tex!.clear();
    for (const entry of items) this.#composite(tile, raster, entry);
    raster.tex!.upload();
    stats.tileBuilds++;
  }

  #composite(tile: Tile, raster: TileRaster, entry: Entry): void {
    const s = tile.tier;
    const view = { scale: s, ox: TILE_PAD - tile.bounds[0] * s, oy: TILE_PAD - tile.bounds[1] * s };
    const b = entry.bounds;
    const x0 = Math.max(0, Math.floor(b[0] * s + view.ox));
    const y0 = Math.max(0, Math.floor(b[1] * s + view.oy));
    const x1 = Math.min(TILE_CANVAS, Math.ceil(b[2] * s + view.ox));
    const y1 = Math.min(TILE_CANVAS, Math.ceil(b[3] * s + view.oy));
    if (x1 <= x0 || y1 <= y0) return;
    compositeItem(raster.tex!.ctx, entry.item, view, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }

  #ensureTexture(tile: Tile, raster: TileRaster): void {
    if (raster.tex) return;
    raster.tex = new CanvasTexture(TILE_CANVAS, TILE_CANVAS, {
      x: TILE_PAD,
      y: TILE_PAD,
      w: TILE_INNER,
      h: TILE_INNER,
    });
    if (this.kind !== "mask") {
      const sprite = new PIXI.Sprite(raster.tex.texture);
      sprite.position.set(tile.bounds[0], tile.bounds[1]);
      sprite.scale.set(1 / tile.tier);
      sprite.eventMode = "none";
      sprite.visible = false;
      sprite.alpha = this.#spriteAlpha;
      if (this.#spriteBlend !== null) sprite.blendMode = this.#spriteBlend;
      raster.sprite = this.container.addChild(sprite);
    }
    if (this.#budget) {
      const entry: BudgetEntry = {
        bytes: TILE_BYTES,
        used: tile.used,
        evict: () => {
          this.#releaseTile(tile);
          this.#tiles.delete(tile.key);
        },
      };
      raster.budgetEntry = entry;
      this.#budget.add(entry);
    }
  }

  #releaseTile(tile: Tile): void {
    this.#releaseTexture(tile.front);
    if (tile.staged) this.#releaseTexture(tile.staged);
  }

  #releaseTexture(raster: TileRaster): void {
    if (raster.budgetEntry) {
      this.#budget?.remove(raster.budgetEntry);
      raster.budgetEntry = null;
    }
    if (raster.sprite) {
      if (!raster.sprite.destroyed) {
        raster.sprite.parent?.removeChild(raster.sprite);
        raster.sprite.destroy();
      }
      raster.sprite = null;
    }
    raster.tex?.destroy();
    raster.tex = null;
  }

  #hideAll(): void {
    for (const { front } of this.#tiles.values()) if (front.sprite) front.sprite.visible = false;
  }

  #evict(frame: number): void {
    if (this.#budget) {
      this.#budget.evict(frame);
    } else {
      let textures = this.textureCount;
      if (textures > this.#maxTextures) {
        const victims = [...this.#tiles.values()]
          .filter((t) => (t.front.tex || t.staged?.tex) && t.used < frame)
          .sort((a, b) => a.used - b.used);
        for (const t of victims) {
          if (textures <= this.#maxTextures) break;
          textures -= Number(!!t.front.tex) + Number(!!t.staged?.tex);
          this.#releaseTile(t);
          this.#tiles.delete(t.key);
        }
      }
    }
    // Forget bookkeeping of empty/unbuilt tiles that have not been looked at for a while.
    if (this.#tiles.size > 4 * this.#maxTextures) {
      for (const t of [...this.#tiles.values()]) {
        if (!t.front.tex && !t.staged?.tex && t.used < frame - 120) this.#tiles.delete(t.key);
      }
    }
  }

  destroy(): void {
    this.discardRasters();
    this.#entries.clear();
    this.#handoffs.clear();
    this.#sorted = null;
    this.#program = null;
    this.#mask = null;
    if (!this.container.destroyed) this.container.destroy({ children: true });
  }
}
