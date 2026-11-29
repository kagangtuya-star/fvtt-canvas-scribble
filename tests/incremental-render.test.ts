import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import {
  commonControlPointPrefix,
  LiveStrokeCache,
  liveStrokeDirtyBounds,
  supportsIncrementalLive,
} from "../src/brush/incremental.ts";
import { paintItemLayer } from "../src/brush/paint.ts";
import { StrokeRecorder } from "../src/brush/recorder.ts";
import { LIVE_BATCH_MS } from "../src/constants.ts";
import { quantizeAngles, quantizePoints, quantizeUnits } from "../src/core/codec.ts";
import { sanitizeTree } from "../src/core/layers.ts";
import type { LayerNode } from "../src/core/layers.ts";
import { MapSpace, ScreenSpace } from "../src/core/space.ts";
import { ItemStore } from "../src/core/store.ts";
import type { BrushId, ScribbleItem } from "../src/core/types.ts";
import type { Message } from "../src/net/protocol.ts";
import { SceneRenderer } from "../src/render/renderer.ts";
import type { RenderTargets } from "../src/render/renderer.ts";
import { HotSegment, PassSegment } from "../src/render/segments.ts";
import { SpriteSet } from "../src/render/sprites.ts";
import { stats } from "../src/render/stats.ts";
import { TextureBudget, TILE_PAD } from "../src/render/tiles.ts";
import type { TileFrame } from "../src/render/tiles.ts";
import { Session } from "../src/session.ts";
import { ALICE, BOB, line, makeItem, SCENE } from "./helpers.ts";

/* -------------------------------------------- */
/*  Region-aware mock Canvas2D & PIXI stubs     */
/* -------------------------------------------- */

class MockPath2D {
  readonly cmds: (string | number)[][] = [];
  moveTo(x: number, y: number): void {
    this.cmds.push(["M", x, y]);
  }
  lineTo(x: number, y: number): void {
    this.cmds.push(["L", x, y]);
  }
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void {
    this.cmds.push(["Q", cx, cy, x, y]);
  }
  arc(x: number, y: number, r: number): void {
    this.cmds.push(["A", x, y, r]);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.cmds.push(["R", x, y, w, h]);
  }
  ellipse(x: number, y: number, rx: number, ry: number, rot: number): void {
    this.cmds.push(["E", x, y, rx, ry, rot]);
  }
  closePath(): void {
    this.cmds.push(["Z"]);
  }
}

interface ClipBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface CtxState {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
  alpha: number;
  gco: string;
  clip: ClipBox | null;
  shadowBlur: number;
  shadowColor: string;
}

/**
 * Region-aware mock 2D canvas:
 *  - Maintains a real RGBA/alpha pixel grid for `fillRect`, `clearRect`, `drawImage` and `clip`
 *    so pixel-exact tests (like pixel brush & dirty-rect restoration) verify actual raster state.
 *  - Records structured draw operations for tracing dabs, hulls, paths and dirty areas.
 */
class RegionCtx {
  readonly canvas: RegionCanvas;
  globalAlpha = 1;
  globalCompositeOperation = "source-over";
  fillStyle: unknown = "#000000";
  strokeStyle: unknown = "#000000";
  lineWidth = 1;
  lineCap = "round";
  lineJoin = "round";
  shadowColor = "transparent";
  shadowBlur = 0;
  shadowOffsetX = 0;
  imageSmoothingEnabled = true;

  #a = 1;
  #b = 0;
  #c = 0;
  #d = 1;
  #e = 0;
  #f = 0;
  #clip: ClipBox | null = null;
  #pendingRect: ClipBox | null = null;
  #stack: CtxState[] = [];
  readonly log: { op: string; args: unknown[] }[] = [];
  clearArea = 0;

  constructor(canvas: RegionCanvas) {
    this.canvas = canvas;
  }

  save(): void {
    this.#stack.push({
      a: this.#a,
      b: this.#b,
      c: this.#c,
      d: this.#d,
      e: this.#e,
      f: this.#f,
      alpha: this.globalAlpha,
      gco: this.globalCompositeOperation,
      clip: this.#clip ? { ...this.#clip } : null,
      shadowBlur: this.shadowBlur,
      shadowColor: this.shadowColor,
    });
  }

  restore(): void {
    const s = this.#stack.pop();
    if (!s) return;
    this.#a = s.a;
    this.#b = s.b;
    this.#c = s.c;
    this.#d = s.d;
    this.#e = s.e;
    this.#f = s.f;
    this.globalAlpha = s.alpha;
    this.globalCompositeOperation = s.gco;
    this.#clip = s.clip;
    this.shadowBlur = s.shadowBlur;
    this.shadowColor = s.shadowColor;
  }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.#a = a;
    this.#b = b;
    this.#c = c;
    this.#d = d;
    this.#e = e;
    this.#f = f;
  }

  translate(x: number, y: number): void {
    this.#e += this.#a * x + this.#c * y;
    this.#f += this.#b * x + this.#d * y;
  }

  rotate(rad: number): void {
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const a = this.#a * cos + this.#c * sin;
    const b = this.#b * cos + this.#d * sin;
    const c = -this.#a * sin + this.#c * cos;
    const d = -this.#b * sin + this.#d * cos;
    this.#a = a;
    this.#b = b;
    this.#c = c;
    this.#d = d;
  }

  beginPath(): void {
    this.#pendingRect = null;
  }
  closePath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  quadraticCurveTo(): void {}
  arc(x: number, y: number, r: number): void {
    this.log.push({ op: "arc", args: [this.#tx(x, y), this.#ty(x, y), r, this.globalAlpha] });
  }
  ellipse(x: number, y: number, rx: number, ry: number): void {
    this.log.push({ op: "ellipse", args: [this.#tx(x, y), this.#ty(x, y), rx, ry, this.globalAlpha] });
  }
  rect(x: number, y: number, w: number, h: number): void {
    const x0 = this.#tx(x, y);
    const y0 = this.#ty(x, y);
    const x1 = this.#tx(x + w, y + h);
    const y1 = this.#ty(x + w, y + h);
    this.#pendingRect = {
      x0: Math.min(x0, x1),
      y0: Math.min(y0, y1),
      x1: Math.max(x0, x1),
      y1: Math.max(y0, y1),
    };
  }
  clip(): void {
    if (!this.#pendingRect) return;
    if (!this.#clip) this.#clip = { ...this.#pendingRect };
    else {
      this.#clip = {
        x0: Math.max(this.#clip.x0, this.#pendingRect.x0),
        y0: Math.max(this.#clip.y0, this.#pendingRect.y0),
        x1: Math.min(this.#clip.x1, this.#pendingRect.x1),
        y1: Math.min(this.#clip.y1, this.#pendingRect.y1),
      };
    }
  }
  setLineDash(): void {}

  #tx(x: number, y: number): number {
    return this.#a * x + this.#c * y + this.#e;
  }
  #ty(x: number, y: number): number {
    return this.#b * x + this.#d * y + this.#f;
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    const x0 = Math.max(0, Math.floor(this.#tx(x, y)));
    const y0 = Math.max(0, Math.floor(this.#ty(x, y)));
    const x1 = Math.min(this.canvas.width, Math.ceil(this.#tx(x + w, y + h)));
    const y1 = Math.min(this.canvas.height, Math.ceil(this.#ty(x + w, y + h)));
    if (x1 <= x0 || y1 <= y0) return;
    this.clearArea += (x1 - x0) * (y1 - y0);
    const buf = this.canvas.pixels;
    const cw = this.canvas.width;
    for (let py = y0; py < y1; py++) {
      buf.fill(0, py * cw + x0, py * cw + x1);
    }
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const rawX0 = this.#tx(x, y);
    const rawY0 = this.#ty(x, y);
    const rawX1 = this.#tx(x + w, y + h);
    const rawY1 = this.#ty(x + w, y + h);
    let x0 = Math.max(0, Math.floor(Math.min(rawX0, rawX1)));
    let y0 = Math.max(0, Math.floor(Math.min(rawY0, rawY1)));
    let x1 = Math.min(this.canvas.width, Math.ceil(Math.max(rawX0, rawX1)));
    let y1 = Math.min(this.canvas.height, Math.ceil(Math.max(rawY0, rawY1)));
    if (this.#clip) {
      x0 = Math.max(x0, Math.floor(this.#clip.x0));
      y0 = Math.max(y0, Math.floor(this.#clip.y0));
      x1 = Math.min(x1, Math.ceil(this.#clip.x1));
      y1 = Math.min(y1, Math.ceil(this.#clip.y1));
    }
    this.log.push({ op: "fillRect", args: [x, y, w, h, this.globalCompositeOperation, this.globalAlpha] });
    if (x1 <= x0 || y1 <= y0) return;
    const buf = this.canvas.pixels;
    const cw = this.canvas.width;
    const isDestOut = this.globalCompositeOperation === "destination-out";
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const idx = py * cw + px;
        if (isDestOut) buf[idx] = Math.round(buf[idx]! * (1 - this.globalAlpha));
        else buf[idx] = Math.min(255, Math.round(buf[idx]! + (255 - buf[idx]!) * this.globalAlpha));
      }
    }
  }

  drawImage(src: RegionCanvas, ...args: number[]): void {
    let sx = 0;
    let sy = 0;
    let sw = src.width;
    let sh = src.height;
    let dx = 0;
    let dy = 0;
    let dw = src.width;
    let dh = src.height;
    if (args.length === 2) [dx, dy] = args as [number, number];
    else if (args.length === 4) [dx, dy, dw, dh] = args as [number, number, number, number];
    else if (args.length === 8)
      [sx, sy, sw, sh, dx, dy, dw, dh] = args as [number, number, number, number, number, number, number, number];
    this.log.push({
      op: "drawImage",
      args: [
        Math.round(this.#tx(dx, dy) * 100) / 100,
        Math.round(this.#ty(dx, dy) * 100) / 100,
        dw,
        dh,
        this.globalAlpha,
      ],
    });
    // Exact integer pixel copy when axis-aligned 1:1 (prefix blit & canvas growth).
    if (this.#a === 1 && this.#b === 0 && this.#c === 0 && this.#d === 1 && sw === dw && sh === dh) {
      const ox = Math.round(dx + this.#e);
      const oy = Math.round(dy + this.#f);
      const isx = Math.round(sx);
      const isy = Math.round(sy);
      const dst = this.canvas.pixels;
      const srcBuf = src.pixels;
      const dstW = this.canvas.width;
      const dstH = this.canvas.height;
      const srcW = src.width;
      const srcH = src.height;
      for (let row = 0; row < sh; row++) {
        const ty = oy + row;
        const fry = isy + row;
        if (ty < 0 || ty >= dstH || fry < 0 || fry >= srcH) continue;
        if (this.#clip && (ty < this.#clip.y0 || ty >= this.#clip.y1)) continue;
        for (let col = 0; col < sw; col++) {
          const tx = ox + col;
          const frx = isx + col;
          if (tx < 0 || tx >= dstW || frx < 0 || frx >= srcW) continue;
          if (this.#clip && (tx < this.#clip.x0 || tx >= this.#clip.x1)) continue;
          const v = srcBuf[fry * srcW + frx]!;
          if (v > 0) {
            const idx = ty * dstW + tx;
            const a = (v / 255) * this.globalAlpha;
            dst[idx] = Math.min(255, Math.round(dst[idx]! + (255 - dst[idx]!) * a));
          }
        }
      }
    }
  }

  fill(path?: MockPath2D): void {
    this.log.push({
      op: "fill",
      args: [path ? path.cmds.map((c) => [...c]) : [], this.shadowBlur, this.globalAlpha],
    });
  }
  stroke(path?: MockPath2D): void {
    this.log.push({
      op: "stroke",
      args: [path ? path.cmds.map((c) => [...c]) : [], this.shadowBlur, this.globalAlpha],
    });
  }
  createImageData(w: number, h: number) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  }
  putImageData(): void {}
  createPattern() {
    return { setTransform() {} };
  }
}

class RegionCanvas {
  #w = 0;
  #h = 0;
  pixels = new Uint8Array(0);
  readonly ctx: RegionCtx;
  constructor() {
    this.ctx = new RegionCtx(this);
  }
  get width(): number {
    return this.#w;
  }
  set width(v: number) {
    this.#w = Math.max(0, v | 0);
    this.pixels = new Uint8Array(this.#w * this.#h);
  }
  get height(): number {
    return this.#h;
  }
  set height(v: number) {
    this.#h = Math.max(0, v | 0);
    this.pixels = new Uint8Array(this.#w * this.#h);
  }
  getContext(): RegionCtx {
    return this.ctx;
  }
}

class MockContainer {
  name = "";
  destroyed = false;
  visible = true;
  alpha = 1;
  parent?: MockContainer;
  children: MockContainer[] = [];
  position = {
    x: 0,
    y: 0,
    set(x: number, y: number) {
      this.x = x;
      this.y = y;
    },
  };
  scale = {
    x: 1,
    y: 1,
    set(x: number, y?: number) {
      this.x = x;
      this.y = y ?? x;
    },
  };
  addChild<T extends MockContainer>(child: T): T {
    this.children.push(child);
    child.parent = this;
    return child;
  }
  removeChild(child: MockContainer): void {
    this.children = this.children.filter((c) => c !== child);
  }
  destroy(): void {
    this.destroyed = true;
  }
}

class MockSprite extends MockContainer {
  zIndex = 0;
  blendMode: number | string = "normal";
  texture: MockTexture;
  constructor(tex: MockTexture) {
    super();
    this.texture = tex;
  }
}

class MockBaseTexture {
  readonly canvas: RegionCanvas;
  updates = 0;
  constructor(canvas: RegionCanvas) {
    this.canvas = canvas;
  }
  update(): void {
    this.updates++;
  }
}

class MockTexture {
  readonly baseTexture: MockBaseTexture;
  constructor(base: MockBaseTexture) {
    this.baseTexture = base;
  }
  destroy(): void {}
}

function installStubs(t: TestContext, created?: RegionCanvas[]) {
  const globals = {
    document: {
      createElement: () => {
        const c = new RegionCanvas();
        created?.push(c);
        return c;
      },
    },
    OffscreenCanvas: undefined,
    Path2D: MockPath2D,
    DOMMatrix: class {
      scale() {
        return this;
      }
    },
    PIXI: {
      Container: MockContainer,
      Sprite: MockSprite,
      Texture: MockTexture,
      BaseTexture: MockBaseTexture,
      Rectangle: class {},
      UPDATE_PRIORITY: { NORMAL: 0 },
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

/** Extract non-zero pixel coordinates in world space from a sprite's canvas & position. */
function spriteWorldPixels(sprite: MockSprite): Set<string> {
  const canvas = sprite.texture.baseTexture.canvas;
  const ox = Math.round(-sprite.position.x / sprite.scale.x);
  const oy = Math.round(-sprite.position.y / sprite.scale.y);
  const out = new Set<string>();
  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      const v = canvas.pixels[y * canvas.width + x]!;
      if (v > 0) out.add(`${x - ox},${y - oy}:${v}`);
    }
  }
  return out;
}

const firstSprite = (set: SpriteSet): MockSprite =>
  (set.container as unknown as MockContainer).children[0] as MockSprite;

function makeWavePoints(count: number, dirX = 1, dirY = 0): number[] {
  const pts: number[] = [];
  for (let i = 0; i < count; i++) {
    const x = 400 + i * 3.5 * dirX;
    const y = 400 + i * 1.5 * dirY + Math.sin(i * 0.14) * 60;
    const p = 0.3 + 0.6 * (0.5 + 0.5 * Math.sin(i * 0.09));
    pts.push(x, y, p);
  }
  return pts;
}

/* -------------------------------------------- */
/*  Tests                                       */
/* -------------------------------------------- */

describe("incremental live-stroke eligibility & dirty bounds", () => {
  it("classifies incremental-eligible vs full-redraw brushes accurately", () => {
    const eligible: BrushId[] = [
      "pen",
      "pressure",
      "marker",
      "chalk",
      "bristle",
      "pixel",
      "charcoal",
      "airbrush",
      "splatter",
      "highlighter",
      "flat",
      "calligraphy",
      "fineliner",
    ];
    for (const tool of eligible) {
      assert.equal(supportsIncrementalLive(makeItem({ tool })), true, `${tool} should be incremental-eligible`);
    }

    const fullOnly: BrushId[] = ["pencil", "soft", "watercolor", "neon"];
    for (const tool of fullOnly) {
      assert.equal(supportsIncrementalLive(makeItem({ tool })), false, `${tool} must retain full redraw`);
    }

    assert.equal(supportsIncrementalLive(makeItem({ tool: "fineliner", style: { dash: true } })), false);
    assert.equal(supportsIncrementalLive(makeItem({ tool: "fineliner", style: { head: "end" } })), false);
    assert.equal(
      supportsIncrementalLive(makeItem({ tool: "pen", erase: [{ size: 10, points: [0, 0, 0.5, 10, 10, 0.5] }] })),
      false,
    );
    assert.equal(supportsIncrementalLive(makeItem({ kind: "shape", tool: "rect" })), false);
    assert.equal(supportsIncrementalLive(makeItem({ kind: "area", tool: "area" })), false);
  });

  it("returns localized tail dirty bounds for eligible strokes and null for ineligible or rewritten prefixes", () => {
    const pts = makeWavePoints(80);
    const prev = makeItem({ tool: "pen", size: 6, points: pts.slice(0, 75 * 3) });
    const next = { ...prev, points: pts };
    const dirty = liveStrokeDirtyBounds(prev, next);
    assert.ok(dirty !== null, "tail append produces localized dirty bounds");
    // Dirty bounds should cover the tail (~x = 640..680), NOT the stroke start (~x = 400).
    assert.ok(dirty[0] > 550, `dirty minX (${dirty[0]}) should exclude the stable prefix`);
    assert.ok(dirty[2] >= 670, `dirty maxX (${dirty[2]}) should cover the new tip`);

    // Prefix rewrite falls back to null (full invalidation).
    const rewritten = { ...next, points: [0, 0, 0.5, ...next.points.slice(3)] };
    assert.equal(liveStrokeDirtyBounds(prev, rewritten), null);

    // Ineligible brush falls back to null.
    assert.equal(liveStrokeDirtyBounds({ ...prev, tool: "pencil" }, { ...next, tool: "pencil" }), null);
  });

  it("invalidates the entire prefix when a dab stroke enters or leaves global spacing rescaling", () => {
    const prefix = line(401, 5, 60);
    const short = makeItem({ tool: "pixel", size: 1, points: prefix.concat([2005, 60, 0.5]) });
    const capped = { ...short, points: prefix.concat([20_000, 60, 0.5]) };
    assert.equal(liveStrokeDirtyBounds(short, capped, 401), null);
    assert.equal(liveStrokeDirtyBounds(capped, short, 401), null);
    const extended = { ...short, points: short.points.concat([2010, 60, 0.5]) };
    assert.ok(liveStrokeDirtyBounds(short, extended, 402)![0] > 1900);
  });

  it("includes spline overshoot outside the changed control-point box", () => {
    const prev = makeItem({ tool: "pixel", size: 1, points: line(12, 20, 60) });
    const next = { ...prev, points: prev.points.concat([0, 60, 0.5]) };
    assert.ok(liveStrokeDirtyBounds(prev, next, 12)![2] > 250);
  });
});

describe("local long stroke: prefix caching, bounded work, and pixel parity", () => {
  it("keeps per-frame work and dirty area bounded as a local long stroke grows across all incremental engines", (t) => {
    installStubs(t);
    const frameCfg = { now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity };
    const engines: { tool: BrushId; size: number; halo?: boolean }[] = [
      { tool: "pen", size: 6, halo: true },
      { tool: "pressure", size: 8, halo: true },
      { tool: "bristle", size: 14 },
      { tool: "chalk", size: 12 },
      { tool: "airbrush", size: 18 },
      { tool: "pixel", size: 8 },
      { tool: "calligraphy", size: 12, halo: true },
      { tool: "highlighter", size: 18 },
      { tool: "fineliner", size: 4, halo: true },
    ];

    const fullPts = makeWavePoints(400);
    for (const cfg of engines) {
      const store = new ItemStore();
      const sprites = new SpriteSet();
      const base = makeItem({
        id: `long_${cfg.tool}`,
        tool: cfg.tool,
        size: cfg.size,
        style: cfg.halo ? { halo: true } : {},
      });

      const earlyProcessed: number[] = [];
      const lateProcessed: number[] = [];
      const lateDirtyAreas: number[] = [];
      for (let count = 4; count <= 400; count += 4) {
        // Simulate local StrokeRecorder.preview(): append an un-streamlined tip that changes next frame.
        const pts = fullPts.slice(0, count * 3);
        pts.push(pts[pts.length - 3]! + 1.5, pts[pts.length - 2]! + 0.8, 0.55);
        const entry = store.put({ ...base, points: pts }, "live", count - 4);
        sprites.put(entry);
        sprites.frame(frameCfg);
        const st = sprites.liveStats(base.id)!;
        assert.ok(st, `${cfg.tool} exposes liveStats`);
        if (count >= 40 && count <= 80) earlyProcessed.push(st.processedPoints);
        if (count >= 320) {
          assert.equal(st.mode, "incremental", `${cfg.tool} stays incremental at ${count} pts`);
          assert.ok(st.checkedPoints <= 1, `${cfg.tool} does not scan the stable control points`);
          lateProcessed.push(st.processedPoints);
          lateDirtyAreas.push(st.dirtyAreaPx);
        }
      }
      const avgEarly = earlyProcessed.reduce((a, b) => a + b, 0) / earlyProcessed.length;
      const avgLate = lateProcessed.reduce((a, b) => a + b, 0) / lateProcessed.length;
      const maxLateDirty = Math.max(...lateDirtyAreas);
      const canvas = firstSprite(sprites).texture.baseTexture.canvas;
      const fullCanvasArea = canvas.width * canvas.height;

      // Late frames must NOT grow proportionally with total stroke length (400 pts).
      assert.ok(
        avgLate <= avgEarly + 8,
        `${cfg.tool}: late processed (${avgLate}) should stay near early (${avgEarly})`,
      );
      assert.ok(avgLate < 30, `${cfg.tool}: late processed (${avgLate}) should be tiny vs 400 pts`);
      assert.ok(
        maxLateDirty < fullCanvasArea * 0.25,
        `${cfg.tool}: late dirty area (${maxLateDirty}) should be a fraction of full canvas (${fullCanvasArea})`,
      );
      sprites.destroy();
    }
  });

  it("steps down once at the texture limit and reuses the new density on later frames", (t) => {
    installStubs(t);
    const sprites = new SpriteSet();
    t.after(() => sprites.destroy());
    const store = new ItemStore();
    const item = makeItem({ tool: "fineliner" });
    const frame = (count: number) => {
      sprites.put(store.put({ ...item, points: line(count, 10, 60) }, "live", count - 1));
      sprites.frame({ now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity });
      return sprites.liveStats(item.id)!;
    };
    frame(408);
    assert.equal(frame(409).mode, "incremental");
    assert.equal(frame(410).mode, "full");
    const scale = firstSprite(sprites).scale.x;
    for (let n = 411; n < 430; n++) {
      const st = frame(n);
      assert.equal(firstSprite(sprites).scale.x, scale);
      assert.equal(st.mode, "incremental");
      assert.ok(st.processedPoints < 12 && st.checkedPoints <= 1);
    }
  });

  it("recovers a clipped spline prefix when a live texture grows into its former off-canvas area", (t) => {
    installStubs(t);
    const sprites = new SpriteSet();
    t.after(() => sprites.destroy());
    const store = new ItemStore();
    const frame = { now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity };
    const points = [100, 60, 0.5, 110, 60, 0.5, 1200, 60, 0.5];
    for (let i = 0; i < 30; i++) points.push(1205 + i * 5, 60 + i * 3, 0.5);
    const item = makeItem({ tool: "pixel", size: 4, points });
    sprites.put(store.put(item, "live"));
    sprites.frame(frame);
    const extended = { ...item, points: points.concat([2, 165, 0.5]) };
    sprites.put(store.put(extended, "live", points.length / 3));
    sprites.frame(frame);
    const sprite = firstSprite(sprites);
    const actual = sprite.texture.baseTexture.canvas;
    const full = new RegionCanvas();
    full.width = actual.width;
    full.height = actual.height;
    const view = { scale: 1, ox: -sprite.position.x, oy: -sprite.position.y };
    paintItemLayer(full.ctx as unknown as CanvasRenderingContext2D, extended, view, true);
    assert.ok(full.pixels[(60 + view.oy) * full.width + 24 + view.ox], "the new canvas exposes the head overshoot");
    assert.deepEqual(actual.pixels, full.pixels);
  });

  it("matches fresh pixel-brush raster bit-for-bit across long growth in all directions (including -x/-y shifts)", (t) => {
    installStubs(t);
    const frameCfg = { now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity };
    // Start at (400, 400) and move LEFT and UP to force multiple integer canvas shifts.
    const pts = makeWavePoints(180, -1, -1);
    const base = makeItem({ id: "pixel_shift", tool: "pixel", size: 6 });

    const store = new ItemStore();
    const incremental = new SpriteSet();
    let lastEntry = store.put({ ...base, points: pts.slice(0, 6) }, "live");
    for (let count = 2; count <= 180; count += 3) {
      lastEntry = store.put({ ...base, points: pts.slice(0, count * 3) }, "live");
      incremental.put(lastEntry);
      incremental.frame(frameCfg);
    }

    const fresh = new SpriteSet();
    fresh.put(lastEntry);
    fresh.frame(frameCfg);

    const incPixels = spriteWorldPixels(firstSprite(incremental));
    const freshPixels = spriteWorldPixels(firstSprite(fresh));
    assert.ok(incPixels.size > 500, "stroke painted substantial pixels");
    assert.deepEqual(
      incPixels,
      freshPixels,
      "incremental pixel buffer matches fresh render bit-for-bit after -x/-y shifts",
    );

    incremental.destroy();
    fresh.destroy();
  });
});

describe("pen pause, tail revision, and prefix-rewrite fallback", () => {
  it("handles pen pause (pressure/tilt/speed update on tip) then resume without breaking parity or resetting prefix", (t) => {
    installStubs(t);
    const frameCfg = { now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity };
    const rec = new StrokeRecorder({
      width: 6,
      streamline: 0.4,
      pressureMode: "auto",
      usesPressure: true,
      usesTilt: false,
      minDistance: 1,
      tolerance: 0.5,
    });
    const store = new ItemStore();
    const sprites = new SpriteSet();
    const base = makeItem({ id: "pause_pixel", tool: "pixel", size: 6 });

    // 1. Draw initial segment (80 points).
    for (let i = 0; i < 80; i++) {
      rec.add({ x: 100 + i * 4, y: 200 + Math.sin(i * 0.2) * 30, time: i * 16, pressure: 0.4, pointerType: "pen" });
      if (i % 4 === 0) {
        const entry = store.put({ ...base, ...rec.previewData() }, "live", rec.takePreviewChange());
        sprites.put(entry);
        sprites.frame(frameCfg);
      }
    }
    const beforePauseStats = sprites.liveStats(base.id)!;
    assert.equal(beforePauseStats.mode, "incremental");

    // 2. Pen pauses in place while pressing harder (mutates last point's pressure in place).
    const last = rec.last!;
    for (let k = 0; k < 5; k++) {
      rec.add({ ...last, x: last.x + 0.1, time: last.time + (k + 1) * 20, pressure: 0.95 });
      const entry = store.put({ ...base, ...rec.previewData() }, "live", rec.takePreviewChange());
      sprites.put(entry);
      sprites.frame(frameCfg);
      const st = sprites.liveStats(base.id)!;
      assert.equal(st.mode, "incremental", "pause must not reset committed prefix");
      assert.ok(st.processedPoints < 20, "pause only reprocesses tail");
      assert.ok(st.checkedPoints <= 2, "pause does not rescan points before the tail");
    }

    // 3. Resume moving for 60 more points.
    let finalLive = store.get(base.id)!;
    for (let i = 0; i < 60; i++) {
      rec.add({
        x: last.x + (i + 1) * 4,
        y: last.y + Math.cos(i * 0.2) * 30,
        time: last.time + 200 + i * 16,
        pressure: 0.65,
        pointerType: "pen",
      });
      if (i % 4 === 0 || i === 59) {
        finalLive = store.put({ ...base, ...rec.previewData() }, "live");
        sprites.put(finalLive);
        sprites.frame(frameCfg);
      }
    }
    assert.equal(sprites.liveStats(base.id)!.mode, "incremental");

    const freshLive = new SpriteSet();
    freshLive.put(finalLive);
    freshLive.frame(frameCfg);
    assert.deepEqual(spriteWorldPixels(firstSprite(sprites)), spriteWorldPixels(firstSprite(freshLive)));

    // 4. Pen-up commit: final simplified item matches full replay and releases live cache.
    rec.finishTip(true);
    const committed = store.put({ ...base, ...rec.finishWithAngles() }, "temp");
    sprites.put(committed);
    sprites.frame(frameCfg);
    assert.equal(sprites.liveStats(base.id), null, "liveCache is released after pen-up");

    const freshFinal = new SpriteSet();
    freshFinal.put(committed);
    freshFinal.frame(frameCfg);
    assert.deepEqual(spriteWorldPixels(firstSprite(sprites)), spriteWorldPixels(firstSprite(freshFinal)));

    sprites.destroy();
    freshLive.destroy();
    freshFinal.destroy();
  });

  it("clears old tail pixels on tail revision and falls back cleanly on deep prefix revision", (t) => {
    installStubs(t);
    const frameCfg = { now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity };
    const pts = makeWavePoints(60);
    const base = makeItem({ id: "rev_pixel", tool: "pixel", size: 6 });
    const store = new ItemStore();
    const sprites = new SpriteSet();

    for (let count = 10; count <= 60; count += 10) {
      sprites.put(store.put({ ...base, points: pts.slice(0, count * 3) }, "live"));
      sprites.frame(frameCfg);
    }

    // Tail revision: deflect the last 2 points sharply downward (within uncommitted tail).
    const tailRevisedPts = pts
      .slice(0, 58 * 3)
      .concat([pts[57 * 3]!, pts[57 * 3 + 1]! + 40, 0.5, pts[57 * 3]! + 10, pts[57 * 3 + 1]! + 80, 0.5]);
    const tailRevised = store.put({ ...base, points: tailRevisedPts }, "live");
    sprites.put(tailRevised);
    sprites.frame(frameCfg);
    assert.equal(sprites.liveStats(base.id)!.mode, "incremental", "tail-only revision stays incremental");

    const freshTail = new SpriteSet();
    freshTail.put(tailRevised);
    freshTail.frame(frameCfg);
    assert.deepEqual(
      spriteWorldPixels(firstSprite(sprites)),
      spriteWorldPixels(firstSprite(freshTail)),
      "old tail pixels are cleanly erased and replaced by revised tail",
    );

    // Deep prefix revision (e.g. Shift line mode or ruler lock): modifies point 5.
    const deepRevisedPts = pts.slice();
    deepRevisedPts[5 * 3 + 1] = 100;
    sprites.put(store.put({ ...base, points: deepRevisedPts }, "live"));
    // A newer hinted update must not hide the earlier unknown rewrite.
    const deepRevised = store.put({ ...base, points: deepRevisedPts.concat([650, 440, 0.5]) }, "live", 60);
    sprites.put(deepRevised);
    sprites.frame(frameCfg);
    assert.equal(sprites.liveStats(base.id)!.mode, "full", "deep prefix revision triggers full rebuild");

    const freshDeep = new SpriteSet();
    freshDeep.put(deepRevised);
    freshDeep.frame(frameCfg);
    assert.deepEqual(spriteWorldPixels(firstSprite(sprites)), spriteWorldPixels(firstSprite(freshDeep)));

    sprites.destroy();
    freshTail.destroy();
    freshDeep.destroy();
  });

  it("handles leading zero tangent back-fill accurately for tangent-following brushes", (t) => {
    installStubs(t);
    const cache = new LiveStrokeCache();
    const canvas = new RegionCanvas();
    canvas.width = 512;
    canvas.height = 512;
    const view = { scale: 1, ox: 0, oy: 0 };

    // Strictly horizontal start (atan2(0, dx) === 0), then turns vertically.
    const horizPts: number[] = [];
    for (let i = 0; i < 20; i++) horizPts.push(50 + i * 5, 200, 0.5);
    const base = makeItem({ id: "zero_tan", tool: "bristle", size: 12 });
    const st1 = cache.update(
      canvas.ctx as unknown as CanvasRenderingContext2D,
      { ...base, points: horizPts },
      view,
      512,
      512,
    );
    assert.equal(st1.processedPoints, 20);

    // Still horizontal: the zero heading can be reused until an actual turn appears.
    const moreHoriz = horizPts.concat([150, 200, 0.5, 155, 200, 0.5, 160, 200, 0.5]);
    const st2 = cache.update(
      canvas.ctx as unknown as CanvasRenderingContext2D,
      { ...base, points: moreHoriz },
      view,
      512,
      512,
    );
    assert.equal(st2.mode, "incremental");
    assert.ok(st2.processedPoints < 12);

    // Now turn vertically: tan0 becomes non-zero, and subsequent moves become incremental!
    const turned = moreHoriz.concat([
      160, 210, 0.5, 160, 220, 0.5, 160, 230, 0.5, 160, 240, 0.5, 160, 250, 0.5, 160, 260, 0.5,
    ]);
    const backfill = cache.update(
      canvas.ctx as unknown as CanvasRenderingContext2D,
      { ...base, points: turned },
      view,
      512,
      512,
    );
    assert.equal(backfill.mode, "full", "the first actual turn invalidates the zero heading prefix");
    const stableTurn = turned.concat(Array.from({ length: 7 }, (_, i) => [160, 270 + i * 10, 0.5]).flat());
    cache.update(canvas.ctx as unknown as CanvasRenderingContext2D, { ...base, points: stableTurn }, view, 512, 512);
    const extended = stableTurn.concat([160, 340, 0.5, 160, 350, 0.5]);
    const st4 = cache.update(
      canvas.ctx as unknown as CanvasRenderingContext2D,
      { ...base, points: extended },
      view,
      512,
      512,
    );
    assert.equal(st4.mode, "incremental");
    assert.ok(st4.processedPoints < 12, "becomes incremental once leading tangent is settled");
    cache.destroy();
  });

  it("does not commit a heading derived from a provisional turn that is later replaced", (t) => {
    const created: RegionCanvas[] = [];
    installStubs(t, created);
    const cache = new LiveStrokeCache();
    t.after(() => cache.destroy());
    const target = new RegionCanvas();
    const expected = new RegionCanvas();
    target.width = expected.width = 600;
    target.height = expected.height = 180;
    const view = { scale: 1, ox: 30, oy: 0 };
    const points = line(101, 5, 60);
    const item = makeItem({ tool: "bristle", size: 14, points });
    const provisional = { ...item, points: points.slice(0, -2).concat([95, 0.5]) };
    const ctx = target.ctx as unknown as CanvasRenderingContext2D;
    cache.update(ctx, { ...item, points: points.slice(0, 80 * 3) }, view, 600, 180);
    assert.equal(cache.update(ctx, item, view, 600, 180, 80).mode, "incremental");
    assert.equal(cache.update(ctx, provisional, view, 600, 180, 100).mode, "full");
    const prefix = created.find((c) => c.width === 600 && c.height === 180)!;
    prefix.ctx.log.length = 0;
    target.ctx.log.length = 0;
    const updated = cache.update(ctx, item, view, 600, 180, 100);
    paintItemLayer(expected.ctx as unknown as CanvasRenderingContext2D, item, view, true);
    const dabs = (c: RegionCanvas) => c.ctx.log.filter(({ op }) => op === "ellipse");
    assert.ok(updated.dirtyPx[0] < 30, "the changed heading affects the beginning of the stroke");
    assert.ok(dabs(expected).length > 100);
    assert.deepEqual([...dabs(prefix), ...dabs(target)], dabs(expected));
  });
});

describe("remote batched point arrival (s / p / e protocol path)", () => {
  it("renders remote incremental batches smoothly and matches full replay after end message", (t) => {
    installStubs(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const frameCfg = { now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity };
    const users = new Map<string, FoundryUser>([
      [ALICE, { id: ALICE, name: "Alice", role: 2, isGM: false, active: true, color: "#e0483e" }],
      [BOB, { id: BOB, name: "Bob", role: 2, isGM: false, active: true, color: "#3d8be8" }],
    ]);
    const scene = { id: SCENE, width: 3000, height: 2000, getFlag: () => undefined } as unknown as FoundryScene;
    const game = {
      users,
      user: users.get(ALICE)!,
      release: { generation: 13 },
      time: { serverTime: frameCfg.now },
      i18n: { localize: (key: string) => key },
      settings: { get: () => undefined },
      scenes: { get: () => scene },
    };
    let time = 0;
    for (const [key, value] of Object.entries({
      game,
      canvas: {},
      window: { innerWidth: 1600, innerHeight: 900 },
      performance: { now: () => time },
    })) {
      const original = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, value });
      t.after(() =>
        original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key),
      );
    }
    const inboxes = new Map<string, (msg: unknown, senderId?: unknown) => void>();
    const messages: Message[] = [];
    const as = <T>(user: string, run: () => T): T => {
      const previous = game.user;
      game.user = users.get(user)!;
      try {
        return run();
      } finally {
        game.user = previous;
      }
    };
    const connect = (id: string) =>
      as(id, () => {
        const session = new Session({
          on: (_event, fn) => inboxes.set(id, fn),
          off: () => inboxes.delete(id),
          emit: (_event, payload) => {
            messages.push(payload as Message);
            for (const [peer, fn] of inboxes) if (peer !== id) as(peer, () => fn(payload, id));
          },
        });
        session.attach(scene);
        return session;
      });
    const sender = connect(ALICE);
    const receiver = connect(BOB);
    t.after(() => {
      as(ALICE, () => sender.destroy());
      as(BOB, () => receiver.destroy());
    });
    const receiverSprites = new SpriteSet();
    t.after(() => receiverSprites.destroy());
    receiver.store.on((event) => {
      if (event.type === "add" || event.type === "update") receiverSprites.put(event.entry);
    });

    const fullPts = makeWavePoints(240);
    const base = makeItem({ tool: "pixel", size: 6 });
    const sample = (count: number, provisional: boolean): ScribbleItem => {
      const points = fullPts.slice(0, count * 3);
      if (provisional) points[points.length - 2]! += 24;
      return {
        ...base,
        points,
        angles: Array.from({ length: count }, (_, i) => i * 0.005),
        tilt: Array.from({ length: count }, (_, i) => (i % 15) / 15),
        speed: Array.from({ length: count }, (_, i) => (i % 21) / 21),
      };
    };
    const assertReceived = (expected: ScribbleItem, state: "live" | "temp") => {
      const entry = receiver.store.get(base.id)!;
      assert.equal(entry.state, state);
      assert.deepEqual(entry.item.points, quantizePoints(expected.points));
      assert.deepEqual(entry.item.angles, quantizeAngles(expected.angles!));
      assert.deepEqual(entry.item.tilt, quantizeUnits(expected.tilt!));
      assert.deepEqual(entry.item.speed, quantizeUnits(expected.speed!));
      return entry;
    };
    as(ALICE, () => sender.live(sample(12, true)));
    assert.ok(messages.some((msg) => msg.t === "s"));
    assertReceived(sample(12, true), "live");
    receiverSprites.frame(frameCfg);

    for (let end = 24; end <= 240; end += 12) {
      const update = sample(end, true);
      as(ALICE, () => {
        sender.live(sample(end - 5, true), end - 13);
        sender.live(update, end - 6); // The sender coalesces both updates.
        time += LIVE_BATCH_MS;
        t.mock.timers.tick(LIVE_BATCH_MS);
      });
      const packet = messages.at(-1);
      assert.ok(packet?.t === "p");
      assert.equal(packet.from, end - 13);
      assertReceived(update, "live");
      if (end % 24 === 0) {
        // The receiver also coalesces two packets before painting a frame.
        receiverSprites.frame(frameCfg);
        const st = receiverSprites.liveStats(base.id)!;
        if (end >= 72) {
          assert.equal(st.mode, "incremental");
          assert.ok(st.processedPoints < 35 && st.checkedPoints <= 1);
        }
      }
    }
    const assertRaster = (live: boolean) => {
      const sprite = firstSprite(receiverSprites);
      const actual = sprite.texture.baseTexture.canvas;
      const full = new RegionCanvas();
      full.width = actual.width;
      full.height = actual.height;
      const scale = 1 / sprite.scale.x;
      paintItemLayer(
        full.ctx as unknown as CanvasRenderingContext2D,
        receiver.store.get(base.id)!.item,
        { scale, ox: -sprite.position.x * scale, oy: -sprite.position.y * scale },
        live,
      );
      assert.deepEqual(actual.pixels, full.pixels);
    };
    assertRaster(true);
    const trimmed = sample(239, false);
    as(ALICE, () => {
      sender.live(trimmed, 239);
      time += LIVE_BATCH_MS;
      t.mock.timers.tick(LIVE_BATCH_MS);
    });
    const trimPacket = messages.at(-1);
    assert.ok(trimPacket?.t === "p");
    assert.equal(trimPacket.from, 239);
    assertReceived(trimmed, "live");
    receiverSprites.frame(frameCfg);
    assertRaster(true);
    const end = sample(240, false);
    as(ALICE, () => sender.commit(end));
    assert.ok(messages.some((msg) => msg.t === "e"));
    assertReceived(end, "temp");
    assert.equal(receiverSprites.liveStats(base.id), null);
    receiverSprites.frame(frameCfg);
    assertRaster(false);
  });
});

describe("program-mode tile invalidation for masked / alpha-locked live strokes", () => {
  it("invalidates only tail tiles instead of rebuilding prefix tiles as a live stroke crosses tiles", (t) => {
    installStubs(t);
    let tick: () => void = () => undefined;
    const viewport = { left: 0, top: 0, width: 1600, height: 600 };
    const space = new MapSpace(
      { sceneX: 0, sceneY: 0, sceneWidth: 1600, sceneHeight: 600, refW: 1600, refH: 600, gridSize: 100 },
      { zoom: () => 1, toCanvas: (x, y) => ({ x, y }), toClient: (x, y) => ({ x, y }) },
    );
    const layerNode: LayerNode = {
      id: "MaskedLayer0001",
      kind: "layer",
      parent: null,
      plane: "top",
      key: "W",
      name: "Masked",
      vis: true,
      op: 1,
      blend: "normal",
      alock: true,
      rev: 0,
    };
    const tree = sanitizeTree([layerNode]);
    const store = new ItemStore();
    const renderer = new SceneRenderer(
      {
        store,
        shows: () => true,
        map: () => space,
        screen: () => new ScreenSpace(viewport),
        viewport: () => viewport,
        layerTree: () => tree,
        layerOf: () => "top",
        now: () => 1_000_000,
        resolution: () => 1,
      },
      {
        top: new MockContainer(),
        primary: new MockContainer(),
        overlay: new MockContainer(),
        ticker: { add: (fn: () => void) => (tick = fn), remove() {} },
      } as unknown as RenderTargets,
    );
    t.after(() => renderer.destroy());

    // Add a base mark so the alpha-locked layer has content across 3 tiles (x = 100..1400).
    const baseMark = makeItem({
      id: "base_bg",
      lid: layerNode.id,
      tool: "pixel",
      size: 10,
      points: [100, 200, 0.5, 1400, 200, 0.5],
      expiresAt: null,
    });
    store.put(baseMark, "stored");
    for (let i = 0; i < 10; i++) tick();

    // Draw a live stroke spanning tiles 0, 1, 2 (tile inner width = 508 at tier 1).
    const pts: number[] = [];
    for (let i = 0; i < 130; i++) pts.push(100 + i * 10, 200 + Math.sin(i * 0.2) * 10, 0.5);
    const stroke = makeItem({
      id: "alock_live",
      lid: layerNode.id,
      tool: "pen",
      size: 6,
      style: { atop: true },
      points: pts.slice(0, 120 * 3),
    });
    store.put(stroke, "live");
    for (let i = 0; i < 10; i++) tick();

    // Append 5 points strictly inside tile 2 (x = 1300..1350): tiles 0 and 1 must NOT rebuild!
    const beforeBuilds = stats.tileBuilds;
    store.put({ ...stroke, points: pts.slice(0, 125 * 3) }, "live");
    for (let i = 0; i < 5; i++) tick();
    const buildsForTail = stats.tileBuilds - beforeBuilds;
    assert.ok(buildsForTail >= 1 && buildsForTail <= 2, `only tail tile(s) should rebuild, got ${buildsForTail}`);
  });
});

describe("sprite-to-tile handoff", () => {
  for (const kind of ["pass", "hot"] as const) {
    it(`keeps the ${kind} preview and existing tiles intact until all stroke tiles can replace it`, (t) => {
      installStubs(t);
      const store = new ItemStore();
      const lid = "drawing";
      const style = { id: kind, lid, alpha: 1, blend: "normal" as const, lids: [lid], maskLids: [] };
      const segment =
        kind === "pass"
          ? new PassSegment({ ...style, kind })
          : new HotSegment(
              { ...style, kind, ops: [{ t: "items", lid, atopAware: false }], compositeTransient: false },
              {
                budget: new TextureBudget(),
                getItems: () => [...store.values()].filter((e) => e.state === "stored"),
                getProgramItems: () => [],
                getMasks: () => [],
                advancedBlend: () => false,
              },
            );
      t.after(() => segment.destroy());
      const put = (item: ScribbleItem, state: "live" | "stored") => {
        store.put(item, state);
        segment.put(store.get(item.id)!, false);
      };
      const frame: TileFrame = { view: [1, 1, 2000, 300], tier: 1, frame: 0, deadline: Infinity };
      const tick = () => segment.frame({ ...frame, frame: ++frame.frame }, 1_000_000);
      const stroke = makeItem({
        id: "long",
        lid,
        tool: "pixel",
        size: 6,
        opacity: 0.5,
        points: [20, 100, 0.5, 1450, 100, 0.5],
      });
      put({ ...stroke, id: "background", points: [20, 150, 0.5, 1450, 150, 0.5] }, "stored");
      put(stroke, "live");
      tick();

      const visible = (container: PIXI.Container) =>
        ((container as unknown as MockContainer).children as MockSprite[]).filter((sprite) => sprite.visible);
      const samples = [100, 650, 1250];
      const layersAt = (y: number) =>
        samples.map(
          (x) =>
            [
              ...visible(segment.tiles.container).map((sprite) => ({ sprite, pad: TILE_PAD })),
              ...visible(segment.sprites.container).map((sprite) => ({ sprite, pad: 0 })),
            ].filter(({ sprite, pad }) => {
              const canvas = sprite.texture.baseTexture.canvas;
              const sx = x - sprite.position.x + pad;
              const sy = y - sprite.position.y + pad;
              return (
                sx >= pad &&
                sx < canvas.width - pad &&
                sy >= pad &&
                sy < canvas.height - pad &&
                canvas.pixels[sy * canvas.width + sx]! > 0
              );
            }).length,
        );
      const preview = firstSprite(segment.sprites);
      assert.deepEqual(layersAt(100), [1, 1, 1]);
      assert.deepEqual(layersAt(150), [1, 1, 1]);

      // Two stroke tiles require a rebuild; the third could otherwise append in place.
      segment.invalidateItem([20, 90, 600, 110]);
      // An unrelated visible tile must not delay this handoff.
      segment.invalidateItem([1600, 90, 1650, 110]);
      put(stroke, "stored");
      const before = stats.tileBuilds;
      frame.deadline = -Infinity;
      for (let i = 1; i <= 3; i++) {
        tick();
        assert.equal(stats.tileBuilds - before, i, "only one tile is rasterized per frame");
        assert.deepEqual(layersAt(100), [1, 1, 1], "no missing segment or double painting");
        assert.deepEqual(layersAt(150), [1, 1, 1], "the old tile background remains visible during staging");
        assert.equal(preview.destroyed, i === 3, "the preview is dropped in the frame publishing all affected tiles");
      }

      // Deleting a stroke partway through a second handoff must not publish any of its staged pixels.
      const canceled = { ...stroke, id: "canceled", points: [20, 200, 0.5, 1450, 200, 0.5] };
      put(canceled, "live");
      tick();
      put(canceled, "stored");
      tick();
      assert.deepEqual(layersAt(200), [1, 1, 1]);
      store.remove(canceled.id);
      segment.remove(canceled.id);
      frame.deadline = Infinity;
      tick();
      assert.deepEqual(layersAt(200), [0, 0, 0]);
      assert.deepEqual(layersAt(100), [1, 1, 1]);
    });
  }
});

describe("commonControlPointPrefix & full-redraw fallback parity", () => {
  it("detects channel additions, removals, and tail mutations accurately", () => {
    const a = { points: [0, 0, 0.5, 10, 0, 0.5, 20, 0, 0.5], angles: [0, 0.1, 0.2] };
    const b = { points: [0, 0, 0.5, 10, 0, 0.5, 20, 0, 0.8], angles: [0, 0.1, 0.2] };
    assert.equal(commonControlPointPrefix(a, b), 2);
    const c = { points: [0, 0, 0.5, 10, 0, 0.5, 20, 0, 0.5] };
    assert.equal(commonControlPointPrefix(a, c), 0);
  });

  it("matches full paintItemLayer dab-for-dab across dab brushes including custom dynamics", (t) => {
    const created: RegionCanvas[] = [];
    installStubs(t, created);
    const pts = makeWavePoints(70);
    const view = { scale: 1, ox: 0, oy: 0 };
    const cases: { tool: BrushId; size: number; style?: ScribbleItem["style"] }[] = [
      { tool: "airbrush", size: 16 },
      { tool: "chalk", size: 12 },
      { tool: "bristle", size: 14 },
      { tool: "charcoal", size: 12 },
      { tool: "splatter", size: 16 },
      {
        tool: "airbrush",
        size: 16,
        style: {
          brush: {
            dyn: {
              size: { lo: 0.4, hi: 1.4, src: [{ s: "p", c: "lin" }] },
              flw: { lo: 0.3, hi: 1.0, src: [{ s: "d", c: "lin", dm: "rel" }] },
              spc: { lo: 0.8, hi: 1.5, src: [{ s: "r", c: "lin", rm: "dab" }] },
            },
          },
        },
      },
    ];

    const dabOps = (ctx: RegionCtx) =>
      ctx.log
        .filter((e) => {
          if (e.op === "drawImage") {
            // Exclude prefix→target blit (1024-wide or sub-rect copy of prefix canvas, alpha=1 with dx/dy >= 0 and dw != dh or whole tile);
            // tip sprites are drawn centered at dab coords with drawSize = dabW / 0.92.
            const [, , dw, dh] = e.args as number[];
            return dw < 100 && dh < 100;
          }
          return e.op === "ellipse" || e.op === "arc";
        })
        .map(
          (e) =>
            `${e.op}:${(e.args as number[]).map((n) => (typeof n === "number" ? n.toFixed(3) : String(n))).join(",")}`,
        );

    for (const cfg of cases) {
      created.length = 0;
      const target = new RegionCanvas();
      target.width = 1024;
      target.height = 1024;
      const full = new RegionCanvas();
      full.width = 1024;
      full.height = 1024;
      const base = makeItem({
        id: `dab_exact_${cfg.tool}_${cfg.style ? "dyn" : "base"}`,
        tool: cfg.tool,
        size: cfg.size,
        style: cfg.style ?? {},
      });
      const cache = new LiveStrokeCache();
      for (let count = 10; count <= 70; count += 10) {
        target.ctx.log.length = 0;
        cache.update(
          target.ctx as unknown as CanvasRenderingContext2D,
          { ...base, points: pts.slice(0, count * 3) },
          view,
          1024,
          1024,
        );
      }
      assert.equal(cache.lastStats!.mode, "incremental", `${cfg.tool} stayed incremental`);
      const prefixCanvas = created.find((c) => c.width === 1024 && c.height === 1024)!;
      assert.ok(prefixCanvas, `${cfg.tool} allocated prefixCanvas`);

      paintItemLayer(full.ctx as unknown as CanvasRenderingContext2D, { ...base, points: pts }, view, true);
      const actualDabs = dabOps(prefixCanvas.ctx).concat(dabOps(target.ctx));
      const expectedDabs = dabOps(full.ctx);
      assert.ok(expectedDabs.length > 30, `${cfg.tool} emitted substantial dabs`);
      assert.deepEqual(actualDabs, expectedDabs, `${cfg.tool} incremental dabs match full paintItemLayer exactly`);
      cache.destroy();
    }
  });

  it("matches full paintItemLayer hull-for-hull for chisel brushes and segment-for-segment for mono", (t) => {
    const created: RegionCanvas[] = [];
    installStubs(t, created);
    const pts = makeWavePoints(70);
    const view = { scale: 1, ox: 0, oy: 0 };

    // Chisel brushes (without halo so tail draws directly on target with identical commands).
    for (const tool of ["highlighter", "flat", "calligraphy"] as BrushId[]) {
      created.length = 0;
      const target = new RegionCanvas();
      target.width = 1024;
      target.height = 1024;
      const full = new RegionCanvas();
      full.width = 1024;
      full.height = 1024;
      const base = makeItem({ id: `chisel_exact_${tool}`, tool, size: 12, style: {} });
      const cache = new LiveStrokeCache();
      for (let count = 10; count <= 70; count += 10) {
        target.ctx.log.length = 0;
        cache.update(
          target.ctx as unknown as CanvasRenderingContext2D,
          { ...base, points: pts.slice(0, count * 3) },
          view,
          1024,
          1024,
        );
      }
      const prefixCanvas = created.find((c) => c.width === 1024 && c.height === 1024)!;
      paintItemLayer(full.ctx as unknown as CanvasRenderingContext2D, { ...base, points: pts }, view, true);

      const collectCmds = (ctx: RegionCtx) =>
        ctx.log.filter((e) => e.op === "fill").flatMap((e) => e.args[0] as (string | number)[][]);
      const actual = collectCmds(prefixCanvas.ctx).concat(collectCmds(target.ctx));
      const expected = collectCmds(full.ctx);
      assert.ok(expected.length > 200);
      assert.deepEqual(actual, expected, `${tool} incremental hulls match full paintItemLayer identically`);
      cache.destroy();
    }

    // Mono (fineliner without halo/dash/head).
    created.length = 0;
    const target = new RegionCanvas();
    target.width = 1024;
    target.height = 1024;
    const full = new RegionCanvas();
    full.width = 1024;
    full.height = 1024;
    const mono = makeItem({ id: "mono_exact", tool: "fineliner", size: 4, style: {} });
    const cache = new LiveStrokeCache();
    for (let count = 10; count <= 70; count += 10) {
      target.ctx.log.length = 0;
      cache.update(
        target.ctx as unknown as CanvasRenderingContext2D,
        { ...mono, points: pts.slice(0, count * 3) },
        view,
        1024,
        1024,
      );
    }
    const prefixCanvas = created.find((c) => c.width === 1024 && c.height === 1024)!;
    paintItemLayer(full.ctx as unknown as CanvasRenderingContext2D, { ...mono, points: pts }, view, true);

    const quadCmds = (ctx: RegionCtx) =>
      ctx.log
        .filter((e) => e.op === "stroke")
        .flatMap((e) => (e.args[0] as (string | number)[][]).filter((c) => c[0] === "Q" || c[0] === "L"));
    assert.deepEqual(
      quadCmds(prefixCanvas.ctx).concat(quadCmds(target.ctx)),
      quadCmds(full.ctx),
      "fineliner incremental quadratic segments match full centerPath identically",
    );
    cache.destroy();
  });

  it("matches full perfect-freehand outline vertices for ink brushes (pen, pressure, marker, and dynamics)", (t) => {
    const created: RegionCanvas[] = [];
    installStubs(t, created);
    // Include a sharp reversal corner to test sharp-corner fan parity as well.
    const pts = makeWavePoints(60);
    for (let i = 0; i < 20; i++) {
      pts.push(600 - i * 4, 420 + i * 3, 0.35 + (i % 5) * 0.12);
    }
    const view = { scale: 1, ox: 0, oy: 0 };
    const cases: { tool: BrushId; size: number; style?: ScribbleItem["style"] }[] = [
      { tool: "pen", size: 6 },
      { tool: "pressure", size: 8 },
      { tool: "marker", size: 10 },
      {
        tool: "pressure",
        size: 8,
        style: { brush: { dyn: { size: { lo: 0.3, hi: 1.5, src: [{ s: "p", c: "lin" }] } } } },
      },
    ];

    const extractQuadVerts = (ctx: RegionCtx): Set<string> => {
      const set = new Set<string>();
      for (const e of ctx.log) {
        if (e.op !== "fill") continue;
        for (const cmd of e.args[0] as (string | number)[][]) {
          if (cmd[0] === "Q") {
            set.add(`${(cmd[1] as number).toFixed(4)},${(cmd[2] as number).toFixed(4)}`);
          }
        }
      }
      return set;
    };

    for (const cfg of cases) {
      created.length = 0;
      const target = new RegionCanvas();
      target.width = 1024;
      target.height = 1024;
      const full = new RegionCanvas();
      full.width = 1024;
      full.height = 1024;
      const base = makeItem({
        id: `ink_exact_${cfg.tool}_${cfg.style ? "dyn" : "base"}`,
        tool: cfg.tool,
        size: cfg.size,
        style: cfg.style ?? {},
      });
      const cache = new LiveStrokeCache();
      for (let count = 10; count <= 80; count += 10) {
        target.ctx.log.length = 0;
        cache.update(
          target.ctx as unknown as CanvasRenderingContext2D,
          { ...base, points: pts.slice(0, count * 3) },
          view,
          1024,
          1024,
        );
      }
      assert.equal(cache.lastStats!.mode, "incremental", `${cfg.tool} stayed incremental`);
      const prefixCanvas = created.find((c) => c.width === 1024 && c.height === 1024)!;
      assert.ok(prefixCanvas, `${cfg.tool} committed prefix chunks`);

      paintItemLayer(full.ctx as unknown as CanvasRenderingContext2D, { ...base, points: pts }, view, true);
      const actualVerts = new Set([...extractQuadVerts(prefixCanvas.ctx), ...extractQuadVerts(target.ctx)]);
      const expectedVerts = extractQuadVerts(full.ctx);
      // Every single outer outline vertex produced by perfect-freehand must be present in the incremental chunks + tail!
      const missing = [...expectedVerts].filter((v) => !actualVerts.has(v));
      assert.ok(expectedVerts.size > 100, `${cfg.tool} produced outline vertices`);
      assert.deepEqual(missing, [], `${cfg.tool} incremental outline matches every perfect-freehand vertex`);
      cache.destroy();
    }
  });

  it("retains full redraw without allocating liveCache for ineligible brushes and resets cleanly on zoom tier change", (t) => {
    installStubs(t);
    const store = new ItemStore();
    const sprites = new SpriteSet();
    const pts = makeWavePoints(60);

    // Ineligible brushes never allocate liveCache.
    for (const tool of ["pencil", "soft", "watercolor", "neon"] as BrushId[]) {
      const item = makeItem({ id: `inelig_${tool}`, tool, size: 10, points: pts.slice(0, 30 * 3) });
      sprites.put(store.put(item, "live"));
      sprites.frame({ now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity });
      sprites.put(store.put({ ...item, points: pts }, "live"));
      sprites.frame({ now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity });
      assert.equal(sprites.liveStats(item.id), null, `${tool} does not use incremental liveCache`);
      sprites.remove(item.id);
    }

    // Zoom tier / scale change mid-stroke cleanly re-renders at the new scale and resumes incremental mode.
    const pen = makeItem({ id: "zoom_pen", tool: "pen", size: 6, points: pts.slice(0, 40 * 3) });
    sprites.put(store.put(pen, "live"));
    sprites.frame({ now: 1_000_000, scale: 1, tolerance: 0, view: null, deadline: Infinity });
    sprites.put(store.put({ ...pen, points: pts.slice(0, 50 * 3) }, "live"));
    sprites.frame({ now: 1_000_000, scale: 2, tolerance: 0, view: null, deadline: Infinity });
    assert.equal(sprites.liveStats(pen.id)!.mode, "full", "scale change triggers full rebuild");
    sprites.put(store.put({ ...pen, points: pts }, "live"));
    sprites.frame({ now: 1_000_000, scale: 2, tolerance: 0, view: null, deadline: Infinity });
    assert.equal(sprites.liveStats(pen.id)!.mode, "incremental", "resumes incremental mode at new scale");
    sprites.destroy();
  });
});
