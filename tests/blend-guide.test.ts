import assert from "node:assert/strict";
import { setTimeout as tick } from "node:timers/promises";
import { test } from "node:test";
import type { BlendBenchmarkResult } from "../src/render/blend-benchmark.ts";
import { summarizeBlendSamples } from "../src/render/blend-samples.ts";
import { BlendGuide } from "../src/ui/blend-guide.ts";
import type { BlendGuideActions } from "../src/ui/blend-guide.ts";

function setup(enabled = false, seen = false) {
  const state = { ready: false, enabled, seen, marks: 0, closed: 0, focused: 0, saveFailed: 0, failWrite: false };
  const choices: boolean[] = [];
  const shown: boolean[] = [];
  const status: string[] = [];
  const runs: {
    signal: AbortSignal;
    finish(result: BlendBenchmarkResult): void;
    fail(): void;
  }[] = [];
  const waits: { signal: AbortSignal; finish(active: boolean): void }[] = [];
  let actions: BlendGuideActions;
  const guide = new BlendGuide({
    ready: () => state.ready,
    seen: () => state.seen,
    enabled: () => state.enabled,
    markSeen: async () => {
      state.marks++;
      state.seen = true;
    },
    write: async (value) => {
      if (state.failWrite) throw new Error("storage unavailable");
      choices.push(value);
      state.enabled = value;
    },
    show(current, handlers) {
      shown.push(current);
      actions = handlers;
      return {
        update: (r) => status.push(r.status),
        focus: () => state.focused++,
        close: () => state.closed++,
        saving: () => undefined,
        saveFailed: () => state.saveFailed++,
      };
    },
    measure: (signal) => new Promise((finish, reject) => runs.push({ signal, finish, fail: () => reject() })),
    waitToRetry: (signal) => new Promise((finish) => waits.push({ signal, finish })),
  });
  return { guide, state, choices, shown, status, runs, waits, actions: () => actions };
}

test("first usable scene schedules one guide, even across duplicate hooks and a scene change", async () => {
  const f = setup();
  f.guide.schedule(0);
  await tick(1);
  assert.deepEqual(f.shown, []);

  f.state.ready = true;
  f.guide.schedule(0);
  f.guide.sceneUnloaded(); // Teardown while the first prompt is still pending.
  await tick(1);
  assert.deepEqual(f.shown, []);
  f.guide.schedule(0);
  f.guide.schedule(0);
  await tick(1);
  assert.deepEqual(f.shown, [false]);
  assert.equal(f.state.marks, 1);
  assert.equal(f.runs.length, 1);
  f.guide.open();
  assert.equal(f.state.focused, 1);
  f.guide.sceneUnloaded();
  assert.equal(f.runs[0]!.signal.aborted, true);
  assert.deepEqual(f.status, ["running", "cancelled"]);

  f.actions().close();
  f.guide.schedule(0);
  await tick(1);
  assert.deepEqual(f.shown, [false]);
  assert.deepEqual(f.choices, []);
});

test("previously enabled or dismissed clients are not prompted but can reopen and choose", async () => {
  for (const f of [setup(true), setup(false, true)]) {
    f.state.ready = true;
    f.guide.schedule(0);
    await tick(1);
    assert.deepEqual(f.shown, []);
    const wasEnabled = f.state.enabled;
    f.guide.open();
    assert.deepEqual(f.shown, [wasEnabled]);
    f.actions().close();
    assert.equal(f.state.enabled, wasEnabled);
    assert.equal(f.runs[0]!.signal.aborted, true);
    f.runs[0]!.finish({ status: "complete", off: 1, on: 2, extra: 1, percent: 100 });
    await tick(1);
    assert.deepEqual(f.status, ["running"]);

    f.guide.open();
    f.actions().choose(!wasEnabled);
    await tick(1);
    assert.deepEqual(f.choices, [!wasEnabled]);
    assert.equal(f.state.enabled, !wasEnabled);
    assert.equal(f.runs[1]!.signal.aborted, true);
    assert.equal(f.state.closed, 2);
  }
});

test("failure and unsupported status can be retested; neither writes a setting", async () => {
  const f = setup();
  f.guide.open();
  f.runs[0]!.fail();
  await tick(1);
  f.actions().rerun();
  f.actions().rerun();
  f.runs[1]!.finish({ status: "unavailable", reason: "timer" });
  await tick(1);
  assert.deepEqual(f.status, ["running", "failed", "running", "unavailable"]);
  assert.deepEqual(f.choices, []);
  f.state.failWrite = true;
  f.actions().choose(true);
  await tick(1);
  assert.equal(f.state.closed, 0);
  assert.equal(f.state.saveFailed, 1);
  assert.equal(f.state.enabled, false);
});

test("unstable attempts wait before retrying repeatedly, then stop on a reportable result", async () => {
  const f = setup();
  f.guide.open();
  for (let i = 0; i < 3; i++) {
    f.runs[i]!.finish({ status: "unstable" });
    await Promise.resolve();
    assert.equal(f.status.at(-1), "unstable");
    assert.equal(f.waits.length, i + 1);
    f.actions().rerun();
    assert.equal(f.runs.length, i + 1);
    f.waits[i]!.finish(true);
    await Promise.resolve();
    assert.equal(f.status.at(-1), "running");
  }
  f.runs[3]!.finish({ status: "complete", off: 1, on: 2, extra: 1, percent: 100 });
  await Promise.resolve();
  assert.equal(f.status.at(-1), "complete");
  assert.equal(f.waits.length, 3);
  assert.deepEqual(f.choices, []);
  f.actions().rerun();
  f.runs[4]!.finish({ status: "belowPrecision" });
  await Promise.resolve();
  assert.equal(f.status.at(-1), "belowPrecision");
  assert.equal(f.waits.length, 3);
});

test("closing, unloading or invalidating the context while waiting stops automatic tests", async () => {
  for (const stop of ["close", "unload", "context"]) {
    const f = setup();
    f.guide.open();
    f.runs[0]!.finish({ status: "unstable" });
    await Promise.resolve();
    if (stop === "close") f.actions().close();
    if (stop === "unload") f.guide.sceneUnloaded();
    assert.equal(f.waits[0]!.signal.aborted, stop !== "context");
    f.waits[0]!.finish(stop !== "context"); // A late completion cannot start another round after teardown.
    await Promise.resolve();
    assert.equal(f.runs.length, 1);
    assert.deepEqual(f.status, stop === "close" ? ["running", "unstable"] : ["running", "unstable", "cancelled"]);
    assert.deepEqual(f.choices, []);
  }
});

test("percentage compares medians and suppresses measurements dominated by noise or order", () => {
  const pairs = Array.from({ length: 10 }, (_, i) => [0.8, i === 8 ? 12 : 1.1] as const);
  const result = summarizeBlendSamples(pairs);
  assert.equal(result.status, "complete");
  if (result.status === "complete") {
    assert.equal(result.off, 0.8);
    assert.equal(result.on, 1.1);
    assert.ok(Math.abs(result.extra - 0.3) < 1e-10);
    assert.ok(Math.abs(result.percent - 37.5) < 1e-10);
  }
  for (const [off, on] of [
    [0.001, 0.4],
    [0.4, 0.41],
    [0.4, 0.36],
    [50, 50.03],
  ]) {
    assert.equal(summarizeBlendSamples(Array(10).fill([off, on])).status, "belowPrecision");
  }
  const noisy = Array.from({ length: 10 }, (_, i) => [0.8, i % 2 ? 1.32 : 1.12] as const);
  assert.equal(summarizeBlendSamples(noisy).status, "unstable");
  assert.equal(summarizeBlendSamples([...pairs.slice(0, 9), [0.8, NaN]]).status, "unstable");
});
