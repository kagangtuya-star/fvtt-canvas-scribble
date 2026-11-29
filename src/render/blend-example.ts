import { isolateOffscreenDraw, pixiLayerBlendMode } from "../foundry/compat.ts";
import { createBackdropBlendFilter, destroyBackdropFilter } from "./backdrop-blend.ts";
import { w3cCompositeOver } from "./composite2d.ts";

export const EXAMPLE_MODES = ["overlay", "soft-light", "color"] as const;
export type ExampleBlend = (typeof EXAMPLE_MODES)[number];
export const BENCHMARK_BLEND: ExampleBlend = "overlay";
const ALPHA = 0.8;
const W = 192;
const H = 112;

function makeCanvas(width = W, height = H): HTMLCanvasElement {
  return Object.assign(document.createElement("canvas"), { width, height });
}

/** Fixed map-like colour fields and ink; identical inputs in every render and preview. */
function makeExample() {
  const base = makeCanvas();
  const ink = makeCanvas();
  const b = base.getContext("2d")!;
  const s = ink.getContext("2d")!;
  const colors = ["#243f4f", "#497c88", "#96aa89", "#e2c795", "#90705e", "#463746"];
  for (let i = 0; i < colors.length; i++) {
    b.fillStyle = colors[i]!;
    b.fillRect(i * 32, 0, 32, H);
  }
  b.fillStyle = "#ffffff29";
  for (let x = 0; x < W; x += 8) for (let y = 0; y < H; y += 8) b.fillRect(x, y, 1, 1);
  b.strokeStyle = "#171f2e55";
  b.lineWidth = 1;
  for (let i = 0; i < 5; i++) {
    b.beginPath();
    b.ellipse(95, 50, 30 + i * 14, 12 + i * 7, -0.24, 0, 2 * Math.PI);
    b.stroke();
  }
  s.lineCap = "round";
  s.lineWidth = 22;
  const pigment = s.createLinearGradient(12, 0, 178, 0);
  pigment.addColorStop(0, "#f2ba41");
  pigment.addColorStop(0.54, "#f66466");
  pigment.addColorStop(1, "#a243fc");
  s.strokeStyle = pigment;
  s.beginPath();
  s.moveTo(17, 77);
  s.bezierCurveTo(52, 30, 72, 76, 96, 56);
  s.bezierCurveTo(118, 38, 139, 77, 175, 31);
  s.stroke();
  s.strokeStyle = "#66e6bd";
  s.lineWidth = 5;
  s.beginPath();
  s.moveTo(31, 92);
  s.quadraticCurveTo(83, 62, 142, 88);
  s.stroke();
  return { base, ink };
}

export function createBlendWorkload(renderer: PIXI.Renderer, width: number, height: number, mode: ExampleBlend) {
  const filter = createBackdropBlendFilter(mode, ALPHA, renderer);
  if (!filter) return null;
  const cleanup: (() => void)[] = [
    () => {
      destroyBackdropFilter(filter);
      filter.destroy?.();
    },
  ];
  const destroy = () => {
    while (cleanup.length) cleanup.pop()!();
  };
  try {
    const { base, ink } = makeExample();
    const stage = new PIXI.Container();
    cleanup.push(() => stage.destroy({ children: true }));
    const target = PIXI.RenderTexture.create({ width, height, resolution: 1, multisample: 0 });
    cleanup.push(() => target.destroy(true));
    const add = (source: HTMLCanvasElement) => {
      const texture = new PIXI.Texture(new PIXI.BaseTexture(source));
      // Sprites do not own their textures; dispose them explicitly.
      cleanup.unshift(() => texture.destroy(true));
      const sprite = stage.addChild(new PIXI.Sprite(texture));
      sprite.width = width;
      sprite.height = height;
      return sprite;
    };
    add(base);
    const stroke = add(ink);
    stroke.filterArea = new PIXI.Rectangle(0, 0, width, height);
    const pass = isolateOffscreenDraw(renderer, stage, target);
    if (!pass) {
      destroy();
      return null;
    }
    cleanup.push(() => pass.destroy());
    const filtered = [filter];
    return {
      draw<T>(enabled: boolean, submit: (draw: () => void) => T): T {
        stroke.alpha = enabled ? 1 : ALPHA;
        stroke.blendMode = pixiLayerBlendMode(enabled ? "normal" : mode);
        stroke.filters = enabled ? filtered : null;
        filter.uniforms.uUseBackdrop = false;
        const result = pass.draw(submit);
        if (enabled && filter.uniforms.uUseBackdrop !== true) throw new Error("Backdrop filter fell back");
        return result;
      },
      destroy,
    };
  } catch (error) {
    destroy();
    throw error;
  }
}

export function drawBlendPreview(
  mode: ExampleBlend,
  off: HTMLCanvasElement,
  on: HTMLCanvasElement,
  renderer?: PIXI.Renderer,
): boolean {
  off.width = on.width = W;
  off.height = on.height = H;
  const a = off.getContext("2d")!;
  const b = on.getContext("2d")!;
  const gl = renderer?.gl;
  if (renderer && gl && !document.hidden && !gl.isContextLost()) {
    try {
      const work = createBlendWorkload(renderer, W, H, mode);
      if (work) {
        try {
          for (const [enabled, ctx] of [
            [false, a],
            [true, b],
          ] as const) {
            const image = ctx.createImageData(W, H);
            work.draw(enabled, (draw) => {
              draw();
              gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(image.data.buffer));
              if (gl.getError() !== gl.NO_ERROR) throw new Error("Preview could not be read");
            });
            ctx.putImageData(image, 0, 0);
          }
          return true;
        } finally {
          work.destroy();
        }
      }
    } catch {
      // The deterministic W3C reference is available even without a working WebGL filter.
    }
  }
  const { base, ink } = makeExample();
  const source = ink.getContext("2d")!.getImageData(0, 0, W, H).data;
  a.drawImage(base, 0, 0);
  a.globalAlpha = ALPHA;
  a.drawImage(ink, 0, 0);
  a.globalAlpha = 1;
  b.drawImage(base, 0, 0);
  const image = b.getImageData(0, 0, W, H);
  for (let i = 0; i < source.length; i += 4) {
    if (source[i + 3] === 0) continue;
    const px = w3cCompositeOver(
      [image.data[i]! / 255, image.data[i + 1]! / 255, image.data[i + 2]! / 255, 1],
      [source[i]! / 255, source[i + 1]! / 255, source[i + 2]! / 255, (source[i + 3]! * ALPHA) / 255],
      mode,
    );
    for (let channel = 0; channel < 3; channel++) image.data[i + channel] = px[channel]! * 255;
  }
  b.putImageData(image, 0, 0);
  return false;
}
