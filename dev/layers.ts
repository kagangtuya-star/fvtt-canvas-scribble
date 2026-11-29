import { STANDARD_LAYER_BLENDS } from "../src/core/layers.ts";
import type { LayerBlend } from "../src/core/layers.ts";
import { createBackdropBlendFilter, destroyBackdropFilter, isAdvancedBlend } from "../src/render/backdrop-blend.ts";
import { toCanvasLayerBlend, w3cCompositeOver } from "../src/render/composite2d.ts";

/**
 * Layer blend-mode parity matrix (`dev/layers.html`): compares Canvas2D native
 * `globalCompositeOperation` against the pure-TS W3C reference and the actual WebGL filter.
 */

const W = 96;
const H = 64;
const SX = 14;
const SY = 12;
const SW = W - SX * 2;
const SH = H - SY * 2;

function drawBackdrop(ctx: CanvasRenderingContext2D): void {
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, "rgba(217, 200, 162, 0.45)");
  g.addColorStop(0.5, "rgba(74, 120, 156, 0.85)");
  g.addColorStop(1, "#3b2336");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "rgba(235, 190, 80, 0.85)";
  ctx.beginPath();
  ctx.arc(W * 0.35, H * 0.5, 22, 0, Math.PI * 2);
  ctx.fill();
}

function drawSource(ctx: CanvasRenderingContext2D): void {
  const g = ctx.createLinearGradient(0, 0, W, 0);
  g.addColorStop(0, "rgba(220, 60, 50, 0.78)");
  g.addColorStop(0.5, "rgba(60, 195, 110, 0.78)");
  g.addColorStop(1, "rgba(70, 120, 235, 0.78)");
  ctx.fillStyle = g;
  ctx.fillRect(SX, SY, SW, SH);
}

function renderWithWebGL(base: HTMLCanvasElement, source: HTMLCanvasElement) {
  const globals = globalThis as { PIXI?: any; canvas?: unknown };
  const pixi = globals.PIXI;
  if (!pixi?.Renderer) return null;
  let renderer: any;
  try {
    renderer = new pixi.Renderer({
      width: W,
      height: H,
      resolution: 2,
      backgroundAlpha: 0,
      preserveDrawingBuffer: true,
    });
  } catch {
    return null;
  }
  const oldCanvas = globals.canvas;
  globals.canvas = { app: { renderer } };
  const crop = document.createElement("canvas");
  crop.width = SW;
  crop.height = SH;
  crop.getContext("2d")!.drawImage(source, SX, SY, SW, SH, 0, 0, SW, SH);
  const baseTexture = pixi.Texture.from(base, { scaleMode: pixi.SCALE_MODES.NEAREST });
  const sourceTexture = pixi.Texture.from(crop, { scaleMode: pixi.SCALE_MODES.NEAREST });
  const renderTexture = pixi.RenderTexture.create({ width: W, height: H, resolution: 2 });
  const stage = new pixi.Container();
  const stroke = new pixi.Sprite(sourceTexture);
  stroke.position.set(SX, SY);
  stage.addChild(new pixi.Sprite(baseTexture), stroke);
  const read = (view: HTMLCanvasElement) => {
    const result = document.createElement("canvas");
    result.width = W;
    result.height = H;
    const ctx = result.getContext("2d")!;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(view, 0, 0, W, H);
    return result;
  };
  return {
    draw(blend: LayerBlend) {
      const filter = createBackdropBlendFilter(blend, 1);
      if (!filter) return null;
      try {
        stroke.filters = [filter];
        renderer.render(stage);
        const main = read(renderer.view);
        renderer.render(stage, { renderTexture, clear: true });
        return { main, offscreen: read(renderer.extract.canvas(renderTexture)) };
      } finally {
        stroke.filters = null;
        destroyBackdropFilter(filter);
        (filter as unknown as { destroy?(): void }).destroy?.();
      }
    },
    destroy() {
      stage.destroy({ children: true });
      baseTexture.destroy(true);
      sourceTexture.destroy(true);
      renderTexture.destroy(true);
      renderer.destroy(true);
      if (oldCanvas === undefined) delete globals.canvas;
      else globals.canvas = oldCanvas;
    },
  };
}

function renderMatrix(): void {
  const host = document.getElementById("matrix");
  if (!host) return;

  const baseCanvas = document.createElement("canvas");
  baseCanvas.width = W;
  baseCanvas.height = H;
  const bCtx = baseCanvas.getContext("2d")!;
  drawBackdrop(bCtx);
  const baseImg = bCtx.getImageData(0, 0, W, H).data;

  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = W;
  srcCanvas.height = H;
  const sCtx = srcCanvas.getContext("2d")!;
  drawSource(sCtx);
  const srcImg = sCtx.getImageData(0, 0, W, H).data;
  const gpu = renderWithWebGL(baseCanvas, srcCanvas);
  let gpuModes = 0;
  let worstGpuDiff = 0;
  let worstOffscreenDiff = 0;

  try {
    for (const blend of STANDARD_LAYER_BLENDS) {
      const c2d = document.createElement("canvas");
      c2d.width = W;
      c2d.height = H;
      const ctx = c2d.getContext("2d")!;
      ctx.drawImage(baseCanvas, 0, 0);
      ctx.globalCompositeOperation = toCanvasLayerBlend(blend);
      ctx.drawImage(srcCanvas, 0, 0);
      const got = ctx.getImageData(0, 0, W, H).data;

      const refCanvas = document.createElement("canvas");
      refCanvas.width = W;
      refCanvas.height = H;
      const rCtx = refCanvas.getContext("2d")!;
      const out = rCtx.createImageData(W, H);
      let maxDiff = 0;
      for (let i = 0; i < got.length; i += 4) {
        const dst: [number, number, number, number] = [
          baseImg[i]! / 255,
          baseImg[i + 1]! / 255,
          baseImg[i + 2]! / 255,
          baseImg[i + 3]! / 255,
        ];
        const src: [number, number, number, number] = [
          srcImg[i]! / 255,
          srcImg[i + 1]! / 255,
          srcImg[i + 2]! / 255,
          srcImg[i + 3]! / 255,
        ];
        const px = w3cCompositeOver(dst, src, blend);
        const r = Math.round(px[0] * 255);
        const g = Math.round(px[1] * 255);
        const b = Math.round(px[2] * 255);
        const a = Math.round(px[3] * 255);
        out.data[i] = r;
        out.data[i + 1] = g;
        out.data[i + 2] = b;
        out.data[i + 3] = a;
        maxDiff = Math.max(
          maxDiff,
          Math.abs(got[i]! - r),
          Math.abs(got[i + 1]! - g),
          Math.abs(got[i + 2]! - b),
          Math.abs(got[i + 3]! - a),
        );
      }
      rCtx.putImageData(out, 0, 0);

      const card = document.createElement("div");
      card.className = "card";
      card.innerHTML = `<h2><span>${blend}</span><span class="delta">2D Δ ${maxDiff}/255</span></h2>`;
      const pair = document.createElement("div");
      pair.className = "pair";
      const col1 = document.createElement("div");
      col1.className = "col";
      col1.append(c2d, Object.assign(document.createElement("span"), { textContent: "Canvas2D" }));
      const col2 = document.createElement("div");
      col2.className = "col";
      col2.append(refCanvas, Object.assign(document.createElement("span"), { textContent: "W3C Ref" }));
      pair.append(col1, col2);
      const gpuResult = gpu && isAdvancedBlend(blend) ? gpu.draw(blend) : null;
      if (gpuResult) {
        const gpuDiff = (canvas: HTMLCanvasElement) => {
          const pixels = canvas.getContext("2d")!.getImageData(0, 0, W, H).data;
          let diff = 0;
          for (let i = 0; i < pixels.length; i++) diff = Math.max(diff, Math.abs(pixels[i]! - out.data[i]!));
          return diff;
        };
        const diff = gpuDiff(gpuResult.main);
        const offscreenDiff = gpuDiff(gpuResult.offscreen);
        gpuModes++;
        worstGpuDiff = Math.max(worstGpuDiff, diff);
        worstOffscreenDiff = Math.max(worstOffscreenDiff, offscreenDiff);
        card.dataset.gpuDiff = String(diff);
        card.dataset.offscreenDiff = String(offscreenDiff);
        const col3 = document.createElement("div");
        col3.className = "col";
        col3.append(
          gpuResult.main,
          Object.assign(document.createElement("span"), { textContent: `WebGL Δ ${diff}/255` }),
        );
        pair.append(col3);
      }
      card.append(pair);
      host.append(card);
    }
  } finally {
    gpu?.destroy();
    const status = document.getElementById("gpu-status")!;
    status.textContent = gpuModes
      ? `WebGL: ${gpuModes} advanced modes, max Δ ${worstGpuDiff}/255 on canvas, ${worstOffscreenDiff}/255 offscreen (2× resolution).`
      : "WebGL backdrop filter unavailable in this browser.";
  }
}

renderMatrix();
