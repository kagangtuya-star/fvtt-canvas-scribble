import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import { MODULE_ID, PENDING_TIMEOUT_MS } from "../src/constants.ts";
import { toWire } from "../src/core/sanitize.ts";
import type { ScribbleItem, WireItem } from "../src/core/types.ts";
import { rawItems, rawTombs } from "../src/foundry/persistence.ts";
import { PROTOCOL_VERSION } from "../src/net/protocol.ts";
import { Session } from "../src/session.ts";
import { ALICE, BOB, GM, SCENE, makeItem } from "./helpers.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const G = globalThis as any;

function applySceneUpdate(target: Record<string, any>, data: Record<string, unknown>): void {
  for (const [path, value] of Object.entries(data)) {
    const keys = path.split(".");
    let last = keys.pop()!;
    const into = keys.reduce((o, k) => (o[k] ??= {}), target);
    if (last.startsWith("-=")) {
      last = last.slice(2);
      delete into[last];
    } else into[last] = value;
  }
}

interface Client {
  id: string;
  session: Session;
  receive: (payload: unknown, sender: string) => void;
}

/**
 * Several clients on one in-memory socket. `game.user` switches to the receiving client for every delivery and
 * action; the shared Scene object stands in for the server copy every client sees after a write.
 */
function world(t: TestContext) {
  const users = Object.assign(
    new Map<string, any>([
      [GM, { id: GM, name: "GM", role: 4, isGM: true, active: true }],
      [ALICE, { id: ALICE, name: "Alice", role: 1, isGM: false, active: true }],
      [BOB, { id: BOB, name: "Bob", role: 2, isGM: false, active: true }],
    ]),
    { activeGM: undefined as unknown },
  );
  users.activeGM = users.get(GM);
  const failWrites = { on: false };
  const scene: any = {
    id: SCENE,
    name: "Scene",
    width: 3000,
    height: 2000,
    flags: { [MODULE_ID]: { items: {}, layers: {} } },
    getFlag(scope: string, key: string) {
      return this.flags[scope]?.[key];
    },
    canUserModify: () => true,
    async update(data: Record<string, unknown>) {
      if (failWrites.on) throw new Error("write refused");
      applySceneUpdate(scene, data);
    },
  };
  const notices: string[] = [];
  const game: any = {
    users,
    user: users.get(GM),
    release: { generation: 13 },
    time: { serverTime: 1_000_000 },
    i18n: { localize: (k: string) => k, format: (k: string) => k, has: () => true },
    settings: { get: () => undefined, set: async () => undefined },
    scenes: { get: (id: string) => (id === SCENE ? scene : undefined) },
  };
  for (const [key, value] of Object.entries({
    game,
    canvas: { app: { view: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 1000 }) } } },
    window: { innerWidth: 1000, innerHeight: 1000 },
    ui: {
      notifications: {
        info() {},
        warn: (s: string) => notices.push(`${game.user.id}:${s.replace(/^CANVAS_SCRIBBLE\./, "")}`),
        error: (s: string) => notices.push(`${game.user.id}:${s.replace(/^CANVAS_SCRIBBLE\./, "")}`),
      },
    },
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => (old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key)));
  }
  const queue: { from: string; payload: any }[] = [];
  const clients = new Map<string, Client>();
  const as = <T>(id: string, fn: () => T): T => {
    game.user = users.get(id);
    try {
      return fn();
    } finally {
      game.user = users.get(GM); // asynchronous Scene-write callbacks run on the GM
    }
  };
  const join = (id: string): Client =>
    as(id, () => {
      let receive: Client["receive"] = () => undefined;
      const session = new Session({
        on: (_event, fn) => (receive = fn as Client["receive"]),
        off() {},
        emit: (_event, payload) => queue.push({ from: id, payload }),
      });
      session.attach(scene);
      const client = { id, session, receive: (p: unknown, s: string) => receive(p, s) };
      clients.set(id, client);
      t.after(() => as(id, () => session.destroy()));
      return client;
    });
  /** Deliver queued messages (and what they cause) to everyone but their sender. */
  const pump = () => {
    for (let n = 0; queue.length; n++) {
      assert.ok(n < 10_000, "message storm");
      const { from, payload } = queue.shift()!;
      for (const c of clients.values()) if (c.id !== from) as(c.id, () => c.receive(payload, from));
    }
  };
  /** What the `updateScene` hook does on every client. */
  const sync = () => {
    for (const c of clients.values())
      as(c.id, () => {
        c.session.syncStoredLayers();
        c.session.syncStored();
      });
  };
  /** Run messages, Scene writes and their echoes until nothing moves. */
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      pump();
      await clients.get(GM)?.session.writer.drain();
      sync();
      if (!queue.length) return;
    }
    assert.fail("did not settle");
  };
  /** Seed a permanent item in the Scene and on every client. */
  const stored = (over: Partial<ScribbleItem> = {}) => {
    const item = makeItem({ expiresAt: null, ...over });
    scene.flags[MODULE_ID].items[item.id] = toWire(item);
    sync();
    return item;
  };
  /** Seed a temporary item on every client. */
  const temp = (over: Partial<ScribbleItem> = {}) => {
    const item = makeItem(over);
    for (const c of clients.values()) c.session.store.put(item, "temp");
    return item;
  };
  const env = (m: Record<string, unknown>) => ({ v: PROTOCOL_VERSION, scene: SCENE, ...m });
  /** Queued write traffic (requests, results, applied versions). */
  const writes = () => queue.filter((m) => ["w", "W", "a"].includes(m.payload.t));
  return { users, scene, queue, notices, failWrites, as, join, pump, sync, settle, stored, temp, env, writes };
}

const recolor = (w: ReturnType<typeof world>, c: Client, ids: string[], color: string) =>
  w.as(c.id, () => {
    c.session.selectedId = null;
    for (const id of ids) c.session.selection.add(id);
    return c.session.recolorSelected(color);
  });

const flagged = (w: ReturnType<typeof world>, id: string) => rawItems(w.scene)[id] as WireItem;
const colorOf = (c: Client, id: string) => c.session.store.get(id)?.item.color;
const revOf = (c: Client, id: string) => c.session.store.get(id)?.item.revision;

const remove = (w: ReturnType<typeof world>, c: Client, id: string) =>
  w.as(c.id, () => {
    c.session.selectedId = id;
    return c.session.deleteSelected();
  });

function take(w: ReturnType<typeof world>, matches: (payload: any) => boolean) {
  const index = w.queue.findIndex((m) => matches(m.payload));
  assert.ok(index >= 0, "expected an outbound message");
  return w.queue.splice(index, 1)[0]!;
}

function clockFor(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let time = 0;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "performance")!;
  Object.defineProperty(globalThis, "performance", { configurable: true, value: { now: () => time } });
  t.after(() => Object.defineProperty(globalThis, "performance", previous));
  return (ms: number) => {
    time += ms;
    t.mock.timers.tick(ms);
  };
}

describe("concurrent edits of permanent marks (GM arbiter)", () => {
  it("accepts only the first edit based on a revision and keeps the latest content", async (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.stored();

    recolor(w, alice, [item.id], "#00ff00");
    assert.equal(w.queue.at(-1)?.payload.t, "w", "Alice asks the GM");
    assert.equal(alice.session.display.get(item.id)!.item.color, "#00ff00", "previewed on the overlay");
    assert.equal(colorOf(alice, item.id), item.color, "the store keeps the confirmed version");
    // The GM edits the same revision first: its own edit goes through the same arbitration.
    recolor(w, gm, [item.id], "#0000ff");
    await w.settle();

    assert.equal(flagged(w, item.id).color, "#0000ff");
    assert.equal(flagged(w, item.id).revision, 1);
    for (const c of [gm, alice]) {
      assert.equal(colorOf(c, item.id), "#0000ff", c.id);
      assert.equal(revOf(c, item.id), 1, c.id);
    }
    assert.equal(alice.session.display.previewing(item.id), false, "the refused preview is gone");
    assert.equal(alice.session.display.get(item.id)!.item.color, "#0000ff");
    assert.ok(w.notices.includes(`${ALICE}:Notify.EditConflict`));
    assert.equal(alice.session.history.canUndo, false, "a refused edit is not recorded");
    assert.equal(gm.session.history.canUndo, true);
  });

  it("confirms only after the Scene write and keeps the old content when it fails", async (t) => {
    const w = world(t);
    w.join(GM);
    const alice = w.join(ALICE);
    const item = w.stored();

    recolor(w, alice, [item.id], "#00ff00");
    w.pump();
    assert.equal(
      w.queue.some((m) => m.payload.t === "W"),
      false,
      "no answer before the write",
    );
    assert.equal(revOf(alice, item.id), 0);
    await w.settle();
    assert.equal(revOf(alice, item.id), 1);
    assert.equal(colorOf(alice, item.id), "#00ff00");
    assert.equal(alice.session.history.canUndo, true);

    w.failWrites.on = true;
    recolor(w, alice, [item.id], "#ff00ff");
    await w.settle();
    assert.ok(w.notices.includes(`${ALICE}:Notify.SaveFailed`));
    assert.equal(colorOf(alice, item.id), "#00ff00");
    assert.equal(alice.session.display.get(item.id)!.item.color, "#00ff00", "the preview is dropped, not written back");
    assert.equal(alice.session.history.size.undo, 1);
  });

  it("answers per object in a batch and records only the accepted part", async (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const a = w.stored();
    const b = w.stored();
    recolor(w, gm, [b.id], "#0000ff");
    await w.settle();
    // Alice still saw b at revision 0 when she recoloured both.
    w.as(ALICE, () => alice.session.store.put(b, "stored"));
    recolor(w, alice, [a.id, b.id], "#00ff00");
    await w.settle();
    assert.equal(colorOf(alice, a.id), "#00ff00");
    assert.equal(colorOf(alice, b.id), "#0000ff");
    assert.equal(alice.session.history.size.undo, 1);
    assert.equal(
      w.as(ALICE, () => alice.session.undo()),
      true,
    );
    await w.settle();
    assert.equal(colorOf(alice, a.id), a.color);
    assert.equal(revOf(alice, a.id), 2, "undo is a new revision");
    assert.equal(colorOf(alice, b.id), "#0000ff", "the undo never touched b");
  });

  it("chains consecutive own edits in flight and undoes them through the confirmed chain", async (t) => {
    const w = world(t);
    w.join(GM);
    const alice = w.join(ALICE);
    const item = w.stored();
    // The second edit is built on the first one's preview, before the GM answered.
    recolor(w, alice, [item.id], "#111111");
    recolor(w, alice, [item.id], "#222222");
    await w.settle();
    assert.equal(colorOf(alice, item.id), "#222222");
    assert.equal(revOf(alice, item.id), 2);
    assert.equal(alice.session.history.size.undo, 2);

    w.as(ALICE, () => alice.session.undo());
    await w.settle();
    assert.equal(colorOf(alice, item.id), "#111111");
    assert.equal(revOf(alice, item.id), 3, "v3 carries v1's content");
    w.as(ALICE, () => alice.session.undo());
    await w.settle();
    assert.equal(colorOf(alice, item.id), item.color, "the older step expected v3, not v1");
    assert.equal(revOf(alice, item.id), 4);
    w.as(ALICE, () => alice.session.redo());
    await w.settle();
    assert.equal(colorOf(alice, item.id), "#111111");
    assert.equal(flagged(w, item.id).revision, 5);
  });

  it("refuses an undo after someone else's edit instead of rebasing it", async (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.stored();
    recolor(w, alice, [item.id], "#00ff00");
    await w.settle();
    recolor(w, gm, [item.id], "#0000ff");
    await w.settle();
    assert.equal(revOf(alice, item.id), 2);
    w.as(ALICE, () => alice.session.undo());
    await w.settle();
    assert.equal(colorOf(alice, item.id), "#0000ff");
    assert.equal(flagged(w, item.id).revision, 2, "nothing was written");
    assert.ok(w.notices.includes(`${ALICE}:Notify.EditConflict`));
    assert.deepEqual(alice.session.history.size, { undo: 0, redo: 0 });
  });

  it("records versioned tombstones and restores only through a matching restore", async (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.stored();
    w.as(ALICE, () => {
      alice.session.selectedId = item.id;
      return alice.session.deleteSelected();
    });
    await w.settle();
    assert.equal(rawItems(w.scene)[item.id], undefined);
    assert.equal((rawTombs(w.scene)[item.id] as any).r, 1);
    assert.equal(alice.session.store.has(item.id), false);

    // A plain end message cannot bring a deleted id back.
    w.as(GM, () => gm.receive(w.env({ t: "e", item: toWire({ ...item, revision: 5 }), persist: true }), ALICE));
    assert.deepEqual(
      w.queue.map((m) => [m.payload.t, m.payload.reason]),
      [["n", "invalid"]],
    );
    // Nor a restore based on another tombstone revision, or an update of the deleted id.
    w.queue.length = 0;
    const op = (opId: string, kind: string, baseRevision: number) => ({
      opId,
      id: item.id,
      baseRevision,
      kind,
      payload: toWire(item),
    });
    w.as(GM, () =>
      gm.receive(
        w.env({ t: "w", to: GM, ops: [op("forgedRestore01", "restore", 0), op("forgedUpdate001", "update", 1)] }),
        ALICE,
      ),
    );
    assert.deepEqual(
      w.queue.flatMap((m) => m.payload.results.map((r: any) => [r.ok, r.reason, r.revision])),
      [
        [false, "conflict", 1],
        [false, "conflict", 1],
      ],
    );
    await w.settle();
    assert.equal(rawItems(w.scene)[item.id], undefined);

    w.as(ALICE, () => alice.session.undo());
    await w.settle();
    assert.equal(flagged(w, item.id).revision, 2, "restored as a new revision");
    assert.equal(rawTombs(w.scene)[item.id], undefined, "the tombstone is cleared");
    assert.equal(revOf(alice, item.id), 2);
    assert.equal(revOf(gm, item.id), 2);
  });

  it("answers a repeated op id once and ignores late or foreign results", async (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.stored();
    const op = {
      opId: "repeatedOp00001",
      id: item.id,
      baseRevision: 0,
      kind: "update",
      payload: toWire({ ...item, color: "#00ff00" }),
    };
    const answers: any[] = [];
    const deliver = (from: string) => w.as(GM, () => gm.receive(w.env({ t: "w", to: GM, ops: [op] }), from));
    deliver(ALICE);
    deliver(ALICE); // while the first is still being written
    await gm.session.writer.drain();
    deliver(ALICE); // after it was answered
    for (const m of w.queue) if (m.payload.t === "W") answers.push(...m.payload.results);
    assert.equal(flagged(w, item.id).revision, 1, "written once");
    assert.deepEqual(
      answers.map((r) => [r.ok, r.revision]),
      [
        [true, 1],
        [true, 1],
      ],
    );
    await w.settle();
    // A late or forged result for an op that is no longer pending changes nothing.
    w.as(ALICE, () =>
      alice.receive(
        w.env({ t: "W", to: ALICE, results: [{ opId: "repeatedOp00001", id: item.id, ok: true, revision: 0 }] }),
        GM,
      ),
    );
    w.as(ALICE, () =>
      alice.receive(w.env({ t: "W", to: ALICE, results: [{ opId: "x", id: item.id, ok: true, revision: 9 }] }), BOB),
    );
    assert.equal(revOf(alice, item.id), 1);
  });
});

describe("concurrent edits of temporary marks (author arbiter)", () => {
  it("lets the author decide: the first edit wins, the later one gets a conflict", (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.temp();

    recolor(w, gm, [item.id], "#0000ff");
    assert.deepEqual(w.queue.at(-1)?.payload.to, ALICE, "the GM asks the author");
    recolor(w, alice, [item.id], "#00ff00");
    assert.equal(revOf(alice, item.id), 1, "the author's own edit is decided at once");
    w.pump();
    for (const c of [gm, alice]) {
      assert.equal(colorOf(c, item.id), "#00ff00", c.id);
      assert.equal(revOf(c, item.id), 1, c.id);
      assert.equal(c.session.display.previewing(item.id), false, c.id);
    }
    assert.ok(w.notices.includes(`${GM}:Notify.EditConflict`));
    assert.equal(gm.session.history.canUndo, false);
  });

  it("reports a manager's edit as unavailable while the author is offline", (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const item = w.temp();
    w.users.get(ALICE).active = false;
    recolor(w, gm, [item.id], "#0000ff");
    assert.equal(w.writes().length, 0, "nobody is asked");
    assert.ok(w.notices.includes(`${GM}:Notify.EditUnavailable`));
    assert.equal(colorOf(gm, item.id), item.color);
    assert.equal(gm.session.display.get(item.id)!.item.color, item.color);
  });

  it("refuses the author's undo after a manager's accepted edit", (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.temp();
    recolor(w, alice, [item.id], "#00ff00");
    w.pump();
    recolor(w, gm, [item.id], "#0000ff");
    w.pump();
    assert.equal(revOf(alice, item.id), 2);
    assert.equal(gm.session.history.canUndo, true, "the manager's accepted edit is in its own history");
    w.as(ALICE, () => alice.session.undo());
    w.pump();
    assert.equal(colorOf(alice, item.id), "#0000ff");
    assert.equal(colorOf(gm, item.id), "#0000ff");
    assert.ok(w.notices.includes(`${ALICE}:Notify.EditConflict`));
  });

  it("restores a deleted temporary mark only from its author's tombstone", (t) => {
    const w = world(t);
    const bob = w.join(BOB);
    const alice = w.join(ALICE);
    const item = w.temp();
    w.as(ALICE, () => {
      alice.session.selectedId = item.id;
      return alice.session.deleteSelected();
    });
    w.pump();
    assert.equal(bob.session.store.has(item.id), false);
    // A replayed end message from the author cannot recreate it on another client either.
    w.as(BOB, () => bob.receive(w.env({ t: "e", item: toWire(item) }), ALICE));
    assert.equal(bob.session.store.has(item.id), false);
    w.as(ALICE, () => alice.session.undo());
    w.pump();
    assert.equal(revOf(alice, item.id), 2);
    assert.equal(revOf(bob, item.id), 2);
  });
});

describe("bulk changes never bypass conditional writes", () => {
  it("preserves a newer permanent mark on clear and only records the accepted deletions", async (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const newer = w.stored();
    const unchanged = w.stored();
    recolor(w, gm, [newer.id], "#0000ff");
    await gm.session.writer.drain();
    assert.equal(revOf(alice, newer.id), 0);

    w.as(ALICE, () => alice.session.clear("minePermanent"));
    await w.settle();
    assert.ok(w.notices.includes(`${ALICE}:Notify.EditConflict`));
    assert.equal(flagged(w, newer.id).revision, 1);
    assert.equal(flagged(w, unchanged.id), undefined);
    assert.equal(
      w.queue.some((m) => m.payload.t === "c"),
      false,
    );
    w.as(ALICE, () => alice.session.undo());
    await w.settle();
    assert.equal(flagged(w, unchanged.id).revision, 2);
    assert.equal(flagged(w, newer.id).color, "#0000ff");

    w.as(GM, () => gm.receive(w.env({ t: "c", scope: "minePermanent" }), ALICE));
    await gm.session.writer.drain();
    assert.equal(flagged(w, newer.id).revision, 1, "the old scope broadcast cannot write items");
  });

  it("keeps a layer after a conflicted removal and can undo the accepted part", async (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const layer = w.as(GM, () => gm.session.createLayer())!;
    await w.settle();
    const newer = w.stored({ lid: layer.id, layer: layer.plane });
    const unchanged = w.stored({ lid: layer.id, layer: layer.plane });
    recolor(w, alice, [newer.id], "#0000ff");
    w.pump();
    await gm.session.writer.drain();
    assert.equal(revOf(gm, newer.id), 0);

    assert.ok(w.as(GM, () => gm.session.deleteLayers([layer.id])));
    await w.settle();
    assert.ok(w.notices.includes(`${GM}:Notify.EditConflict`));
    assert.ok(w.scene.flags[MODULE_ID].layers[layer.id]);
    assert.equal(flagged(w, newer.id).revision, 1);
    assert.equal(flagged(w, unchanged.id), undefined);
    w.as(GM, () => gm.session.undo());
    await w.settle();
    assert.equal(flagged(w, unchanged.id).lid, layer.id);
  });

  it("confirms an assistant's empty-layer removal after the Scene write, and refuses an occupied redo", async (t) => {
    const w = world(t);
    w.users.get(BOB).role = 3;
    const gm = w.join(GM);
    const assistant = w.join(BOB);
    const layer = w.as(GM, () => gm.session.createLayer())!;
    await w.settle();
    assert.ok(w.as(BOB, () => assistant.session.deleteLayers([layer.id])));
    w.pump();
    assert.ok(assistant.session.layers.has(layer.id));
    assert.equal(assistant.session.history.canUndo, false);
    await w.settle();
    assert.equal(assistant.session.layers.has(layer.id), false);
    assert.ok(assistant.session.history.canUndo);
    w.as(BOB, () => assistant.session.undo());
    await w.settle();
    const newItem = w.stored({ lid: layer.id, layer: layer.plane });
    w.as(BOB, () => assistant.session.redo());
    await w.settle();
    assert.ok(assistant.session.layers.has(layer.id));
    assert.equal(flagged(w, newItem.id).lid, layer.id);
    assert.ok(w.notices.includes(`${BOB}:Notify.EditConflict`));
  });

  it("keeps the now-empty layer when redo conflicts with a move by another user", async (t) => {
    const w = world(t);
    w.users.get(BOB).role = 3;
    const gm = w.join(GM);
    const assistant = w.join(BOB);
    const layer = w.as(GM, () => gm.session.createLayer())!;
    await w.settle();
    const item = w.stored({ lid: layer.id, layer: layer.plane });
    w.as(BOB, () => assistant.session.deleteLayers([layer.id]));
    await w.settle();
    assert.equal(flagged(w, item.id), undefined);
    w.as(BOB, () => assistant.session.undo());
    await w.settle();
    assert.equal(flagged(w, item.id).lid, layer.id);
    w.as(GM, () => gm.session.setLayer([gm.session.store.get(item.id)!.item], layer.plane));
    await w.settle();
    assert.equal(flagged(w, item.id).lid, undefined);
    w.as(BOB, () => assistant.session.redo());
    await w.settle();
    assert.ok(assistant.session.layers.has(layer.id));
    assert.equal(flagged(w, item.id).revision, 3);
    assert.ok(w.notices.includes(`${BOB}:Notify.EditConflict`));
  });
});

describe("monotonic delivery", () => {
  it("does not revive a permanent mark when its edit receipt arrives after a Scene tombstone", async (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.stored();
    recolor(w, alice, [item.id], "#0000ff");
    w.pump();
    await gm.session.writer.drain();
    const old = take(w, (p) => p.t === "W" && p.to === ALICE);
    w.sync();
    assert.equal(revOf(alice, item.id), 1);
    assert.ok(remove(w, gm, item.id));
    await w.settle();
    assert.equal((rawTombs(w.scene)[item.id] as { r: number }).r, 2);
    w.as(ALICE, () => alice.receive(old.payload, old.from));
    assert.equal(revOf(alice, item.id), undefined);
  });

  it("does not revive a temporary mark deleted while a mixed batch waits for a Scene write", async (t) => {
    const w = world(t);
    w.users.get(ALICE).role = 3;
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const bob = w.join(BOB);
    const permanent = w.stored({ author: GM });
    const temporary = w.temp({ author: GM });
    recolor(w, alice, [permanent.id, temporary.id], "#0000ff");
    w.pump();
    assert.equal(revOf(alice, temporary.id), 1);
    assert.ok(remove(w, gm, temporary.id));
    w.pump();
    assert.equal(revOf(alice, temporary.id), undefined);
    await w.settle();
    assert.equal(revOf(alice, temporary.id), undefined);
    assert.equal(revOf(bob, temporary.id), undefined);
    assert.equal(flagged(w, permanent.id).revision, 1);
  });

  it("uses the authenticated manager's placement, even when the author broadcast arrives first", async (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const bob = w.join(BOB);
    const layer = w.as(GM, () => gm.session.createLayer())!;
    w.as(GM, () => gm.session.updateLayer(layer.id, { min: 2 }));
    await w.settle();
    const item = w.temp();
    assert.ok(bob.session.layers.effectiveVisible(layer.id, new Set(), false));
    w.as(GM, () => gm.session.moveToLayer([item], layer.id));
    const request = take(w, (p) => p.t === "w");
    w.as(ALICE, () => alice.receive(request.payload, request.from));
    const applied = take(w, (p) => p.t === "a");
    w.as(BOB, () => bob.receive(applied.payload, applied.from));
    assert.equal(revOf(bob, item.id), 0, "author alone does not have permission");
    const accepted = take(w, (p) => p.t === "W");
    w.as(GM, () => gm.receive(accepted.payload, accepted.from));
    const grant = take(w, (p) => p.t === "g");
    w.as(BOB, () => bob.receive(grant.payload, ALICE));
    assert.equal(revOf(bob, item.id), 0, "the operator must be authenticated");
    w.as(BOB, () => bob.receive(grant.payload, GM));
    assert.equal(revOf(bob, item.id), 1);
    assert.equal(bob.session.store.get(item.id)?.item.lid, layer.id);
    w.pump();
    assert.equal(revOf(gm, item.id), 1);

    const lateId = "LateJoining00001";
    w.users.set(lateId, { id: lateId, role: 1, isGM: false, active: true });
    const late = w.join(lateId);
    w.pump();
    assert.equal(revOf(late, item.id), 1, "join sync carries both the item and the operator's authorisation");
    assert.equal(late.session.store.get(item.id)?.item.lid, layer.id);
  });

  it("remembers unseen temporary tombstones without blocking another author's mark", (t) => {
    const w = world(t);
    const alice = w.join(ALICE);
    const item = w.temp();
    const bob = w.join(BOB);
    assert.ok(remove(w, alice, item.id));
    w.pump();
    w.as(BOB, () => {
      bob.receive(w.env({ t: "e", item: toWire(item) }), ALICE);
      bob.receive(w.env({ t: "r", to: BOB, items: [toWire(item)] }), ALICE);
      assert.equal(bob.session.store.has(item.id), false);
      bob.receive(w.env({ t: "e", item: toWire(item) }), GM);
    });
    assert.equal(bob.session.store.get(item.id)?.item.author, GM);
  });
});

describe("write receipts under throttling and delay", () => {
  it("does not time out work still in the send queue, and the tail is undoable", async (t) => {
    const tick = clockFor(t);
    const w = world(t);
    w.join(GM);
    const alice = w.join(ALICE);
    const points = Array.from({ length: 1200 }, (_, i) => [i, 10 + (i % 3), 0.5]).flat();
    const items = Array.from({ length: 370 }, () => makeItem({ expiresAt: null, points }));
    for (const item of items) w.scene.flags[MODULE_ID].items[item.id] = toWire(item);
    w.sync();
    const last = items.at(-1)!.id;
    recolor(
      w,
      alice,
      items.map((item) => item.id),
      "#0000ff",
    );
    await w.settle();
    const advance = async () => {
      tick(100);
      await w.settle();
    };
    for (let ms = 0; ms < PENDING_TIMEOUT_MS; ms += 100) await advance();
    assert.equal(flagged(w, last).revision, 0, "the tail is still queued at the old deadline");
    assert.equal(alice.session.display.previewing(last), true);
    assert.deepEqual(w.notices, []);
    for (let i = 0; i < 1000 && flagged(w, last).revision === 0; i++) await advance();
    assert.equal(flagged(w, last).revision, 1);
    assert.ok(alice.session.history.canUndo);
    w.as(ALICE, () => alice.session.undo());
    await w.settle();
    for (let i = 0; i < 1000 && flagged(w, last).revision === 1; i++) await advance();
    assert.equal(flagged(w, last).revision, 2);
    assert.equal(flagged(w, last).color, items.at(-1)!.color);
    assert.deepEqual(w.notices, []);
  });

  it("retries with the original op id and reconciles an authenticated success even after the final deadline", async (t) => {
    const tick = clockFor(t);
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.stored();
    recolor(w, alice, [item.id], "#0000ff");
    const first = w.queue.find((m) => m.payload.t === "w")!;
    w.pump();
    await gm.session.writer.drain();
    const reply = take(w, (p) => p.t === "W");
    tick(PENDING_TIMEOUT_MS);
    const repeated = w.queue.find((m) => m.payload.t === "w")!;
    assert.equal(repeated.payload.ops[0].opId, first.payload.ops[0].opId);
    w.pump();
    assert.equal(flagged(w, item.id).revision, 1);
    assert.ok(alice.session.history.canUndo);

    recolor(w, alice, [item.id], "#00ff00");
    w.pump();
    await gm.session.writer.drain();
    const late = take(w, (p) => p.t === "W");
    tick(PENDING_TIMEOUT_MS);
    take(w, (p) => p.t === "w");
    tick(PENDING_TIMEOUT_MS);
    assert.ok(w.notices.some((notice) => notice.endsWith(":Notify.EditUnconfirmed")));
    assert.equal(alice.session.history.size.undo, 1);
    w.as(ALICE, () => alice.receive(late.payload, BOB));
    assert.equal(alice.session.history.size.undo, 1);
    w.as(ALICE, () => alice.receive(late.payload, late.from));
    w.as(ALICE, () => alice.receive(reply.payload, reply.from));
    assert.equal(revOf(alice, item.id), 2);
    assert.equal(alice.session.history.size.undo, 2);
  });

  it("keeps a late undo reversible if its original history step has already closed", async (t) => {
    const tick = clockFor(t);
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.stored();
    recolor(w, alice, [item.id], "#0000ff");
    await w.settle();

    assert.ok(w.as(ALICE, () => alice.session.undo()));
    w.pump();
    await gm.session.writer.drain();
    const late = take(w, (p) => p.t === "W");
    tick(PENDING_TIMEOUT_MS);
    take(w, (p) => p.t === "w");
    tick(PENDING_TIMEOUT_MS);
    assert.equal(alice.session.history.busy, false);
    assert.equal(alice.session.history.canUndo, false);
    w.as(ALICE, () => alice.receive(late.payload, late.from));
    assert.equal(colorOf(alice, item.id), item.color);
    assert.ok(w.as(ALICE, () => alice.session.undo()));
    await w.settle();
    assert.equal(flagged(w, item.id).color, "#0000ff");
    assert.equal(flagged(w, item.id).revision, 3);
  });
});

describe("previews outside the store", () => {
  it("drops a drag preview on a remote change, commit conflict or cancel without writing the start back", (t) => {
    const w = world(t);
    const gm = w.join(GM);
    const alice = w.join(ALICE);
    const item = w.temp({ mode: "screen", anchor: [0, 0], points: [-400, -400, 0.5, -360, -380, 0.5] });
    const mods = { shift: false, alt: false, ctrl: false };
    const pt = (x: number, y: number) => ({ cx: x, cy: y, time: 0, pressure: 0.5, pointerType: "mouse" });

    // Cancel: nothing is written, the store never saw the preview.
    w.as(ALICE, () => {
      alice.session.selectedId = item.id;
      assert.equal(alice.session.startTransformHandle("move", 110, 105), true);
      alice.session.pointerMove([pt(160, 150)], mods);
      assert.notDeepEqual(alice.session.display.get(item.id)!.item.points, item.points);
      assert.equal(alice.session.store.get(item.id)!.item, item);
      alice.session.cancelGesture();
    });
    assert.equal(alice.session.display.get(item.id)!.item, item);
    assert.equal(w.writes().length, 0);

    // A remote edit lands mid-drag; the commit was based on the start and is refused.
    w.as(ALICE, () => {
      alice.session.selectedId = item.id;
      alice.session.startTransformHandle("move", 110, 105);
      alice.session.pointerMove([pt(160, 150)], mods);
    });
    recolor(w, gm, [item.id], "#0000ff");
    w.pump();
    assert.equal(colorOf(alice, item.id), "#0000ff", "accepted by the author while she drags");
    w.as(ALICE, () => alice.session.pointerUp(pt(160, 150), mods));
    w.pump();
    const shown = alice.session.display.get(item.id)!.item;
    assert.equal(shown.color, "#0000ff");
    assert.deepEqual(
      shown.points.filter((_, i) => i % 3 !== 2),
      item.points.filter((_, i) => i % 3 !== 2),
      "the refused move is not shown",
    );
    assert.equal(alice.session.display.previewing(item.id), false);
    assert.equal(revOf(alice, item.id), 1, "the gesture-start snapshot was not written back");
    assert.ok(w.notices.includes(`${ALICE}:Notify.EditConflict`));
    assert.equal(alice.session.history.canUndo, false);
  });
});

describe("protocol version", () => {
  it("tells the user when a peer speaks another protocol version", (t) => {
    const w = world(t);
    const alice = w.join(ALICE);
    w.as(ALICE, () => alice.receive({ v: 1, scene: SCENE, t: "u", item: {} }, BOB));
    assert.ok(w.notices.some((n) => n.startsWith(`${ALICE}:Notify.ProtocolMismatch`)));
    assert.equal(G.game.user.id, GM);
  });
});
