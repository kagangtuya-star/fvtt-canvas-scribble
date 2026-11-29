import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LIMITS } from "../src/constants.ts";
import { History } from "../src/core/history.ts";
import type { HistoryExecutor } from "../src/core/history.ts";
import { ItemStore, itemBounds } from "../src/core/store.ts";
import type { StoreEvent } from "../src/core/store.ts";
import type { ScribbleItem } from "../src/core/types.ts";
import { ALICE, BOB, makeItem } from "./helpers.ts";

describe("ItemStore", () => {
  it("emits add/update/remove/reset and keeps sequence on update", () => {
    const store = new ItemStore();
    const events: StoreEvent["type"][] = [];
    store.on((e) => events.push(e.type));
    const item = makeItem();
    const a = store.put(item, "live");
    const b = store.put({ ...item, revision: 1 }, "temp");
    assert.equal(a.seq, b.seq);
    store.remove(item.id);
    store.put(makeItem(), "temp");
    store.reset();
    assert.deepEqual(events, ["add", "update", "remove", "add", "reset"]);
    assert.equal(store.size, 0);
  });

  it("orders by createdAt, then insertion", () => {
    const store = new ItemStore();
    const late = store.put(makeItem({ createdAt: 20 }), "temp");
    const early = store.put(makeItem({ createdAt: 10 }), "temp");
    const tie = store.put(makeItem({ createdAt: 20 }), "temp");
    assert.deepEqual(
      store.ordered().map((e) => e.item.id),
      [early.item.id, late.item.id, tie.item.id],
    );
  });

  it("sweeps only temporary items that are completely gone", () => {
    const store = new ItemStore();
    const gone = store.put(makeItem({ expiresAt: 100, fadeDuration: 50 }), "temp");
    const fading = store.put(makeItem({ expiresAt: 100, fadeDuration: 500 }), "temp");
    store.put(makeItem({ expiresAt: 100, fadeDuration: 0 }), "live");
    store.put(makeItem({ expiresAt: null }), "stored");
    const removed = store.sweep(200);
    assert.deepEqual(
      removed.map((e) => e.item.id),
      [gone.item.id],
    );
    assert.ok(store.has(fading.item.id));
    assert.equal(store.size, 3);
  });

  it("bounds temporary items per author (oldest first)", () => {
    const store = new ItemStore();
    const first = store.put(makeItem({ author: BOB, createdAt: 0 }), "temp");
    for (let i = 1; i <= LIMITS.maxTemporaryPerAuthor; i++) store.put(makeItem({ author: BOB, createdAt: i }), "temp");
    store.put(makeItem({ author: ALICE, createdAt: 0 }), "temp");
    assert.ok(!store.has(first.item.id));
    assert.equal(store.size, LIMITS.maxTemporaryPerAuthor + 1);
  });

  it("pads bounds for stroke width, arrow heads and text", () => {
    const plain = itemBounds(makeItem({ size: 4, points: [0, 0, 0.5, 10, 0, 0.5] }));
    assert.ok(plain[0] < 0 && plain[2] > 10);
    const arrow = itemBounds(makeItem({ kind: "shape", tool: "arrow", size: 4, points: [0, 0, 0.5, 10, 0, 0.5] }));
    assert.ok(arrow[2] - arrow[0] > plain[2] - plain[0]);
    const text = itemBounds(
      makeItem({ kind: "text", tool: "text", size: 20, text: "hello\nworld", points: [100, 100, 0.5] }),
    );
    assert.ok(text[3] - text[1] >= 40 && text[2] - text[0] > 50);
  });
});

/**
 * Executor over a Map acting as its own arbiter: a change is accepted only when the object is still at the
 * revision the change expects, and every accepted change gets the next revision (tombstones included).
 */
function harness() {
  const items = new Map<string, ScribbleItem>();
  const revs = new Map<string, number>();
  const calls: string[] = [];
  const pending: (() => void)[] = [];
  let now = 0;
  let deferred = false;
  const put = (item: ScribbleItem) => (items.set(item.id, item), revs.set(item.id, item.revision));
  const exec: HistoryExecutor = {
    items(changes, undo, done) {
      const run = () => {
        const confirmed = new Map<string, number>();
        for (const c of changes) {
          const expected = undo ? c.afterRev : c.beforeRev;
          const target = undo ? c.before : c.after;
          const current = revs.get(c.id) ?? -1;
          if (current !== expected) {
            calls.push(`conflict ${c.id}@${current}`);
            continue;
          }
          const revision = current + 1;
          revs.set(c.id, revision);
          if (target) items.set(c.id, { ...target, revision });
          else items.delete(c.id);
          calls.push(`${target ? "write" : "delete"} ${c.id}@${revision}`);
          confirmed.set(c.id, revision);
        }
        done(confirmed);
      };
      if (deferred) pending.push(run);
      else run();
    },
    usable: (i) => i.expiresAt === null || now < i.expiresAt + i.fadeDuration,
  };
  return {
    items,
    revs,
    calls,
    exec,
    put,
    /** A remote edit confirmed by the arbiter. */
    remote: (id: string, over: Partial<ScribbleItem> = {}) => {
      const revision = (revs.get(id) ?? -1) + 1;
      put({ ...items.get(id)!, ...over, revision });
    },
    setNow: (t: number) => (now = t),
    defer: () => (deferred = true),
    answer: () => pending.shift()?.(),
  };
}

const capture = () => {
  const out: { applied: unknown; attempted: boolean }[] = [];
  return { out, cb: (applied: unknown, attempted: boolean) => void out.push({ applied, attempted }) };
};

describe("History", () => {
  it("undoes and redoes create, delete and update as new revisions", () => {
    const { items, exec, put, revs } = harness();
    const h = new History();
    const a = makeItem({ createdAt: 0, expiresAt: 1000, revision: 0 });
    put(a);
    h.record({ type: "create", items: [a] });
    const a1 = { ...a, color: "#00ff00", revision: 1 };
    put(a1);
    h.record({ type: "update", before: [a], after: [a1] });
    items.delete(a.id);
    revs.set(a.id, 2);
    h.record({ type: "delete", items: [a1], revs: new Map([[a.id, 2]]) });

    h.undo(exec);
    assert.deepEqual(items.get(a.id), { ...a1, revision: 3 }, "restore writes a new revision");
    h.undo(exec);
    assert.deepEqual(items.get(a.id), { ...a, revision: 4 });
    h.undo(exec);
    assert.ok(!items.has(a.id));
    assert.equal(revs.get(a.id), 5);
    const empty = capture();
    h.undo(exec, empty.cb);
    assert.deepEqual(empty.out, [{ applied: null, attempted: false }]);
    h.redo(exec);
    h.redo(exec);
    assert.deepEqual(items.get(a.id), { ...a1, revision: 7 });
    h.redo(exec);
    assert.ok(!items.has(a.id));
    assert.equal(revs.get(a.id), 8);
    assert.equal(h.size.redo, 0);
  });

  it("chains consecutive local undos and redos through their confirmed revisions", () => {
    const { items, exec, put } = harness();
    const h = new History();
    const v0 = makeItem({ expiresAt: null, color: "#000000", revision: 0 });
    const v1 = { ...v0, color: "#111111", revision: 1 };
    const v2 = { ...v0, color: "#222222", revision: 2 };
    put(v2);
    h.record({ type: "update", before: [v0], after: [v1] });
    h.record({ type: "update", before: [v1], after: [v2] });
    h.undo(exec);
    assert.deepEqual(items.get(v0.id), { ...v1, revision: 3 }, "v3 carries v1's content");
    h.undo(exec);
    assert.deepEqual(items.get(v0.id), { ...v0, revision: 4 }, "the older command now expects v3");
    h.redo(exec);
    assert.deepEqual(items.get(v0.id), { ...v1, revision: 5 });
    h.redo(exec);
    assert.deepEqual(items.get(v0.id), { ...v2, revision: 6 });
    h.undo(exec);
    assert.deepEqual(items.get(v0.id), { ...v1, revision: 7 });
  });

  it("refuses an undo after a remote edit instead of rebasing it, and keeps older commands", () => {
    const { items, exec, put, remote, calls } = harness();
    const h = new History();
    const other = makeItem({ expiresAt: null, revision: 0 });
    const v0 = makeItem({ expiresAt: null, color: "#000000", revision: 0 });
    const v1 = { ...v0, color: "#111111", revision: 1 };
    put(other);
    h.record({ type: "update", before: [other], after: [{ ...other, color: "#abcdef", revision: 1 }] });
    put({ ...other, color: "#abcdef", revision: 1 });
    put(v1);
    h.record({ type: "update", before: [v0], after: [v1] });
    remote(v0.id, { color: "#999999" });
    const result = capture();
    h.undo(exec, result.cb);
    assert.deepEqual(result.out, [{ applied: null, attempted: true }]);
    assert.deepEqual(calls, [`conflict ${v0.id}@2`]);
    assert.equal(items.get(v0.id)!.color, "#999999", "the remote edit stays");
    assert.deepEqual(h.size, { undo: 1, redo: 0 }, "the refused command is dropped");
    h.undo(exec);
    assert.equal(items.get(other.id)!.color, other.color, "older, unrelated commands still undo");
  });

  it("moves only the accepted part of a batch to the redo stack", () => {
    const { items, exec, put, remote } = harness();
    const h = new History();
    const a = makeItem({ expiresAt: null, revision: 0 });
    const b = makeItem({ expiresAt: null, revision: 0 });
    const after = [a, b].map((i) => ({ ...i, color: "#00ff00", revision: 1 }));
    after.forEach(put);
    h.record({ type: "update", before: [a, b], after });
    remote(b.id, { color: "#0000ff" });
    const result = capture();
    h.undo(exec, result.cb);
    assert.equal(result.out[0]!.attempted, true);
    const applied = result.out[0]!.applied as { changes: { id: string }[] };
    assert.deepEqual(
      applied.changes.map((c) => c.id),
      [a.id],
    );
    assert.equal(items.get(a.id)!.color, a.color);
    assert.equal(items.get(b.id)!.color, "#0000ff");
    h.redo(exec);
    assert.equal(items.get(a.id)!.color, "#00ff00");
    assert.equal(items.get(b.id)!.color, "#0000ff");
  });

  it("serialises steps behind a pending arbiter and keeps a late step off the redo stack", () => {
    const { items, exec, put, defer, answer } = harness();
    const h = new History();
    const v0 = makeItem({ expiresAt: null, color: "#000000", revision: 0 });
    const v1 = { ...v0, color: "#111111", revision: 1 };
    const v2 = { ...v0, color: "#222222", revision: 2 };
    put(v2);
    h.record({ type: "update", before: [v0], after: [v1] });
    h.record({ type: "update", before: [v1], after: [v2] });
    defer();
    h.undo(exec);
    h.undo(exec);
    assert.equal(h.busy, true);
    assert.equal(items.get(v0.id)!.revision, 2, "nothing applied before the arbiter answers");
    answer();
    assert.deepEqual(items.get(v0.id), { ...v1, revision: 3 });
    answer();
    assert.deepEqual(items.get(v0.id), { ...v0, revision: 4 }, "the queued undo used the linked revision");
    assert.equal(h.busy, false);
    assert.equal(h.size.redo, 2);

    h.redo(exec);
    h.record({ type: "create", items: [makeItem({ expiresAt: null })] });
    answer();
    assert.deepEqual(items.get(v0.id), { ...v1, revision: 5 });
    assert.deepEqual(h.size, { undo: 1, redo: 0 }, "a new command cleared redo; the late redo is not pushed back");
  });

  it("skips commands whose temporary items expired", () => {
    const { exec, setNow, calls, put } = harness();
    const h = new History();
    const old = makeItem({ expiresAt: 100, fadeDuration: 0 });
    const fresh = makeItem({ expiresAt: 10_000, fadeDuration: 0 });
    put(fresh);
    put(old);
    h.record({ type: "create", items: [fresh] });
    h.record({ type: "create", items: [old] });
    setNow(500);
    const result = capture();
    h.undo(exec, result.cb);
    assert.equal(result.out[0]!.attempted, true);
    assert.deepEqual(calls, [`delete ${fresh.id}@${fresh.revision + 1}`]);
  });

  it("clears redo on a new command and respects the limit", () => {
    const { exec, put } = harness();
    const h = new History(3);
    for (let i = 0; i < 5; i++) {
      const item = makeItem({ expiresAt: null });
      put(item);
      h.record({ type: "create", items: [item] });
    }
    assert.equal(h.size.undo, 3);
    h.undo(exec);
    assert.equal(h.size.redo, 1);
    h.record({ type: "create", items: [makeItem({ expiresAt: null })] });
    assert.equal(h.size.redo, 0);
  });

  it("prunes commands that only refer to expired items", () => {
    const { exec, setNow } = harness();
    const h = new History();
    h.record({ type: "create", items: [makeItem({ expiresAt: 100, fadeDuration: 0 })] });
    h.record({ type: "create", items: [makeItem({ expiresAt: null })] });
    setNow(1000);
    h.prune(exec);
    assert.equal(h.size.undo, 1);
  });
});
