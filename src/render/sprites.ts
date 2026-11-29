import { LiveStrokeCache, supportsIncrementalLive } from "../brush/incremental.ts";
import type { LiveStrokeStats } from "../brush/incremental.ts";
import { effectiveBlend, paintItemLayer } from "../brush/paint.ts";
import type { View } from "../brush/paint.ts";
import { boundsIntersect } from "../core/geometry.ts";
import type { Bounds } from "../core/geometry.ts";
import { lifeAlpha } from "../core/lifetime.ts";
import { compareEntries, liveChangeFrom } from "../core/store.ts";
import type { Entry } from "../core/store.ts";
import { pixiBlendMode } from "../foundry/compat.ts";
import { CanvasTexture } from "./canvas-texture.ts";
import { stats } from "./stats.ts";

/**
 * One raster per item for everything that is not a stored map annotation:
 * strokes being drawn (`live`), temporary items (which fade on their own
 * sprite alpha, so fading costs nothing) and permanent items waiting for the
 * GM's write (`pending`).
 */

const PAD = 2;
/** Largest raster edge / area for one item; bigger items are rasterised at a lower density. */
const MAX_EDGE = 4096;
const MAX_AREA = 4096 * 2048;
/** Live strokes grow; their canvas is allocated in steps to avoid a reallocation per pointer move. */
const LIVE_STEP = 256;
const LIVE_SCALE_STEP = Math.SQRT1_2;

function fitsLiveCanvas(w: number, h: number): boolean {
  return w <= MAX_EDGE + 2 * PAD && h <= MAX_EDGE + 2 * PAD && w * h <= MAX_AREA;
}

function liveDimensions(b: Bounds, scale: number): { ox: number; oy: number; w: number; h: number } {
  const ox = Math.ceil(PAD - b[0] * scale);
  const oy = Math.ceil(PAD - b[1] * scale);
  const w = Math.ceil((Math.ceil(b[2] * scale + ox) + PAD) / LIVE_STEP) * LIVE_STEP;
  const h = Math.ceil((Math.ceil(b[3] * scale + oy) + PAD) / LIVE_STEP) * LIVE_STEP;
  return { ox, oy, w, h };
}

export interface ItemSprite {
  entry: Entry;
  tex: CanvasTexture | null;
  sprite: PIXI.Sprite | null;
  /** Raster density (device px per unit) of the current texture. */
  scale: number;
  order: number;
  dirty: boolean;
  /** Keep the last displayed raster until the replacement tiles are published. */
  retiring: boolean;
  /** Incremental live-stroke renderer & prefix cache (allocated only while live). */
  liveCache: LiveStrokeCache | null;
  /** World-to-canvas transform of the active live texture. */
  liveView: View | null;
  /** Earliest changed point across all store updates since the last raster. */
  liveFrom?: number;
}

export interface SpriteFrame {
  now: number;
  /** Target raster density. */
  scale: number;
  /** Relative density change tolerated before re-rasterising (0 = exact). */
  tolerance: number;
  /** Cull rectangle in space units (null = everything is visible). */
  view: Bounds | null;
  deadline: number;
}

export interface CoverageSource {
  /** Paint the clipping alpha coverage for `bounds` into `ctx` using `view`. Returns false if completely empty. */
  drawCoverage(ctx: CanvasRenderingContext2D, bounds: Bounds, view: { scale: number; ox: number; oy: number }): boolean;
}

let clipScratch: HTMLCanvasElement | null = null;

/**
 * Clip a rasterised item canvas against `coverageSource` via `destination-in`
 * (used for live Alpha Lock and live layer-mask previews).
 */
export function clipRaster(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  bounds: Bounds,
  view: { scale: number; ox: number; oy: number },
  coverageSource: CoverageSource,
): void {
  if (width <= 0 || height <= 0) return;
  if (!clipScratch || clipScratch.width < width || clipScratch.height < height) {
    clipScratch = document.createElement("canvas");
    clipScratch.width = Math.max(width, clipScratch.width);
    clipScratch.height = Math.max(height, clipScratch.height);
  }
  const cctx = clipScratch.getContext("2d");
  if (!cctx) return;
  cctx.setTransform(1, 0, 0, 1, 0, 0);
  cctx.globalCompositeOperation = "source-over";
  cctx.globalAlpha = 1;
  cctx.clearRect(0, 0, width, height);
  const hasCoverage = coverageSource.drawCoverage(cctx, bounds, view);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (!hasCoverage) {
    ctx.clearRect(0, 0, width, height);
  } else {
    ctx.globalCompositeOperation = "destination-in";
    ctx.globalAlpha = 1;
    ctx.drawImage(clipScratch, 0, 0, width, height, 0, 0, width, height);
  }
  ctx.restore();
}

export class SpriteSet {
  readonly container: PIXI.Container;
  readonly #sprites = new Map<string, ItemSprite>();
  #orderDirty = false;
  /** Optional clipping source for live alpha-lock or masked layers. */
  clipFor: ((entry: Entry) => CoverageSource | null) | null = null;

  constructor() {
    this.container = new PIXI.Container();
    this.container.eventMode = "none";
    this.container.interactiveChildren = false;
    // Match the tile cache's drawing order for sprites layered above cached strokes.
    this.container.sortableChildren = true;
  }

  get size(): number {
    return this.#sprites.size;
  }

  has(id: string): boolean {
    return this.#sprites.has(id);
  }

  /** Latest incremental/full raster stats for a live sprite (testing & telemetry). */
  liveStats(id: string): LiveStrokeStats | null {
    return this.#sprites.get(id)?.liveCache?.lastStats ?? null;
  }

  put(entry: Entry): void {
    const current = this.#sprites.get(entry.item.id);
    if (current) {
      if (compareEntries(entry, current.entry) !== 0) this.#orderDirty = true;
      if (entry.state !== "live") this.#releaseLiveCache(current);
      const from = liveChangeFrom(current.entry, entry);
      current.liveFrom = current.dirty
        ? from === undefined || current.liveFrom === undefined
          ? undefined
          : Math.min(from, current.liveFrom)
        : from;
      current.entry = entry;
      current.dirty = true;
      current.retiring = false;
      return;
    }
    this.#sprites.set(entry.item.id, {
      entry,
      tex: null,
      sprite: null,
      scale: 0,
      order: 0,
      dirty: true,
      retiring: false,
      liveCache: null,
      liveView: null,
    });
    this.#orderDirty = true;
    stats.itemSprites++;
  }

  /** Keep showing the sprite until {@link dropRetired} (hand-over to the tile cache). */
  retire(id: string): boolean {
    const s = this.#sprites.get(id);
    if (!s?.sprite) {
      this.remove(id);
      return false;
    }
    s.retiring = true;
    this.#releaseLiveCache(s);
    return true;
  }

  dropRetired(ready: (id: string) => boolean): void {
    for (const [id, s] of this.#sprites) if (s.retiring && ready(id)) this.remove(id);
  }

  remove(id: string): void {
    const s = this.#sprites.get(id);
    if (!s) return;
    this.#sprites.delete(id);
    this.#releaseRaster(s);
    stats.itemSprites--;
  }

  #releaseLiveCache(s: ItemSprite): void {
    s.liveCache?.destroy();
    s.liveCache = null;
    s.liveView = null;
  }

  #releaseRaster(s: ItemSprite): void {
    this.#releaseLiveCache(s);
    if (s.sprite && !s.sprite.destroyed) {
      s.sprite.parent?.removeChild(s.sprite);
      s.sprite.destroy();
    }
    s.tex?.destroy();
    s.sprite = null;
    s.tex = null;
    s.scale = 0;
  }

  clear(): void {
    for (const id of [...this.#sprites.keys()]) this.remove(id);
  }

  /** Update alpha, culling and rasters. Returns `true` when raster work was deferred. */
  frame(f: SpriteFrame): boolean {
    let deferred = false;
    if (this.#orderDirty) {
      const ordered = [...this.#sprites.values()].sort((a, b) => compareEntries(a.entry, b.entry));
      ordered.forEach((s, i) => {
        s.order = i;
        if (s.sprite) s.sprite.zIndex = i;
      });
      this.#orderDirty = false;
    }
    // Live strokes first: they are what the user is looking at.
    const list = [...this.#sprites.values()].sort(
      (a, b) => Number(b.entry.state === "live") - Number(a.entry.state === "live"),
    );
    let rastered = 0;
    for (const s of list) {
      const { item, state } = s.entry;
      const live = state === "live";
      const alpha = live ? item.opacity : item.opacity * lifeAlpha(item, f.now);
      const inView = !f.view || boundsIntersect(s.entry.bounds, f.view);
      if (s.retiring) {
        if (s.sprite) s.sprite.visible = alpha > 0 && inView;
        continue;
      }
      if (alpha <= 0 || !inView) {
        if (!inView && state === "stored" && s.tex) this.#releaseRaster(s);
        else if (s.sprite) s.sprite.visible = false;
        continue;
      }
      const rescale = s.scale > 0 && Math.abs(Math.log(f.scale / s.scale)) > Math.log1p(f.tolerance) + 1e-9;
      if (!s.tex || s.dirty || rescale) {
        // Live input is urgent; saved sprites share the frame budget with the tile cache.
        const urgent = state !== "stored" && (!s.tex || (live && s.dirty));
        if (urgent || rastered === 0 || performance.now() < f.deadline) {
          this.#raster(s, f.scale);
          rastered++;
        } else deferred = true;
      }
      if (s.sprite) {
        s.sprite.visible = true;
        s.sprite.alpha = alpha;
      }
    }
    return deferred;
  }

  #raster(s: ItemSprite, target: number): void {
    const { item, state, bounds: b } = s.entry;
    const live = state === "live";
    const paintItem =
      item.role === "mask"
        ? { ...item, color: item.style.mop === "hide" ? "#e0483e" : "#4caf6a", style: { ...item.style, halo: false } }
        : item;
    const cov = item.role !== "mask" ? (this.clipFor?.(s.entry) ?? null) : null;
    const bw = Math.max(1e-3, b[2] - b[0]);
    const bh = Math.max(1e-3, b[3] - b[1]);
    let scale = target;
    const k = Math.min(
      1,
      MAX_EDGE / (bw * scale),
      MAX_EDGE / (bh * scale),
      Math.sqrt(MAX_AREA / (bw * bh * scale * scale)),
    );
    scale *= k;

    let view: View;
    if (live && !cov && supportsIncrementalLive(paintItem)) {
      // Keep density constant while a stroke grows. Step down with headroom when a
      // limit is reached instead of rebuilding at a slightly different scale every frame.
      const sameTarget = s.scale === target && s.liveView;
      scale = sameTarget ? Math.min(target, sameTarget.scale) : target;
      let dims = liveDimensions(b, scale);
      while (!fitsLiveCanvas(dims.w, dims.h)) {
        scale *= LIVE_SCALE_STEP;
        dims = liveDimensions(b, scale);
      }
      let reused = false;
      if (s.tex && s.liveCache && s.liveView && s.liveView.scale === scale) {
        const oldView = s.liveView;
        const leftPx = b[0] * scale + oldView.ox;
        const topPx = b[1] * scale + oldView.oy;
        const rightPx = b[2] * scale + oldView.ox;
        const bottomPx = b[3] * scale + oldView.oy;
        if (leftPx >= PAD && topPx >= PAD && rightPx <= s.tex.width - PAD && bottomPx <= s.tex.height - PAD) {
          view = oldView;
          reused = true;
        } else {
          const shiftX = leftPx < PAD ? Math.ceil((PAD - leftPx) / LIVE_STEP) * LIVE_STEP : 0;
          const shiftY = topPx < PAD ? Math.ceil((PAD - topPx) / LIVE_STEP) * LIVE_STEP : 0;
          const reqW = Math.max(s.tex.width + shiftX, Math.ceil(rightPx + shiftX) + PAD);
          const reqH = Math.max(s.tex.height + shiftY, Math.ceil(bottomPx + shiftY) + PAD);
          const nextW = Math.ceil(reqW / LIVE_STEP) * LIVE_STEP;
          const nextH = Math.ceil(reqH / LIVE_STEP) * LIVE_STEP;
          if (fitsLiveCanvas(nextW, nextH)) {
            const nextTex = new CanvasTexture(nextW, nextH);
            nextTex.ctx.setTransform(1, 0, 0, 1, 0, 0);
            nextTex.ctx.drawImage(s.tex.canvas, shiftX, shiftY);
            s.tex.destroy();
            s.tex = nextTex;
            s.liveCache.resizeAndShift(nextW, nextH, shiftX, shiftY, oldView);
            view = { scale, ox: oldView.ox + shiftX, oy: oldView.oy + shiftY };
            s.liveView = view;
            reused = true;
          }
        }
      }
      if (!reused) {
        const { ox, oy, w, h } = dims;
        if (!s.tex) s.tex = new CanvasTexture(w, h);
        else s.tex.resize(w, h);
        if (!s.liveCache) s.liveCache = new LiveStrokeCache();
        else s.liveCache.reset();
        view = { scale, ox, oy };
        s.liveView = view;
      }
      s.liveCache!.update(s.tex!.ctx, paintItem, view!, s.tex!.width, s.tex!.height, s.liveFrom);
    } else {
      this.#releaseLiveCache(s);
      // Keep the raster phase used by canonical replay and full-redraw brushes.
      const ox = PAD - b[0] * scale;
      const oy = PAD - b[1] * scale;
      let w = Math.ceil(bw * scale) + 2 * PAD;
      let h = Math.ceil(bh * scale) + 2 * PAD;
      if (live) {
        w = Math.min(MAX_EDGE + 2 * PAD, Math.ceil(w / LIVE_STEP) * LIVE_STEP);
        h = Math.min(MAX_EDGE + 2 * PAD, Math.ceil(h / LIVE_STEP) * LIVE_STEP);
      }

      if (!s.tex) s.tex = new CanvasTexture(w, h);
      else if (live && s.tex.width >= w && s.tex.height >= h && s.tex.width * s.tex.height <= 4 * w * h) s.tex.clear();
      else s.tex.resize(w, h);

      view = { scale, ox, oy };
      paintItemLayer(s.tex.ctx, paintItem, view, live);
      if (cov) clipRaster(s.tex.ctx, w, h, b, view, cov);
    }
    s.tex!.upload();
    const texture = s.tex!.texture;
    if (!s.sprite) {
      s.sprite = new PIXI.Sprite(texture);
      s.sprite.eventMode = "none";
      s.sprite.zIndex = s.order;
      this.container.addChild(s.sprite);
    } else if (s.sprite.texture !== texture) s.sprite.texture = texture;
    s.sprite.blendMode = pixiBlendMode(item.role === "mask" ? "normal" : effectiveBlend(item));
    s.sprite.position.set(-view!.ox / scale, -view!.oy / scale);
    s.sprite.scale.set(1 / scale);
    s.scale = target;
    s.dirty = false;
    s.liveFrom = undefined;
    stats.itemRasters++;
  }

  destroy(): void {
    this.clear();
    if (!this.container.destroyed) this.container.destroy({ children: true });
  }
}
