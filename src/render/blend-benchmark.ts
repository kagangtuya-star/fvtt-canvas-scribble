import { BENCHMARK_BLEND, createBlendWorkload } from "./blend-example.ts";
import { summarizeBlendSamples } from "./blend-samples.ts";
import type { BlendPair, BlendStatistics } from "./blend-samples.ts";

const MAX_PIXELS = 4096 * 2160;
const MAX_WAIT_MS = 3500;
const RETRY_DELAY_MS = 1500;
const PAIRS = 10;
const WARMUP_PAIRS = 3;

export type BlendBenchmarkResult =
  | BlendStatistics
  | {
      status: "unavailable";
      reason: "renderer" | "timer" | "size" | "timeout";
    }
  | { status: "failed" | "cancelled" };

const unavailable = (reason: Extract<BlendBenchmarkResult, { status: "unavailable" }>["reason"]) =>
  ({ status: "unavailable", reason }) as const;

interface TimerTicket {
  read(): number | null;
  destroy(): void;
}

interface Timer {
  disjoint(): boolean;
  record(draw: () => void): TimerTicket;
}

function timerFor(gl: WebGLRenderingContext | WebGL2RenderingContext): Timer | null {
  function makeTimer<Q>(api: {
    disjoint(): boolean;
    busy(): boolean;
    create(): Q | null;
    begin(query: Q): void;
    end(): void;
    ready(query: Q): boolean;
    read(query: Q): number;
    delete(query: Q): void;
  }): Timer {
    return {
      disjoint: api.disjoint,
      record(draw) {
        if (api.busy()) throw new Error("GPU timer already active");
        const query = api.create();
        if (!query) throw new Error("Could not allocate GPU timer query");
        try {
          api.begin(query);
          try {
            draw();
          } finally {
            api.end();
          }
        } catch (error) {
          api.delete(query);
          throw error;
        }
        return {
          read: () => (api.ready(query) ? api.read(query) / 1e6 : null),
          destroy: () => api.delete(query),
        };
      },
    };
  }

  if ("createQuery" in gl) {
    const ext = gl.getExtension("EXT_disjoint_timer_query_webgl2");
    if (!ext || !(Number(gl.getQuery(ext.TIME_ELAPSED_EXT, ext.QUERY_COUNTER_BITS_EXT)) > 0)) return null;
    const elapsed = ext.TIME_ELAPSED_EXT;
    return makeTimer({
      disjoint: () => Boolean(gl.getParameter(ext.GPU_DISJOINT_EXT)),
      busy: () => Boolean(gl.getQuery(elapsed, gl.CURRENT_QUERY)),
      create: () => gl.createQuery(),
      begin: (query) => gl.beginQuery(elapsed, query),
      end: () => gl.endQuery(elapsed),
      ready: (query) => gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE) === true,
      read: (query) => gl.getQueryParameter(query, gl.QUERY_RESULT),
      delete: (query) => gl.deleteQuery(query),
    });
  }

  const ext = gl.getExtension("EXT_disjoint_timer_query") as {
    GPU_DISJOINT_EXT: number;
    TIME_ELAPSED_EXT: number;
    QUERY_COUNTER_BITS_EXT: number;
    CURRENT_QUERY_EXT: number;
    QUERY_RESULT_AVAILABLE_EXT: number;
    QUERY_RESULT_EXT: number;
    createQueryEXT(): object | null;
    getQueryEXT(target: number, parameter: number): unknown;
    beginQueryEXT(target: number, query: object): void;
    endQueryEXT(target: number): void;
    getQueryObjectEXT(query: object, parameter: number): unknown;
    deleteQueryEXT(query: object): void;
  } | null;
  if (!ext || !(Number(ext.getQueryEXT(ext.TIME_ELAPSED_EXT, ext.QUERY_COUNTER_BITS_EXT)) > 0)) return null;
  const elapsed = ext.TIME_ELAPSED_EXT;
  return makeTimer({
    disjoint: () => Boolean(gl.getParameter(ext.GPU_DISJOINT_EXT)),
    busy: () => Boolean(ext.getQueryEXT(elapsed, ext.CURRENT_QUERY_EXT)),
    create: () => ext.createQueryEXT(),
    begin: (query) => ext.beginQueryEXT(elapsed, query),
    end: () => ext.endQueryEXT(elapsed),
    ready: (query) => ext.getQueryObjectEXT(query, ext.QUERY_RESULT_AVAILABLE_EXT) === true,
    read: (query) => Number(ext.getQueryObjectEXT(query, ext.QUERY_RESULT_EXT)),
    delete: (query) => ext.deleteQueryEXT(query),
  });
}

export function blendBenchmarkSize(renderer?: PIXI.Renderer): { width: number; height: number } | null {
  const gl = renderer?.gl;
  return gl && !gl.isContextLost() ? { width: gl.drawingBufferWidth, height: gl.drawingBufferHeight } : null;
}

function wait(signal: AbortSignal, delay: number): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const finish = () => {
      signal.removeEventListener("abort", finish);
      clearTimeout(id);
      resolve();
    };
    const id = setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function watchBlendContext(gl: WebGLRenderingContext | WebGL2RenderingContext, signal: AbortSignal, stop: () => void) {
  const checkVisibility = () => {
    if (document.hidden) stop();
  };
  signal.addEventListener("abort", stop, { once: true });
  document.addEventListener("visibilitychange", checkVisibility);
  gl.canvas.addEventListener("webglcontextlost", stop);
  return () => {
    signal.removeEventListener("abort", stop);
    document.removeEventListener("visibilitychange", checkVisibility);
    gl.canvas.removeEventListener("webglcontextlost", stop);
  };
}

export async function waitForBlendRetry(renderer: PIXI.Renderer | undefined, signal: AbortSignal): Promise<boolean> {
  const gl = renderer?.gl;
  if (!gl || signal.aborted || document.hidden || gl.isContextLost()) return false;
  const controller = new AbortController();
  const unwatch = watchBlendContext(gl, signal, () => controller.abort());
  try {
    await wait(controller.signal, RETRY_DELAY_MS);
    return !controller.signal.aborted && !document.hidden && !gl.isContextLost();
  } finally {
    unwatch();
  }
}

export async function benchmarkBlend(
  renderer: PIXI.Renderer | undefined,
  size: ReturnType<typeof blendBenchmarkSize>,
  signal: AbortSignal,
): Promise<BlendBenchmarkResult> {
  const gl = renderer?.gl;
  if (signal.aborted || document.hidden) return { status: "cancelled" };
  if (!renderer || !gl || !size || gl.isContextLost()) return unavailable("renderer");
  const { width, height } = size;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const unwatch = watchBlendContext(gl, signal, stop);
  const expired = Symbol();
  const deadline = setTimeout(() => controller.abort(expired), MAX_WAIT_MS);
  const batch = async () => {
    await wait(controller.signal, 24);
    controller.signal.throwIfAborted();
    if (document.hidden || gl.isContextLost() || width !== gl.drawingBufferWidth || height !== gl.drawingBufferHeight) {
      stop();
      controller.signal.throwIfAborted();
    }
  };

  let work: ReturnType<typeof createBlendWorkload> = null;
  try {
    await batch();
    const limits: Int32Array = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    const max = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
    if (
      width <= 0 ||
      height <= 0 ||
      width * height > MAX_PIXELS ||
      width > Math.min(max, limits[0]!) ||
      height > Math.min(max, limits[1]!)
    )
      return unavailable("size");
    const timer = timerFor(gl);
    if (!timer) return unavailable("timer");
    work = createBlendWorkload(renderer, width, height, BENCHMARK_BLEND);
    if (!work) return unavailable("renderer");

    // Allocate both paths and check a covered pixel at the actual target size.
    // This readback is outside the timer and can perturb the GPU, so warm up again afterwards.
    const pixels = (enabled: boolean) =>
      work!.draw(enabled, (draw) => {
        draw();
        const pixel = new Uint8Array(4);
        gl.readPixels(width >> 1, height >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return pixel;
      });
    const off = pixels(false);
    await batch();
    const on = pixels(true);
    if (
      gl.getError() !== gl.NO_ERROR ||
      off[3] !== 255 ||
      on[3] !== 255 ||
      !on.some((v, i) => Math.abs(v - off[i]!) > 4)
    )
      return { status: "failed" };
    const measurePair = async (onFirst: boolean): Promise<BlendPair | null> => {
      await batch();
      if (timer.disjoint()) return null;
      const tickets: TimerTicket[] = [];
      const record = (enabled: boolean) =>
        work!.draw(enabled, (draw) => {
          const ticket = timer.record(draw);
          tickets.push(ticket); // Also tracked if work.draw detects a fallback after submission.
          return ticket;
        });
      try {
        const first = record(onFirst);
        const second = record(!onFirst);
        gl.flush();
        let a: number | null;
        let b: number | null;
        do {
          await batch();
          if (timer.disjoint()) return null;
          a = first.read();
          b = second.read();
        } while (a === null || b === null);
        if (timer.disjoint()) return null;
        return onFirst ? [b, a] : [a, b];
      } finally {
        for (const ticket of tickets) ticket.destroy();
      }
    };

    // Let full-size GPU work finish before timing. Warm-up results are discarded.
    for (let i = 0; i < WARMUP_PAIRS; i++) await measurePair(i % 2 === 1);
    const samples: BlendPair[] = [];
    for (let i = 0; i < PAIRS; i++) {
      const pair = await measurePair(i % 2 === 1);
      if (!pair) break;
      samples.push(pair);
    }
    if (gl.getError() !== gl.NO_ERROR) return { status: "failed" };
    // Even if most pairs completed, a disjoint invalidates the whole attempt.
    return samples.length === PAIRS ? summarizeBlendSamples(samples) : { status: "unstable" };
  } catch {
    if (controller.signal.reason === expired) return unavailable("timeout");
    return { status: controller.signal.aborted || gl.isContextLost() ? "cancelled" : "failed" };
  } finally {
    clearTimeout(deadline);
    unwatch();
    work?.destroy();
  }
}
