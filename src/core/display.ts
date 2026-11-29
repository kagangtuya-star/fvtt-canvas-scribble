import { compareEntries, itemBounds } from "./store.ts";
import type { Entry, ItemStore, StoreEvent } from "./store.ts";
import type { ScribbleItem } from "./types.ts";

/** What the renderer and the interaction code read: an item store or a view of one. */
export interface StoreView {
  on(fn: (e: StoreEvent) => void): () => void;
  get(id: string): Entry | undefined;
  has(id: string): boolean;
  values(): IterableIterator<Entry>;
  ordered(filter?: (e: Entry) => boolean): Entry[];
  sweep(now: number): Entry[];
}

/**
 * The formal store with local previews on top. Drags, text and partial-eraser
 * previews and not-yet-confirmed edits are overlays: they never enter the
 * formal {@link ItemStore}, so a remote change still lands there while the
 * preview is shown, and dropping an overlay (cancel, conflict, failure) only
 * reveals the latest confirmed content — nothing is written back.
 *
 * An overlay of `null` hides the item (a deletion waiting for its arbiter).
 * Each overlay has an owner token so a newer gesture's preview is not removed
 * when an older request settles.
 */
export class DisplayStore implements StoreView {
  readonly #base: ItemStore;
  readonly #overlay = new Map<string, { item: ScribbleItem | null; owner: unknown; entry: Entry | null }>();
  readonly #listeners = new Set<(e: StoreEvent) => void>();

  constructor(base: ItemStore) {
    this.#base = base;
    base.on((e) => this.#fromBase(e));
  }

  on(fn: (e: StoreEvent) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #emit(e: StoreEvent): void {
    for (const fn of this.#listeners) fn(e);
  }

  #fromBase(e: StoreEvent): void {
    if (e.type === "reset") {
      this.#overlay.clear();
      this.#emit(e);
      return;
    }
    const over = this.#overlay.get(e.entry.item.id);
    if (!over) {
      this.#emit(e);
      return;
    }
    if (e.type === "remove") {
      // Deleted underneath the preview: the latest content wins; the pending request will report the conflict.
      this.#overlay.delete(e.entry.item.id);
      if (over.entry) this.#emit({ type: "remove", entry: over.entry });
      return;
    }
    // The preview stays in front; refresh its derived entry (state / order) without showing the base change.
    if (over.item) {
      const previous = over.entry ?? e.entry;
      over.entry = this.#entry(over.item, e.entry);
      this.#emit({ type: "update", entry: over.entry, previous });
    }
  }

  #entry(item: ScribbleItem, base: Entry | undefined): Entry {
    return { item, state: base?.state ?? "temp", bounds: itemBounds(item), seq: base?.seq ?? Number.MAX_SAFE_INTEGER };
  }

  /** Show `item` (or hide the id with `null`) instead of the formal entry. Only existing items can be previewed. */
  preview(id: string, item: ScribbleItem | null, owner: unknown): void {
    const base = this.#base.get(id);
    const previous = this.#overlay.get(id)?.entry ?? (this.#overlay.has(id) ? null : (base ?? null));
    if (!base) {
      this.drop(id);
      return;
    }
    const entry = item ? this.#entry(item, base) : null;
    this.#overlay.set(id, { item, owner, entry });
    if (entry) this.#emit(previous ? { type: "update", entry, previous } : { type: "add", entry });
    else if (previous) this.#emit({ type: "remove", entry: previous });
  }

  /** Hand an overlay to a new owner (a gesture's preview becomes the request's). */
  adopt(id: string, from: unknown, to: unknown): void {
    const over = this.#overlay.get(id);
    if (over && over.owner === from) over.owner = to;
  }

  owner(id: string): unknown {
    return this.#overlay.get(id)?.owner;
  }

  previewing(id: string): boolean {
    return this.#overlay.has(id);
  }

  /** Remove an overlay (only the given owner's, when one is passed); the formal entry shows again. */
  drop(id: string, owner?: unknown): void {
    const over = this.#overlay.get(id);
    if (!over || (owner !== undefined && over.owner !== owner)) return;
    this.#overlay.delete(id);
    const base = this.#base.get(id);
    if (base)
      this.#emit(over.entry ? { type: "update", entry: base, previous: over.entry } : { type: "add", entry: base });
    else if (over.entry) this.#emit({ type: "remove", entry: over.entry });
  }

  get(id: string): Entry | undefined {
    const over = this.#overlay.get(id);
    if (!over) return this.#base.get(id);
    if (!over.item) return undefined;
    const base = this.#base.get(id);
    if (!base) return undefined;
    return over.entry ?? (over.entry = this.#entry(over.item, base));
  }

  has(id: string): boolean {
    return !!this.get(id);
  }

  *values(): IterableIterator<Entry> {
    for (const entry of this.#base.values()) {
      const shown = this.#overlay.has(entry.item.id) ? this.get(entry.item.id) : entry;
      if (shown) yield shown;
    }
  }

  ordered(filter?: (e: Entry) => boolean): Entry[] {
    return [...this.values()].filter((e) => !filter || filter(e)).sort(compareEntries);
  }

  sweep(now: number): Entry[] {
    const removed = this.#base.sweep(now);
    for (const entry of removed) this.drop(entry.item.id);
    return removed;
  }
}
