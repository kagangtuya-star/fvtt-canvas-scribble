import { MODULE_ID } from "../constants.ts";
import type { LayerBlend } from "../core/layers.ts";
import { NATIVE_GPU_BLENDS } from "../core/layers.ts";

/**
 * Every version-dependent call goes through this file (see docs/COMPATIBILITY.md).
 * Supported: Foundry VTT v13 and v14.
 */

/** Major version ("generation") of the running core. */
export function generation(): number {
  return game.release?.generation ?? Number.parseInt(String(game.version ?? "13"), 10);
}

/**
 * Update data that deletes `key` from the object at `path`.
 * v14 deprecates the `-=` key prefix in favour of the `_del` operator.
 */
export function deletion(path: string, key: string): Record<string, unknown> {
  const [field, value] = deletionField(key);
  return { [`${path}.${field}`]: value };
}

/** A deletion entry suitable for an inner object in a document update. */
export function deletionField(key: string): [string, unknown] {
  const del = (globalThis as { _del?: unknown })._del;
  if (del !== undefined && generation() >= 14) return [key, del];
  return [`-=${key}`, null];
}

/** Id of the scene level being viewed (v14 scene levels), or `undefined`. */
export function viewedLevel(): string | undefined {
  const level = (canvas as { level?: { id?: string } | null }).level;
  return typeof level?.id === "string" ? level.id : undefined;
}

/** The InteractionLayer base class. */
export function interactionLayerClass(): InteractionLayerClass {
  return foundry.canvas.layers.InteractionLayer;
}

/** The core user role constants. */
export function userRoles(): { PLAYER: number; TRUSTED: number; ASSISTANT: number; GAMEMASTER: number } {
  return CONST.USER_ROLES;
}

/** A user's colour as `#rrggbb`. */
export function userColor(user: FoundryUser | undefined): string {
  const c = user?.color;
  const text = typeof c === "string" ? c : (c?.css ?? c?.toString?.() ?? "");
  return /^#[0-9a-f]{6}$/i.test(text) ? text.toLowerCase() : "#e0483e";
}

/** Whether a user is the active GM who performs Scene writes for others. */
export function activeGM(): FoundryUser | null {
  return game.users.activeGM ?? null;
}

/** Confirmation dialog (DialogV2 in both v13 and v14). Resolves `false` when dismissed. */
export async function confirm(title: string, content: string, yesLabel: string): Promise<boolean> {
  const DialogV2 = foundry.applications?.api?.DialogV2;
  if (!DialogV2) return window.confirm(`${title}\n\n${content.replace(/<[^>]+>/g, "")}`);
  try {
    const result = await DialogV2.confirm({
      window: { title, icon: "fa-solid fa-triangle-exclamation" },
      content,
      rejectClose: false,
      modal: true,
      yes: { label: yesLabel, icon: "fa-solid fa-trash", default: false },
      no: { default: true },
    });
    return result === true;
  } catch {
    return false;
  }
}

/** Escape text for HTML templates. */
export function escapeHTML(text: string): string {
  const esc = foundry.utils?.escapeHTML;
  if (esc) return esc(text);
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Whether a v13+ scene-controls record API is present (`getSceneControlButtons` gets an object). */
export function controlsAreRecord(controls: unknown): controls is Record<string, unknown> {
  return !!controls && typeof controls === "object" && !Array.isArray(controls);
}

/** Map a CanvasScribble blend mode to the active PIXI version's Sprite `blendMode`. */
export function pixiBlendMode(blend: "normal" | "multiply" | "screen" | "overlay" | "lighter"): number | string {
  const bm = (globalThis as { PIXI?: { BLEND_MODES?: Record<string, number> } }).PIXI?.BLEND_MODES;
  if (bm) {
    switch (blend) {
      case "multiply":
        return bm.MULTIPLY ?? 2;
      case "screen":
        return bm.SCREEN ?? 3;
      case "overlay":
        return bm.OVERLAY ?? bm.NORMAL ?? 0;
      case "lighter":
        return bm.ADD ?? 1;
      default:
        return bm.NORMAL ?? 0;
    }
  }
  // PIXI v8 string blend modes
  return blend === "lighter" ? "add" : blend;
}

const PIXI_BLEND_KEY: Record<Exclude<LayerBlend, "pass">, string> = {
  normal: "NORMAL",
  multiply: "MULTIPLY",
  screen: "SCREEN",
  add: "ADD",
  overlay: "OVERLAY",
  darken: "DARKEN",
  lighten: "LIGHTEN",
  "color-dodge": "COLOR_DODGE",
  "color-burn": "COLOR_BURN",
  "hard-light": "HARD_LIGHT",
  "soft-light": "SOFT_LIGHT",
  difference: "DIFFERENCE",
  exclusion: "EXCLUSION",
  hue: "HUE",
  saturation: "SATURATION",
  color: "COLOR",
  luminosity: "LUMINOSITY",
};

/**
 * Map a LayerBlend to a PIXI Sprite/Filter blendMode.
 * On WebGL, only normal/multiply/screen/add are native; advanced blends fall back to NORMAL
 * unless handled by Canvas2D segments or BackdropBlendFilter.
 * On PIXI's Canvas2D renderer, all 16 W3C modes map directly to globalCompositeOperation.
 */
export function pixiLayerBlendMode(blend: LayerBlend, isCanvasRenderer = false): number | string {
  const b = blend === "pass" ? "normal" : blend;
  const bm = (globalThis as { PIXI?: { BLEND_MODES?: Record<string, number> } }).PIXI?.BLEND_MODES;
  if (bm) {
    if (NATIVE_GPU_BLENDS.has(b) || isCanvasRenderer) {
      const key = PIXI_BLEND_KEY[b];
      if (key && bm[key] !== undefined) return bm[key]!;
    }
    return bm.NORMAL ?? 0;
  }
  return NATIVE_GPU_BLENDS.has(b) || isCanvasRenderer ? b : "normal";
}

/** True when the active PIXI renderer is WebGL (as opposed to PIXI's Canvas2D renderer). */
export function isWebGLRenderer(): boolean {
  return !!canvasRenderer()?.gl;
}

export const canvasRenderer = (): PIXI.Renderer | undefined =>
  (globalThis as { canvas?: FoundryCanvas }).canvas?.app?.renderer;

/** SettingsConfig instantiates and renders an ApplicationV2 for submenu entries. */
export function registerClientMenu(
  key: string,
  labels: { name: string; label: string; hint: string; icon: string },
  open: () => void,
): void {
  const ApplicationV2 = foundry.applications?.api?.ApplicationV2 ?? class {};
  game.settings.registerMenu(MODULE_ID, key, {
    ...labels,
    restricted: false,
    type: class extends ApplicationV2 {
      async render() {
        open();
        return this;
      }
    },
  });
}

/** Create a PIXI.AlphaFilter for isolated group/hot-layer opacity, or null if unavailable. */
export function createAlphaFilter(alpha: number, blendMode?: number | string): PIXI.AlphaFilter | null {
  const Ctor = (globalThis as { PIXI?: { AlphaFilter?: typeof PIXI.AlphaFilter } }).PIXI?.AlphaFilter;
  if (!Ctor) return null;
  const filter = new Ctor(alpha);
  if (blendMode !== undefined) filter.blendMode = blendMode;
  return filter;
}

/**
 * Probe whether WebGL backdrop-copy blending is supported on the running renderer.
 * Requires a live WebGL context with copyTexSubImage2D, PIXI.Filter, and readable framebuffer.
 */
export function detectBackdropBlendSupport(renderer = canvasRenderer()): boolean {
  const pixi = (globalThis as { PIXI?: { Filter?: unknown } }).PIXI;
  const r = renderer as (PIXI.Renderer & { options?: { useContextAlpha?: boolean } }) | undefined;
  const gl = r?.gl;
  if (!pixi?.Filter || !gl || gl.isContextLost()) return false;
  if (typeof gl.copyTexSubImage2D !== "function") return false;
  // Main framebuffer cannot safely copyTex when context alpha is explicitly disabled on some drivers.
  if (r?.options?.useContextAlpha === false) return false;
  return true;
}

interface TexturePool {
  createTexture(...args: number[]): PIXI.RenderTexture;
  setScreenSize(size: { width: number; height: number }): void;
}

interface FilterSystem {
  defaultFilterStack: unknown[];
  texturePool: TexturePool;
  quad: { destroy(): void };
  quadUv: { destroy(): void };
  destroy(): void;
}

interface OffscreenStage extends PIXI.Container {
  enableTempParent(): PIXI.Container | null;
  disableTempParent(parent: PIXI.Container | null): void;
  updateTransform(): void;
  render(renderer: PIXI.Renderer): void;
}

/** A PIXI 7 draw without renderer prerender/postrender hooks or the scene's filter pool. */
export function isolateOffscreenDraw(renderer: PIXI.Renderer, stage: PIXI.Container, target: PIXI.RenderTexture) {
  type Batch = object;
  type Frame = PIXI.Rectangle & { clone(): PIXI.Rectangle; copyFrom(frame: PIXI.Rectangle): void };
  const r = renderer as PIXI.Renderer & {
    filter?: FilterSystem;
    renderTexture?: {
      current: PIXI.RenderTexture | null;
      sourceFrame: Frame;
      destinationFrame: Frame;
      bind(target: PIXI.RenderTexture | null, source?: PIXI.Rectangle, destination?: PIXI.Rectangle): void;
      clear(color: number[]): void;
    };
    projection?: { transform: PIXI.Matrix | null };
    batch?: { currentRenderer: Batch; flush(): void; setObjectRenderer(batch: Batch): void };
    plugins?: { batch?: { _flushId: number; onPrerender(): void } };
    state?: {
      stateId: number;
      blendMode: number;
      polygonOffset: number;
      set(state: { data: number; blendMode: number; polygonOffset: number }): void;
    };
    shader?: { reset(): void };
    geometry?: { reset(): void };
  };
  const pixi = globalThis as unknown as { PIXI?: { FilterSystem?: new (r: PIXI.Renderer) => FilterSystem } };
  const Filter = pixi.PIXI?.FilterSystem;
  const { renderTexture, projection, batch, state, gl } = r;
  const sprites = r.plugins?.batch;
  if (!Filter || !renderTexture || !projection || !batch || !sprites || !state || !r.filter || !gl) return null;

  const tree = stage as OffscreenStage;
  const filters = new Filter(r);
  const pool = filters.texturePool;
  pool.setScreenSize(target);
  const textures = new Set<PIXI.RenderTexture>();
  const createTexture = pool.createTexture;
  pool.createTexture = function (...args) {
    const texture = createTexture.apply(this, args);
    textures.add(texture);
    return texture;
  };
  return {
    draw<T>(submit: (draw: () => void) => T): T {
      const previousFilter = r.filter;
      if (previousFilter?.defaultFilterStack.length !== 1 || gl.isContextLost())
        throw new Error("Renderer busy or lost");
      const current = renderTexture.current;
      const src = renderTexture.sourceFrame.clone();
      const dst = renderTexture.destinationFrame.clone();
      const transform = projection.transform;
      const objectRenderer = batch.currentRenderer;
      const parent = tree.enableTempParent();
      try {
        tree.updateTransform();
      } finally {
        tree.disableTempParent(parent);
      }
      batch.flush();
      const savedState = { data: state.stateId, blendMode: state.blendMode, polygonOffset: state.polygonOffset };
      const flushId = sprites._flushId;
      try {
        r.filter = filters;
        projection.transform = null;
        // Reset only PIXI's sprite batch pool index, without emitting a scene prerender event.
        sprites.onPrerender();
        return submit(() => {
          renderTexture.bind(target);
          renderTexture.clear([0, 0, 0, 0]);
          try {
            tree.render(r);
          } finally {
            if (!gl.isContextLost()) batch.flush();
          }
        });
      } finally {
        r.filter = previousFilter;
        projection.transform = transform;
        sprites._flushId = flushId;
        if (!gl.isContextLost()) {
          renderTexture.bind(current, src, dst);
          // Refresh the shader and VAO before restarting the previously active batch.
          r.shader?.reset();
          r.geometry?.reset();
          batch.setObjectRenderer(objectRenderer);
          state.set(savedState);
        } else {
          renderTexture.current = current;
          renderTexture.sourceFrame.copyFrom(src);
          renderTexture.destinationFrame.copyFrom(dst);
        }
      }
    },
    destroy() {
      filters.destroy();
      filters.quad.destroy();
      filters.quadUv.destroy();
      // Includes a texture still checked out if the filter threw during rendering.
      for (const texture of textures) texture.destroy(true);
      textures.clear();
    },
  };
}

/** The FilePicker API (`foundry.applications.apps.FilePicker` in v13/v14; the v12 global as a fallback). */
export function filePicker(): FilePickerStatic | null {
  const fp = foundry.applications?.apps?.FilePicker;
  const impl = fp?.implementation ?? fp ?? (globalThis as { FilePicker?: FilePickerStatic }).FilePicker;
  return impl && typeof impl.upload === "function" ? impl : null;
}

/** Id of the running world (bake files live under `worlds/<id>/`). */
export function worldId(): string | null {
  const id = game.world?.id;
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
}

/** URL of a file in the user data folder (honours a route prefix). */
export function dataUrl(path: string): string {
  const route = foundry.utils?.getRoute;
  return route ? route(path) : `/${path}`;
}

/**
 * Read one physical pixel of the next completed screen frame (PIXI 7 in v13/v14).
 * Reading inside postrender also works with preserveDrawingBuffer disabled.
 * Never extract primary or individual objects: that would bypass fog and composition.
 */
export function sampleCanvasPixel(
  cx: number,
  cy: number,
  signal?: AbortSignal,
): Promise<Uint8Array | Uint8ClampedArray | null> {
  const board = (globalThis as { canvas?: FoundryCanvas }).canvas;
  const app = board?.app;
  const renderer = app?.renderer;
  if (!board?.ready || !app || !renderer?.on || !renderer.off || signal?.aborted) return Promise.resolve(null);
  const scene = board.scene;
  const level = board.level?.id;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (pixel: Uint8Array | Uint8ClampedArray | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      renderer.off!("postrender", onRender);
      signal?.removeEventListener("abort", onAbort);
      resolve(pixel);
    };
    const onAbort = () => finish(null);
    const onRender = () => {
      if (
        (globalThis as { canvas?: FoundryCanvas }).canvas !== board ||
        !board.ready ||
        board.app !== app ||
        board.scene !== scene ||
        board.level?.id !== level
      ) {
        finish(null);
        return;
      }
      // Foundry also renders offscreen textures; those are not the displayed frame.
      if (renderer.renderingToScreen !== true) return;
      try {
        const view = app.view;
        const rect = view.getBoundingClientRect();
        if (
          !Number.isFinite(cx) ||
          !Number.isFinite(cy) ||
          rect.width <= 0 ||
          rect.height <= 0 ||
          view.width <= 0 ||
          view.height <= 0 ||
          cx < rect.left ||
          cy < rect.top ||
          cx >= rect.right ||
          cy >= rect.bottom
        ) {
          finish(null);
          return;
        }
        const px = Math.floor(((cx - rect.left) * view.width) / rect.width);
        const py = Math.floor(((cy - rect.top) * view.height) / rect.height);
        if (renderer.gl) {
          const res = renderer.resolution;
          if (renderer.gl.isContextLost() || !Number.isFinite(res) || res <= 0 || !renderer.extract) {
            finish(null);
            return;
          }
          // Extract's screen frame uses logical units and a bottom-left GL origin.
          // It binds the screen framebuffer and unpremultiplies alpha for us.
          const frame = new PIXI.Rectangle(px / res, (view.height - 1 - py) / res, 1 / res, 1 / res);
          finish(renderer.extract.pixels(undefined, frame));
        } else {
          // Canvas2D harness: getImageData uses physical pixels and a top-left origin.
          finish(view.getContext("2d")?.getImageData(px, py, 1, 1).data ?? null);
        }
      } catch {
        finish(null);
      }
    };
    // Paused rendering, a lost context or a background tab must not leave a pending pick.
    const timer = setTimeout(() => finish(null), 2000);
    signal?.addEventListener("abort", onAbort, { once: true });
    renderer.on!("postrender", onRender);
  });
}
