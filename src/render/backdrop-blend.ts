import type { LayerBlend } from "../core/layers.ts";
import { NATIVE_GPU_BLENDS } from "../core/layers.ts";
import { detectBackdropBlendSupport } from "../foundry/compat.ts";

/**
 * Stage 4 WebGL backdrop blend filter for plane-level advanced W3C blend modes
 * (`overlay`, `darken`, `lighten`, `color-dodge`, `color-burn`, `hard-light`,
 * `soft-light`, `difference`, `exclusion`, `hue`, `saturation`, `color`, `luminosity`).
 *
 * Inspired by pixijs-userland/picture's BlendFilter + backdrop copy approach,
 * implemented directly against PIXI v7's global `PIXI.Filter` without external
 * bundler dependencies, with capability probing and safe fallback.
 *
 * Note: WebGL framebuffer copy inside Foundry's primary group has not yet been
 * verified in a real Foundry v13/v14 instance and is gated behind the opt-in
 * client setting `advancedBlend` (default false).
 */

const BLEND_MODE_ID: Record<Exclude<LayerBlend, "pass" | "normal" | "multiply" | "screen" | "add">, number> = {
  overlay: 1,
  darken: 2,
  lighten: 3,
  "color-dodge": 4,
  "color-burn": 5,
  "hard-light": 6,
  "soft-light": 7,
  difference: 8,
  exclusion: 9,
  hue: 10,
  saturation: 11,
  color: 12,
  luminosity: 13,
};

const FRAGMENT_SRC = `
precision highp float;
varying vec2 vTextureCoord;
uniform sampler2D uSampler;
uniform sampler2D uBackdrop;
uniform vec2 uBackdropSize;
uniform bool uUseBackdrop;
uniform float uAlpha;
uniform int uMode;

float lum(vec3 c) { return dot(c, vec3(0.3, 0.59, 0.11)); }
float sat(vec3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }

vec3 clipColor(vec3 c) {
  float l = lum(c);
  float n = min(c.r, min(c.g, c.b));
  float x = max(c.r, max(c.g, c.b));
  if (n < 0.0) c = l + (c - l) * l / max(1e-5, l - n);
  if (x > 1.0) c = l + (c - l) * (1.0 - l) / max(1e-5, x - l);
  return c;
}

vec3 setLum(vec3 c, float l) {
  return clipColor(c + (l - lum(c)));
}

vec3 setSat(vec3 c, float s) {
  float cmin = min(c.r, min(c.g, c.b));
  float cmax = max(c.r, max(c.g, c.b));
  if (cmax <= cmin) return vec3(0.0);
  return (c - cmin) * (s / (cmax - cmin));
}

float softLight(float b, float s) {
  if (s <= 0.5) return b - (1.0 - 2.0 * s) * b * (1.0 - b);
  float d = b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(b);
  return b + (2.0 * s - 1.0) * (d - b);
}

float dodge(float b, float s) {
  if (b <= 0.0) return 0.0;
  if (s >= 1.0) return 1.0;
  return min(1.0, b / max(1e-5, 1.0 - s));
}

float burn(float b, float s) {
  if (b >= 1.0) return 1.0;
  if (s <= 0.0) return 0.0;
  return 1.0 - min(1.0, (1.0 - b) / max(1e-5, s));
}

vec3 blendRGB(vec3 b, vec3 s, int mode) {
  if (mode == 1) return mix(2.0 * b * s, 1.0 - 2.0 * (1.0 - b) * (1.0 - s), step(0.5, b));
  if (mode == 2) return min(b, s);
  if (mode == 3) return max(b, s);
  if (mode == 4) return vec3(dodge(b.r, s.r), dodge(b.g, s.g), dodge(b.b, s.b));
  if (mode == 5) return vec3(burn(b.r, s.r), burn(b.g, s.g), burn(b.b, s.b));
  if (mode == 6) return mix(2.0 * b * s, 1.0 - 2.0 * (1.0 - b) * (1.0 - s), step(0.5, s));
  if (mode == 7) return vec3(softLight(b.r, s.r), softLight(b.g, s.g), softLight(b.b, s.b));
  if (mode == 8) return abs(b - s);
  if (mode == 9) return b + s - 2.0 * b * s;
  if (mode == 10) return setLum(setSat(s, sat(b)), lum(b));
  if (mode == 11) return setLum(setSat(b, sat(s)), lum(b));
  if (mode == 12) return setLum(s, lum(b));
  if (mode == 13) return setLum(b, lum(s));
  return s;
}

void main(void) {
  vec4 src = texture2D(uSampler, vTextureCoord) * uAlpha;
  if (!uUseBackdrop) {
    gl_FragColor = src;
    return;
  }
  // The copied texture has the framebuffer's origin and physical pixel dimensions.
  vec2 backUv = gl_FragCoord.xy / uBackdropSize;
  vec4 dst = texture2D(uBackdrop, backUv);
  if (src.a <= 0.0) {
    gl_FragColor = dst;
    return;
  }
  vec3 cs = src.rgb / max(1e-5, src.a);
  vec3 cb = dst.a > 0.0 ? dst.rgb / dst.a : vec3(0.0);
  vec3 blended = blendRGB(cb, cs, uMode);
  float ao = src.a + dst.a * (1.0 - src.a);
  vec3 rgb = (1.0 - src.a) * dst.rgb + (1.0 - dst.a) * src.rgb + src.a * dst.a * blended;
  gl_FragColor = vec4(rgb, ao);
}
`;

export function isAdvancedBlend(blend: LayerBlend): boolean {
  return blend !== "pass" && !NATIVE_GPU_BLENDS.has(blend);
}

/**
 * Create a PIXI v7 WebGL backdrop blend filter for an advanced W3C blend mode,
 * or `null` if the mode is native or backdrop copy is unsupported.
 */
export function createBackdropBlendFilter(
  blend: LayerBlend,
  alpha: number,
  renderer?: PIXI.Renderer,
): PIXI.Filter | null {
  if (!isAdvancedBlend(blend)) return null;
  if (!detectBackdropBlendSupport(renderer)) return null;
  const modeId = BLEND_MODE_ID[blend as keyof typeof BLEND_MODE_ID];
  if (!modeId) return null;

  const pixi = (globalThis as { PIXI?: any }).PIXI;
  if (!pixi?.Filter || !pixi?.RenderTexture || pixi.BLEND_MODES?.NONE === undefined) return null;

  const filter = new pixi.Filter(undefined, FRAGMENT_SRC, {
    uAlpha: alpha,
    uMode: modeId,
    uBackdrop: pixi.Texture.EMPTY,
    uBackdropSize: new Float32Array([1, 1]),
    uUseBackdrop: false,
  }) as PIXI.Filter & {
    _backdropTex?: any;
    setBlend?(b: LayerBlend, a: number): void;
  };

  // Override apply() to snapshot the current framebuffer into a pooled RenderTexture before blending.
  filter.apply = function (filterManager: any, input: any, output: any, clearMode: number) {
    const renderer = filterManager.renderer;
    const gl: WebGLRenderingContext | undefined = renderer?.gl;
    const target = output?.baseTexture;
    this.uniforms.uUseBackdrop = false;
    this.blendMode = pixi.BLEND_MODES.NORMAL;
    if (!gl || gl.isContextLost() || (target?.framebuffer?.multisample ?? 0) > 0) {
      filterManager.applyFilter(this, input, output, clearMode);
      return;
    }
    const w = target ? target.realWidth : gl.drawingBufferWidth;
    const h = target ? target.realHeight : gl.drawingBufferHeight;
    if (!(w > 0 && h > 0) || Math.max(w, h) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) {
      filterManager.applyFilter(this, input, output, clearMode);
      return;
    }
    if (!filter._backdropTex || filter._backdropTex.width !== w || filter._backdropTex.height !== h) {
      filter._backdropTex?.destroy(true);
      filter._backdropTex = pixi.RenderTexture.create({ width: w, height: h, resolution: 1 });
    }
    const bt = filter._backdropTex.baseTexture;
    // Bind target framebuffer and copy pixels into backdrop texture.
    filterManager.bindAndClear(output, pixi.CLEAR_MODES.BLEND);
    renderer.texture.bind(bt, 0);
    gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, w, h);
    this.uniforms.uBackdrop = filter._backdropTex;
    this.uniforms.uBackdropSize[0] = w;
    this.uniforms.uBackdropSize[1] = h;
    this.uniforms.uUseBackdrop = true;
    // The shader returns the composed backdrop as well as the source.
    this.blendMode = pixi.BLEND_MODES.NONE;
    filterManager.applyFilter(this, input, output, clearMode);
  };

  filter.setBlend = (b: LayerBlend, a: number) => {
    const nextId = BLEND_MODE_ID[b as keyof typeof BLEND_MODE_ID];
    if (nextId) filter.uniforms.uMode = nextId;
    filter.uniforms.uAlpha = a;
  };

  return filter;
}

export function destroyBackdropFilter(filter: PIXI.Filter | null | undefined): void {
  const f = filter as (PIXI.Filter & { _backdropTex?: { destroy(b: boolean): void } }) | null | undefined;
  if (f?._backdropTex) {
    f._backdropTex.destroy(true);
    f._backdropTex = undefined;
  }
}
