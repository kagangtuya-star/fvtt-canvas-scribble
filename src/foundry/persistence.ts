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
 *   flags.canvas-scribble.ref         = { w, h }   (reference scene size of the coordinates)
 *
 * One key per item/layer keeps every write a small diff (adding a stroke never
 * resends the others). Only the active GM writes: players send their
 * permanent items/layer edits over the socket, the GM re-validates them
 * (author forced to the authenticated sender, role, budget) and batches writes.
 */

export const FLAG_ITEMS = "items";
export const FLAG_LAYERS = "layers";
export const FLAG_REF = "ref";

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

interface Pending {
  scene: FoundryScene;
  sets: Map<string, WireItem>;
  deletes: Set<string>;
  layerSets: Map<string, WireLayer>;
  layerDeletes: Set<string>;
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

  /** Queue an item write. Returns a refusal reason when the scene's budget would be exceeded. */
  write(scene: FoundryScene, item: ScribbleItem): WriteRefusal | null {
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

  /** Queue a layer removal and all resulting item changes as one batch. */
  removeLayers(
    scene: FoundryScene,
    ids: string[],
    deleteItems: string[],
    moveItems: ScribbleItem[],
  ): WriteRefusal | null {
    const previous = this.#pending.get(scene.id);
    if (previous && moveItems.length) {
      this.#pending.set(scene.id, { ...previous, sets: new Map(previous.sets), deletes: new Set(previous.deletes) });
    }
    for (const item of moveItems) {
      const refusal = this.write(scene, item);
      if (!refusal) continue;
      if (previous) this.#pending.set(scene.id, previous);
      else this.#pending.delete(scene.id);
      return refusal;
    }
    if (deleteItems.length) this.delete(scene, deleteItems);
    this.deleteLayers(scene, ids);
    return null;
  }

  delete(scene: FoundryScene, ids: Iterable<string>): void {
    const p = this.#batch(scene);
    for (const id of ids) {
      p.sets.delete(id);
      p.deletes.add(id);
    }
    this.#schedule();
  }

  deleteLayers(scene: FoundryScene, ids: Iterable<string>): void {
    const p = this.#batch(scene);
    for (const id of ids) {
      p.layerSets.delete(id);
      p.layerDeletes.add(id);
    }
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

      if (p.sets.size && !flagsOf(p.scene)[FLAG_REF]) data[`flags.${MODULE_ID}.${FLAG_REF}`] = sceneSize(p.scene);
      if (!Object.keys(data).length) continue;
      try {
        await p.scene.update(data, { render: false, animate: false });
      } catch (err) {
        this.onError?.(err);
      }
    }
    this.#writing = [];
  }

  /** Wait for queued writes (tests, scene change). */
  async drain(): Promise<void> {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
      this.#inflight = this.#inflight.then(() => this.#flush());
    }
    await this.#inflight;
  }
}
