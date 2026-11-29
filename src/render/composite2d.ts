import { compositeItem, createCanvas, ctx2d, effectiveBlend, paintItemLayer, toCanvasBlend } from "../brush/paint.ts";
import type { AnyCanvas, Ctx2D, View } from "../brush/paint.ts";
import { LIMITS } from "../constants.ts";
import { boundsIntersect } from "../core/geometry.ts";
import type { Bounds } from "../core/geometry.ts";
import { lifeAlpha } from "../core/lifetime.ts";
import type { LayerBlend } from "../core/layers.ts";
import type { Entry } from "../core/store.ts";
import { clamp } from "../core/util.ts";
import type { Op } from "./compose.ts";

/**
 * Canvas2D compositing executor for compiled layer-tree programs ({@link Op})
 * plus a pure-TypeScript W3C Compositing & Blending Level 1 pixel reference
 * used by unit tests to verify alpha-lock, clipping and mask math in Node.
 */

export function toCanvasLayerBlend(blend: LayerBlend): GlobalCompositeOperation {
  switch (blend) {
    case "pass":
    case "normal":
      return "source-over";
    case "add":
      return "lighter";
    default:
      return blend as GlobalCompositeOperation;
  }
}

/* -------------------------------------------- */
/*  Depth-pooled scratch stack                  */
/* -------------------------------------------- */

const MAX_SCRATCH_DEPTH = LIMITS.maxLayerDepth + 2; // up to 6 slots (512² each, lazily allocated)
const scratchPool: (AnyCanvas | null)[] = new Array(MAX_SCRATCH_DEPTH).fill(null);
let itemScratch: AnyCanvas | null = null;
let maskScratch: AnyCanvas | null = null;

function acquireScratch(slot: number, w: number, h: number): { canvas: AnyCanvas; ctx: Ctx2D } {
  const idx = Math.min(slot, scratchPool.length - 1);
  let c = scratchPool[idx];
  if (!c || c.width < w || c.height < h) {
    c = createCanvas(Math.max(w, c?.width ?? 0), Math.max(h, c?.height ?? 0));
    scratchPool[idx] = c;
  }
  const ctx = ctx2d(c);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, w, h);
  return { canvas: c, ctx };
}

function acquireItemScratch(w: number, h: number): { canvas: AnyCanvas; ctx: Ctx2D } {
  if (!itemScratch || itemScratch.width < w || itemScratch.height < h) {
    itemScratch = createCanvas(Math.max(w, itemScratch?.width ?? 0), Math.max(h, itemScratch?.height ?? 0));
  }
  const ctx = ctx2d(itemScratch);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, w, h);
  return { canvas: itemScratch, ctx };
}

function acquireMaskScratch(w: number, h: number): { canvas: AnyCanvas; ctx: Ctx2D } {
  if (!maskScratch || maskScratch.width < w || maskScratch.height < h) {
    maskScratch = createCanvas(Math.max(w, maskScratch?.width ?? 0), Math.max(h, maskScratch?.height ?? 0));
  }
  const ctx = ctx2d(maskScratch);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, w, h);
  return { canvas: maskScratch, ctx };
}

/* -------------------------------------------- */
/*  Op execution                                */
/* -------------------------------------------- */

export interface CompositeContext {
  view: View;
  tileBounds: Bounds;
  width: number;
  height: number;
  now?: number;
  getItems(lid: string): readonly Entry[];
  getMasks(lid: string): readonly Entry[];
}

function entryAlpha(entry: Entry, now?: number): number {
  return entry.state === "live" || now === undefined ? 1 : lifeAlpha(entry.item, now);
}

function itemRegion(
  entry: Entry,
  view: View,
  width: number,
  height: number,
): { x: number; y: number; w: number; h: number } | null {
  const b = entry.bounds;
  const s = view.scale;
  const x0 = Math.max(0, Math.floor(b[0] * s + view.ox));
  const y0 = Math.max(0, Math.floor(b[1] * s + view.oy));
  const x1 = Math.min(width, Math.ceil(b[2] * s + view.ox));
  const y1 = Math.min(height, Math.ceil(b[3] * s + view.oy));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Composite an alpha-locked (`style.atop`) item onto `target` (which is an isolated layer canvas).
 * - Normal blend uses exact `source-atop`.
 * - Non-normal item blends clip the painted item to `target`'s alpha via `destination-in`,
 *   then composite with the item's blend mode (exact at α = 0/1; tiny approximation on AA edges).
 */
function compositeAtopItem(
  target: Ctx2D,
  targetCanvas: AnyCanvas,
  entry: Entry,
  view: View,
  region: { x: number; y: number; w: number; h: number },
  alpha: number,
): void {
  const rw = Math.ceil(region.w);
  const rh = Math.ceil(region.h);
  if (rw <= 0 || rh <= 0) return;
  const { canvas: sc, ctx: s } = acquireItemScratch(rw, rh);
  paintItemLayer(
    s,
    entry.item,
    { scale: view.scale, ox: view.ox - region.x, oy: view.oy - region.y },
    entry.state === "live",
  );
  const blend = effectiveBlend(entry.item);
  if (blend === "normal") {
    target.save();
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.globalCompositeOperation = "source-atop";
    target.globalAlpha = clamp(entry.item.opacity * alpha, 0, 1);
    target.drawImage(sc as CanvasImageSource, 0, 0, rw, rh, region.x, region.y, rw, rh);
    target.restore();
    return;
  }
  // Clip the stroke to the layer's current alpha coverage, then blend onto target.
  s.save();
  s.setTransform(1, 0, 0, 1, 0, 0);
  s.globalCompositeOperation = "destination-in";
  s.globalAlpha = 1;
  s.drawImage(targetCanvas as CanvasImageSource, region.x, region.y, rw, rh, 0, 0, rw, rh);
  s.restore();

  target.save();
  target.setTransform(1, 0, 0, 1, 0, 0);
  target.globalCompositeOperation = toCanvasBlend(blend);
  target.globalAlpha = clamp(entry.item.opacity * alpha, 0, 1);
  target.drawImage(sc as CanvasImageSource, 0, 0, rw, rh, region.x, region.y, rw, rh);
  target.restore();
}

/** Render a layer mask (alpha-only canvas) from its base fill and mask items. */
export function renderMask(
  ctx: Ctx2D,
  fill: "reveal" | "hide",
  items: readonly Entry[],
  view: View,
  tileBounds: Bounds,
  width: number,
  height: number,
  now?: number,
): boolean {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, width, height);
  if (fill === "reveal") {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
  }
  let anyStroke = false;
  for (const entry of items) {
    const alpha = entryAlpha(entry, now);
    if (alpha <= 0) continue;
    if (!boundsIntersect(entry.bounds, tileBounds)) continue;
    const region = itemRegion(entry, view, width, height);
    if (!region) continue;
    anyStroke = true;
    const { canvas: sc, ctx: s } = acquireItemScratch(region.w, region.h);
    paintItemLayer(
      s,
      entry.item,
      { scale: view.scale, ox: view.ox - region.x, oy: view.oy - region.y },
      entry.state === "live",
    );
    ctx.globalCompositeOperation = entry.item.style.mop === "hide" ? "destination-out" : "source-over";
    ctx.globalAlpha = clamp(entry.item.opacity * alpha, 0, 1);
    ctx.drawImage(sc as CanvasImageSource, 0, 0, region.w, region.h, region.x, region.y, region.w, region.h);
  }
  ctx.restore();
  return fill === "reveal" || anyStroke;
}

/**
 * Execute a compiled Canvas2D compositing program into `target`.
 * Returns `true` if any layer in the program had items intersecting `tileBounds`.
 */
export function executeOps(
  target: Ctx2D,
  targetCanvas: AnyCanvas,
  ops: readonly Op[],
  ctx: CompositeContext,
  depth = 0,
): boolean {
  let drew = false;
  for (const op of ops) {
    if (op.t === "items") {
      const items = ctx.getItems(op.lid);
      for (const entry of items) {
        const alpha = entryAlpha(entry, ctx.now);
        if (alpha <= 0) continue;
        if (!boundsIntersect(entry.bounds, ctx.tileBounds)) continue;
        const region = itemRegion(entry, ctx.view, ctx.width, ctx.height);
        if (!region) continue;
        drew = true;
        if (op.atopAware && entry.item.style.atop) {
          compositeAtopItem(target, targetCanvas, entry, ctx.view, region, alpha);
        } else {
          compositeItem(target, entry.item, ctx.view, region, alpha, entry.state === "live");
        }
      }
      continue;
    }

    // Isolated group / layer / clip unit / mask.
    const { canvas: isoCanvas, ctx: isoCtx } = acquireScratch(depth, ctx.width, ctx.height);
    const bodyDrew = executeOps(isoCtx, isoCanvas, op.body, ctx, depth + 1);
    if (!bodyDrew) continue;

    // Clipped siblings: each renders isolated, clips to base alpha via destination-in, then blends onto base.
    if (op.clipped?.length) {
      for (const clipOp of op.clipped) {
        const clipBlend: LayerBlend = clipOp.t === "iso" ? clipOp.blend : "normal";
        const clipAlpha = clipOp.t === "iso" ? clipOp.alpha : 1;
        const clipBody = clipOp.t === "iso" ? clipOp.body : [clipOp];
        const clipMask = clipOp.t === "iso" ? clipOp.mask : undefined;

        const { canvas: cCanvas, ctx: cCtx } = acquireScratch(depth + 1, ctx.width, ctx.height);
        const cDrew = executeOps(cCtx, cCanvas, clipBody, ctx, depth + 2);
        if (!cDrew) continue;
        if (clipMask) {
          const { canvas: mCanvas, ctx: mCtx } = acquireMaskScratch(ctx.width, ctx.height);
          renderMask(
            mCtx,
            clipMask.fill,
            ctx.getMasks(clipMask.lid),
            ctx.view,
            ctx.tileBounds,
            ctx.width,
            ctx.height,
            ctx.now,
          );
          cCtx.save();
          cCtx.setTransform(1, 0, 0, 1, 0, 0);
          cCtx.globalCompositeOperation = "destination-in";
          cCtx.globalAlpha = 1;
          cCtx.drawImage(mCanvas as CanvasImageSource, 0, 0, ctx.width, ctx.height, 0, 0, ctx.width, ctx.height);
          cCtx.restore();
        }
        // Clip to base alpha (destination-in with isoCanvas).
        cCtx.save();
        cCtx.setTransform(1, 0, 0, 1, 0, 0);
        cCtx.globalCompositeOperation = "destination-in";
        cCtx.globalAlpha = 1;
        cCtx.drawImage(isoCanvas as CanvasImageSource, 0, 0, ctx.width, ctx.height, 0, 0, ctx.width, ctx.height);
        cCtx.restore();

        // Blend clipped layer onto base with its own blend mode & opacity.
        isoCtx.save();
        isoCtx.setTransform(1, 0, 0, 1, 0, 0);
        isoCtx.globalCompositeOperation = toCanvasLayerBlend(clipBlend);
        isoCtx.globalAlpha = clamp(clipAlpha, 0, 1);
        isoCtx.drawImage(cCanvas as CanvasImageSource, 0, 0, ctx.width, ctx.height, 0, 0, ctx.width, ctx.height);
        isoCtx.restore();
      }
    }

    // Apply mask if enabled.
    if (op.mask) {
      const { canvas: mCanvas, ctx: mCtx } = acquireMaskScratch(ctx.width, ctx.height);
      const maskNonEmpty = renderMask(
        mCtx,
        op.mask.fill,
        ctx.getMasks(op.mask.lid),
        ctx.view,
        ctx.tileBounds,
        ctx.width,
        ctx.height,
        ctx.now,
      );
      if (!maskNonEmpty) continue;
      isoCtx.save();
      isoCtx.setTransform(1, 0, 0, 1, 0, 0);
      isoCtx.globalCompositeOperation = "destination-in";
      isoCtx.globalAlpha = 1;
      isoCtx.drawImage(mCanvas as CanvasImageSource, 0, 0, ctx.width, ctx.height, 0, 0, ctx.width, ctx.height);
      isoCtx.restore();
    }

    if (op.alpha > 0) {
      drew = true;
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.globalCompositeOperation = toCanvasLayerBlend(op.blend);
      target.globalAlpha = clamp(op.alpha, 0, 1);
      target.drawImage(isoCanvas as CanvasImageSource, 0, 0, ctx.width, ctx.height, 0, 0, ctx.width, ctx.height);
      target.restore();
    }
  }
  return drew;
}

/* -------------------------------------------- */
/*  Pure-TS W3C Compositing Reference (tests)   */
/* -------------------------------------------- */

/** Straight-alpha RGBA tuple in [0, 1]. */
export type RGBA = readonly [r: number, g: number, b: number, a: number];
type RGB = [number, number, number];

const lum = (c: RGB): number => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
const sat = (c: RGB): number => Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]);

function clipColor(c: RGB): RGB {
  const l = lum(c);
  const n = Math.min(c[0], c[1], c[2]);
  const x = Math.max(c[0], c[1], c[2]);
  const out: RGB = [c[0], c[1], c[2]];
  if (n < 0) {
    const k = l / (l - n);
    out[0] = l + (out[0] - l) * k;
    out[1] = l + (out[1] - l) * k;
    out[2] = l + (out[2] - l) * k;
  }
  if (x > 1) {
    const k = (1 - l) / (x - l);
    out[0] = l + (out[0] - l) * k;
    out[1] = l + (out[1] - l) * k;
    out[2] = l + (out[2] - l) * k;
  }
  return out;
}

function setLum(c: RGB, l: number): RGB {
  const d = l - lum(c);
  return clipColor([c[0] + d, c[1] + d, c[2] + d]);
}

function setSat(c: RGB, s: number): RGB {
  const idx = [0, 1, 2].sort((a, b) => c[a]! - c[b]!);
  const lo = idx[0]!;
  const mid = idx[1]!;
  const hi = idx[2]!;
  const out: RGB = [0, 0, 0];
  if (c[hi]! > c[lo]!) {
    out[mid] = ((c[mid]! - c[lo]!) * s) / (c[hi]! - c[lo]!);
    out[hi] = s;
  }
  return out;
}

function softLightChan(cb: number, cs: number): number {
  if (cs <= 0.5) return cb - (1 - 2 * cs) * cb * (1 - cb);
  const d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb);
  return cb + (2 * cs - 1) * (d - cb);
}

/** W3C Compositing & Blending Level 1 blend function B(Cb, Cs). */
export function w3cBlendRGB(cb: RGB, cs: RGB, blend: LayerBlend): RGB {
  const sep = (fn: (b: number, s: number) => number): RGB => [fn(cb[0], cs[0]), fn(cb[1], cs[1]), fn(cb[2], cs[2])];
  switch (blend) {
    case "pass":
    case "normal":
      return [cs[0], cs[1], cs[2]];
    case "multiply":
      return sep((b, s) => b * s);
    case "screen":
      return sep((b, s) => b + s - b * s);
    case "add":
      return sep((b, s) => Math.min(1, b + s));
    case "overlay":
      return sep((b, s) => (b <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s)));
    case "darken":
      return sep((b, s) => Math.min(b, s));
    case "lighten":
      return sep((b, s) => Math.max(b, s));
    case "color-dodge":
      return sep((b, s) => (b === 0 ? 0 : s === 1 ? 1 : Math.min(1, b / (1 - s))));
    case "color-burn":
      return sep((b, s) => (b === 1 ? 1 : s === 0 ? 0 : 1 - Math.min(1, (1 - b) / s)));
    case "hard-light":
      return sep((b, s) => (s <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s)));
    case "soft-light":
      return sep(softLightChan);
    case "difference":
      return sep((b, s) => Math.abs(b - s));
    case "exclusion":
      return sep((b, s) => b + s - 2 * b * s);
    case "hue":
      return setLum(setSat(cs, sat(cb)), lum(cb));
    case "saturation":
      return setLum(setSat(cb, sat(cs)), lum(cb));
    case "color":
      return setLum(cs, lum(cb));
    case "luminosity":
      return setLum(cb, lum(cs));
  }
}

/** W3C source-over compositing with blend mode. */
export function w3cCompositeOver(dst: RGBA, src: RGBA, blend: LayerBlend = "normal"): RGBA {
  const [br, bg, bb, ba] = dst;
  const [sr, sg, sb, sa] = src;
  if (blend === "add") {
    // Canvas2D "lighter" is Porter-Duff plus: min(1, αs·Cs + αb·Cb), αo = min(1, αs + αb).
    const ao = Math.min(1, sa + ba);
    if (ao <= 0) return [0, 0, 0, 0];
    return [
      Math.min(1, sr * sa + br * ba) / ao,
      Math.min(1, sg * sa + bg * ba) / ao,
      Math.min(1, sb * sa + bb * ba) / ao,
      ao,
    ];
  }
  const ao = sa + ba * (1 - sa);
  if (ao <= 0) return [0, 0, 0, 0];
  const [cr, cg, cb] = w3cBlendRGB([br, bg, bb], [sr, sg, sb], blend);
  const chan = (b: number, s: number, c: number) => ((1 - sa) * ba * b + (1 - ba) * sa * s + sa * ba * c) / ao;
  return [chan(br, sr, cr), chan(bg, sg, cg), chan(bb, sb, cb), ao];
}

/** Exact W3C source-atop with arbitrary blend mode (true alpha-lock reference). */
export function w3cCompositeAtopExact(dst: RGBA, src: RGBA, blend: LayerBlend = "normal"): RGBA {
  const [br, bg, bb, ba] = dst;
  const [sr, sg, sb, sa] = src;
  if (ba <= 0) return [0, 0, 0, 0];
  const [cr, cg, cb] = w3cBlendRGB([br, bg, bb], [sr, sg, sb], blend);
  // Output alpha stays ba; color is lerp(Cb, B(Cb, Cs), sa).
  return [(1 - sa) * br + sa * cr, (1 - sa) * bg + sa * cg, (1 - sa) * bb + sa * cb, ba];
}

/**
 * Our Canvas2D approximation for non-normal alpha-lock (§4.3):
 * clip src by dst's alpha (`destination-in`: src' = [Cs, sa * ba]), then blend-over dst.
 */
export function w3cCompositeAtopApprox(dst: RGBA, src: RGBA, blend: LayerBlend): RGBA {
  if (blend === "normal") return w3cCompositeAtopExact(dst, src, "normal");
  const clippedSrc: RGBA = [src[0], src[1], src[2], src[3] * dst[3]];
  return w3cCompositeOver(dst, clippedSrc, blend);
}

/** Apply a mask alpha m ∈ [0, 1] via destination-in. */
export function w3cApplyMask(pixel: RGBA, maskAlpha: number): RGBA {
  return [pixel[0], pixel[1], pixel[2], pixel[3] * clamp(maskAlpha, 0, 1)];
}
