import { LIMITS } from "../constants.ts";
import type { LayerNode } from "./layers.ts";
import type { ScribbleItem } from "./types.ts";

/**
 * Per-user undo/redo (command pattern). Each command records only the items
 * it touched — never snapshots of the whole scene — and its inverse is
 * applied through a {@link HistoryExecutor}, which routes the change to the
 * right place (local store, socket, GM write for permanent items).
 *
 * History is local to one client and one user, so Ctrl+Z only ever reverts
 * your own operations; an executor refuses operations the user may not do.
 */
export type Command =
  | { type: "create"; items: ScribbleItem[] }
  | { type: "delete"; items: ScribbleItem[] }
  | { type: "update"; before: ScribbleItem[]; after: ScribbleItem[] }
  | { type: "layers"; before: LayerNode[]; after: LayerNode[]; scene?: string }
  | { type: "compound"; cmds: Command[] };

export interface HistoryExecutor {
  /** Re-create items exactly as recorded (ids, authors, timing). */
  restore(items: ScribbleItem[]): void;
  remove(items: ScribbleItem[]): void;
  replace(items: ScribbleItem[]): void;
  /** Can this item still be shown (not expired, same scene)? */
  usable(item: ScribbleItem): boolean;
  /** Upsert layer nodes (undo/redo of layer changes). */
  restoreLayers?(nodes: LayerNode[]): void;
  /** Remove layer nodes by id (undo of layer create / redo of layer delete). */
  removeLayers?(ids: string[]): void;
  /** Can layer changes for this scene still be applied? */
  layersUsable?(scene?: string): boolean;
}

function isEmptyCommand(cmd: Command): boolean {
  switch (cmd.type) {
    case "create":
    case "delete":
      return cmd.items.length === 0;
    case "update":
      return cmd.before.length === 0 && cmd.after.length === 0;
    case "layers":
      return cmd.before.length === 0 && cmd.after.length === 0;
    case "compound":
      return cmd.cmds.length === 0 || cmd.cmds.every(isEmptyCommand);
  }
}

export class History {
  readonly #undo: Command[] = [];
  readonly #redo: Command[] = [];
  readonly #limit: number;

  constructor(limit: number = LIMITS.maxHistory) {
    this.#limit = limit;
  }

  record(cmd: Command): void {
    if (isEmptyCommand(cmd)) return;
    this.#undo.push(cmd);
    if (this.#undo.length > this.#limit) this.#undo.shift();
    this.#redo.length = 0;
  }

  clear(): void {
    this.#undo.length = 0;
    this.#redo.length = 0;
  }

  get canUndo(): boolean {
    return this.#undo.length > 0;
  }

  get canRedo(): boolean {
    return this.#redo.length > 0;
  }

  get size(): { undo: number; redo: number } {
    return { undo: this.#undo.length, redo: this.#redo.length };
  }

  /** Undo the newest command that still refers to usable items. Returns the applied command. */
  undo(exec: HistoryExecutor): Command | null {
    while (this.#undo.length) {
      const cmd = this.#undo.pop()!;
      if (!this.#apply(cmd, exec, true)) continue; // stale (e.g. expired temporary items): skip it
      this.#redo.push(cmd);
      return cmd;
    }
    return null;
  }

  redo(exec: HistoryExecutor): Command | null {
    while (this.#redo.length) {
      const cmd = this.#redo.pop()!;
      if (!this.#apply(cmd, exec, false)) continue;
      this.#undo.push(cmd);
      return cmd;
    }
    return null;
  }

  /** Drop commands whose items are all unusable (expired). */
  prune(exec: HistoryExecutor): void {
    const live = (c: Command): boolean => {
      switch (c.type) {
        case "create":
          return c.items.some((i) => exec.usable(i));
        case "delete":
          return true;
        case "update":
          return c.after.some((i) => exec.usable(i));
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

  #apply(cmd: Command, exec: HistoryExecutor, inverse: boolean): boolean {
    switch (cmd.type) {
      case "create": {
        const items = cmd.items.filter((i) => exec.usable(i));
        if (!items.length) return false;
        if (inverse) exec.remove(items);
        else exec.restore(items);
        return true;
      }
      case "delete": {
        const items = cmd.items.filter((i) => exec.usable(i));
        if (!items.length) return false;
        if (inverse) exec.restore(items);
        else exec.remove(items);
        return true;
      }
      case "update": {
        const target = inverse ? cmd.before : cmd.after;
        const items = target.filter((i) => exec.usable(i));
        if (!items.length) return false;
        exec.replace(items);
        return true;
      }
      case "layers": {
        if (exec.layersUsable && !exec.layersUsable(cmd.scene)) return false;
        const target = inverse ? cmd.before : cmd.after;
        const prev = inverse ? cmd.after : cmd.before;
        const targetIds = new Set(target.map((n) => n.id));
        const toRemove = prev.filter((n) => !targetIds.has(n.id)).map((n) => n.id);
        if (!target.length && !toRemove.length) return false;
        if (target.length) exec.restoreLayers?.(target);
        if (toRemove.length) exec.removeLayers?.(toRemove);
        return true;
      }
      case "compound": {
        let applied = false;
        if (inverse) {
          for (let i = cmd.cmds.length - 1; i >= 0; i--) {
            if (this.#apply(cmd.cmds[i]!, exec, true)) applied = true;
          }
        } else {
          for (let i = 0; i < cmd.cmds.length; i++) {
            if (this.#apply(cmd.cmds[i]!, exec, false)) applied = true;
          }
        }
        return applied;
      }
    }
  }
}
