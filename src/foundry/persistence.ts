import { LIMITS, MODULE_ID } from "../constants.ts";
import { sanitizeLayer, toWireLayer, wireLayerSize } from "../core/layers.ts";
import type { LayerNode, WireLayer } from "../core/layers.ts";
import { sanitizeItem, toWire, wireSize } from "../core/sanitize.ts";
import type { ScribbleItem, WireItem } from "../core/types.ts";
import { deletion, deletionField } from "./compat.ts";

/**
 * Permanent map annotations and layer definitions live in the Scene document:
 *
 *   flags.canvas-scribble.items.<id>  = WireItem   (one key per item)
 *   flags.canvas-scribble.layers.<id> = WireLayer  (one key per layer/group)
 *   flags.canvas-scribble.tombs.<id>  = { r, a, t } (deleted item: tombstone revision, author, time)
 *   flags.canvas-scribble.ref         = { w, h }   (reference scene size of the coordinates)
 *
 * One key per item/layer keeps every write a small diff (adding a stroke never
 * resends the others). Only the active GM writes: players send their
 * permanent items/layer edits over the socket, the GM re-validates them
 * (author forced to the authenticated sender, role, budget) and batches writes.
 */

export const FLAG_ITEMS = "items";
export const FLAG_LAYERS = "layers";
export const FLAG_TOMBS = "tombs";
export const FLAG_REF = "ref";

/** Newest tombstones kept per scene; restoring an older deletion reports a conflict. */
export const MAX_TOMBS = 512;

/** A deleted permanent item: the revision its deletion received, its author and when (ms). */
export interface Tomb {
  r: number;
  a: string;
  t: number;
}

export interface SceneRef {
  w: number;
  h: number;
}

type SceneLike = FoundryScene & {
  dimensions?: { sceneWidth?: number; sceneHeight?: number };
  width?: number;
  height?: number;
};

function flagsOf(scene: FoundryScene): Record<string, unknown> {
  return (scene.flags?.[MODULE_ID] ?? {}) as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The wire object is a replacement; preserve that meaning under Foundry's recursive merge. */
function wirePatch(previous: unknown, wire: object, optionalKeys: readonly string[]): Record<string, unknown> {
  const next = wire as Record<string, unknown>;
  if (!isRecord(previous)) return next;
  const patch = { ...next };
  for (const key of optionalKeys) {
    if (Object.hasOwn(previous, key) && !Object.hasOwn(next, key)) {
      const [field, value] = deletionField(key);
      patch[field] = value;
    }
  }
  return patch;
}

const LAYER_OPTIONAL = ["lock", "alock", "clip", "mask", "min", "aud"] as const;

/** Raw stored items (unvalidated). */
export function rawItems(scene: FoundryScene): Record<string, unknown> {
  const items = flagsOf(scene)[FLAG_ITEMS];
  return items && typeof items === "object" ? (items as Record<string, unknown>) : {};
}

/** Raw stored tombstones (unvalidated). Scenes saved before tombstones existed have none. */
export function rawTombs(scene: FoundryScene): Record<string, unknown> {
  const tombs = flagsOf(scene)[FLAG_TOMBS];
  return tombs && typeof tombs === "object" ? (tombs as Record<string, unknown>) : {};
}

export function readTomb(raw: unknown): Tomb | null {
  if (!isRecord(raw)) return null;
  const { r, a, t } = raw;
  if (!Number.isInteger(r) || (r as number) < 0 || typeof a !== "string" || !USER_ID.test(a)) return null;
  return { r: r as number, a, t: Number.isFinite(t) ? (t as number) : 0 };
}

/** Raw stored layer nodes (unvalidated). */
export function rawLayers(scene: FoundryScene): Record<string, unknown> {
  const layers = flagsOf(scene)[FLAG_LAYERS];
  return layers && typeof layers === "object" ? (layers as Record<string, unknown>) : {};
}

/** Validate one stored layer node. */
export function readStoredLayer(id: string, raw: unknown): LayerNode | null {
  const node = sanitizeLayer(raw);
  if (!node || node.id !== id) return null;
  return node;
}

/** Current scene rectangle size (document dimensions, valid for scenes that are not viewed). */
export function sceneSize(scene: FoundryScene): SceneRef {
  const s = scene as SceneLike;
  const w = s.dimensions?.sceneWidth ?? s.width ?? 4000;
  const h = s.dimensions?.sceneHeight ?? s.height ?? 3000;
  return { w: Math.max(1, w), h: Math.max(1, h) };
}

/** Reference size of stored coordinates; falls back to the current size. */
export function sceneRef(scene: FoundryScene): SceneRef {
  const ref = flagsOf(scene)[FLAG_REF] as Partial<SceneRef> | undefined;
  if (ref && Number.isFinite(ref.w) && Number.isFinite(ref.h) && ref.w! > 0 && ref.h! > 0)
    return { w: ref.w!, h: ref.h! };
  return sceneSize(scene);
}

const USER_ID = /^[A-Za-z0-9]{1,32}$/;

/**
 * Validate one stored item. Stored data was written by a GM after
 * validation, but Scene flags can be edited by any scene owner, so it is
 * checked again; the stored author is kept (it is not a socket claim).
 */
export function readStored(scene: FoundryScene, id: string, raw: unknown, now: number): ScribbleItem | null {
  if (!raw || typeof raw !== "object") return null;
  const author = (raw as { author?: unknown }).author;
  if (typeof author !== "string" || !USER_ID.test(author)) return null;
  const ref = sceneRef(scene);
  const item = sanitizeItem(raw, {
    author,
    scene: scene.id,
    now,
    allowPermanent: true,
    allowExpired: true,
    mapExtent: { w: ref.w, h: ref.h },
  });
  if (!item || item.id !== id || item.mode !== "map" || item.expiresAt !== null) return null;
  return item;
}

/** Approximate stored bytes of the module's items and layer nodes in a scene. */
export function storedBytes(scene: FoundryScene): { bytes: number; count: number; layerCount: number } {
  return measureUsage(Object.values(rawItems(scene)), Object.values(rawLayers(scene)));
}

function measureUsage(items: Iterable<unknown>, layers: Iterable<unknown>) {
  let bytes = 0;
  let count = 0;
  let layerCount = 0;
  for (const value of items) {
    if (!value) continue;
    count++;
    try {
      bytes += JSON.stringify(value).length;
    } catch {
      /* ignore */
    }
  }
  for (const value of layers) {
    if (!value) continue;
    layerCount++;
    try {
      bytes += JSON.stringify(value).length;
    } catch {
      /* ignore */
    }
  }
  return { bytes, count, layerCount };
}

export type WriteRefusal = "budget" | "count";

type Done = (ok: boolean) => void;

interface Pending {
  scene: FoundryScene;
  sets: Map<string, WireItem>;
  deletes: Set<string>;
  tombSets: Map<string, Tomb>;
  tombDeletes: Set<string>;
  layerSets: Map<string, WireLayer>;
  layerDeletes: Set<string>;
  /** Called once the batch holding the item's latest change is written (or failed). */
  done: Map<string, Done[]>;
  layerDone: Done[];
  /** Stored usage when the batch was opened (computed once per batch). */
  base: { bytes: number; count: number; layerCount: number };
  addedBytes: number;
  addedCount: number;
  addedLayers: number;
}

/**
 * Batches Scene flag writes on the active GM (several strokes and layer
 * changes per update, at most one update in flight per scene).
 */
export class SceneWriter {
  readonly #pending = new Map<string, Pending>();
  /** Batches currently being written (their items/layers are not in the Scene flags yet). */
  #writing: Pending[] = [];
  readonly #budget: () => number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #inflight: Promise<void> = Promise.resolve();
  onError: ((err: unknown) => void) | null = null;

  constructor(budgetBytes: () => number) {
    this.#budget = budgetBytes;
  }

  #batch(scene: FoundryScene): Pending {
    let p = this.#pending.get(scene.id);
    if (!p) {
      p = {
        scene,
        sets: new Map(),
        deletes: new Set(),
        tombSets: new Map(),
        tombDeletes: new Set(),
        done: new Map(),
        layerDone: [],
        layerSets: new Map(),
        layerDeletes: new Set(),
        base: this.#writing.some((batch) => batch.scene.id === scene.id)
          ? measureUsage(this.currentItems(scene).values(), this.currentLayers(scene).values())
          : storedBytes(scene),
        addedBytes: 0,
        addedCount: 0,
        addedLayers: 0,
      };
      this.#pending.set(scene.id, p);
    }
    return p;
  }

  #onDone(p: Pending, id: string, done?: Done): void {
    if (!done) return;
    const list = p.done.get(id);
    if (list) list.push(done);
    else p.done.set(id, [done]);
  }

  /**
   * Queue an item write (and drop its tombstone: a restore). Returns a refusal reason when the scene's budget
   * would be exceeded; otherwise `done` reports whether the Scene update succeeded.
   */
  write(scene: FoundryScene, item: ScribbleItem, done?: Done): WriteRefusal | null {
    const wire = toWire(item);
    const size = wireSize(wire);
    const p = this.#batch(scene);
    const existing =
      p.sets.get(item.id) ??
      this.#writing.find((batch) => batch.scene.id === scene.id)?.sets.get(item.id) ??
      rawItems(scene)[item.id];
    const isNew = !existing;
    if (isNew) {
      const used = p.base;
      if (used.count + p.addedCount + 1 > LIMITS.maxPersistentItems) return "count";
      if (used.bytes + p.addedBytes + size > this.#budget()) return "budget";
      p.addedBytes += size;
      p.addedCount++;
    } else if (existing) {
      // Updates may grow an item (partial erase masks); they still respect the budget.
      let before = 0;
      try {
        before = JSON.stringify(existing).length;
      } catch {
        /* ignore */
      }
      const used = p.base;
      if (size > before && used.bytes + p.addedBytes + (size - before) > this.#budget()) return "budget";
      p.addedBytes += Math.max(0, size - before);
    }
    p.deletes.delete(item.id);
    p.sets.set(item.id, wire);
    p.tombSets.delete(item.id);
    p.tombDeletes.add(item.id);
    this.#onDone(p, item.id, done);
    this.#schedule();
    return null;
  }

  /** Queue a layer node write. Returns a refusal reason when count or byte budget would be exceeded. */
  writeLayer(scene: FoundryScene, node: LayerNode): WriteRefusal | null {
    const wire = toWireLayer(node);
    const size = wireLayerSize(wire);
    const p = this.#batch(scene);
    const existing =
      p.layerSets.get(node.id) ??
      this.#writing.find((batch) => batch.scene.id === scene.id)?.layerSets.get(node.id) ??
      rawLayers(scene)[node.id];
    const isNew = !existing;
    if (isNew) {
      if (p.base.layerCount + p.addedLayers + 1 > LIMITS.maxLayers) return "count";
      if (p.base.bytes + p.addedBytes + size > this.#budget()) return "budget";
      p.addedBytes += size;
      p.addedLayers++;
    } else if (existing) {
      let before = 0;
      try {
        before = JSON.stringify(existing).length;
      } catch {
        /* ignore */
      }
      if (size > before && p.base.bytes + p.addedBytes + (size - before) > this.#budget()) return "budget";
      p.addedBytes += Math.max(0, size - before);
    }
    p.layerDeletes.delete(node.id);
    p.layerSets.set(node.id, wire);
    this.#schedule();
    return null;
  }

  /** An item queued or being written for a scene (not yet visible in its flags). */
  queued(scene: FoundryScene, id: string): WireItem | undefined {
    for (const p of this.#latestBatches(scene)) {
      if (p.deletes.has(id)) return undefined;
      if (p.sets.has(id)) return p.sets.get(id);
    }
    return undefined;
  }

  /** A layer node queued or being written for a scene (not yet visible in its flags). */
  queuedLayer(scene: FoundryScene, id: string): WireLayer | undefined {
    for (const p of this.#latestBatches(scene)) {
      if (p.layerDeletes.has(id)) return undefined;
      if (p.layerSets.has(id)) return p.layerSets.get(id);
    }
    return undefined;
  }

  layerDeleting(scene: FoundryScene, id: string): boolean {
    for (const p of this.#latestBatches(scene)) {
      if (p.layerDeletes.has(id)) return true;
      if (p.layerSets.has(id)) return false;
    }
    return false;
  }

  /** The tombstone of a deleted item, including queued and in-flight deletions and restores. */
  currentTomb(scene: FoundryScene, id: string): Tomb | null {
    for (const p of this.#latestBatches(scene)) {
      if (p.tombSets.has(id)) return p.tombSets.get(id)!;
      if (p.tombDeletes.has(id)) return null;
    }
    return readTomb(rawTombs(scene)[id]);
  }

  *#latestBatches(scene: FoundryScene): Generator<Pending> {
    const pending = this.#pending.get(scene.id);
    if (pending) yield pending;
    for (const p of this.#writing) if (p.scene.id === scene.id) yield p;
  }

  currentItem(scene: FoundryScene, id: string): unknown {
    for (const p of this.#latestBatches(scene)) {
      if (p.deletes.has(id)) return undefined;
      if (p.sets.has(id)) return p.sets.get(id);
    }
    return rawItems(scene)[id];
  }

  currentItems(scene: FoundryScene): Map<string, unknown> {
    const items = new Map(Object.entries(rawItems(scene)));
    for (const p of [...this.#latestBatches(scene)].reverse()) {
      for (const id of p.deletes) items.delete(id);
      for (const [id, wire] of p.sets) items.set(id, wire);
    }
    return items;
  }

  currentLayers(scene: FoundryScene): Map<string, unknown> {
    const layers = new Map(Object.entries(rawLayers(scene)));
    for (const p of [...this.#latestBatches(scene)].reverse()) {
      for (const id of p.layerDeletes) layers.delete(id);
      for (const [id, wire] of p.layerSets) layers.set(id, wire);
    }
    return layers;
  }

  /**
   * Queue deletions. Each existing item leaves a tombstone one revision above its last one; returns those
   * tombstone revisions. `done` runs once per id with the Scene update's outcome.
   */
  delete(scene: FoundryScene, ids: Iterable<string>, done?: Done): Map<string, number> {
    const tombs = new Map<string, number>();
    const now = Date.now();
    for (const id of ids) {
      const current = this.currentItem(scene, id) as Partial<WireItem> | undefined;
      const p = this.#batch(scene);
      if (current && typeof current === "object") {
        const revision = Number.isInteger(current.revision) ? current.revision! : 0;
        const author = typeof current.author === "string" && USER_ID.test(current.author) ? current.author : "";
        if (author) {
          p.tombSets.set(id, { r: revision + 1, a: author, t: now });
          p.tombDeletes.delete(id);
          tombs.set(id, revision + 1);
        }
      }
      p.sets.delete(id);
      p.deletes.add(id);
      this.#onDone(p, id, done);
    }
    this.#schedule();
    return tombs;
  }

  deleteLayers(scene: FoundryScene, ids: Iterable<string>, done?: Done): void {
    const p = this.#batch(scene);
    for (const id of ids) {
      p.layerSets.delete(id);
      p.layerDeletes.add(id);
    }
    if (done) p.layerDone.push(done);
    this.#schedule();
  }

  #schedule(): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#inflight = this.#inflight.then(() => this.#flush());
    }, 60);
  }

  async #flush(): Promise<void> {
    const batches = [...this.#pending.values()];
    this.#pending.clear();
    this.#writing = batches;
    for (const p of batches) {
      const data: Record<string, unknown> = {};
      const itemBase = `flags.${MODULE_ID}.${FLAG_ITEMS}`;
      const storedItems = rawItems(p.scene);
      for (const id of p.deletes) if (id in storedItems) Object.assign(data, deletion(itemBase, id));
      for (const [id, wire] of p.sets) {
        const previous = storedItems[id];
        const patch = wirePatch(previous, wire, ["lid", "role"]);
        if (isRecord(previous) && wire.style) patch.style = wirePatch(previous.style, wire.style, ["atop", "mop"]);
        data[`${itemBase}.${id}`] = patch;
      }

      const layerBase = `flags.${MODULE_ID}.${FLAG_LAYERS}`;
      const storedLayers = rawLayers(p.scene);
      for (const id of p.layerDeletes) if (id in storedLayers) Object.assign(data, deletion(layerBase, id));
      for (const [id, wire] of p.layerSets)
        data[`${layerBase}.${id}`] = wirePatch(storedLayers[id], wire, LAYER_OPTIONAL);

      const tombBase = `flags.${MODULE_ID}.${FLAG_TOMBS}`;
      const storedTombs = rawTombs(p.scene);
      for (const id of p.tombDeletes) if (id in storedTombs) Object.assign(data, deletion(tombBase, id));
      // Sort both sets together; for equal timestamps, new writes follow existing tombstones.
      const tombs = new Map(Object.entries(storedTombs).filter(([id]) => !p.tombDeletes.has(id)));
      for (const [id, tomb] of p.tombSets) {
        tombs.delete(id);
        tombs.set(id, tomb);
      }
      if (tombs.size > MAX_TOMBS) {
        const oldest = [...tombs].sort((a, b) => (readTomb(a[1])?.t ?? 0) - (readTomb(b[1])?.t ?? 0));
        for (const [id] of oldest.slice(0, tombs.size - MAX_TOMBS)) {
          tombs.delete(id);
          p.tombSets.delete(id);
          p.tombDeletes.add(id);
          if (id in storedTombs) Object.assign(data, deletion(tombBase, id));
        }
      }
      for (const [id, tomb] of p.tombSets) {
        if (tombs.has(id)) data[`${tombBase}.${id}`] = tomb;
      }

      if (p.sets.size && !flagsOf(p.scene)[FLAG_REF]) data[`flags.${MODULE_ID}.${FLAG_REF}`] = sceneSize(p.scene);
      let ok = true;
      if (Object.keys(data).length) {
        try {
          await p.scene.update(data, { render: false, animate: false });
        } catch (err) {
          ok = false;
          this.onError?.(err);
        }
      }
      if (!ok) this.#dropDependents(p);
      for (const list of p.done.values()) for (const done of list) done(ok);
      for (const done of p.layerDone) done(ok);
    }
    this.#writing = [];
  }

  /** Changes queued after a failed batch were based on its state: fail them instead of writing them. */
  #dropDependents(failed: Pending): void {
    const next = this.#pending.get(failed.scene.id);
    if (!next) return;
    const ids = new Set([...failed.sets.keys(), ...failed.deletes]);
    for (const id of ids) {
      if (!next.sets.has(id) && !next.deletes.has(id)) continue;
      next.sets.delete(id);
      next.deletes.delete(id);
      next.tombSets.delete(id);
      next.tombDeletes.delete(id);
      const list = next.done.get(id);
      next.done.delete(id);
      for (const done of list ?? []) done(false);
    }
  }

  /** Wait for queued writes (tests, scene change). */
  async drain(): Promise<void> {
    do {
      if (this.#timer) {
        clearTimeout(this.#timer);
        this.#timer = null;
        this.#inflight = this.#inflight.then(() => this.#flush());
      }
      await this.#inflight;
    } while (this.#timer);
  }
}
