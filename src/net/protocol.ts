import { LIMITS } from "../constants.ts";
import type { WireLayer } from "../core/layers.ts";
import { MAP_LAYERS } from "../core/types.ts";
import type { MapLayer, WireItem } from "../core/types.ts";
import type { WireStroke } from "../media/ops.ts";

/**
 * Socket protocol (`module.canvas-scribble`). Messages are small JSON
 * objects; geometry travels as compact encoded point strings (see
 * core/codec.ts), never as images.
 *
 * The sender's identity is the user id Foundry's server attaches to every
 * relayed message; nothing in a payload identifies its author. Every
 * receiver re-validates permissions, limits and item content.
 *
 *   s  start      live item begins (style, first points)
 *   p  points     live points replacing the tail from index `from`
 *   b  batch      live starts, snapshots and points sharing one envelope
 *   e  end        final canonical item; `persist` asks the GM to store it
 *   x  cancel     live item abandoned
 *   w  write      conditional edits of existing items `{ opId, id, baseRevision, kind, payload }`,
 *                 addressed to the item's arbiter (active GM for permanent, author for temporary)
 *   W  results    the arbiter's per-op answer to `w` (accepted with the new revision, or why not)
 *   a  applied    a temporary item's author publishes accepted versions and tombstones
 *   c  clear      tiered clear (see ClearScope)
 *   q  query      late joiner asks peers for their temporary items
 *   r  reply      a peer's own temporary items, addressed to `to`
 *   n  nack       the GM refused to store an item (budget/permission)
 *
 * Wet media (strokes are simulation inputs; dry results arrive as GM bakes in the Scene flags):
 *   ms  media start   stroke header and first points
 *   mp  media points  live points replacing the tail from index `from`
 *   me  media end     the complete stroke (receivers add what they missed)
 *   mu  media undo    the author undid a stroke
 *   mq / mr           late joiner asks for recent wet strokes / a peer replies with its own
 */

/**
 * Version 2 replaced the unversioned `u` / `U` / `d` writes with `w` / `W` / `a`. Mixing versions would let
 * unversioned writes bypass conflict checks, so receivers drop every message of another version.
 */
export const PROTOCOL_VERSION = 2;

export type ClearScope =
  /** The sender's own temporary items (screen + map). */
  | "mine"
  /** Everyone's screen items. */
  | "screen"
  /** Everyone's temporary map items. */
  | "mapTemp"
  /** Everyone's temporary items (screen + map). */
  | "allTemp"
  /** The sender's own permanent items in the scene. */
  | "minePermanent"
  /** Every permanent item of the scene. */
  | "permanent"
  /** The scene's wet-media paint. */
  | "media"
  /** Every item (and mask stroke) on one map layer. */
  | "layer";

export const CLEAR_SCOPES: readonly ClearScope[] = [
  "mine",
  "screen",
  "mapTemp",
  "allTemp",
  "minePermanent",
  "permanent",
  "media",
  "layer",
];

export type LayerDeleteItems = "delete" | `move:${string}`;

export type NackReason = "permission" | "budget" | "count" | "invalid";

/** `update` covers edits, recolouring, moves, partial erasing and layer moves; `restore` revives a tombstone. */
export type OpKind = "update" | "delete" | "restore";
export const OP_KINDS: readonly OpKind[] = ["update", "delete", "restore"];

/** One conditional write. `payload` is the full replacement item for `update` and `restore`. */
export interface WriteOp {
  opId: string;
  id: string;
  /** Revision the requester based the change on (a tombstone's revision for `restore`). */
  baseRevision: number;
  kind: OpKind;
  payload?: WireItem;
}

export type OpFailure =
  /** The item changed (or was deleted / restored) since `baseRevision`. */
  | "conflict"
  /** No item or tombstone with this id. */
  | "missing"
  /** Role, ownership, layer lock or layer role refused the sender. */
  | "permission"
  | "budget"
  | "count"
  | "invalid"
  /** Nobody can decide right now (no active GM, the temporary item's author is offline). */
  | "unavailable"
  /** Accepted, but the Scene write failed. */
  | "failed";

export const OP_FAILURES: readonly OpFailure[] = [
  "conflict",
  "missing",
  "permission",
  "budget",
  "count",
  "invalid",
  "unavailable",
  "failed",
];

export interface OpResult {
  opId: string;
  id: string;
  ok: boolean;
  /** New revision when accepted; the arbiter's current revision on conflict (-1 when unknown). */
  revision: number;
  reason?: OpFailure;
}

/** Tombstone of a deleted item: `[id, revision]`. */
export type WireTomb = [string, number];

/** An operator's authorisation for one accepted temporary placement; this message carries no item geometry. */
export interface WirePlacement {
  author: string;
  id: string;
  revision: number;
  layer: MapLayer;
  lid?: string;
  mask?: true;
}

type Envelope = { v: number; scene: string };
export type LiveUpdate =
  | { t: "s"; item: WireItem }
  | { t: "p"; id: string; from: number; pts: string; ang?: string; tl?: string; sp?: string };

export type Message =
  | (Envelope & LiveUpdate)
  | (Envelope & { t: "b"; updates: LiveUpdate[] })
  | { v: number; t: "e"; scene: string; item: WireItem; persist?: boolean }
  | { v: number; t: "x"; scene: string; id: string }
  | { v: number; t: "w"; scene: string; to: string; ops: WriteOp[] }
  | { v: number; t: "W"; scene: string; to: string; results: OpResult[] }
  | { v: number; t: "a"; scene: string; items: WireItem[]; gone: WireTomb[] }
  | { v: number; t: "g"; scene: string; placements: WirePlacement[]; to?: string }
  | { v: number; t: "c"; scene: string; scope: "media" }
  | { v: number; t: "L"; scene: string; layers: WireLayer[] }
  | { v: number; t: "Ld"; scene: string; ids: string[]; opId: string; to: string }
  | { v: number; t: "q"; scene: string }
  | { v: number; t: "r"; scene: string; to: string; items: WireItem[] }
  | { v: number; t: "n"; scene: string; to: string; id: string; reason: NackReason }
  | { v: number; t: "ms"; scene: string; s: WireStroke }
  | { v: number; t: "mp"; scene: string; id: string; from: number; pts: string }
  | { v: number; t: "me"; scene: string; s: WireStroke }
  | { v: number; t: "mu"; scene: string; id: string }
  | { v: number; t: "mq"; scene: string }
  | { v: number; t: "mr"; scene: string; to: string; strokes: WireStroke[] };

export type MessageType = Message["t"];

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const isId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Upper bound for a single raw message (characters of JSON). */
export const MAX_MESSAGE_CHARS = 256 * 1024;
/** Items in one `r` reply. */
export const MAX_BATCH = 200;
/** Ops in one `w` request, results in one `W`, items plus tombstones in one `a`. */
export const MAX_UPDATE_BATCH = 50;
/** Layer nodes in one `L` or `Ld` batch. */
export const MAX_LAYER_BATCH = 50;
/** The largest symmetry preset produces twelve live items per gesture. */
export const MAX_LIVE_BATCH = 12;
/** Strokes in one `mr` reply. */
export const MAX_STROKE_BATCH = 20;

const isRevision = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= -1 && (v as number) <= 1e9;

function isWriteOp(raw: unknown): raw is WriteOp {
  if (!isObj(raw) || !isId(raw.opId) || !isId(raw.id) || !isRevision(raw.baseRevision)) return false;
  if (!OP_KINDS.includes(raw.kind as OpKind)) return false;
  if (raw.kind === "delete") return raw.payload === undefined;
  return isObj(raw.payload) && raw.payload.id === raw.id;
}

function isOpResult(raw: unknown): raw is OpResult {
  if (!isObj(raw) || !isId(raw.opId) || !isId(raw.id) || typeof raw.ok !== "boolean" || !isRevision(raw.revision))
    return false;
  return raw.ok ? raw.reason === undefined : OP_FAILURES.includes(raw.reason as OpFailure);
}

function isPlacement(raw: unknown): raw is WirePlacement {
  return (
    isObj(raw) &&
    isId(raw.author) &&
    isId(raw.id) &&
    isRevision(raw.revision) &&
    raw.revision > 0 &&
    MAP_LAYERS.includes(raw.layer as MapLayer) &&
    (raw.lid === undefined || isId(raw.lid)) &&
    (raw.mask === undefined || raw.mask === true)
  );
}

function isLiveUpdate(raw: unknown): raw is LiveUpdate {
  if (!isObj(raw)) return false;
  if (raw.t === "s") return isObj(raw.item);
  return (
    raw.t === "p" &&
    isId(raw.id) &&
    Number.isInteger(raw.from) &&
    (raw.from as number) >= 0 &&
    typeof raw.pts === "string" &&
    (raw.ang === undefined || typeof raw.ang === "string") &&
    (raw.tl === undefined || typeof raw.tl === "string") &&
    (raw.sp === undefined || typeof raw.sp === "string")
  );
}

/**
 * Structural validation of an inbound payload. Item contents are checked
 * separately by `sanitizeItem`; this only guarantees the envelope's shape.
 */
export function parseMessage(raw: unknown): Message | null {
  if (!isObj(raw) || raw.v !== PROTOCOL_VERSION || !isId(raw.scene)) return null;
  const scene = raw.scene;
  switch (raw.t) {
    case "s":
    case "p":
      return isLiveUpdate(raw) ? { ...raw, v: PROTOCOL_VERSION, scene } : null;
    case "b":
      return Array.isArray(raw.updates) &&
        raw.updates.length > 0 &&
        raw.updates.length <= MAX_LIVE_BATCH &&
        raw.updates.every(isLiveUpdate)
        ? { t: "b", v: PROTOCOL_VERSION, scene: raw.scene, updates: raw.updates }
        : null;
    case "w":
      return isId(raw.to) &&
        Array.isArray(raw.ops) &&
        raw.ops.length > 0 &&
        raw.ops.length <= MAX_UPDATE_BATCH &&
        raw.ops.every(isWriteOp)
        ? { v: PROTOCOL_VERSION, t: "w", scene, to: raw.to, ops: raw.ops }
        : null;
    case "W":
      return isId(raw.to) &&
        Array.isArray(raw.results) &&
        raw.results.length > 0 &&
        raw.results.length <= MAX_UPDATE_BATCH &&
        raw.results.every(isOpResult)
        ? { v: PROTOCOL_VERSION, t: "W", scene, to: raw.to, results: raw.results }
        : null;
    case "a": {
      const items = raw.items ?? [];
      const gone = raw.gone ?? [];
      if (!Array.isArray(items) || !Array.isArray(gone) || !items.every(isObj)) return null;
      if (!items.length && !gone.length) return null;
      if (items.length + gone.length > MAX_UPDATE_BATCH) return null;
      const tombs = gone.every((g) => Array.isArray(g) && g.length === 2 && isId(g[0]) && isRevision(g[1]));
      return tombs
        ? { v: PROTOCOL_VERSION, t: "a", scene, items: items as unknown as WireItem[], gone: gone as WireTomb[] }
        : null;
    }
    case "g":
      return Array.isArray(raw.placements) &&
        raw.placements.length > 0 &&
        raw.placements.length <= MAX_UPDATE_BATCH &&
        raw.placements.every(isPlacement) &&
        (raw.to === undefined || isId(raw.to))
        ? { v: PROTOCOL_VERSION, t: "g", scene, placements: raw.placements, to: raw.to }
        : null;
    case "e":
      if (!isObj(raw.item)) return null;
      return {
        v: PROTOCOL_VERSION,
        t: "e",
        scene: raw.scene,
        item: raw.item as unknown as WireItem,
        persist: raw.persist === true,
      };
    case "x":
      return isId(raw.id) ? (raw as unknown as Message) : null;
    case "c":
      return raw.scope === "media" ? { v: PROTOCOL_VERSION, t: "c", scene, scope: "media" } : null;
    case "L":
      return Array.isArray(raw.layers) &&
        raw.layers.length > 0 &&
        raw.layers.length <= MAX_LAYER_BATCH &&
        raw.layers.every(isObj)
        ? { v: PROTOCOL_VERSION, t: "L", scene, layers: raw.layers as unknown as WireLayer[] }
        : null;
    case "Ld": {
      if (!Array.isArray(raw.ids) || raw.ids.length === 0 || raw.ids.length > LIMITS.maxLayers || !raw.ids.every(isId))
        return null;
      return isId(raw.opId) && isId(raw.to)
        ? { v: PROTOCOL_VERSION, t: "Ld", scene, ids: raw.ids as string[], opId: raw.opId, to: raw.to }
        : null;
    }
    case "q":
      return raw as unknown as Message;
    case "r":
      return isId(raw.to) && Array.isArray(raw.items) && raw.items.length <= MAX_BATCH
        ? (raw as unknown as Message)
        : null;
    case "n":
      return isId(raw.to) && isId(raw.id) && typeof raw.reason === "string" ? (raw as unknown as Message) : null;
    case "ms":
    case "me":
      return isObj(raw.s) ? { v: PROTOCOL_VERSION, t: raw.t, scene, s: raw.s as unknown as WireStroke } : null;
    case "mp":
      return isId(raw.id) && Number.isInteger(raw.from) && (raw.from as number) >= 0 && typeof raw.pts === "string"
        ? { v: PROTOCOL_VERSION, t: "mp", scene, id: raw.id, from: raw.from as number, pts: raw.pts }
        : null;
    case "mu":
      return isId(raw.id) ? { v: PROTOCOL_VERSION, t: "mu", scene, id: raw.id } : null;
    case "mq":
      return { v: PROTOCOL_VERSION, t: "mq", scene };
    case "mr":
      return isId(raw.to) &&
        Array.isArray(raw.strokes) &&
        raw.strokes.length <= MAX_STROKE_BATCH &&
        raw.strokes.every(isObj)
        ? { v: PROTOCOL_VERSION, t: "mr", scene, to: raw.to, strokes: raw.strokes as unknown as WireStroke[] }
        : null;
    default:
      return null;
  }
}

/** Rate-limit cost of a message: [messages, points, items]. */
export function messageCost(msg: Message): [number, number, number] {
  const points = (item: WireItem) =>
    Math.ceil(
      (String(item?.points ?? "").length +
        String(item?.angles ?? "").length +
        String(item?.tilt ?? "").length +
        String(item?.speed ?? "").length) /
        6,
    );
  const liveCost = (update: LiveUpdate): [number, number] =>
    update.t === "s"
      ? [points(update.item), 1]
      : [
          Math.ceil(
            (update.pts.length + (update.ang?.length ?? 0) + (update.tl?.length ?? 0) + (update.sp?.length ?? 0)) / 6,
          ),
          0,
        ];
  switch (msg.t) {
    case "p":
    case "s":
      return [1, ...liveCost(msg)];
    case "b": {
      let p = 0;
      let i = 0;
      for (const update of msg.updates) {
        const [pointCost, itemCost] = liveCost(update);
        p += pointCost;
        i += itemCost;
      }
      return [1, p, i];
    }
    case "e":
      return [1, points(msg.item), 1];
    case "r":
      return [1, msg.items.reduce((n, i) => n + points(i), 0), msg.items.length];
    case "w":
      return [
        1,
        msg.ops.reduce((n, op) => n + (op.payload ? points(op.payload) : 0), 0),
        Math.ceil(msg.ops.length / 10),
      ];
    case "a":
      return [1, msg.items.reduce((n, i) => n + points(i), 0), Math.ceil((msg.items.length + msg.gone.length) / 10)];
    case "g":
      return [1, 0, Math.ceil(msg.placements.length / 10)];
    case "L":
      return [1, 0, Math.ceil(msg.layers.length / 10)];
    case "Ld":
      return [1, 0, Math.ceil(msg.ids.length / 10)];
    case "ms":
    case "me":
      return [1, Math.ceil(String(msg.s?.pts ?? "").length / 6), 1];
    case "mp":
      return [1, Math.ceil(msg.pts.length / 6), 0];
    case "mr":
      return [1, msg.strokes.reduce((n, s) => n + Math.ceil(String(s?.pts ?? "").length / 6), 0), msg.strokes.length];
    default:
      return [1, 0, 0];
  }
}
