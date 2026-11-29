import { boundsOf, EMPTY_BOUNDS, unionBounds } from "../core/geometry.ts";
import type { Bounds } from "../core/geometry.ts";
import type { BrushId, ScribbleItem } from "../core/types.ts";
import { clamp, createRng, hashString } from "../core/util.ts";
import type { SeededRng } from "../core/util.ts";
import { BRUSHES, resolveBrushParams } from "./brushes.ts";
import type { BrushDefinition, ResolvedBrushParams } from "./brushes.ts";
import { dynamicsMaxScale, dynamicsSensors, itemDynamics } from "./dynamics.ts";
import { outline } from "./freehand.ts";
import {
  addHull,
  applyView,
  createCanvas,
  createSampleDynamics,
  ctx2d,
  emitSingleDab,
  haloBlurRadius,
  haloColor,
  lerpAngle,
  makeBristleSpec,
  MAX_DABS_PER_ITEM,
  nibFootprint,
  outlinePath,
  paintItemLayer,
  sampleAngle,
  spacingFor,
} from "./paint.ts";
import type { AnyCanvas, Ctx2D, DabContext, SampleDynamics, SpaceSample, View } from "./paint.ts";
import { grainPattern, seededNoise2D } from "./texture.ts";

/**
 * Incremental live-stroke renderer for brushes whose geometry and pixels depend
 * only locally on the stroke prefix (`dab`, `chisel`, solid `mono`, and `ink`).
 *
 * Brushes with global stroke dependencies (`pencil` average pressure,
 * `watercolor` wet-edge perimeter stroke, `soft` / `neon` multi-pass blurs,
 * dashed or arrow-headed `mono`) keep the full-stroke `paintItemLayer` path.
 *
 * For eligible live strokes:
 *  - A raw (pre-grain, pre-halo) offscreen canvas caches the finalized prefix.
 *  - Each frame processes only newly arrived / revised tail control points,
 *    commits newly stabilized segments to the prefix canvas, and repaints only
 *    the integer pixel dirty rectangle covering the old and new tails.
 *  - On pen-up (`live === false`), the caller discards this cache and paints
 *    the final canonical item with `paintItemLayer(..., false)`.
 */

/** Uncommitted tail segments reserved for local preview tip & pen-pause revisions. */
const TAIL_SEG_RESERVE = 5;
const TAIL_MONO_RESERVE = 4;
const INK_OVERLAP = 3;
const INK_MIN_CHUNK = 8;
const PI_EPS = Math.PI + 0.0001;

export type PixelRect = [x0: number, y0: number, x1: number, y1: number];

export interface LiveStrokeStats {
  mode: "incremental" | "full";
  totalPoints: number;
  processedPoints: number;
  /** Upper bound on the control points inspected to identify the changed suffix. */
  checkedPoints: number;
  dirtyPx: PixelRect;
  dirtyAreaPx: number;
}

/** Whether a live stroke item can safely use incremental prefix caching. */
export function supportsIncrementalLive(item: ScribbleItem): boolean {
  if (item.kind !== "stroke" || item.erase?.length) return false;
  const brush = BRUSHES[item.tool as BrushId];
  if (!brush) return false;
  switch (brush.renderer) {
    case "dab":
    case "chisel":
    case "ink":
      return true;
    case "mono":
      return !item.style.dash && (!item.style.head || item.style.head === "none");
    default:
      return false;
  }
}

function brushReadsTangent(item: ScribbleItem, brush: BrushDefinition, params: ResolvedBrushParams): boolean {
  if (params.angleMode === "follow" && (brush.renderer === "dab" || brush.renderer === "chisel")) return true;
  const dyn = itemDynamics(item, brush);
  return dyn ? dynamicsSensors(dyn).has("d") : false;
}

function strokeSignature(item: ScribbleItem): string {
  return `${item.id}|${item.kind}|${item.tool}|${item.color}|${item.size}|${item.role ?? ""}|${JSON.stringify(item.style)}`;
}

/** Number of identical leading control points (including parallel channels). */
export function commonControlPointPrefix(
  prev: Pick<ScribbleItem, "points" | "angles" | "tilt" | "speed">,
  next: Pick<ScribbleItem, "points" | "angles" | "tilt" | "speed">,
  confirmedFrom = 0,
): number {
  const a = prev.points;
  const b = next.points;
  const na = a.length / 3;
  const nb = b.length / 3;
  const hasAngA = !!prev.angles && prev.angles.length > 0;
  const hasAngB = !!next.angles && next.angles.length > 0;
  if (hasAngA !== hasAngB) return 0;
  if (hasAngA && (prev.angles!.length !== na || next.angles!.length !== nb)) return 0;
  const hasTiltA = prev.tilt?.length === na;
  const hasTiltB = next.tilt?.length === nb;
  if (hasTiltA !== hasTiltB) return 0;
  const hasSpeedA = prev.speed?.length === na;
  const hasSpeedB = next.speed?.length === nb;
  if (hasSpeedA !== hasSpeedB) return 0;
  const limit = Math.min(na, nb);
  for (let i = Math.min(limit, confirmedFrom); i < limit; i++) {
    const k = i * 3;
    if (a[k] !== b[k] || a[k + 1] !== b[k + 1] || a[k + 2] !== b[k + 2]) return i;
    if (hasAngA && prev.angles![i] !== next.angles![i]) return i;
    if (hasTiltA && prev.tilt![i] !== next.tilt![i]) return i;
    if (hasSpeedA && prev.speed![i] !== next.speed![i]) return i;
  }
  return limit;
}

/** Catmull–Rom's equivalent cubic Bézier; its hull bounds the curve and its polygon bounds its length. */
function splineTail(points: readonly number[], start: number, pad: number): { bounds: Bounds; length: number } {
  const n = points.length / 3;
  const b: Bounds = [...EMPTY_BOUNDS];
  if (n === 0) return { bounds: b, length: 0 };
  const x = (i: number) => points[clamp(i, 0, n - 1) * 3]!;
  const y = (i: number) => points[clamp(i, 0, n - 1) * 3 + 1]!;
  let length = 0;
  expandBounds(b, x(n - 1), y(n - 1), pad);
  for (let i = start; i < n - 1; i++) {
    const ax = x(i),
      ay = y(i),
      dx = x(i + 1),
      dy = y(i + 1);
    const bx = ax + (dx - x(i - 1)) / 6,
      by = ay + (dy - y(i - 1)) / 6;
    const cx = dx - (x(i + 2) - ax) / 6,
      cy = dy - (y(i + 2) - ay) / 6;
    expandBounds(b, ax, ay, pad);
    expandBounds(b, bx, by, pad);
    expandBounds(b, cx, cy, pad);
    length += Math.hypot(bx - ax, by - ay) + Math.hypot(cx - bx, cy - by) + Math.hypot(dx - cx, dy - cy);
  }
  return { bounds: b, length };
}

const dabLengthBounds = new WeakMap<ScribbleItem, number>();

function strokePad(item: ScribbleItem, brush: BrushDefinition, params: ResolvedBrushParams): number {
  let pad = item.size * 0.75 + 2;
  if (brush.renderer === "chisel") pad += item.size * 0.85;
  if (params.scatter > 0) pad += item.size * (params.scatter + 0.5);
  if (params.hardness < 0.6) pad += item.size * (1 - params.hardness) * 0.8;
  if (brush.pixelAligned) pad += item.size;
  const dyn = itemDynamics(item, brush);
  if (dyn) {
    const grow = Math.max(1, dynamicsMaxScale(dyn, "size"));
    pad *= grow;
    if (params.scatter > 0) pad += item.size * grow * params.scatter * Math.max(0, dynamicsMaxScale(dyn, "sct") - 1);
    if (dyn.hrd?.src.length) pad += item.size * grow * 0.8;
  }
  return pad;
}

/**
 * Conservative world-space dirty bounds between two live states of an eligible
 * stroke, or `null` when the full stroke bounds must be invalidated (used by
 * program-mode TileCache invalidation for masked / alpha-locked live strokes).
 */
export function liveStrokeDirtyBounds(
  prev: ScribbleItem,
  next: ScribbleItem,
  from?: number,
  minScale = 1,
): Bounds | null {
  if (!supportsIncrementalLive(prev) || !supportsIncrementalLive(next)) return null;
  if (
    prev.opacity !== next.opacity ||
    prev.createdAt !== next.createdAt ||
    strokeSignature(prev) !== strokeSignature(next)
  )
    return null;
  const brush = BRUSHES[next.tool as BrushId]!;
  const params = resolveBrushParams(brush, next.style.brush);
  const div = commonControlPointPrefix(prev, next, from);
  const prevN = prev.points.length / 3;
  const nextN = next.points.length / 3;
  if (div < 4 || prevN < 4 || nextN < 4) return null;

  const rawStep = brush.pixelAligned ? Math.max(0.25, next.size * 0.25) : Math.max(0.2, next.size * params.spacing);
  // A raw nonzero tangent must be provably independent of any revised controls.
  if (brushReadsTangent(next, brush, params)) {
    const step =
      brush.renderer === "dab"
        ? Math.min(rawStep * 0.75, Math.max(0.4, next.size * 0.25))
        : brush.renderer === "chisel"
          ? Math.max(next.size * 0.14, 0.6)
          : Math.max(0.6, Math.min(next.size / 5, 6));
    const sample = new IncrementalSpaceSamples(step, true);
    const prefix = Math.min(div, 20);
    sample.update({ ...next, points: next.points.slice(0, prefix * 3) }, 0);
    if (!sample.tanSettled || sample.firstTan === 0) return null;
  }

  // Catmull–Rom uses two future controls, and tangent plus dab interpolation can look
  // back up to three more resampling intervals (at least one sample per interval).
  let startCp = brush.renderer === "mono" ? Math.max(0, div - 2) : Math.max(0, div - 5);
  // perfect-freehand skips points within 3 units of totalLength; pull back enough distance.
  if (brush.renderer === "ink") {
    let dist = 0;
    const minPull = Math.max(12, next.size * 2);
    while (startCp > 0 && dist < minPull) {
      const x1 = prev.points[startCp * 3]!;
      const y1 = prev.points[startCp * 3 + 1]!;
      startCp--;
      const x0 = prev.points[startCp * 3]!;
      const y0 = prev.points[startCp * 3 + 1]!;
      dist += Math.hypot(x1 - x0, y1 - y0);
    }
  }
  if (startCp === 0) return null;

  const pad =
    strokePad(next, brush, params) +
    (next.style.halo && brush.renderer !== "dab"
      ? (3 * haloBlurRadius(next, { scale: minScale, ox: 0, oy: 0 })) / minScale
      : 0) +
    4;
  if (brush.renderer === "mono")
    return unionBounds(boundsOf(prev.points.slice(startCp * 3), pad), boundsOf(next.points.slice(startCp * 3), pad));
  const older = splineTail(prev.points, startCp, pad);
  const newer = splineTail(next.points, startCp, pad);
  if (brush.renderer === "dab") {
    // Both sides matter: leaving the cap also moves all previously drawn dabs.
    // Catmull–Rom can run farther than the control polygon, so raw polyline length
    // would not be a safe test. Cache the cubic length upper bound and update its suffix.
    const oldLength = dabLengthBounds.get(prev) ?? splineTail(prev.points, 0, 0).length;
    const newLength = Math.max(0, oldLength - older.length) + newer.length;
    dabLengthBounds.set(prev, oldLength);
    dabLengthBounds.set(next, newLength);
    const spc = brush.pixelAligned ? undefined : itemDynamics(next, brush)?.spc;
    const minSpacing = spc?.src.length ? Math.min(spc.lo, spc.hi, 1) : 1;
    if (Math.max(oldLength, newLength) >= rawStep * minSpacing * MAX_DABS_PER_ITEM * 0.999) return null;
  }
  return unionBounds(older.bounds, newer.bounds);
}

/* -------------------------------------------- */
/*  Bounds & scratch helpers                    */
/* -------------------------------------------- */

function expandBounds(acc: Bounds, x: number, y: number, pad = 0): void {
  if (x - pad < acc[0]) acc[0] = x - pad;
  if (y - pad < acc[1]) acc[1] = y - pad;
  if (x + pad > acc[2]) acc[2] = x + pad;
  if (y + pad > acc[3]) acc[3] = y + pad;
}

function mergeBounds(a: Bounds | null, b: Bounds | null): Bounds | null {
  if (!a || a[0] > a[2]) return b && b[0] <= b[2] ? b : null;
  if (!b || b[0] > b[2]) return a;
  return unionBounds(a, b);
}

function boundsToPixelRect(b: Bounds | null, view: View, width: number, height: number, margin = 2): PixelRect {
  if (!b || b[0] > b[2] || b[1] > b[3]) return [0, 0, 0, 0];
  const x0 = Math.max(0, Math.floor(b[0] * view.scale + view.ox) - margin);
  const y0 = Math.max(0, Math.floor(b[1] * view.scale + view.oy) - margin);
  const x1 = Math.min(width, Math.ceil(b[2] * view.scale + view.ox) + margin);
  const y1 = Math.min(height, Math.ceil(b[3] * view.scale + view.oy) + margin);
  if (x1 <= x0 || y1 <= y0) return [0, 0, 0, 0];
  return [x0, y0, x1, y1];
}

let haloScratch: AnyCanvas | null = null;

/** Match CanvasTexture's DOM canvas surface so prefix and target share the exact same 2D rasterizer. */
function createLiveCanvas(w: number, h: number): AnyCanvas {
  const cw = Math.max(1, Math.ceil(w));
  const ch = Math.max(1, Math.ceil(h));
  if (typeof document !== "undefined") {
    const c = document.createElement("canvas");
    c.width = cw;
    c.height = ch;
    return c;
  }
  return createCanvas(cw, ch);
}

function acquireHaloScratch(w: number, h: number): { canvas: AnyCanvas; ctx: Ctx2D } {
  if (!haloScratch || haloScratch.width < w || haloScratch.height < h) {
    haloScratch = createLiveCanvas(Math.max(w, haloScratch?.width ?? 0), Math.max(h, haloScratch?.height ?? 0));
  }
  const ctx = ctx2d(haloScratch);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, w, h);
  return { canvas: haloScratch, ctx };
}

/* -------------------------------------------- */
/*  Incremental SpaceSample builder             */
/* -------------------------------------------- */

class IncrementalSpaceSamples {
  readonly #step: number;
  readonly #readsTan: boolean;
  committedSeg = 0;
  #sampleBase = 0;
  #committedBuf: SpaceSample[] = [];
  #committedEnd = 0;
  #tailBuf: SpaceSample[] = [];
  firstTan = 0;
  tanSettled = false;

  constructor(stepUnits: number, readsTan: boolean) {
    this.#step = Math.max(0.15, stepUnits);
    this.#readsTan = readsTan;
  }

  get totalLength(): number {
    return this.#committedEnd + this.#tailBuf.length;
  }

  get stableTanEnd(): number {
    return this.tanSettled ? Math.max(0, this.#committedEnd - 2) : 0;
  }

  at(idx: number): SpaceSample {
    if (idx < this.#committedEnd) return this.#committedBuf[idx - this.#sampleBase]!;
    return this.#tailBuf[idx - this.#committedEnd]!;
  }

  trimBefore(minNeededIdx: number): void {
    const keepFrom = Math.max(this.#sampleBase, minNeededIdx - 4);
    if (keepFrom > this.#sampleBase + 64) {
      const drop = keepFrom - this.#sampleBase;
      this.#committedBuf.splice(0, drop);
      this.#sampleBase = keepFrom;
    }
  }

  reset(): void {
    this.committedSeg = 0;
    this.#sampleBase = 0;
    this.#committedBuf = [];
    this.#committedEnd = 0;
    this.#tailBuf = [];
    this.firstTan = 0;
    this.tanSettled = false;
  }

  /**
   * Advance samples for `item` given `div` unchanged leading control points.
   * Returns `{ reset, processedPoints }` where `reset` is true if the prefix had to rebuild.
   */
  update(item: ScribbleItem, div: number): { reset: boolean; processedPoints: number } {
    let didReset = false;
    if (this.committedSeg > 0 && div < this.committedSeg + 2) {
      this.reset();
      didReset = true;
    }
    const flat = item.points;
    const n = flat.length / 3;
    if (n === 0) {
      this.reset();
      return { reset: true, processedPoints: 0 };
    }
    const angles = item.angles;
    const hasAng = !!angles && angles.length > 0;
    const px = (i: number) => flat[clamp(i, 0, n - 1) * 3]!;
    const py = (i: number) => flat[clamp(i, 0, n - 1) * 3 + 1]!;
    const pa = (i: number) => (hasAng ? angles[clamp(i, 0, angles.length - 1)]! : Number.NaN);
    const tilt = item.tilt?.length === n ? item.tilt : null;
    const speed = item.speed?.length === n ? item.speed : null;
    const pt = (i: number) => (tilt ? tilt[clamp(i, 0, n - 1)]! : 0);
    const pv = (i: number) => (speed ? speed[clamp(i, 0, n - 1)]! : 0);

    const startSeg = this.committedSeg;
    const processedPoints = Math.max(1, n - startSeg);
    const tail: SpaceSample[] = [];
    let run = 0;
    let lastX = flat[0]!;
    let lastY = flat[1]!;

    if (this.#committedEnd > 0) {
      const prev = this.#committedBuf[this.#committedBuf.length - 1]!;
      run = prev.run;
      lastX = prev.x;
      lastY = prev.y;
    }

    const segOffsets: number[] = [];
    if (n === 1) {
      tail.push({ x: lastX, y: lastY, p: flat[2]!, t: pt(0), v: pv(0), ang: pa(0), tan: 0, run: 0 });
    } else {
      for (let i = startSeg; i < n - 1; i++) {
        segOffsets.push(tail.length);
        const x0 = px(i - 1);
        const y0 = py(i - 1);
        const x1 = px(i);
        const y1 = py(i);
        const x2 = px(i + 1);
        const y2 = py(i + 1);
        const x3 = px(i + 2);
        const y3 = py(i + 2);
        const p1 = flat[i * 3 + 2]!;
        const p2 = flat[(i + 1) * 3 + 2]!;
        const a1 = pa(i);
        const a2 = pa(i + 1);
        const t1 = pt(i);
        const t2c = pt(i + 1);
        const v1 = pv(i);
        const v2 = pv(i + 1);
        const segLen = Math.hypot(x2 - x1, y2 - y1);
        const count = Math.max(1, Math.min(64, Math.ceil(segLen / this.#step)));
        for (let k = 0; k < count; k++) {
          const t = k / count;
          const t2 = t * t;
          const t3 = t2 * t;
          const x =
            0.5 * (2 * x1 + (-x0 + x2) * t + (2 * x0 - 5 * x1 + 4 * x2 - x3) * t2 + (-x0 + 3 * x1 - 3 * x2 + x3) * t3);
          const y =
            0.5 * (2 * y1 + (-y0 + y2) * t + (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 + (-y0 + 3 * y1 - 3 * y2 + y3) * t3);
          if (this.#committedEnd + tail.length > 0) run += Math.hypot(x - lastX, y - lastY);
          lastX = x;
          lastY = y;
          tail.push({
            x,
            y,
            p: p1 + (p2 - p1) * t,
            t: t1 + (t2c - t1) * t,
            v: v1 + (v2 - v1) * t,
            ang: hasAng ? lerpAngle(a1, a2, t) : Number.NaN,
            tan: 0,
            run,
          });
        }
      }
      segOffsets.push(tail.length);
      const ex = flat[(n - 1) * 3]!;
      const ey = flat[(n - 1) * 3 + 1]!;
      run += Math.hypot(ex - lastX, ey - lastY);
      tail.push({ x: ex, y: ey, p: flat[(n - 1) * 3 + 2]!, t: pt(n - 1), v: pv(n - 1), ang: pa(n - 1), tan: 0, run });
    }
    this.#tailBuf = tail;

    const totalLen = this.#committedEnd + tail.length;
    const tanStart = Math.max(0, this.#committedEnd - 2);
    let lastTan = tanStart > 0 ? this.at(tanStart - 1).tan : 0;
    for (let j = tanStart; j < totalLen; j++) {
      const prev = this.at(Math.max(0, j - 2));
      const next = this.at(Math.min(totalLen - 1, j + 2));
      const dx = next.x - prev.x;
      const dy = next.y - prev.y;
      if (dx * dx + dy * dy > 1e-6) lastTan = Math.atan2(dy, dx);
      this.at(j).tan = lastTan;
      if (this.#readsTan && this.#committedEnd > 0 && this.firstTan === 0 && lastTan !== 0) {
        // A horizontal prefix was safe to show while all tangents were zero.
        // The first turn now changes that prefix through the painter's back-fill rule.
        this.reset();
        return { ...this.update(item, 0), reset: true };
      }
    }

    const candidateSeg = Math.max(this.committedSeg, n - 1 - TAIL_SEG_RESERVE);
    if (this.#committedEnd === 0) {
      const firstNonZero = tail.findIndex((s) => s.tan !== 0);
      if (tail.length > 1 && tail[0]!.tan === 0) {
        const firstValid = tail[firstNonZero]?.tan ?? 0;
        for (let k = 0; k < tail.length && tail[k]!.tan === 0; k++) tail[k]!.tan = firstValid;
      }
      this.firstTan = tail[0]?.tan ?? 0;
      // Do not freeze a back-filled heading derived from a provisional tip.
      const stableSamples = segOffsets[candidateSeg - startSeg] ?? 0;
      this.tanSettled = !this.#readsTan || firstNonZero < 0 || firstNonZero + 2 < stableSamples;
    }

    // Advance newly stabilized Catmull-Rom segments into committedBuf.
    const targetSeg = this.tanSettled ? candidateSeg : 0;
    if (targetSeg > this.committedSeg && segOffsets.length > targetSeg - startSeg) {
      const moveCount = segOffsets[targetSeg - startSeg]!;
      for (let k = 0; k < moveCount; k++) this.#committedBuf.push(tail[k]!);
      this.#tailBuf = tail.slice(moveCount);
      this.#committedEnd += moveCount;
      this.committedSeg = targetSeg;
    }
    return { reset: didReset, processedPoints };
  }
}

/* -------------------------------------------- */
/*  Incremental perfect-freehand ink outline    */
/* -------------------------------------------- */

interface PFStrokePoint {
  point: [number, number];
  pressure: number;
  vector: [number, number];
  distance: number;
  runningLength: number;
}

const pfAdd = (a: [number, number], b: [number, number]): [number, number] => [a[0] + b[0], a[1] + b[1]];
const pfSub = (a: [number, number], b: [number, number]): [number, number] => [a[0] - b[0], a[1] - b[1]];
const pfMul = (a: [number, number], n: number): [number, number] => [a[0] * n, a[1] * n];
const pfPer = (a: [number, number]): [number, number] => [a[1], -a[0]];
const pfDot = (a: [number, number], b: [number, number]): number => a[0] * b[0] + a[1] * b[1];
const pfDist2 = (a: [number, number], b: [number, number]): number => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
const pfLrp = (a: [number, number], b: [number, number], t: number): [number, number] => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
];
const pfRotAround = (a: [number, number], c: [number, number], r: number): [number, number] => {
  const s = Math.sin(r);
  const co = Math.cos(r);
  const px = a[0] - c[0];
  const py = a[1] - c[1];
  return [px * co - py * s + c[0], px * s + py * co + c[1]];
};

function pfRoundStartCap(center: [number, number], right0: [number, number]): [number, number][] {
  const out: [number, number][] = [];
  const step = 1 / 13;
  for (let t = step; t <= 1; t += step) out.push(pfRotAround(right0, center, PI_EPS * t));
  return out;
}

function pfFlatStartCap(
  center: [number, number],
  left0: [number, number],
  right0: [number, number],
): [number, number][] {
  const dir = pfSub(left0, right0);
  const a = pfMul(dir, 0.5);
  const b = pfMul(dir, 0.51);
  return [pfSub(center, a), pfSub(center, b), pfAdd(center, b), pfAdd(center, a)];
}

function pfRoundEndCap(center: [number, number], dir: [number, number], radius: number): [number, number][] {
  const out: [number, number][] = [];
  const start = pfAdd(center, pfMul(dir, radius));
  const step = 1 / 29;
  for (let t = step; t < 1; t += step) out.push(pfRotAround(start, center, PI_EPS * 3 * t));
  return out;
}

function pfFlatEndCap(center: [number, number], dir: [number, number], radius: number): [number, number][] {
  const a = pfMul(dir, radius);
  const b = pfMul(dir, radius * 0.99);
  return [pfAdd(center, a), pfAdd(center, b), pfSub(center, b), pfSub(center, a)];
}

interface OutlineRunnerState {
  prevVector: [number, number];
  prevLeft: [number, number];
  prevRight: [number, number];
  isPrevSharp: boolean;
  firstRadius: number | undefined;
}

interface InkChunkUpdate {
  reset: boolean;
  processedPoints: number;
  committedPoly: number[][] | null;
  committedBounds: Bounds | null;
  tailPoly: number[][];
  tailBounds: Bounds | null;
  hasPrefix: boolean;
}

/**
 * Incremental `perfect-freehand` outline generator for live strokes (`streamline: 0`,
 * `simulatePressure: false`, `taperEnd: 0`, `last: false`). Produces vertex
 * sequences identical to `perfect-freehand`'s `getStroke`.
 */
class IncrementalInkEngine {
  readonly #size: number;
  readonly #thinning: number;
  readonly #smoothing: number;
  readonly #easing: (p: number) => number;
  readonly #taperStart: number;
  readonly #cap: boolean;
  readonly #step: number;
  readonly #useDyn: boolean;
  readonly #spaceSamples: IncrementalSpaceSamples | null;
  readonly #dyn: SampleDynamics | null;
  readonly #nibRad: number;

  // Stage 1: Resampled triples (non-dynamics path)
  #committedSeg = 0;
  #resampledBase = 0;
  #resampledBuf: number[] = [];
  #resampledEnd = 0; // in triple count

  // Stage 2: StrokePoints (getStrokePoints)
  #spConsumedResampled = 0;
  #spBase = 0;
  #spBuf: PFStrokePoint[] = [];
  #spEnd = 0;
  #spRunningLen = 0;
  #spHasMin = false;

  // Stage 3: Outline vertices (getStrokeOutlinePoints)
  #hasCommittedChunk = false;
  #committedStep = 0;
  #committedMaxRun = 0;
  #state: OutlineRunnerState | null = null;
  #overlapLeft: [number, number][] = [];
  #overlapRight: [number, number][] = [];

  constructor(item: ScribbleItem, brush: BrushDefinition, view: View) {
    this.#size = item.size;
    const dynSpec = itemDynamics(item, brush);
    this.#useDyn = !!dynSpec;
    this.#smoothing = brush.smoothing;
    this.#taperStart = brush.taperStart * item.size;
    this.#cap = brush.cap;
    const params = resolveBrushParams(brush, item.style.brush);
    this.#nibRad = (params.angle * Math.PI) / 180;
    if (dynSpec) {
      this.#thinning = 1;
      this.#easing = (p) => p;
      this.#step = Math.max(0.6, Math.min(item.size / 5, 6));
      this.#spaceSamples = new IncrementalSpaceSamples(this.#step, brushReadsTangent(item, brush, params));
      this.#dyn = createSampleDynamics(item, brush, () => this.#spaceSamples!.firstTan);
    } else {
      this.#thinning = brush.thinning;
      const curve = brush.pressureCurve;
      this.#easing = curve === 1 ? (p) => p : (p) => Math.pow(Math.max(0, p), curve);
      this.#step = Math.max(0.05, spacingFor(item.size, view));
      this.#spaceSamples = null;
      this.#dyn = null;
    }
  }

  reset(): void {
    this.#committedSeg = 0;
    this.#resampledBase = 0;
    this.#resampledBuf = [];
    this.#resampledEnd = 0;
    this.#spConsumedResampled = 0;
    this.#spBase = 0;
    this.#spBuf = [];
    this.#spEnd = 0;
    this.#spRunningLen = 0;
    this.#spHasMin = false;
    this.#hasCommittedChunk = false;
    this.#committedStep = 0;
    this.#committedMaxRun = 0;
    this.#state = null;
    this.#overlapLeft = [];
    this.#overlapRight = [];
    this.#spaceSamples?.reset();
  }

  #radiusFor(pressure: number, runningLength: number): number {
    const base = this.#thinning ? this.#size * this.#easing(0.5 - this.#thinning * (0.5 - pressure)) : this.#size / 2;
    const ts =
      runningLength < this.#taperStart
        ? (runningLength / this.#taperStart) * (2 - runningLength / this.#taperStart)
        : 1;
    return Math.max(0.01, base * ts);
  }

  update(item: ScribbleItem, div: number): InkChunkUpdate {
    let didReset = false;
    let processedPoints = 0;
    let stableResampledCount = 0;
    let tailTriples: number[] = [];
    let dynTailStart = 0;

    if (this.#useDyn && this.#spaceSamples && this.#dyn) {
      let res = this.#spaceSamples.update(item, div);
      if (res.reset) {
        this.reset();
        res = this.#spaceSamples.update(item, 0);
        didReset = true;
      }
      processedPoints = res.processedPoints;
      const total = this.#spaceSamples.totalLength;
      stableResampledCount = this.#spaceSamples.stableTanEnd;
      // Only materialize triples from spConsumedResampled onward.
      dynTailStart = this.#spConsumedResampled;
      for (let i = dynTailStart; i < total; i++) {
        const s = this.#spaceSamples.at(i);
        tailTriples.push(s.x, s.y, this.#dyn(s, i, this.#nibRad).size / 2);
      }
    } else {
      if (this.#committedSeg > 0 && div < this.#committedSeg + 2) {
        this.reset();
        didReset = true;
      }
      const flat = item.points;
      const n = flat.length / 3;
      const startSeg = this.#committedSeg;
      processedPoints = Math.max(1, n - startSeg);
      const px = (i: number) => flat[Math.min(n - 1, Math.max(0, i)) * 3]!;
      const py = (i: number) => flat[Math.min(n - 1, Math.max(0, i)) * 3 + 1]!;
      const segOffsets: number[] = [];
      const newly: number[] = [];
      if (n <= 1) {
        for (let i = 0; i < flat.length; i++) newly.push(flat[i]!);
      } else {
        for (let i = startSeg; i < n - 1; i++) {
          segOffsets.push(newly.length / 3);
          const x0 = px(i - 1);
          const y0 = py(i - 1);
          const x1 = px(i);
          const y1 = py(i);
          const x2 = px(i + 1);
          const y2 = py(i + 1);
          const x3 = px(i + 2);
          const y3 = py(i + 2);
          const z1 = flat[i * 3 + 2]!;
          const z2 = flat[(i + 1) * 3 + 2]!;
          const count = Math.max(1, Math.min(64, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / this.#step)));
          for (let k = 0; k < count; k++) {
            const t = k / count;
            const t2 = t * t;
            const t3 = t2 * t;
            newly.push(
              0.5 *
                (2 * x1 + (-x0 + x2) * t + (2 * x0 - 5 * x1 + 4 * x2 - x3) * t2 + (-x0 + 3 * x1 - 3 * x2 + x3) * t3),
              0.5 *
                (2 * y1 + (-y0 + y2) * t + (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 + (-y0 + 3 * y1 - 3 * y2 + y3) * t3),
              z1 + (z2 - z1) * t,
            );
          }
        }
        segOffsets.push(newly.length / 3);
        newly.push(flat[(n - 1) * 3]!, flat[(n - 1) * 3 + 1]!, flat[(n - 1) * 3 + 2]!);
      }
      const targetSeg = Math.max(this.#committedSeg, n - 1 - TAIL_SEG_RESERVE);
      if (targetSeg > this.#committedSeg && segOffsets.length > targetSeg - startSeg) {
        const moveCount = segOffsets[targetSeg - startSeg]!;
        const moveFloats = moveCount * 3;
        for (let k = 0; k < moveFloats; k++) this.#resampledBuf.push(newly[k]!);
        this.#resampledEnd += moveCount;
        this.#committedSeg = targetSeg;
        tailTriples = newly.slice(moveFloats);
      } else {
        tailTriples = newly;
      }
      stableResampledCount = this.#resampledEnd;
    }

    // Total resampled count.
    const totalResampled = this.#useDyn ? this.#spaceSamples!.totalLength : this.#resampledEnd + tailTriples.length / 3;

    // For tiny strokes (<= 2 resampled points), defer directly to perfect-freehand's exact special cases.
    if (totalResampled <= 2) {
      const fullPts = this.#useDyn ? tailTriples : this.#resampledBuf.concat(tailTriples);
      const poly = outline(fullPts, {
        size: this.#size,
        thinning: this.#thinning,
        smoothing: this.#smoothing,
        streamline: 0,
        easing: this.#easing,
        taperStart: this.#taperStart,
        taperEnd: 0,
        cap: this.#cap,
        last: false,
      });
      const tb = polyBounds(poly);
      return {
        reset: didReset,
        processedPoints,
        committedPoly: null,
        committedBounds: null,
        tailPoly: poly,
        tailBounds: tb,
        hasPrefix: false,
      };
    }

    // Helper to read triple at index `idx >= dynTailStart`.
    const readTriple = (idx: number): [number, number, number] => {
      if (this.#useDyn) {
        const k = (idx - dynTailStart) * 3;
        return [tailTriples[k]!, tailTriples[k + 1]!, tailTriples[k + 2]!];
      }
      if (idx < this.#resampledEnd) {
        const k = (idx - this.#resampledBase) * 3;
        return [this.#resampledBuf[k]!, this.#resampledBuf[k + 1]!, this.#resampledBuf[k + 2]!];
      }
      const k = (idx - this.#resampledEnd) * 3;
      return [tailTriples[k]!, tailTriples[k + 1]!, tailTriples[k + 2]!];
    };

    // Stage 2: Advance committed StrokePoints up to stableResampledCount (only once hasReachedMin is true).
    const stepStrokePoint = (
      idx: number,
      isLastInput: boolean,
      prev: PFStrokePoint,
      runningLen: number,
      hasMin: boolean,
    ): { pt: PFStrokePoint | null; runningLen: number; hasMin: boolean } => {
      const [lx, ly, lp] = readTriple(idx);
      const tx = prev.point[0] + (lx - prev.point[0]) * 1;
      const ty = prev.point[1] + (ly - prev.point[1]) * 1;
      if (prev.point[0] === tx && prev.point[1] === ty) return { pt: null, runningLen, hasMin };
      const dist = Math.hypot(ty - prev.point[1], tx - prev.point[0]);
      const nextRun = runningLen + dist;
      let nextHasMin = hasMin;
      if (!isLastInput && !nextHasMin) {
        if (nextRun < this.#size) return { pt: null, runningLen: nextRun, hasMin: false };
        nextHasMin = true;
      }
      const dx = prev.point[0] - tx;
      const dy = prev.point[1] - ty;
      const d = Math.hypot(dx, dy);
      const pt: PFStrokePoint = {
        point: [tx, ty],
        pressure: lp >= 0 ? lp : 0.5,
        vector: [dx / d, dy / d],
        distance: dist,
        runningLength: nextRun,
      };
      return { pt, runningLen: nextRun, hasMin: nextHasMin };
    };

    // Advance stable StrokePoints into spBuf.
    if (stableResampledCount > this.#spConsumedResampled && stableResampledCount >= 3) {
      if (this.#spEnd === 0) {
        const [x0, y0, p0] = readTriple(0);
        this.#spBuf.push({
          point: [x0, y0],
          pressure: p0 >= 0 ? p0 : 0.25,
          vector: [1, 1],
          distance: 0,
          runningLength: 0,
        });
        this.#spEnd = 1;
        this.#spConsumedResampled = 1;
      }
      let prev = this.#spBuf[this.#spBuf.length - 1]!;
      for (let i = this.#spConsumedResampled; i < stableResampledCount; i++) {
        const r = stepStrokePoint(i, false, prev, this.#spRunningLen, this.#spHasMin);
        this.#spRunningLen = r.runningLen;
        this.#spHasMin = r.hasMin;
        if (r.pt) {
          this.#spBuf.push(r.pt);
          this.#spEnd++;
          if (this.#spEnd === 2) this.#spBuf[0]!.vector = r.pt.vector;
          prev = r.pt;
        }
      }
      this.#spConsumedResampled = stableResampledCount;
      // Trim old resampled triples no longer needed.
      if (!this.#useDyn && this.#spConsumedResampled > this.#resampledBase + 64) {
        const drop = this.#spConsumedResampled - this.#resampledBase;
        this.#resampledBuf.splice(0, drop * 3);
        this.#resampledBase = this.#spConsumedResampled;
      }
      if (this.#useDyn) this.#spaceSamples!.trimBefore(this.#spConsumedResampled);
    }

    // Build provisional tail StrokePoints from spConsumedResampled .. totalResampled - 1.
    const tailSp: PFStrokePoint[] = [];
    let tRun = this.#spRunningLen;
    let tHasMin = this.#spHasMin;
    let tPrev: PFStrokePoint;
    let firstIdx = this.#spConsumedResampled;
    if (this.#spEnd === 0) {
      const [x0, y0, p0] = readTriple(0);
      tPrev = {
        point: [x0, y0],
        pressure: p0 >= 0 ? p0 : 0.25,
        vector: [1, 1],
        distance: 0,
        runningLength: 0,
      };
      tailSp.push(tPrev);
      firstIdx = 1;
    } else {
      tPrev = this.#spBuf[this.#spBuf.length - 1]!;
    }
    for (let i = firstIdx; i < totalResampled; i++) {
      const r = stepStrokePoint(i, i === totalResampled - 1, tPrev, tRun, tHasMin);
      tRun = r.runningLen;
      tHasMin = r.hasMin;
      if (r.pt) {
        tailSp.push(r.pt);
        tPrev = r.pt;
      }
    }
    if (this.#spEnd === 0 && tailSp.length > 0) {
      tailSp[0]!.vector = tailSp[1]?.vector ?? [0, 0];
    } else if (this.#spEnd === 1 && tailSp.length > 0) {
      this.#spBuf[0]!.vector = tailSp[0]!.vector;
    }

    const totalSp = this.#spEnd + tailSp.length;
    const spAt = (idx: number): PFStrokePoint =>
      idx < this.#spEnd ? this.#spBuf[idx - this.#spBase]! : tailSp[idx - this.#spEnd]!;

    const totalLength = totalSp > 0 ? spAt(totalSp - 1).runningLength : 0;

    // If a tail rewind shrank totalLength within 3 units of committedMaxRun, rebuild from scratch.
    if (this.#hasCommittedChunk && totalLength - this.#committedMaxRun < 3) {
      this.reset();
      return { ...this.update(item, 0), reset: true };
    }

    // Single StrokePoint edge case: exact perfect-freehand dot.
    if (totalSp <= 1) {
      const fullPts = this.#useDyn ? tailTriples : this.#resampledBuf.concat(tailTriples);
      const poly = outline(fullPts, {
        size: this.#size,
        thinning: this.#thinning,
        smoothing: this.#smoothing,
        streamline: 0,
        easing: this.#easing,
        taperStart: this.#taperStart,
        taperEnd: 0,
        cap: this.#cap,
        last: false,
      });
      return {
        reset: didReset,
        processedPoints,
        committedPoly: null,
        committedBounds: null,
        tailPoly: poly,
        tailBounds: polyBounds(poly),
        hasPrefix: false,
      };
    }

    const minDist2 = (this.#size * this.#smoothing) ** 2;
    const commitMargin = Math.max(12, this.#size * 2);
    const stableSpLimit = this.#spHasMin && this.#spEnd >= 2 ? this.#spEnd - 1 : 0;

    // Stage 3a: Advance committed outline chunk through stable StrokePoints.
    const runStep = (
      i: number,
      st: OutlineRunnerState,
      leftOut: [number, number][],
      rightOut: [number, number][],
    ): { radius: number; nextDpr: number; sharp: boolean } => {
      const cur = spAt(i);
      const isLast = i === totalSp - 1;
      if (!isLast && totalLength - cur.runningLength < 3) {
        return { radius: 0, nextDpr: 1, sharp: false };
      }
      const radius = this.#radiusFor(cur.pressure, cur.runningLength);
      if (st.firstRadius === undefined) st.firstRadius = radius;
      const nextVec = (isLast ? cur : spAt(i + 1)).vector;
      const nextDpr = isLast ? 1 : pfDot(cur.vector, nextVec);
      const prevDpr = pfDot(cur.vector, st.prevVector);
      const isSharp = prevDpr < 0 && !st.isPrevSharp;
      const isNextSharp = nextDpr < 0;
      if (isSharp || isNextSharp) {
        const offset = pfMul(pfPer(st.prevVector), radius);
        let tl = st.prevLeft;
        let tr = st.prevRight;
        for (let step = 0; step <= 1; step += 1 / 13) {
          tl = pfRotAround(pfSub(cur.point, offset), cur.point, PI_EPS * step);
          leftOut.push(tl);
          tr = pfRotAround(pfAdd(cur.point, offset), cur.point, PI_EPS * -step);
          rightOut.push(tr);
        }
        st.prevLeft = tl;
        st.prevRight = tr;
        if (isNextSharp) st.isPrevSharp = true;
        return { radius, nextDpr, sharp: true };
      }
      st.isPrevSharp = false;
      if (isLast) {
        const offset = pfMul(pfPer(cur.vector), radius);
        leftOut.push(pfSub(cur.point, offset));
        rightOut.push(pfAdd(cur.point, offset));
        return { radius, nextDpr: 1, sharp: false };
      }
      const offset = pfMul(pfPer(pfLrp(nextVec, cur.vector, nextDpr)), radius);
      const tl = pfSub(cur.point, offset);
      if (i <= 1 || pfDist2(st.prevLeft, tl) > minDist2) {
        leftOut.push(tl);
        st.prevLeft = tl;
      }
      const tr = pfAdd(cur.point, offset);
      if (i <= 1 || pfDist2(st.prevRight, tr) > minDist2) {
        rightOut.push(tr);
        st.prevRight = tr;
      }
      st.prevVector = cur.vector;
      return { radius, nextDpr, sharp: false };
    };

    const cloneState = (s: OutlineRunnerState): OutlineRunnerState => ({
      prevVector: s.prevVector,
      prevLeft: s.prevLeft,
      prevRight: s.prevRight,
      isPrevSharp: s.isPrevSharp,
      firstRadius: s.firstRadius,
    });

    const baseState: OutlineRunnerState = this.#state
      ? cloneState(this.#state)
      : {
          prevVector: spAt(0).vector,
          prevLeft: spAt(0).point,
          prevRight: spAt(0).point,
          isPrevSharp: false,
          firstRadius: undefined,
        };

    const scanState = cloneState(baseState);
    const candLeft: [number, number][] = [];
    const candRight: [number, number][] = [];
    let cut: {
      nextStep: number;
      maxRun: number;
      leftLen: number;
      rightLen: number;
      state: OutlineRunnerState;
    } | null = null;

    for (let i = this.#committedStep; i < stableSpLimit; i++) {
      const cur = spAt(i);
      if (totalLength - cur.runningLength < commitMargin) break;
      const { nextDpr, sharp } = runStep(i, scanState, candLeft, candRight);
      const totalL = this.#overlapLeft.length + candLeft.length;
      const totalR = this.#overlapRight.length + candRight.length;
      if (
        !sharp &&
        !scanState.isPrevSharp &&
        nextDpr > 0.5 &&
        i >= 2 &&
        candLeft.length >= INK_MIN_CHUNK &&
        candRight.length >= INK_MIN_CHUNK &&
        totalL >= INK_OVERLAP + 2 &&
        totalR >= INK_OVERLAP + 2
      ) {
        const lEnd = candLeft[candLeft.length - 1]!;
        const rEnd = candRight[candRight.length - 1]!;
        if (Math.hypot(lEnd[0] - rEnd[0], lEnd[1] - rEnd[1]) <= this.#size * 2.5 + 4) {
          cut = {
            nextStep: i + 1,
            maxRun: cur.runningLength,
            leftLen: candLeft.length,
            rightLen: candRight.length,
            state: cloneState(scanState),
          };
        }
      }
    }

    let committedPoly: number[][] | null = null;
    let committedBounds: Bounds | null = null;
    if (cut) {
      const sliceL = candLeft.slice(0, cut.leftLen);
      const sliceR = candRight.slice(0, cut.rightLen);
      const fullChunkL = this.#hasCommittedChunk ? [...this.#overlapLeft, ...sliceL] : sliceL;
      const fullChunkR = this.#hasCommittedChunk ? [...this.#overlapRight, ...sliceR] : sliceR;
      const startCap: [number, number][] =
        !this.#hasCommittedChunk && !this.#taperStart
          ? this.#cap
            ? pfRoundStartCap(spAt(0).point, fullChunkR[0]!)
            : pfFlatStartCap(spAt(0).point, fullChunkL[0]!, fullChunkR[0]!)
          : [];
      committedPoly = [...fullChunkL, ...fullChunkR.slice().reverse(), ...startCap];
      committedBounds = polyBounds(committedPoly);
      this.#overlapLeft = fullChunkL.slice(-INK_OVERLAP);
      this.#overlapRight = fullChunkR.slice(-INK_OVERLAP);
      this.#committedStep = cut.nextStep;
      this.#committedMaxRun = cut.maxRun;
      this.#state = cut.state;
      this.#hasCommittedChunk = true;
      // Trim old StrokePoints before committedStep.
      if (this.#committedStep > this.#spBase + 64) {
        const drop = this.#committedStep - this.#spBase;
        this.#spBuf.splice(0, drop);
        this.#spBase = this.#committedStep;
      }
    }

    // Stage 3b: Build live tail polygon from committedStep .. totalSp - 1.
    const tailState = this.#state ? cloneState(this.#state) : cloneState(baseState);
    const tailLeft: [number, number][] = [];
    const tailRight: [number, number][] = [];
    let lastRadius = this.#size / 2;
    for (let i = this.#committedStep; i < totalSp; i++) {
      const r = runStep(i, tailState, tailLeft, tailRight);
      lastRadius = r.radius;
    }

    const lastSp = spAt(totalSp - 1);
    const endDir = pfPer([-lastSp.vector[0], -lastSp.vector[1]]);
    const endCap = this.#cap
      ? pfRoundEndCap(lastSp.point, endDir, lastRadius)
      : pfFlatEndCap(lastSp.point, endDir, lastRadius);

    let tailPoly: number[][];
    if (this.#hasCommittedChunk) {
      const fullTailL = [...this.#overlapLeft, ...tailLeft];
      const fullTailR = [...this.#overlapRight, ...tailRight];
      tailPoly = [...fullTailL, ...endCap, ...fullTailR.reverse()];
    } else {
      const startCap: [number, number][] =
        !this.#taperStart && tailLeft.length > 0 && tailRight.length > 0
          ? this.#cap
            ? pfRoundStartCap(spAt(0).point, tailRight[0]!)
            : pfFlatStartCap(spAt(0).point, tailLeft[0]!, tailRight[0]!)
          : [];
      tailPoly = [...tailLeft, ...endCap, ...tailRight.reverse(), ...startCap];
    }
    const tailBounds = polyBounds(tailPoly);

    return {
      reset: didReset,
      processedPoints,
      committedPoly,
      committedBounds,
      tailPoly,
      tailBounds,
      hasPrefix: this.#hasCommittedChunk,
    };
  }
}

function polyBounds(poly: readonly number[][]): Bounds | null {
  if (!poly.length) return null;
  const b: Bounds = [...EMPTY_BOUNDS];
  for (const p of poly) expandBounds(b, p[0]!, p[1]!, 1);
  return b;
}

/* -------------------------------------------- */
/*  LiveStrokeCache                             */
/* -------------------------------------------- */

export class LiveStrokeCache {
  #sig = "";
  #scale = 0;
  #width = 0;
  #height = 0;
  #previous: ScribbleItem | null = null;
  #prevTailBounds: Bounds | null = null;
  #prefixBounds: Bounds | null = null;

  /** Raw (pre-grain, pre-halo) offscreen canvas holding finalized prefix pixels. */
  #prefixCanvas: AnyCanvas | null = null;
  #prefixCtx: Ctx2D | null = null;
  #hasPrefix = false;

  // Dab engine state
  #dabSamples: IncrementalSpaceSamples | null = null;
  #dabDyn: SampleDynamics | null = null;
  #dabNoise: ((x: number, y: number) => number) | null = null;
  #dabBristle: { offset: number; width: number; alpha: number; phase: number }[] | null = null;
  #dabRng: SeededRng | null = null;
  #dabCommittedIdx = 0;
  #dabEmitted = 0;
  #dabNextRun = 0;
  #dabRngState = 0;
  #dabMinSpcMul = 1;

  // Chisel engine state
  #chiselSamples: IncrementalSpaceSamples | null = null;
  #chiselDyn: SampleDynamics | null = null;
  #chiselCommittedIdx = 0;
  #chiselLastFootprint: [number, number][] | null = null;

  // Mono engine state
  #monoCommittedCp = 0;

  // Ink engine state
  #inkEngine: IncrementalInkEngine | null = null;

  lastStats: LiveStrokeStats | null = null;

  /**
   * Shift and resize the internal prefix canvas in exact integer-pixel lockstep
   * with the display texture so leftward / upward growth never forces a prefix rebuild.
   */
  resizeAndShift(newWidth: number, newHeight: number, shiftX: number, shiftY: number, oldView: View): void {
    const w = Math.max(1, Math.ceil(newWidth));
    const h = Math.max(1, Math.ceil(newHeight));
    const b = this.#prefixBounds;
    const halo =
      this.#previous?.style.halo && BRUSHES[this.#previous.tool as BrushId]?.renderer !== "dab"
        ? Math.ceil(haloBlurRadius(this.#previous, oldView) * 3)
        : 0;
    const { scale, ox, oy } = oldView;
    // The spline or its halo can protrude beyond the control-point bounds used
    // to allocate the original canvas. Blitting cannot recover pixels that were clipped.
    if (
      b &&
      ((shiftX > 0 && b[0] * scale + ox - halo < 0) ||
        (shiftY > 0 && b[1] * scale + oy - halo < 0) ||
        (w - shiftX > this.#width && b[2] * scale + ox + halo > this.#width) ||
        (h - shiftY > this.#height && b[3] * scale + oy + halo > this.#height))
    ) {
      this.reset();
      this.#releasePrefixCanvas();
      return;
    }
    if (this.#prefixCanvas) {
      const next = createLiveCanvas(w, h);
      const nctx = ctx2d(next);
      nctx.setTransform(1, 0, 0, 1, 0, 0);
      if (this.#hasPrefix) nctx.drawImage(this.#prefixCanvas as CanvasImageSource, shiftX, shiftY);
      this.#releasePrefixCanvas();
      this.#prefixCanvas = next;
      this.#prefixCtx = nctx;
    }
    this.#width = w;
    this.#height = h;
  }

  #ensurePrefixCanvas(w: number, h: number): Ctx2D {
    if (!this.#prefixCanvas || this.#prefixCanvas.width !== w || this.#prefixCanvas.height !== h) {
      this.#releasePrefixCanvas();
      this.#prefixCanvas = createLiveCanvas(w, h);
      this.#prefixCtx = ctx2d(this.#prefixCanvas);
    }
    return this.#prefixCtx!;
  }

  #releasePrefixCanvas(): void {
    if (this.#prefixCanvas) {
      this.#prefixCanvas.width = 0;
      this.#prefixCanvas.height = 0;
      this.#prefixCanvas = null;
      this.#prefixCtx = null;
    }
  }

  reset(): void {
    this.#sig = "";
    this.#scale = 0;
    this.#previous = null;
    this.#prevTailBounds = null;
    this.#prefixBounds = null;
    this.#hasPrefix = false;
    if (this.#prefixCtx && this.#prefixCanvas) {
      this.#prefixCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.#prefixCtx.clearRect(0, 0, this.#prefixCanvas.width, this.#prefixCanvas.height);
    }
    this.#dabSamples = null;
    this.#dabDyn = null;
    this.#dabNoise = null;
    this.#dabBristle = null;
    this.#dabRng = null;
    this.#dabCommittedIdx = 0;
    this.#dabEmitted = 0;
    this.#dabNextRun = 0;
    this.#dabRngState = 0;
    this.#dabMinSpcMul = 1;
    this.#chiselSamples = null;
    this.#chiselDyn = null;
    this.#chiselCommittedIdx = 0;
    this.#chiselLastFootprint = null;
    this.#monoCommittedCp = 0;
    this.#inkEngine = null;
  }

  destroy(): void {
    this.reset();
    this.#releasePrefixCanvas();
  }

  /**
   * Paint or incrementally update a live stroke on `target` (`width × height`).
   * Assumes `target` preserves its previous frame's pixels when called incrementally.
   */
  update(target: Ctx2D, item: ScribbleItem, view: View, width: number, height: number, from?: number): LiveStrokeStats {
    const totalPoints = item.points.length / 3;
    let checkedPoints = 0;
    const fullFallback = (): LiveStrokeStats => {
      this.reset();
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.clearRect(0, 0, width, height);
      target.restore();
      paintItemLayer(target, item, view, true);
      const st: LiveStrokeStats = {
        mode: "full",
        totalPoints,
        processedPoints: totalPoints,
        checkedPoints,
        dirtyPx: [0, 0, width, height],
        dirtyAreaPx: width * height,
      };
      this.lastStats = st;
      return st;
    };

    if (!supportsIncrementalLive(item) || typeof target.clip !== "function") return fullFallback();
    const brush = BRUSHES[item.tool as BrushId]!;
    const sig = strokeSignature(item);
    const needInit =
      sig !== this.#sig || this.#scale !== view.scale || this.#width !== width || this.#height !== height;
    const previous = needInit ? null : this.#previous;
    const start = previous ? Math.min(from ?? 0, totalPoints, previous.points.length / 3) : 0;
    const div = previous ? commonControlPointPrefix(previous, item, start) : 0;
    if (previous && div >= start)
      checkedPoints = Math.min(Math.min(totalPoints, previous.points.length / 3), div + 1) - start;

    if (needInit) {
      this.reset();
      this.#sig = sig;
      this.#scale = view.scale;
      this.#width = width;
      this.#height = height;
      // Clear target on fresh initialization so no stale pixels remain.
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.clearRect(0, 0, width, height);
      target.restore();
    }

    let result: Omit<LiveStrokeStats, "checkedPoints"> | null = null;
    switch (brush.renderer) {
      case "dab":
        result = this.#updateDab(target, item, brush, view, width, height, div, needInit);
        break;
      case "chisel":
        result = this.#updateChisel(target, item, brush, view, width, height, div, needInit);
        break;
      case "mono":
        result = this.#updateMono(target, item, view, width, height, div, needInit);
        break;
      case "ink":
        result = this.#updateInk(target, item, brush, view, width, height, div, needInit);
        break;
    }
    if (!result) return fullFallback();
    // Store entries publish immutable point arrays; keep the previous version only as
    // the fallback for callers that cannot identify their changed suffix.
    this.#previous = item;
    return (this.lastStats = { ...result, checkedPoints });
  }

  #clearAll(target: Ctx2D, width: number, height: number): void {
    target.save();
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.clearRect(0, 0, width, height);
    target.restore();
    if (this.#prefixCtx && this.#prefixCanvas) {
      this.#prefixCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.#prefixCtx.clearRect(0, 0, this.#prefixCanvas.width, this.#prefixCanvas.height);
    }
    this.#hasPrefix = false;
    this.#prevTailBounds = null;
    this.#prefixBounds = null;
  }

  /** Composite raw prefix + tail into `target` inside `dirtyPx`, handling optional `halo`. */
  #compositeRaw(
    target: Ctx2D,
    item: ScribbleItem,
    view: View,
    width: number,
    height: number,
    dirtyBounds: Bounds | null,
    fullRebuild: boolean,
    drawTail: (ctx: Ctx2D, v: View) => void,
  ): PixelRect {
    const basePx: PixelRect = fullRebuild
      ? [0, 0, width, height]
      : boundsToPixelRect(dirtyBounds, view, width, height, 2);
    const [px0, py0, px1, py1] = basePx;
    if (px1 <= px0 || py1 <= py0) return [0, 0, 0, 0];

    if (!item.style.halo) {
      const pw = px1 - px0;
      const ph = py1 - py0;
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.globalCompositeOperation = "source-over";
      target.globalAlpha = 1;
      target.clearRect(px0, py0, pw, ph);
      if (this.#hasPrefix && this.#prefixCanvas) {
        target.drawImage(this.#prefixCanvas as CanvasImageSource, px0, py0, pw, ph, px0, py0, pw, ph);
      }
      target.beginPath();
      target.rect(px0, py0, pw, ph);
      target.clip();
      applyView(target, view);
      drawTail(target, view);
      target.restore();
      return basePx;
    }

    const blur = haloBlurRadius(item, view);
    const haloPad = Math.ceil(blur * 2.5) + 2;
    const dx0 = Math.max(0, px0 - haloPad);
    const dy0 = Math.max(0, py0 - haloPad);
    const dx1 = Math.min(width, px1 + haloPad);
    const dy1 = Math.min(height, py1 + haloPad);
    const dw = dx1 - dx0;
    const dh = dy1 - dy0;
    if (dw <= 0 || dh <= 0) return [0, 0, 0, 0];

    const sx0 = Math.max(0, dx0 - haloPad);
    const sy0 = Math.max(0, dy0 - haloPad);
    const sx1 = Math.min(width, dx1 + haloPad);
    const sy1 = Math.min(height, dy1 + haloPad);
    const sw = sx1 - sx0;
    const sh = sy1 - sy0;

    const { canvas: sc, ctx: sctx } = acquireHaloScratch(sw, sh);
    if (this.#hasPrefix && this.#prefixCanvas) {
      sctx.drawImage(this.#prefixCanvas as CanvasImageSource, sx0, sy0, sw, sh, 0, 0, sw, sh);
    }
    sctx.save();
    applyView(sctx, { scale: view.scale, ox: view.ox - sx0, oy: view.oy - sy0 });
    drawTail(sctx, view);
    sctx.restore();

    target.save();
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.globalCompositeOperation = "source-over";
    target.globalAlpha = 1;
    target.clearRect(dx0, dy0, dw, dh);
    target.beginPath();
    target.rect(dx0, dy0, dw, dh);
    target.clip();
    target.shadowColor = haloColor(item.color);
    target.shadowBlur = blur;
    target.drawImage(sc as CanvasImageSource, 0, 0, sw, sh, sx0, sy0, sw, sh);
    target.restore();
    return [dx0, dy0, dx1, dy1];
  }

  /* -------------------------------------------- */
  /*  Engine 3: Incremental Dab                   */
  /* -------------------------------------------- */

  #updateDab(
    target: Ctx2D,
    item: ScribbleItem,
    brush: BrushDefinition,
    view: View,
    width: number,
    height: number,
    div: number,
    needInit: boolean,
  ): Omit<LiveStrokeStats, "checkedPoints"> | null {
    const w = item.size;
    const params = resolveBrushParams(brush, item.style.brush);
    const rawStep = brush.pixelAligned ? Math.max(0.25, w * 0.25) : Math.max(0.2, w * params.spacing);
    const sampleStep = Math.min(rawStep * 0.75, Math.max(0.4, w * 0.25));
    const readsTan = brushReadsTangent(item, brush, params);

    if (!this.#dabSamples) {
      const seed = hashString(item.id);
      this.#dabSamples = new IncrementalSpaceSamples(sampleStep, readsTan);
      this.#dabRng = createRng(seed);
      this.#dabRngState = this.#dabRng.state;
      this.#dabNoise = brush.tip === "bristle" ? seededNoise2D(seed ^ 0x91e10da5) : null;
      this.#dabBristle = brush.tip === "bristle" ? makeBristleSpec(brush.bristles || 12, seed) : null;
      this.#dabDyn = brush.pixelAligned ? null : createSampleDynamics(item, brush, () => this.#dabSamples!.firstTan);
      this.#dabCommittedIdx = 0;
      this.#dabEmitted = 0;
      this.#dabNextRun = 0;
      this.#dabMinSpcMul = 1;
    }

    const res = this.#dabSamples.update(item, div);
    const fullRebuild = needInit || res.reset;
    if (res.reset) {
      this.#clearAll(target, width, height);
      const seed = hashString(item.id);
      this.#dabRng = createRng(seed);
      this.#dabRngState = this.#dabRng.state;
      this.#dabCommittedIdx = 0;
      this.#dabEmitted = 0;
      this.#dabNextRun = 0;
      this.#dabMinSpcMul = 1;
    }

    const totalSamples = this.#dabSamples.totalLength;
    if (!totalSamples) return null;
    const totalRun = this.#dabSamples.at(totalSamples - 1).run;
    const minStep = totalRun / MAX_DABS_PER_ITEM;
    // If dab-cap rescaling becomes active, step depends globally on totalRun: fall back to full redraw.
    if (minStep > rawStep * Math.min(1, this.#dabMinSpcMul)) return null;

    const step = rawStep;
    const nextStep = (mul: number) => (mul === 1 ? step : Math.max(rawStep * mul, minStep, 0.05));
    const spec = this.#dabDyn ? item.style.brush?.dyn : undefined;
    const grow = Math.max(1, dynamicsMaxScale(spec, "size"));
    const spread = Math.max(1, dynamicsMaxScale(spec, "sct"));
    const dabPad = w * (grow + params.scatter * spread) + (brush.pixelAligned ? w : 0) + 4;

    const samples = this.#dabSamples;
    const emitRange = (
      ctx: Ctx2D,
      startIdx: number,
      endIdx: number,
      emitted: number,
      nextRun: number,
      rngObj: SeededRng,
      trackMinMul: boolean,
    ): { emitted: number; nextRun: number; bounds: Bounds | null } => {
      if (startIdx >= endIdx) return { emitted, nextRun, bounds: null };
      const b: Bounds = [...EMPTY_BOUNDS];
      const dc: DabContext = {
        ctx,
        item,
        brush,
        params,
        rand: () => rngObj.next(),
        noise: this.#dabNoise,
        bristleSpec: this.#dabBristle,
        dyn: this.#dabDyn,
      };
      if (brush.pixelAligned) ctx.imageSmoothingEnabled = false;
      let i = startIdx;
      if (i === 0 && emitted === 0) {
        const s0 = samples.at(0);
        const mul = emitSingleDab(dc, s0, 0);
        if (trackMinMul && mul < this.#dabMinSpcMul) this.#dabMinSpcMul = mul;
        expandBounds(b, s0.x, s0.y, dabPad);
        nextRun = nextStep(mul);
        emitted = 1;
        i = 1;
      }
      for (; i < endIdx && emitted < MAX_DABS_PER_ITEM; i++) {
        const s = samples.at(i);
        if (s.run < nextRun) continue;
        const prev = samples.at(i - 1);
        const seg = s.run - prev.run;
        while (nextRun <= s.run && emitted < MAX_DABS_PER_ITEM) {
          const f = seg > 1e-6 ? clamp((nextRun - prev.run) / seg, 0, 1) : 1;
          const interp: SpaceSample = {
            x: prev.x + (s.x - prev.x) * f,
            y: prev.y + (s.y - prev.y) * f,
            p: prev.p + (s.p - prev.p) * f,
            t: prev.t + (s.t - prev.t) * f,
            v: prev.v + (s.v - prev.v) * f,
            ang: Number.isFinite(prev.ang) && Number.isFinite(s.ang) ? lerpAngle(prev.ang, s.ang, f) : s.ang,
            tan: lerpAngle(prev.tan, s.tan, f),
            run: nextRun,
          };
          const mul = emitSingleDab(dc, interp, emitted);
          if (trackMinMul && mul < this.#dabMinSpcMul) this.#dabMinSpcMul = mul;
          expandBounds(b, interp.x, interp.y, dabPad);
          nextRun += nextStep(mul);
          emitted++;
        }
      }
      return { emitted, nextRun, bounds: b[0] <= b[2] ? b : null };
    };

    // 1. Commit newly stabilized samples to prefixCanvas (pre-grain).
    const newCommitIdx = Math.max(this.#dabCommittedIdx, samples.stableTanEnd);
    let newlyCommittedBounds: Bounds | null = null;
    if (newCommitIdx > this.#dabCommittedIdx) {
      const pctx = this.#ensurePrefixCanvas(width, height);
      this.#dabRng!.state = this.#dabRngState;
      pctx.save();
      applyView(pctx, view);
      pctx.globalAlpha = 1;
      pctx.globalCompositeOperation = "source-over";
      const r = emitRange(
        pctx,
        this.#dabCommittedIdx,
        newCommitIdx,
        this.#dabEmitted,
        this.#dabNextRun,
        this.#dabRng!,
        true,
      );
      pctx.restore();
      this.#dabCommittedIdx = newCommitIdx;
      this.#dabEmitted = r.emitted;
      this.#dabNextRun = r.nextRun;
      this.#dabRngState = this.#dabRng!.state;
      this.#hasPrefix = true;
      newlyCommittedBounds = r.bounds;
      this.#prefixBounds = mergeBounds(this.#prefixBounds, newlyCommittedBounds);
      samples.trimBefore(this.#dabCommittedIdx);
    }

    // 2. Compute conservative bounds of tail dabs before clearing dirty region.
    let newTailBounds: Bounds | null = null;
    if (this.#dabCommittedIdx < totalSamples) {
      const tb: Bounds = [...EMPTY_BOUNDS];
      const from = Math.max(0, this.#dabCommittedIdx - 1);
      for (let i = from; i < totalSamples; i++) {
        const s = samples.at(i);
        expandBounds(tb, s.x, s.y, dabPad);
      }
      newTailBounds = tb[0] <= tb[2] ? tb : null;
    }

    const dirtyBounds = mergeBounds(mergeBounds(this.#prevTailBounds, newlyCommittedBounds), newTailBounds);
    const dirtyPx: PixelRect = fullRebuild
      ? [0, 0, width, height]
      : boundsToPixelRect(dirtyBounds, view, width, height, 2);
    const [px0, py0, px1, py1] = dirtyPx;
    if (px1 > px0 && py1 > py0) {
      const pw = px1 - px0;
      const ph = py1 - py0;
      const tailRng = createRng(0);
      tailRng.state = this.#dabRngState;
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.globalCompositeOperation = "source-over";
      target.globalAlpha = 1;
      target.clearRect(px0, py0, pw, ph);
      if (this.#hasPrefix && this.#prefixCanvas) {
        target.drawImage(this.#prefixCanvas as CanvasImageSource, px0, py0, pw, ph, px0, py0, pw, ph);
      }
      target.beginPath();
      target.rect(px0, py0, pw, ph);
      target.clip();
      applyView(target, view);
      const tailRes = emitRange(
        target,
        this.#dabCommittedIdx,
        totalSamples,
        this.#dabEmitted,
        this.#dabNextRun,
        tailRng,
        false,
      );
      if (tailRes.bounds) newTailBounds = tailRes.bounds;
      else if (this.#dabCommittedIdx >= totalSamples) newTailBounds = null;

      // Apply seamless world-anchored grain once over the dirty rect (destination-out).
      if (params.grain > 0.01 && brush.grainKind !== "none") {
        const cell = brush.grainKind === "canvas" ? 0.55 : brush.grainKind === "chalk" ? 0.85 : 0.7;
        const pattern = grainPattern(target, brush.grainKind, cell);
        if (pattern) {
          target.save();
          target.globalCompositeOperation = "destination-out";
          target.globalAlpha = clamp(params.grain * 0.78, 0.05, 0.85);
          target.fillStyle = pattern;
          const wx0 = (px0 - view.ox) / view.scale - 1;
          const wy0 = (py0 - view.oy) / view.scale - 1;
          const wx1 = (px1 - view.ox) / view.scale + 1;
          const wy1 = (py1 - view.oy) / view.scale + 1;
          target.fillRect(wx0, wy0, wx1 - wx0, wy1 - wy0);
          target.restore();
        }
      }
      target.restore();
    }

    this.#prevTailBounds = newTailBounds;
    return {
      mode: fullRebuild ? "full" : "incremental",
      totalPoints: item.points.length / 3,
      processedPoints: res.processedPoints,
      dirtyPx,
      dirtyAreaPx: Math.max(0, px1 - px0) * Math.max(0, py1 - py0),
    };
  }

  /* -------------------------------------------- */
  /*  Engine 2: Incremental Chisel                */
  /* -------------------------------------------- */

  #updateChisel(
    target: Ctx2D,
    item: ScribbleItem,
    brush: BrushDefinition,
    view: View,
    width: number,
    height: number,
    div: number,
    needInit: boolean,
  ): Omit<LiveStrokeStats, "checkedPoints"> | null {
    const w = item.size;
    const params = resolveBrushParams(brush, item.style.brush);
    const step = Math.max(w * 0.14, 0.6);
    const readsTan = brushReadsTangent(item, brush, params);

    if (!this.#chiselSamples) {
      this.#chiselSamples = new IncrementalSpaceSamples(step, readsTan);
      this.#chiselDyn = createSampleDynamics(item, brush, () => this.#chiselSamples!.firstTan);
      this.#chiselCommittedIdx = 0;
      this.#chiselLastFootprint = null;
    }

    const res = this.#chiselSamples.update(item, div);
    const fullRebuild = needInit || res.reset;
    if (res.reset) {
      this.#clearAll(target, width, height);
      this.#chiselCommittedIdx = 0;
      this.#chiselLastFootprint = null;
    }

    const samples = this.#chiselSamples;
    const totalSamples = samples.totalLength;
    if (!totalSamples) return null;

    const dyn = this.#chiselDyn;
    const footprintAt = (s: SpaceSample, i: number): [number, number][] => {
      const nib = sampleAngle(s, params);
      if (dyn) {
        const m = dyn(s, i, nib);
        const hw = (w * m.size) / 2;
        const hh = Math.max(0.25, hw * clamp(params.aspect * m.asp, 0.05, 1));
        return nibFootprint(s.x, s.y, hw, hh, nib + m.ang, params.corner);
      }
      const p = brush.pressure ? Math.pow(clamp(s.p, 0.05, 1), brush.pressureCurve) : 0.5;
      const scale = brush.pressure ? clamp(1 - brush.thinning * (0.5 - p) * 2, 0.18, 1.35) : 1;
      const hw = (w * scale) / 2;
      const hh = Math.max(0.25, hw * clamp(params.aspect, 0.05, 1));
      return nibFootprint(s.x, s.y, hw, hh, nib, params.corner);
    };

    const addFootprintBounds = (b: Bounds, fp: [number, number][]) => {
      for (const p of fp) expandBounds(b, p[0], p[1], 1);
    };

    // 1. Commit newly stabilized hulls to prefixCanvas (un-haloed).
    const newCommitIdx = Math.max(this.#chiselCommittedIdx, samples.stableTanEnd);
    let newlyCommittedBounds: Bounds | null = null;
    if (newCommitIdx > this.#chiselCommittedIdx) {
      const path = new Path2D();
      const b: Bounds = [...EMPTY_BOUNDS];
      let prev = this.#chiselLastFootprint;
      let start = this.#chiselCommittedIdx;
      if (!prev) {
        prev = footprintAt(samples.at(0), 0);
        addFootprintBounds(b, prev);
        if (newCommitIdx === 1) addHull(path, prev.slice());
        start = 1;
      } else {
        addFootprintBounds(b, prev);
      }
      for (let i = start; i < newCommitIdx; i++) {
        const cur = footprintAt(samples.at(i), i);
        addFootprintBounds(b, cur);
        addHull(path, [...prev, ...cur]);
        prev = cur;
      }
      const pctx = this.#ensurePrefixCanvas(width, height);
      pctx.save();
      applyView(pctx, view);
      pctx.globalAlpha = 1;
      pctx.globalCompositeOperation = "source-over";
      pctx.fillStyle = item.color;
      pctx.fill(path, "nonzero");
      pctx.restore();
      this.#chiselCommittedIdx = newCommitIdx;
      this.#chiselLastFootprint = prev;
      this.#hasPrefix = true;
      newlyCommittedBounds = b[0] <= b[2] ? b : null;
      this.#prefixBounds = mergeBounds(this.#prefixBounds, newlyCommittedBounds);
      samples.trimBefore(this.#chiselCommittedIdx);
    }

    // 2. Build tail hulls from committedIdx .. totalSamples - 1.
    const tailPath = new Path2D();
    const tb: Bounds = [...EMPTY_BOUNDS];
    let hasTail = false;
    if (this.#chiselCommittedIdx < totalSamples) {
      let prev = this.#chiselLastFootprint;
      let start = this.#chiselCommittedIdx;
      if (!prev) {
        prev = footprintAt(samples.at(0), 0);
        addFootprintBounds(tb, prev);
        if (totalSamples === 1) {
          addHull(tailPath, prev.slice());
          hasTail = true;
        }
        start = 1;
      } else {
        addFootprintBounds(tb, prev);
      }
      for (let i = start; i < totalSamples; i++) {
        const cur = footprintAt(samples.at(i), i);
        addFootprintBounds(tb, cur);
        addHull(tailPath, [...prev, ...cur]);
        prev = cur;
        hasTail = true;
      }
    }
    const newTailBounds = hasTail && tb[0] <= tb[2] ? tb : null;
    const dirtyBounds = mergeBounds(mergeBounds(this.#prevTailBounds, newlyCommittedBounds), newTailBounds);

    const dirtyPx = this.#compositeRaw(target, item, view, width, height, dirtyBounds, fullRebuild, (ctx) => {
      if (!hasTail) return;
      ctx.fillStyle = item.color;
      ctx.fill(tailPath, "nonzero");
    });

    this.#prevTailBounds = newTailBounds;
    return {
      mode: fullRebuild ? "full" : "incremental",
      totalPoints: item.points.length / 3,
      processedPoints: res.processedPoints,
      dirtyPx,
      dirtyAreaPx: Math.max(0, dirtyPx[2] - dirtyPx[0]) * Math.max(0, dirtyPx[3] - dirtyPx[1]),
    };
  }

  /* -------------------------------------------- */
  /*  Mono (solid fineliner, no dashes/heads)     */
  /* -------------------------------------------- */

  #updateMono(
    target: Ctx2D,
    item: ScribbleItem,
    view: View,
    width: number,
    height: number,
    div: number,
    needInit: boolean,
  ): Omit<LiveStrokeStats, "checkedPoints"> {
    const flat = item.points;
    const n = flat.length / 3;
    const w = item.size;
    const pad = w / 2 + 2;

    let didReset = false;
    if (this.#monoCommittedCp > 0 && div < this.#monoCommittedCp) {
      this.#clearAll(target, width, height);
      this.#monoCommittedCp = 0;
      didReset = true;
    }
    const fullRebuild = needInit || didReset;
    const processedPoints = Math.max(1, n - Math.max(0, this.#monoCommittedCp - 2));

    const buildRange = (
      fromCp: number,
      toCp: number,
      includeFinal: boolean,
    ): { path: Path2D; bounds: Bounds | null } => {
      const path = new Path2D();
      const b: Bounds = [...EMPTY_BOUNDS];
      if (toCp <= 0) return { path, bounds: null };
      if (fromCp === 0) {
        const x0 = flat[0]!;
        const y0 = flat[1]!;
        path.moveTo(x0, y0);
        expandBounds(b, x0, y0, pad);
        if (toCp === 1) {
          if (includeFinal) path.lineTo(x0 + 0.01, y0);
          return { path, bounds: b };
        }
        if (toCp === 2 && includeFinal) {
          const x1 = flat[3]!;
          const y1 = flat[4]!;
          path.lineTo(x1, y1);
          expandBounds(b, x1, y1, pad);
          return { path, bounds: b };
        }
      } else {
        const px = flat[(fromCp - 2) * 3]!;
        const py = flat[(fromCp - 2) * 3 + 1]!;
        const cx = flat[(fromCp - 1) * 3]!;
        const cy = flat[(fromCp - 1) * 3 + 1]!;
        const mx = (px + cx) / 2;
        const my = (py + cy) / 2;
        path.moveTo(mx, my);
        expandBounds(b, mx, my, pad);
      }
      const startI = Math.max(1, fromCp - 1);
      for (let i = startI; i < toCp - 1; i++) {
        const x = flat[i * 3]!;
        const y = flat[i * 3 + 1]!;
        const nx = flat[(i + 1) * 3]!;
        const ny = flat[(i + 1) * 3 + 1]!;
        const mx = (x + nx) / 2;
        const my = (y + ny) / 2;
        path.quadraticCurveTo(x, y, mx, my);
        expandBounds(b, x, y, pad);
        expandBounds(b, mx, my, pad);
      }
      if (includeFinal && toCp >= 2) {
        const ex = flat[(toCp - 1) * 3]!;
        const ey = flat[(toCp - 1) * 3 + 1]!;
        path.lineTo(ex, ey);
        expandBounds(b, ex, ey, pad);
      }
      return { path, bounds: b[0] <= b[2] ? b : null };
    };

    const strokeMono = (ctx: Ctx2D, path: Path2D) => {
      ctx.lineWidth = w;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.strokeStyle = item.color;
      ctx.stroke(path);
    };

    // 1. Commit newly stabilized segments to prefixCanvas.
    const targetCp = Math.max(this.#monoCommittedCp, n - TAIL_MONO_RESERVE);
    let newlyCommittedBounds: Bounds | null = null;
    if (targetCp >= 3 && targetCp > this.#monoCommittedCp) {
      const seg = buildRange(this.#monoCommittedCp, targetCp, false);
      if (seg.bounds) {
        const pctx = this.#ensurePrefixCanvas(width, height);
        pctx.save();
        applyView(pctx, view);
        pctx.globalAlpha = 1;
        pctx.globalCompositeOperation = "source-over";
        strokeMono(pctx, seg.path);
        pctx.restore();
        this.#hasPrefix = true;
        newlyCommittedBounds = seg.bounds;
        this.#prefixBounds = mergeBounds(this.#prefixBounds, newlyCommittedBounds);
      }
      this.#monoCommittedCp = targetCp;
    }

    // 2. Build and composite tail path.
    const tail = buildRange(this.#monoCommittedCp, n, true);
    const dirtyBounds = mergeBounds(mergeBounds(this.#prevTailBounds, newlyCommittedBounds), tail.bounds);
    const dirtyPx = this.#compositeRaw(target, item, view, width, height, dirtyBounds, fullRebuild, (ctx) => {
      if (tail.bounds) strokeMono(ctx, tail.path);
    });

    this.#prevTailBounds = tail.bounds;
    return {
      mode: fullRebuild ? "full" : "incremental",
      totalPoints: n,
      processedPoints,
      dirtyPx,
      dirtyAreaPx: Math.max(0, dirtyPx[2] - dirtyPx[0]) * Math.max(0, dirtyPx[3] - dirtyPx[1]),
    };
  }

  /* -------------------------------------------- */
  /*  Engine 1: Incremental Ink (pen/pressure/marker) */
  /* -------------------------------------------- */

  #updateInk(
    target: Ctx2D,
    item: ScribbleItem,
    brush: BrushDefinition,
    view: View,
    width: number,
    height: number,
    div: number,
    needInit: boolean,
  ): Omit<LiveStrokeStats, "checkedPoints"> {
    if (!this.#inkEngine) this.#inkEngine = new IncrementalInkEngine(item, brush, view);
    const res = this.#inkEngine.update(item, div);
    const fullRebuild = needInit || res.reset;
    if (res.reset) this.#clearAll(target, width, height);

    if (res.committedPoly && res.committedPoly.length >= 3) {
      const pctx = this.#ensurePrefixCanvas(width, height);
      pctx.save();
      applyView(pctx, view);
      pctx.globalAlpha = 1;
      pctx.globalCompositeOperation = "source-over";
      pctx.fillStyle = item.color;
      pctx.fill(outlinePath(res.committedPoly), "nonzero");
      pctx.restore();
      this.#hasPrefix = true;
      this.#prefixBounds = mergeBounds(this.#prefixBounds, res.committedBounds);
    }

    const dirtyBounds = mergeBounds(mergeBounds(this.#prevTailBounds, res.committedBounds), res.tailBounds);
    const tailPath = res.tailPoly.length ? outlinePath(res.tailPoly) : null;
    const dirtyPx = this.#compositeRaw(target, item, view, width, height, dirtyBounds, fullRebuild, (ctx) => {
      if (!tailPath) return;
      ctx.fillStyle = item.color;
      ctx.fill(tailPath, "nonzero");
    });

    this.#prevTailBounds = res.tailBounds;
    return {
      mode: fullRebuild ? "full" : "incremental",
      totalPoints: item.points.length / 3,
      processedPoints: res.processedPoints,
      dirtyPx,
      dirtyAreaPx: Math.max(0, dirtyPx[2] - dirtyPx[0]) * Math.max(0, dirtyPx[3] - dirtyPx[1]),
    };
  }
}
