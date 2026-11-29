import type { BlendBenchmarkResult } from "../render/blend-benchmark.ts";

export interface BlendGuideView {
  focus(): void;
  close(): void;
  update(result: BlendBenchmarkResult | { status: "running" }): void;
  saving(value: boolean): void;
  saveFailed(): void;
}

export interface BlendGuideActions {
  rerun(): void;
  choose(enabled: boolean): void;
  close(): void;
}

interface BlendGuideOptions {
  ready(): boolean;
  seen(): boolean;
  enabled(): boolean;
  markSeen(): Promise<unknown>;
  write(enabled: boolean): Promise<unknown>;
  show(current: boolean, actions: BlendGuideActions): BlendGuideView;
  measure(signal: AbortSignal): Promise<BlendBenchmarkResult>;
  waitToRetry(signal: AbortSignal): Promise<boolean>;
}

export class BlendGuide {
  readonly #options: BlendGuideOptions;
  #shown = false;
  #timer?: ReturnType<typeof setTimeout>;
  #view?: BlendGuideView;
  #run?: AbortController;

  constructor(options: BlendGuideOptions) {
    this.#options = options;
  }

  schedule(delay = 1200): void {
    if (this.#timer !== undefined || !this.#shouldPrompt()) return;
    // Let Foundry render the initial scene before doing any extra GPU work.
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#shouldPrompt()) this.open();
    }, delay);
  }

  #shouldPrompt(): boolean {
    const o = this.#options;
    return !this.#shown && !this.#view && o.ready() && !o.seen() && !o.enabled();
  }

  #clearTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #stopRun(): boolean {
    if (!this.#run) return false;
    this.#run.abort();
    this.#run = undefined;
    return true;
  }

  sceneUnloaded(): void {
    this.#clearTimer();
    if (this.#stopRun()) this.#view?.update({ status: "cancelled" });
  }

  open(): void {
    this.#clearTimer();
    if (this.#view) {
      this.#view.focus();
      return;
    }
    const o = this.#options;
    let saving = false;
    const close = () => {
      if (this.#view !== view) return;
      this.#view = undefined;
      this.#stopRun();
      view.close();
    };
    const rerun = async () => {
      if (this.#view !== view || this.#run || saving) return;
      const run = (this.#run = new AbortController());
      let result: BlendBenchmarkResult = { status: "cancelled" };
      try {
        while (this.#run === run) {
          view.update({ status: "running" });
          result = await o.measure(run.signal);
          if (this.#run !== run) return;
          if (result.status !== "unstable") break;
          view.update(result);
          if (!(await o.waitToRetry(run.signal))) {
            result = { status: "cancelled" };
            break;
          }
        }
      } catch {
        result = { status: "failed" };
      }
      if (this.#run !== run) return;
      this.#run = undefined;
      view.update(result);
    };
    const choose = async (enabled: boolean) => {
      if (this.#view !== view || saving) return;
      if (this.#stopRun()) view.update({ status: "cancelled" });
      saving = true;
      view.saving(true);
      try {
        if (o.enabled() !== enabled) await o.write(enabled);
        close();
      } catch {
        if (this.#view === view) view.saveFailed();
      } finally {
        saving = false;
        if (this.#view === view) view.saving(false);
      }
    };
    const view = o.show(o.enabled(), {
      close,
      rerun: () => void rerun(),
      choose: (enabled) => void choose(enabled),
    });
    this.#view = view;
    this.#shown = true;
    if (!o.seen()) void o.markSeen().catch(() => undefined);
    void rerun();
  }
}
