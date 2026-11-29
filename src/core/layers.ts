import { LIMITS } from "../constants.ts";
import { ROLES } from "./permissions.ts";
import { cleanText } from "./text-layout.ts";
import { MAP_LAYERS } from "./types.ts";
import type { MapLayer, ScribbleItem } from "./types.ts";

/**
 * Layer tree data model, fractional indexing, validation and tree queries.
 *
 * The three Foundry stacking positions (`below`, `above`, `top`) are fixed root
 * planes; user layers and groups live inside them. Every plane has an implicit
 * virtual base layer (with a reserved id) that is only persisted to Scene flags
 * once edited, so existing scenes remain unchanged.
 */

export type LayerBlend =
  | "pass"
  | "normal"
  | "multiply"
  | "screen"
  | "add"
  | "overlay"
  | "darken"
  | "lighten"
  | "color-dodge"
  | "color-burn"
  | "hard-light"
  | "soft-light"
  | "difference"
  | "exclusion"
  | "hue"
  | "saturation"
  | "color"
  | "luminosity";

export const STANDARD_LAYER_BLENDS: readonly Exclude<LayerBlend, "pass">[] = [
  "normal",
  "multiply",
  "screen",
  "add",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
];

export const LAYER_BLENDS: readonly LayerBlend[] = ["pass", ...STANDARD_LAYER_BLENDS];

/** Blends that PIXI 7 WebGL renders natively on sprites without a backdrop copy. */
export const NATIVE_GPU_BLENDS: ReadonlySet<LayerBlend> = new Set(["normal", "multiply", "screen", "add"]);

export interface LayerMask {
  on: boolean;
  fill: "reveal" | "hide";
  link: boolean;
}

export interface LayerNode {
  id: string;
  kind: "layer" | "group";
  parent: string | null;
  plane: MapLayer;
  key: string;
  name: string;
  vis: boolean;
  op: number;
  blend: LayerBlend;
  lock?: boolean;
  alock?: boolean;
  clip?: boolean;
  mask?: LayerMask;
  min?: number;
  aud?: "all" | "gm";
  rev: number;
}

export type WireLayer = LayerNode;

/** Reserved IDs for the three planes' implicit base layers and the fixed wet-media node. */
export const BASE_LAYER_ID: Record<MapLayer, string> = {
  below: "csBaseBelow0",
  above: "csBaseAbove0",
  top: "csBaseTop00",
};

export const MEDIA_LAYER_ID = "csWetMedia00";

const BASE_PLANE_BY_ID: Readonly<Record<string, MapLayer>> = {
  [BASE_LAYER_ID.below]: "below",
  [BASE_LAYER_ID.above]: "above",
  [BASE_LAYER_ID.top]: "top",
};

export function basePlaneOf(id: string): MapLayer | null {
  return BASE_PLANE_BY_ID[id] ?? null;
}

export function isBaseLayerId(id: string): boolean {
  return id in BASE_PLANE_BY_ID;
}

export function isMediaLayerId(id: string): boolean {
  return id === MEDIA_LAYER_ID;
}

const DEFAULT_BASE_NAME: Record<MapLayer, string> = {
  below: "Below tokens",
  above: "Above tokens",
  top: "Top",
};

export function makeBaseLayer(plane: MapLayer, name?: string): LayerNode {
  return {
    id: BASE_LAYER_ID[plane],
    kind: "layer",
    parent: null,
    plane,
    key: "V",
    name: name ?? DEFAULT_BASE_NAME[plane],
    vis: true,
    op: 1,
    blend: "normal",
    rev: 0,
  };
}

export function makeMediaLayer(name = "Wet paint"): LayerNode {
  return {
    id: MEDIA_LAYER_ID,
    kind: "layer",
    parent: null,
    plane: "below",
    key: "01",
    name,
    vis: true,
    op: 1,
    blend: "normal",
    rev: 0,
  };
}

/* -------------------------------------------- */
/*  Fractional indexing (base62 lexicographic)  */
/* -------------------------------------------- */

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = DIGITS.length; // 62
const MID_CHAR = DIGITS[BASE >> 1]!; // "V"
const KEY_RE = /^[0-9A-Za-z]{1,64}$/;

const digitOf = (ch: string): number => {
  const c = ch.charCodeAt(0);
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 90) return c - 65 + 10;
  if (c >= 97 && c <= 122) return c - 97 + 36;
  return -1;
};

/** Valid fractional index key: non-empty base62 string not ending in `'0'` (so a smaller key always exists). */
export function isValidKey(k: unknown): k is string {
  return typeof k === "string" && KEY_RE.test(k) && !k.endsWith("0");
}

function keyBefore(b: string): string {
  for (let i = 0; i < b.length; i++) {
    const d = digitOf(b[i]!);
    if (d > 1) return b.slice(0, i) + DIGITS[d >> 1]!;
    if (d === 1) return b.slice(0, i) + "0" + MID_CHAR;
  }
  return "0" + MID_CHAR;
}

function keyAfter(a: string): string {
  for (let i = 0; i < a.length; i++) {
    const d = digitOf(a[i]!);
    if (d < BASE - 1) return a.slice(0, i) + DIGITS[d + 1]!;
  }
  return a + MID_CHAR;
}

/**
 * Generate a key strictly between `a` and `b` in JS string order (`a < k < b`).
 * Passing `null` for an endpoint means unbounded on that side.
 */
export function generateKeyBetween(a: string | null, b: string | null): string {
  if (a !== null && !isValidKey(a)) throw new Error(`Invalid fractional key: ${a}`);
  if (b !== null && !isValidKey(b)) throw new Error(`Invalid fractional key: ${b}`);
  if (a === null && b === null) return MID_CHAR;
  if (a === null) return keyBefore(b!);
  if (b === null) return keyAfter(a);
  if (a >= b) throw new Error(`Fractional key order invalid: ${a} >= ${b}`);

  let out = "";
  for (let i = 0; ; i++) {
    const ai = i < a.length ? digitOf(a[i]!) : 0;
    const bi = i < b.length ? digitOf(b[i]!) : BASE;
    if (ai === bi) {
      out += DIGITS[ai]!;
      continue;
    }
    if (bi - ai > 1) {
      return out + DIGITS[(ai + bi) >> 1]!;
    }
    // bi - ai === 1: emit ai (strictly < b at index i), then find a suffix strictly > a.slice(i + 1).
    out += DIGITS[ai]!;
    for (let j = i + 1; ; j++) {
      if (j >= a.length) return out + MID_CHAR;
      const aj = digitOf(a[j]!);
      if (aj < BASE - 1) return out + DIGITS[(aj + BASE) >> 1]!;
      out += DIGITS[aj]!;
    }
  }
}

/** Generate `n` strictly increasing keys between `a` and `b` (balanced bisection keeps keys short). */
export function generateNKeysBetween(a: string | null, b: string | null, n: number): string[] {
  if (n <= 0) return [];
  if (n === 1) return [generateKeyBetween(a, b)];
  if (b === null) {
    const out: string[] = [];
    let prev = a;
    for (let i = 0; i < n; i++) {
      const k = generateKeyBetween(prev, null);
      out.push(k);
      prev = k;
    }
    return out;
  }
  if (a === null) {
    const out: string[] = [];
    let next = b;
    for (let i = 0; i < n; i++) {
      const k = generateKeyBetween(null, next);
      out.push(k);
      next = k;
    }
    return out.reverse();
  }
  const mid = n >> 1;
  const k = generateKeyBetween(a, b);
  return [...generateNKeysBetween(a, k, mid), k, ...generateNKeysBetween(k, b, n - mid - 1)];
}

export const compareLayerOrder = (a: Pick<LayerNode, "key" | "id">, b: Pick<LayerNode, "key" | "id">): number =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/* -------------------------------------------- */
/*  Sanitization                                */
/* -------------------------------------------- */

const ID_RE = /^[A-Za-z0-9_-]{8,32}$/;

const clampNum = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

/** Validate an untrusted layer node (Scene flags or socket payload). Returns `null` if invalid. */
export function sanitizeLayer(raw: unknown): LayerNode | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return null;
  const id = r.id;

  const basePlane = basePlaneOf(id);
  const media = isMediaLayerId(id);
  const kind: "layer" | "group" = basePlane || media ? "layer" : r.kind === "group" ? "group" : "layer";
  const parent =
    basePlane || media
      ? null
      : typeof r.parent === "string" && ID_RE.test(r.parent) && r.parent !== id
        ? r.parent
        : null;
  const plane: MapLayer =
    basePlane ?? (media ? "below" : MAP_LAYERS.includes(r.plane as MapLayer) ? (r.plane as MapLayer) : "above");

  const key = isValidKey(r.key) ? r.key : MID_CHAR;
  const rawName = typeof r.name === "string" ? cleanText(r.name).replace(/\n/g, " ").trim() : "";
  const name = (rawName || (basePlane ? DEFAULT_BASE_NAME[basePlane] : kind === "group" ? "Group" : "Layer")).slice(
    0,
    LIMITS.maxLayerName,
  );
  const vis = typeof r.vis === "boolean" ? r.vis : true;
  const op = Math.round(clampNum(r.op, 0, 1, 1) * 1000) / 1000;

  let blend: LayerBlend =
    typeof r.blend === "string" && (LAYER_BLENDS as readonly string[]).includes(r.blend)
      ? (r.blend as LayerBlend)
      : kind === "group"
        ? "pass"
        : "normal";
  if (kind === "layer" && blend === "pass") blend = "normal";
  if (media) blend = "normal";

  const rev = Math.trunc(clampNum(r.rev, 0, 1e9, 0));

  const node: LayerNode = { id, kind, parent, plane, key, name, vis, op, blend, rev };
  if (!media) {
    if (r.lock === true) node.lock = true;
    if (kind === "layer" && r.alock === true) node.alock = true;
    if (!basePlane && r.clip === true) node.clip = true;
    if (r.mask && typeof r.mask === "object" && !Array.isArray(r.mask)) {
      const m = r.mask as Record<string, unknown>;
      node.mask = {
        on: m.on !== false,
        fill: m.fill === "hide" ? "hide" : "reveal",
        link: m.link !== false,
      };
    }
    if (typeof r.min === "number" && Number.isFinite(r.min)) {
      const minRole = Math.trunc(Math.min(ROLES.GAMEMASTER, Math.max(ROLES.PLAYER, r.min)));
      node.min = minRole;
    }
    if (r.aud === "gm") node.aud = "gm";
  }
  return node;
}

/** Canonical compact wire representation (omits default optional flags). */
export function toWireLayer(node: LayerNode): WireLayer {
  const out: WireLayer = {
    id: node.id,
    kind: node.kind,
    parent: node.parent,
    plane: node.plane,
    key: node.key,
    name: node.name,
    vis: node.vis,
    op: node.op,
    blend: node.blend,
    rev: node.rev,
  };
  if (node.lock) out.lock = true;
  if (node.alock && node.kind === "layer") out.alock = true;
  if (node.clip && !isBaseLayerId(node.id)) out.clip = true;
  if (node.mask) out.mask = { on: node.mask.on, fill: node.mask.fill, link: node.mask.link };
  if (node.min !== undefined) out.min = node.min;
  if (node.aud === "gm") out.aud = "gm";
  return out;
}

export const wireLayerSize = (node: LayerNode): number => JSON.stringify(toWireLayer(node)).length;

/* -------------------------------------------- */
/*  Validated LayerTree                         */
/* -------------------------------------------- */

export interface MergeDownCheck {
  ok: boolean;
  target?: LayerNode;
  reason?:
    | "base"
    | "group"
    | "blend"
    | "opacity"
    | "mask"
    | "clip"
    | "noTarget"
    | "targetGroup"
    | "locked"
    | "visibility"
    | "alphaLock"
    | "order";
}

export class LayerTree {
  /** All nodes including virtual base layers (and persisted overrides), keyed by id. */
  readonly nodes: ReadonlyMap<string, LayerNode>;
  /** Explicit (persisted) node ids; virtual base layers not yet saved are absent from this set. */
  readonly persistedIds: ReadonlySet<string>;
  /** Fixed wet-media display node (below plane). */
  readonly media: LayerNode;
  /** Children per parent key (`plane:<plane>` for plane roots, or `<groupId>`), bottom-to-top. */
  readonly #children: ReadonlyMap<string, readonly LayerNode[]>;
  /** Effective clip status (true only when a lower non-clipping sibling exists). */
  readonly #effectiveClip: ReadonlySet<string>;
  /** Depth of each node (0 = root level of its plane). */
  readonly #depth: ReadonlyMap<string, number>;

  constructor(
    nodes: Map<string, LayerNode>,
    persistedIds: Set<string>,
    media: LayerNode,
    children: Map<string, LayerNode[]>,
    effectiveClip: Set<string>,
    depth: Map<string, number>,
  ) {
    this.nodes = nodes;
    this.persistedIds = persistedIds;
    this.media = media;
    this.#children = children;
    this.#effectiveClip = effectiveClip;
    this.#depth = depth;
  }

  get(id: string): LayerNode | undefined {
    return this.nodes.get(id);
  }

  has(id: string): boolean {
    return this.nodes.has(id);
  }

  depthOf(id: string): number {
    return this.#depth.get(id) ?? 0;
  }

  /** Direct children of a plane (`parentId === null`) or a group, sorted bottom-to-top. */
  childrenOf(parentId: string | null, plane: MapLayer): readonly LayerNode[] {
    return this.#children.get(parentId ?? `plane:${plane}`) ?? [];
  }

  /** Whether this plane has only its default unmodified virtual base layer. */
  isDefaultPlane(plane: MapLayer): boolean {
    const kids = this.childrenOf(null, plane);
    if (kids.length !== 1) return false;
    const base = kids[0]!;
    return (
      base.id === BASE_LAYER_ID[plane] &&
      base.vis &&
      base.op === 1 &&
      base.blend === "normal" &&
      !base.alock &&
      !base.clip &&
      !base.mask?.on &&
      base.aud !== "gm"
    );
  }

  /** Resolve which layer node an item renders in (missing/group lid falls back to plane's base layer). */
  resolveItemLayer(item: Pick<ScribbleItem, "lid" | "layer">): LayerNode {
    if (item.lid) {
      const node = this.nodes.get(item.lid);
      if (node && node.kind === "layer") return node;
    }
    return this.nodes.get(BASE_LAYER_ID[item.layer])!;
  }

  /** Effective plane for a layer id (or fallback plane if unknown). */
  planeOf(lid: string | undefined, fallback: MapLayer): MapLayer {
    if (!lid) return fallback;
    return this.nodes.get(lid)?.plane ?? fallback;
  }

  /** Effective clip flag (false if no lower non-clipping sibling exists). */
  effectiveClip(id: string): boolean {
    return this.#effectiveClip.has(id);
  }

  /** Ancestor chain from the node up to its plane root (inclusive of self). */
  ancestors(id: string): LayerNode[] {
    const chain: LayerNode[] = [];
    let cur = this.nodes.get(id);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur);
      cur = cur.parent ? this.nodes.get(cur.parent) : undefined;
    }
    return chain;
  }

  /** All descendant nodes of a group (depth-first). */
  descendants(groupId: string): LayerNode[] {
    const node = this.nodes.get(groupId);
    if (!node || node.kind !== "group") return [];
    const out: LayerNode[] = [];
    const walk = (pid: string) => {
      for (const child of this.childrenOf(pid, node.plane)) {
        out.push(child);
        if (child.kind === "group") walk(child.id);
      }
    };
    walk(groupId);
    return out;
  }

  /** Effective visibility considering shared `vis`, local hide set, GM audience and ancestor groups. */
  effectiveVisible(id: string, localHidden: ReadonlySet<string>, isGM: boolean): boolean {
    if (id === MEDIA_LAYER_ID) return this.media.vis && !localHidden.has(MEDIA_LAYER_ID);
    const chain = this.ancestors(id);
    if (!chain.length) return false;
    for (const n of chain) {
      if (!n.vis || localHidden.has(n.id)) return false;
      if (n.aud === "gm" && !isGM) return false;
    }
    return true;
  }

  /** Effective lock state (locked if the node or any ancestor group is locked). */
  effectiveLocked(id: string): boolean {
    for (const n of this.ancestors(id)) if (n.lock) return true;
    return false;
  }

  /** Highest minimum role threshold along the ancestor chain, or `undefined` if unrestricted. */
  effectiveMinRole(id: string): number | undefined {
    let min: number | undefined;
    for (const n of this.ancestors(id)) {
      if (n.min !== undefined) min = min === undefined ? n.min : Math.max(min, n.min);
    }
    return min;
  }

  /** Whether `id` can be losslessly merged down into the sibling immediately below it. */
  canMergeDown(id: string): MergeDownCheck {
    const node = this.nodes.get(id);
    if (!node) return { ok: false, reason: "noTarget" };
    if (isBaseLayerId(id)) return { ok: false, reason: "base" };
    if (node.kind !== "layer") return { ok: false, reason: "group" };
    if (this.effectiveLocked(id)) return { ok: false, reason: "locked" };
    if (node.blend !== "normal") return { ok: false, reason: "blend" };
    if (node.op < 1) return { ok: false, reason: "opacity" };
    if (node.mask) return { ok: false, reason: "mask" };
    if (this.effectiveClip(id)) return { ok: false, reason: "clip" };
    const sibs = this.childrenOf(node.parent, node.plane);
    const idx = sibs.findIndex((s) => s.id === id);
    if (idx <= 0) return { ok: false, reason: "noTarget" };
    const below = sibs[idx - 1]!;
    if (below.kind !== "layer") return { ok: false, reason: "targetGroup" };
    if (this.effectiveLocked(below.id)) return { ok: false, reason: "locked" };
    if (below.blend !== "normal") return { ok: false, reason: "blend" };
    if (below.op < 1) return { ok: false, reason: "opacity" };
    if (below.mask) return { ok: false, reason: "mask" };
    const above = sibs[idx + 1];
    if (this.effectiveClip(below.id) || (above && this.effectiveClip(above.id))) return { ok: false, reason: "clip" };
    if (node.vis !== below.vis || node.aud !== below.aud) return { ok: false, reason: "visibility" };
    if (node.alock || below.alock) return { ok: false, reason: "alphaLock" };
    return { ok: true, target: below };
  }

  /** All layers & groups across all planes in UI display order (top → above → below; within each, topmost first). */
  displayList(): { plane: MapLayer; entries: { node: LayerNode; depth: number; clipped: boolean }[] }[] {
    const out: { plane: MapLayer; entries: { node: LayerNode; depth: number; clipped: boolean }[] }[] = [];
    for (const plane of ["top", "above", "below"] as const) {
      const entries: { node: LayerNode; depth: number; clipped: boolean }[] = [];
      const walk = (parentId: string | null, depth: number) => {
        const kids = this.childrenOf(parentId, plane);
        // Topmost layer appears first in UI.
        for (let i = kids.length - 1; i >= 0; i--) {
          const n = kids[i]!;
          entries.push({ node: n, depth, clipped: this.effectiveClip(n.id) });
          if (n.kind === "group") walk(n.id, depth + 1);
        }
      };
      walk(null, 0);
      out.push({ plane, entries });
    }
    return out;
  }
}

/**
 * Validate a collection of raw/sanitized layer nodes into a consistent, cycle-free,
 * depth-bounded {@link LayerTree} with virtual base layers for all three planes.
 */
export function sanitizeTree(
  rawNodes: Iterable<unknown>,
  baseNames?: Partial<Record<MapLayer, string>>,
  mediaName?: string,
): LayerTree {
  const map = new Map<string, LayerNode>();
  const persisted = new Set<string>();
  let media: LayerNode = makeMediaLayer(mediaName);

  for (const raw of rawNodes) {
    const node = sanitizeLayer(raw);
    if (!node) continue;
    if (isMediaLayerId(node.id)) {
      media = node;
      persisted.add(node.id);
      continue;
    }
    if (map.size >= LIMITS.maxLayers && !isBaseLayerId(node.id)) continue;
    map.set(node.id, node);
    persisted.add(node.id);
  }

  // Ensure every plane has its base layer.
  for (const plane of MAP_LAYERS) {
    const bid = BASE_LAYER_ID[plane];
    if (!map.has(bid)) map.set(bid, makeBaseLayer(plane, baseNames?.[plane]));
  }

  // 1. Reparent orphans (missing parent or non-group parent) to plane root.
  for (const node of map.values()) {
    if (node.parent) {
      const p = map.get(node.parent);
      if (!p || p.kind !== "group") node.parent = null;
    }
  }

  // 2. Break any cycles by detaching the back-edge node to root.
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  for (const node of map.values()) {
    if (state.get(node.id) === 2) continue;
    const path: LayerNode[] = [];
    const inPath = new Set<string>();
    let cur: LayerNode | undefined = node;
    while (cur && state.get(cur.id) !== 2) {
      if (inPath.has(cur.id)) {
        // Cycle detected: detach the link from the previous node in the walk.
        path[path.length - 1]!.parent = null;
        break;
      }
      inPath.add(cur.id);
      state.set(cur.id, 1);
      path.push(cur);
      cur = cur.parent ? map.get(cur.parent) : undefined;
    }
    for (const n of path) state.set(n.id, 2);
  }

  // 3. Enforce max depth and propagate root plane down to descendants.
  const depthMap = new Map<string, number>();
  const computeChain = (n: LayerNode): LayerNode[] => {
    const chain: LayerNode[] = [n];
    let cur = n;
    while (cur.parent) {
      const p = map.get(cur.parent);
      if (!p) break;
      chain.push(p);
      cur = p;
    }
    return chain; // [self, parent, ..., root]
  };

  for (const node of map.values()) {
    let chain = computeChain(node);
    // Max depth: root = 0, children = 1, ..., max = LIMITS.maxLayerDepth - 1.
    while (chain.length > LIMITS.maxLayerDepth) {
      // Promote this node up to the allowed ancestor (depth = maxLayerDepth - 1).
      const allowedParent = chain[chain.length - LIMITS.maxLayerDepth + 1]!;
      node.parent = allowedParent ? allowedParent.id : null;
      chain = computeChain(node);
    }
    const root = chain[chain.length - 1]!;
    node.plane = root.plane;
    depthMap.set(node.id, chain.length - 1);
  }

  // 4. Build sorted child lists and compute effective clip flags.
  const children = new Map<string, LayerNode[]>();
  for (const node of map.values()) {
    const k = node.parent ?? `plane:${node.plane}`;
    let list = children.get(k);
    if (!list) {
      list = [];
      children.set(k, list);
    }
    list.push(node);
  }
  const effectiveClip = new Set<string>();
  for (const list of children.values()) {
    list.sort(compareLayerOrder);
    let hasBase = false;
    for (const node of list) {
      if (node.clip && hasBase) {
        effectiveClip.add(node.id);
      } else {
        hasBase = true;
      }
    }
  }

  return new LayerTree(map, persisted, media, children, effectiveClip, depthMap);
}
