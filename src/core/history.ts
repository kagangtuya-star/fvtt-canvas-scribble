import { LIMITS } from "../constants.ts";
import type { LayerNode } from "./layers.ts";
import type { ScribbleItem } from "./types.ts";

/**
 * Per-user undo/redo (command pattern). Each command records only the items
 * it touched — never snapshots of the whole scene — and its inverse is
 * applied through a {@link HistoryExecutor}, which routes the change to the
 * right place (local store, socket, GM write for permanent items).
 *
 * Undo and redo are conditional writes: every object change remembers the
 * revision each side was last confirmed at, and the executor's arbiter only
 * accepts the inverse when the object is still at that revision. Accepted
 * changes receive a new revision; only they move to the other stack, so a
 * remote edit in between makes undo report a conflict instead of reverting it.
 *
 * History is local to one client and one user, so Ctrl+Z only ever reverts
 * your own operations; an executor refuses operations the user may not do.
 */

/** One object's transition. `null` = absent (never existed, or deleted: a tombstone). */
export interface ItemChange {
  readonly id: string;
  readonly before: ScribbleItem | null;
  readonly after: ScribbleItem | null;
  /** Last confirmed revision of the `before` side (a tombstone revision when `before` is null; -1 = never existed). */
  beforeRev: number;
  /** Last confirmed revision of the `after` side (a tombstone revision when `after` is null). */
  afterRev: number;
}

/** What callers record. Item commands are normalised into `items` changes. */
export type Command =
  | { type: "create"; items: ScribbleItem[] }
  /** `revs` = the deletions' tombstone revisions (default: one above each item's revision). */
  | { type: "delete"; items: ScribbleItem[]; revs?: ReadonlyMap<string, number> }
  /** `after` items carry their confirmed revisions. */
  | { type: "update"; before: ScribbleItem[]; after: ScribbleItem[] }
  | { type: "items"; changes: ItemChange[] }
  | { type: "layers"; before: LayerNode[]; after: LayerNode[]; scene?: string }
  | { type: "compound"; cmds: Command[] };

/** Stored command shape. */
export type Recorded =
  | { type: "items"; changes: ItemChange[] }
  | { type: "layers"; before: LayerNode[]; after: LayerNode[]; scene?: string }
  | { type: "compound"; cmds: Recorded[] };

export interface HistoryExecutor {
  /**
   * Apply each change towards `before` (undo) or `after` (redo) as a conditional write based on the
   * current side's confirmed revision. `done` receives the new confirmed revision of every accepted
   * change (it may run synchronously).
   */
  items(changes: readonly ItemChange[], undo: boolean, done: (confirmed: ReadonlyMap<string, number>) => void): void;
  /** Can this item still be shown (not expired, same scene)? */
  usable(item: ScribbleItem): boolean;
  /** Upsert layer nodes (undo/redo of layer changes). */
  restoreLayers?(nodes: LayerNode[]): void;
  /** Remove layer nodes by id (undo of layer create / redo of layer delete). */
  removeLayers?(ids: string[], done: (ok: boolean) => void): void;
  /** Can layer changes for this scene still be applied? */
  layersUsable?(scene?: string): boolean;
}

function normalise(cmd: Command): Recorded | null {
  switch (cmd.type) {
    case "create":
      return {
        type: "items",
        changes: cmd.items.map((i) => ({ id: i.id, before: null, after: i, beforeRev: -1, afterRev: i.revision })),
      };
    case "delete":
      return {
        type: "items",
        changes: cmd.items.map((i) => ({
          id: i.id,
          before: i,
          after: null,
          beforeRev: i.revision,
          afterRev: cmd.revs?.get(i.id) ?? i.revision + 1,
        })),
      };
    case "update": {
      const before = new Map(cmd.before.map((i) => [i.id, i]));
      const changes: ItemChange[] = [];
      for (const a of cmd.after) {
        const b = before.get(a.id);
        if (b) changes.push({ id: a.id, before: b, after: a, beforeRev: b.revision, afterRev: a.revision });
      }
      return { type: "items", changes };
    }
    case "items":
      return { type: "items", changes: cmd.changes };
    case "layers":
      return cmd;
    case "compound": {
      const cmds = cmd.cmds.map(normalise).filter((c): c is Recorded => !!c && !isEmpty(c));
      return { type: "compound", cmds };
    }
  }
}

function isEmpty(cmd: Recorded): boolean {
  switch (cmd.type) {
    case "items":
      return cmd.changes.length === 0;
    case "layers":
      return cmd.before.length === 0 && cmd.after.length === 0;
    case "compound":
      return cmd.cmds.length === 0 || cmd.cmds.every(isEmpty);
  }
}

function* changesOf(cmd: Recorded): Generator<ItemChange> {
  if (cmd.type === "items") yield* cmd.changes;
  else if (cmd.type === "compound") for (const c of cmd.cmds) yield* changesOf(c);
}

export class History {
  readonly #undo: Recorded[] = [];
  readonly #redo: Recorded[] = [];
  readonly #limit: number;
  /** Undo/redo steps run one after another: each one's revisions depend on the previous result. */
  readonly #queue: ((finish: () => void) => void)[] = [];
  #busy = false;
  /** Bumped by `record` / `clear`; a step that finishes after a new command does not reach the redo stack. */
  #generation = 0;

  constructor(limit: number = LIMITS.maxHistory) {
    this.#limit = limit;
  }

  record(cmd: Command): void {
    const rec = normalise(cmd);
    if (!rec || isEmpty(rec)) return;
    this.#generation++;
    this.#undo.push(rec);
    if (this.#undo.length > this.#limit) this.#undo.shift();
    this.#redo.length = 0;
  }

  clear(): void {
    this.#generation++;
    this.#undo.length = 0;
    this.#redo.length = 0;
  }

  get canUndo(): boolean {
    return this.#undo.length > 0;
  }

  get canRedo(): boolean {
    return this.#redo.length > 0;
  }

  /** An undo or redo is waiting for its arbiter. */
  get busy(): boolean {
    return this.#busy;
  }

  get size(): { undo: number; redo: number } {
    return { undo: this.#undo.length, redo: this.#redo.length };
  }

  /**
   * Undo the newest command that still refers to usable items (stale ones are skipped). `done` gets the part
   * that was accepted, or null; `attempted` tells a refused command (conflict: it is dropped, older commands
   * stay untouched) from an empty stack. Runs synchronously when the executor answers synchronously.
   */
  undo(exec: HistoryExecutor, done?: (cmd: Recorded | null, attempted: boolean) => void): void {
    this.#enqueue((finish) => this.#step(exec, true, (cmd, attempted) => (done?.(cmd, attempted), finish())));
  }

  redo(exec: HistoryExecutor, done?: (cmd: Recorded | null, attempted: boolean) => void): void {
    this.#enqueue((finish) => this.#step(exec, false, (cmd, attempted) => (done?.(cmd, attempted), finish())));
  }

  /** Drop commands whose items are all unusable (expired). */
  prune(exec: HistoryExecutor): void {
    const live = (c: Recorded): boolean => {
      switch (c.type) {
        case "items":
          return c.changes.some((ch) => {
            const item = ch.after ?? ch.before;
            return !!item && (ch.after === null || exec.usable(item));
          });
        case "layers":
          return exec.layersUsable ? exec.layersUsable(c.scene) : true;
        case "compound":
          return c.cmds.some(live);
      }
    };
    for (const stack of [this.#undo, this.#redo]) {
      for (let i = stack.length - 1; i >= 0; i--) if (!live(stack[i]!)) stack.splice(i, 1);
    }
  }

  #enqueue(task: (finish: () => void) => void): void {
    this.#queue.push(task);
    this.#pump();
  }

  #pump(): void {
    while (!this.#busy && this.#queue.length) {
      const task = this.#queue.shift()!;
      this.#busy = true;
      let sync = true;
      let finished = false;
      task(() => {
        finished = true;
        this.#busy = false;
        if (!sync) this.#pump();
      });
      sync = false;
      if (!finished) return;
    }
  }

  #step(exec: HistoryExecutor, undo: boolean, done: (cmd: Recorded | null, attempted: boolean) => void): void {
    const from = undo ? this.#undo : this.#redo;
    const to = undo ? this.#redo : this.#undo;
    const generation = this.#generation;
    const next = (): void => {
      const cmd = from.pop();
      if (!cmd) return done(null, false);
      this.#apply(cmd, exec, undo, (applied, attempted) => {
        if (!applied) return attempted ? done(null, true) : next(); // refused: stop; stale (expired): skip it
        if (generation === this.#generation) {
          to.push(applied);
          if (to.length > this.#limit) to.shift();
        }
        done(applied, true);
      });
    };
    next();
  }

  /**
   * After `change` moved to revision `revision`, the neighbouring command on the stack it came from may have
   * expected the old revision of the side we just reproduced. That expectation carries over only when it is
   * exactly the revision this change was based on (our own confirmed chain); otherwise it stays and its next
   * undo/redo reports the conflict.
   */
  #link(stack: Recorded[], id: string, expected: number, revision: number, undo: boolean): void {
    for (let i = stack.length - 1; i >= 0; i--) {
      for (const change of changesOf(stack[i]!)) {
        if (change.id !== id) continue;
        if (undo && change.afterRev === expected) change.afterRev = revision;
        if (!undo && change.beforeRev === expected) change.beforeRev = revision;
        return;
      }
    }
  }

  #apply(
    cmd: Recorded,
    exec: HistoryExecutor,
    undo: boolean,
    done: (applied: Recorded | null, attempted: boolean) => void,
  ): void {
    switch (cmd.type) {
      case "items": {
        const usable = cmd.changes.filter((c) => {
          const target = undo ? c.before : c.after;
          const source = undo ? c.after : c.before;
          return (!target || exec.usable(target)) && (!source || exec.usable(source)) && !!(target || source);
        });
        if (!usable.length) return done(null, false);
        exec.items(usable, undo, (confirmed) => {
          const kept: ItemChange[] = [];
          for (const change of usable) {
            const revision = confirmed.get(change.id);
            if (revision === undefined) continue;
            if (undo) {
              const expected = change.beforeRev;
              change.beforeRev = revision;
              this.#link(this.#undo, change.id, expected, revision, true);
            } else {
              const expected = change.afterRev;
              change.afterRev = revision;
              this.#link(this.#redo, change.id, expected, revision, false);
            }
            kept.push(change);
          }
          done(kept.length ? { type: "items", changes: kept } : null, true);
        });
        return;
      }
      case "layers": {
        if (exec.layersUsable && !exec.layersUsable(cmd.scene)) return done(null, false);
        const target = undo ? cmd.before : cmd.after;
        const prev = undo ? cmd.after : cmd.before;
        const targetIds = new Set(target.map((n) => n.id));
        const toRemove = prev.filter((n) => !targetIds.has(n.id)).map((n) => n.id);
        if (!target.length && !toRemove.length) return done(null, false);
        if (target.length) exec.restoreLayers?.(target);
        if (toRemove.length && exec.removeLayers) {
          exec.removeLayers(toRemove, (ok) => done(ok ? cmd : null, true));
          return;
        }
        return done(cmd, true);
      }
      case "compound": {
        const order = undo ? [...cmd.cmds].reverse() : cmd.cmds;
        const kept: Recorded[] = [];
        let attempted = false;
        let itemConflict = false;
        let i = 0;
        const next = (): void => {
          if (i >= order.length) {
            if (!kept.length) return done(null, attempted);
            if (undo) kept.reverse();
            return done(kept.length === 1 ? kept[0]! : { type: "compound", cmds: kept }, true);
          }
          const part = order[i++]!;
          if (itemConflict && part.type === "layers") {
            const keep = new Set((undo ? part.before : part.after).map((node) => node.id));
            if ((undo ? part.after : part.before).some((node) => !keep.has(node.id))) return next();
          }
          this.#apply(part, exec, undo, (applied, tried) => {
            attempted ||= tried;
            if (tried && part.type === "items" && applied?.type !== "items") itemConflict = true;
            if (part.type === "items" && applied?.type === "items" && applied.changes.length < part.changes.length)
              itemConflict = true;
            if (applied) kept.push(applied);
            next();
          });
        };
        next();
        return;
      }
    }
  }
}
