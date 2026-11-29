import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { LIMITS, MODULE_ID, SOCKET_NAME } from "../src/constants.ts";
import { History } from "../src/core/history.ts";
import type { HistoryExecutor } from "../src/core/history.ts";
import {
  BASE_LAYER_ID,
  MEDIA_LAYER_ID,
  STANDARD_LAYER_BLENDS,
  compareLayerOrder,
  generateKeyBetween,
  generateNKeysBetween,
  isValidKey,
  makeBaseLayer,
  sanitizeLayer,
  sanitizeTree,
} from "../src/core/layers.ts";
import type { LayerNode } from "../src/core/layers.ts";
import { DEFAULT_THRESHOLDS, ROLES, allowed } from "../src/core/permissions.ts";
import { sanitizeItem, toWire } from "../src/core/sanitize.ts";
import { ItemStore } from "../src/core/store.ts";
import type { ScribbleItem } from "../src/core/types.ts";
import { SceneWriter, rawItems, rawLayers, readStoredLayer, storedBytes } from "../src/foundry/persistence.ts";
import { PROTOCOL_VERSION, messageCost, parseMessage } from "../src/net/protocol.ts";
import { MAX_HOT_PER_PLANE, compilePlane } from "../src/render/compose.ts";
import type { PlaneCompileState } from "../src/render/compose.ts";
import {
  w3cApplyMask,
  w3cBlendRGB,
  w3cCompositeAtopApprox,
  w3cCompositeAtopExact,
  w3cCompositeOver,
} from "../src/render/composite2d.ts";
import type { RGBA } from "../src/render/composite2d.ts";
import { TextureBudget } from "../src/render/tiles.ts";
import { Session } from "../src/session.ts";
import { ALICE, BOB, GM, SCENE, makeItem } from "./helpers.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const G = globalThis as any;

function applySceneUpdate(target: Record<string, any>, data: Record<string, unknown>): void {
  const assign = (into: Record<string, any>, key: string, value: unknown) => {
    if (key.startsWith("-=")) delete into[key.slice(2)];
    else if (typeof G._del === "symbol" && value === G._del) delete into[key];
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      into[key] ??= {};
      for (const [field, nested] of Object.entries(value)) assign(into[key], field, nested);
    } else into[key] = value;
  };
  for (const [path, value] of Object.entries(data)) {
    const keys = path.split(".");
    const last = keys.pop()!;
    assign(
      keys.reduce((into, field) => (into[field] ??= {}), target),
      last,
      value,
    );
  }
}

function makeNode(over: Partial<LayerNode> & { id: string }): LayerNode {
  return {
    kind: "layer",
    parent: null,
    plane: "above",
    key: "V",
    name: "Layer",
    vis: true,
    op: 1,
    blend: "normal",
    rev: 0,
    ...over,
  };
}

function emptyCompileState(over: Partial<PlaneCompileState> = {}): PlaneCompileState {
  return {
    itemsByLayer: new Map(),
    masksByLayer: new Map(),
    hasTransient: new Set(),
    hotLayers: new Set(),
    localHidden: new Set(),
    isGM: true,
    preview: null,
    ...over,
  };
}

/* -------------------------------------------- */
/*  1. Fractional indexing                      */
/* -------------------------------------------- */

describe("fractional indexing", () => {
  it("generates strictly ordered keys at start, middle and end", () => {
    const k0 = generateKeyBetween(null, null);
    assert.ok(isValidKey(k0));
    const before = generateKeyBetween(null, k0);
    const after = generateKeyBetween(k0, null);
    assert.ok(before < k0 && k0 < after);
    // Repeatedly bisect between adjacent keys 40 times without collision or trailing '0'.
    let lo = before;
    let hi = k0;
    for (let i = 0; i < 40; i++) {
      const mid = generateKeyBetween(lo, hi);
      assert.ok(isValidKey(mid), `invalid key ${mid}`);
      assert.ok(lo < mid && mid < hi, `${lo} < ${mid} < ${hi}`);
      if (i % 2 === 0) lo = mid;
      else hi = mid;
    }
  });

  it("handles concurrent appends and generates balanced N keys", () => {
    const batch = generateNKeysBetween("A", "B", 15);
    assert.equal(batch.length, 15);
    let prev = "A";
    for (const k of batch) {
      assert.ok(isValidKey(k));
      assert.ok(prev < k && k < "B");
      prev = k;
    }
    // Equal keys from concurrent clients still produce a deterministic total order by id.
    const a = makeNode({ id: "LayerAaaaaaaaaa1", key: "V" });
    const b = makeNode({ id: "LayerBbbbbbbbbb2", key: "V" });
    assert.ok(compareLayerOrder(a, b) < 0);
    assert.ok(compareLayerOrder(b, a) > 0);
  });
});

/* -------------------------------------------- */
/*  2. Tree validation & sanitization           */
/* -------------------------------------------- */

describe("sanitizeLayer & sanitizeTree", () => {
  it("validates fields, clamps opacity/min role, and restricts 'pass' to groups", () => {
    const layer = sanitizeLayer({
      id: "LayerTest0000001",
      kind: "layer",
      parent: null,
      plane: "below",
      key: "a1",
      name: "  Sketch\u0000\nLine  ",
      vis: true,
      op: 1.5,
      blend: "pass",
      alock: true,
      min: 99,
      aud: "gm",
      rev: 3,
    });
    assert.ok(layer);
    assert.equal(layer.blend, "normal", "'pass' is coerced to 'normal' on non-group layers");
    assert.equal(layer.op, 1);
    assert.equal(layer.min, ROLES.GAMEMASTER);
    assert.equal(layer.aud, "gm");
    assert.equal(layer.name, "Sketch Line");

    const group = sanitizeLayer({
      id: "GroupTest0000001",
      kind: "group",
      parent: null,
      plane: "above",
      key: "b1",
      name: "FX",
      vis: true,
      op: 0.5,
      blend: "pass",
      alock: true,
      rev: 0,
    });
    assert.ok(group);
    assert.equal(group.blend, "pass");
    assert.equal(group.alock, undefined, "groups cannot have alock");
  });

  it("reparents orphans, breaks cycles, enforces max depth, and validates clip bases", () => {
    const orphan = makeNode({ id: "OrphanNode000001", parent: "MissingParent001", plane: "below", key: "W" });
    const cycA = makeNode({
      id: "CycleGroup000001",
      kind: "group",
      parent: "CycleGroup000002",
      plane: "above",
      key: "W",
    });
    const cycB = makeNode({
      id: "CycleGroup000002",
      kind: "group",
      parent: "CycleGroup000001",
      plane: "above",
      key: "X",
    });
    // Deep chain exceeding LIMITS.maxLayerDepth (4): g0 -> g1 -> g2 -> g3 -> leaf (depth 4 > max 3)
    const g0 = makeNode({ id: "DeepGroup0000000", kind: "group", parent: null, plane: "top", key: "W" });
    const g1 = makeNode({ id: "DeepGroup0000001", kind: "group", parent: g0.id, plane: "below", key: "W" });
    const g2 = makeNode({ id: "DeepGroup0000002", kind: "group", parent: g1.id, plane: "below", key: "W" });
    const g3 = makeNode({ id: "DeepGroup0000003", kind: "group", parent: g2.id, plane: "below", key: "W" });
    const deepLeaf = makeNode({ id: "DeepLeafNode0004", kind: "layer", parent: g3.id, plane: "below", key: "W" });
    // First child in group with clip: true has no lower sibling -> effectiveClip must be false.
    const badClip = makeNode({
      id: "BadClipLayer0001",
      kind: "layer",
      parent: g0.id,
      plane: "top",
      key: "A",
      clip: true,
    });
    const goodClip = makeNode({
      id: "GoodClipLayer002",
      kind: "layer",
      parent: g0.id,
      plane: "top",
      key: "Z",
      clip: true,
    });

    const tree = sanitizeTree([orphan, cycA, cycB, g0, g1, g2, g3, deepLeaf, badClip, goodClip]);
    assert.equal(tree.get(orphan.id)?.parent, null, "orphan reparented to root");
    // Cycle broken: at least one cycle member has parent === null, and ancestors() terminates.
    assert.ok(tree.get(cycA.id)?.parent === null || tree.get(cycB.id)?.parent === null);
    assert.ok(tree.ancestors(cycA.id).length <= 2);
    // Max depth respected and plane inherited from root ancestor (top).
    assert.ok(tree.depthOf(deepLeaf.id) < LIMITS.maxLayerDepth);
    assert.equal(tree.get(deepLeaf.id)?.plane, "top");
    assert.equal(tree.effectiveClip(badClip.id), false, "no lower sibling -> not effectively clipped");
    assert.equal(tree.effectiveClip(goodClip.id), true, "has lower sibling -> effectively clipped");
    // All three virtual base layers always exist.
    assert.ok(tree.has(BASE_LAYER_ID.below));
    assert.ok(tree.has(BASE_LAYER_ID.above));
    assert.ok(tree.has(BASE_LAYER_ID.top));
  });

  it("checks mergeDown eligibility accurately", () => {
    const base = makeBaseLayer("above");
    const ok = makeNode({ id: "MergeOkLayer0001", key: "W", plane: "above" });
    const blended = makeNode({ id: "MergeBlend000002", key: "X", plane: "above", blend: "multiply" });
    const faded = makeNode({ id: "MergeFade0000003", key: "Y", plane: "above", op: 0.7 });
    const masked = makeNode({
      id: "MergeMask0000004",
      key: "Z",
      plane: "above",
      mask: { on: true, fill: "reveal", link: true },
    });
    const tree = sanitizeTree([base, ok, blended, faded, masked]);
    assert.equal(tree.canMergeDown(ok.id).ok, true);
    assert.equal(tree.canMergeDown(ok.id).target?.id, base.id);
    assert.equal(tree.canMergeDown(blended.id).reason, "blend");
    assert.equal(tree.canMergeDown(faded.id).reason, "opacity");
    assert.equal(tree.canMergeDown(masked.id).reason, "mask");
    assert.equal(tree.canMergeDown(base.id).reason, "base");
    assert.equal(sanitizeTree([{ ...base, op: 0.5 }, ok]).canMergeDown(ok.id).reason, "opacity");
    assert.equal(sanitizeTree([{ ...base, mask: masked.mask }, ok]).canMergeDown(ok.id).reason, "mask");
  });
});

/* -------------------------------------------- */
/*  3. Segment compiler snapshots               */
/* -------------------------------------------- */

describe("compilePlane", () => {
  it("compiles an unmodified default scene to a single legacy PassSegment", () => {
    const tree = sanitizeTree([]);
    const segs = compilePlane(tree, "above", emptyCompileState());
    assert.equal(segs.length, 1);
    assert.equal(segs[0]!.kind, "pass");
    assert.equal(segs[0]!.lid, BASE_LAYER_ID.above);
  });

  it("coalesces 10 normal layers with varied opacities into a single FlatSegment", () => {
    const nodes: LayerNode[] = [];
    const keys = generateNKeysBetween("W", null, 10);
    for (let i = 0; i < 10; i++) {
      nodes.push(makeNode({ id: `NormalLayer0000${i}`, plane: "above", key: keys[i]!, op: 0.1 * (i + 1) }));
    }
    const tree = sanitizeTree(nodes);
    const segs = compilePlane(tree, "above", emptyCompileState());
    assert.equal(segs.length, 1);
    assert.equal(segs[0]!.kind, "flat");
    assert.equal(segs[0]!.lids.length, 11); // base + 10 layers
  });

  it("splits out plane-level non-normal blends into BlendSegments and keeps group blends inside FlatSegment", () => {
    const mulLayer = makeNode({ id: "PlaneMulLayer001", plane: "above", key: "W", blend: "multiply", op: 0.8 });
    const isoGroup = makeNode({
      id: "IsolatedGroup001",
      kind: "group",
      plane: "above",
      key: "X",
      blend: "normal",
      op: 0.9,
    });
    const innerOverlay = makeNode({
      id: "InnerOverlay0001",
      plane: "above",
      parent: isoGroup.id,
      key: "V",
      blend: "overlay",
    });
    const topNormal = makeNode({ id: "TopNormalLayer01", plane: "above", key: "Y" });
    const tree = sanitizeTree([mulLayer, isoGroup, innerOverlay, topNormal]);
    const segs = compilePlane(tree, "above", emptyCompileState());
    assert.deepEqual(
      segs.map((s) => s.kind),
      ["flat", "blend", "flat"],
    );
    assert.equal(segs[1]!.kind === "blend" && segs[1]!.blend, "multiply");
    assert.equal(segs[1]!.kind === "blend" && segs[1]!.alpha, 0.8);
    // Isolated group with inner overlay stays inside the trailing FlatSegment.
    assert.ok(segs[2]!.lids.includes(innerOverlay.id));
    assert.ok(segs[2]!.lids.includes(topNormal.id));
  });

  it("promotes hot layers up to MAX_HOT_PER_PLANE and compiles clip units + masks", () => {
    const keys = generateNKeysBetween("W", null, 5);
    const layers = keys.map((key, i) =>
      makeNode({
        id: `HotCandidate000${i}`,
        plane: "above",
        key,
        ...(i === 0 ? { mask: { on: true, fill: "reveal" as const, link: true } } : {}),
      }),
    );
    const tree = sanitizeTree(layers);
    const hotLayers = new Set(layers.map((l) => l.id));
    const segs = compilePlane(tree, "above", emptyCompileState({ hotLayers }));
    const hots = segs.filter((s) => s.kind === "hot");
    assert.equal(hots.length, MAX_HOT_PER_PLANE);
    const masked = hots[0]!.ops[0];
    assert.equal(masked?.t === "iso" && masked.mask?.fill, "reveal");
    assert.ok(hots[0]!.compositeTransient);

    // Clip group with plane-level multiply base compiles as one BlendSegment containing clipped ops.
    const clipBase = makeNode({ id: "ClipBaseLayer001", plane: "below", key: "W", blend: "multiply" });
    const clipChild = makeNode({
      id: "ClipChildLayer02",
      plane: "below",
      key: "X",
      clip: true,
      blend: "screen",
      op: 0.6,
    });
    const clipTree = sanitizeTree([clipBase, clipChild]);
    const clipSegs = compilePlane(clipTree, "below", emptyCompileState());
    const blendSeg = clipSegs.find((s) => s.kind === "blend");
    assert.ok(blendSeg && blendSeg.kind === "blend");
    assert.deepEqual(blendSeg.lids, [clipBase.id, clipChild.id]);
    assert.equal(blendSeg.ops[0]?.t, "iso");
    assert.equal(blendSeg.ops[0]?.t === "iso" && blendSeg.ops[0].clipped?.length, 1);
  });

  it("keeps a scene-facing multiply item in the same pass while its layer is hot", () => {
    const layer = makeNode({ id: "HighlighterLayer", key: "W" });
    const store = new ItemStore();
    const stored = store.put(makeItem({ lid: layer.id, style: { blend: "multiply" }, expiresAt: null }), "stored");
    const live = store.put(makeItem({ lid: layer.id }), "live");
    const tree = sanitizeTree([layer]);
    const state = emptyCompileState({ itemsByLayer: new Map([[layer.id, [stored, live]]]) });
    const cold = compilePlane(tree, "above", state);
    const hot = compilePlane(tree, "above", { ...state, hasTransient: new Set([layer.id]) });
    assert.equal(cold.at(-1)?.kind, "pass");
    assert.deepEqual(hot, cold);
  });
});

/* -------------------------------------------- */
/*  4. W3C Compositing reference verification   */
/* -------------------------------------------- */

describe("W3C compositing & alpha-lock numerical bounds", () => {
  it("evaluates all 17 non-pass blend modes within [0, 1]", () => {
    const pairs: [[number, number, number], [number, number, number]][] = [
      [
        [0.2, 0.5, 0.8],
        [0.7, 0.3, 0.4],
      ],
      [
        [0, 0.5, 1],
        [1, 0.5, 0],
      ],
      [
        [0.9, 0.1, 0.5],
        [0.1, 0.9, 0.5],
      ],
    ];
    for (const blend of STANDARD_LAYER_BLENDS) {
      for (const [cb, cs] of pairs) {
        const out = w3cBlendRGB(cb, cs, blend);
        for (const c of out) assert.ok(Number.isFinite(c) && c >= -1e-6 && c <= 1 + 1e-6, `${blend}: ${c}`);
      }
    }
  });

  it("matches exact alpha-lock for normal blend, and bounds approximation error for non-normal blends", () => {
    const src: RGBA = [0.8, 0.2, 0.4, 0.7];
    // At alpha = 0 or 1, our approximation is exact for every blend mode!
    for (const blend of ["normal", "multiply", "screen", "overlay"] as const) {
      const emptyDst: RGBA = [0, 0, 0, 0];
      const fullDst: RGBA = [0.3, 0.6, 0.9, 1];
      const exactEmpty = w3cCompositeAtopExact(emptyDst, src, blend);
      const approxEmpty = w3cCompositeAtopApprox(emptyDst, src, blend);
      const exactFull = w3cCompositeAtopExact(fullDst, src, blend);
      const approxFull = w3cCompositeAtopApprox(fullDst, src, blend);
      for (let i = 0; i < 4; i++) {
        assert.ok(Math.abs(exactEmpty[i]! - approxEmpty[i]!) < 1e-9, `${blend} empty ch ${i}`);
        assert.ok(Math.abs(exactFull[i]! - approxFull[i]!) < 1e-9, `${blend} full ch ${i}`);
      }
    }
    // For semi-transparent AA edge (α = 0.5), normal is exact and multiply stays within a bounded small delta.
    const aaDst: RGBA = [0.4, 0.5, 0.6, 0.5];
    const normExact = w3cCompositeAtopExact(aaDst, src, "normal");
    const normApprox = w3cCompositeAtopApprox(aaDst, src, "normal");
    for (let i = 0; i < 4; i++) assert.ok(Math.abs(normExact[i]! - normApprox[i]!) < 1e-9);

    const mulExact = w3cCompositeAtopExact(aaDst, src, "multiply");
    const mulApprox = w3cCompositeAtopApprox(aaDst, src, "multiply");
    // Analytical premultiplied AA error bound for multiply: α_s · α_b · (1 - α_b) · (C_s + C_b - C_s·C_b) ≤ α_s · α_b · (1 - α_b).
    const maxBound = src[3] * aaDst[3] * (1 - aaDst[3]) + 1e-9;
    for (let i = 0; i < 3; i++) {
      const err = Math.abs(mulExact[i]! * mulExact[3] - mulApprox[i]! * mulApprox[3]);
      assert.ok(err <= maxBound, `expected premultiplied AA error <= ${maxBound}, got ${err}`);
    }

    // Mask destination-in scales alpha linearly and preserves RGB.
    const masked = w3cApplyMask([0.4, 0.5, 0.6, 0.8], 0.25);
    assert.ok(Math.abs(masked[3] - 0.2) < 1e-9);
    assert.deepEqual(masked.slice(0, 3), [0.4, 0.5, 0.6]);
  });

  it("enforces global TextureBudget LRU eviction across caches", () => {
    const TILE = 512 * 512 * 4;
    const budget = new TextureBudget(18 * TILE);
    const evicted: number[] = [];
    for (let i = 0; i < 20; i++) {
      const entry = {
        bytes: TILE,
        used: i,
        evict() {
          evicted.push(i);
          budget.remove(entry);
        },
      };
      budget.add(entry);
    }
    assert.equal(budget.count, 20);
    budget.evict(20);
    assert.equal(budget.count, 18);
    assert.deepEqual(evicted, [0, 1]);
  });
});

/* -------------------------------------------- */
/*  5. Protocol, persistence & history          */
/* -------------------------------------------- */

describe("layer protocol, persistence & history", () => {
  before(() => {
    G.game = { release: { generation: 13 } };
  });
  after(() => {
    delete G.game;
  });

  it("parses layer metadata messages and rejects legacy unconditional item writes", () => {
    const env = (m: Record<string, unknown>) => ({ v: PROTOCOL_VERSION, scene: SCENE, ...m });
    const lMsg = parseMessage(env({ t: "L", layers: [makeNode({ id: "LayerProto000001" })] }));
    assert.ok(lMsg && lMsg.t === "L");
    assert.deepEqual(messageCost(lMsg), [1, 0, 1]);

    const removal = { t: "Ld", ids: ["LayerProto000001"], opId: "ld1", to: GM };
    const ldDel = parseMessage(env(removal));
    assert.ok(ldDel && ldDel.t === "Ld");
    assert.equal(parseMessage(env({ ...removal, ids: [] })), null);
    assert.equal(parseMessage(env({ ...removal, to: undefined })), null);
    assert.equal(parseMessage(env({ t: "Ld", ids: removal.ids, items: "delete" })), null);
    assert.equal(parseMessage(env({ t: "c", scope: "layer", lid: "LayerProto000001" })), null);
  });

  it("round-trips item lid, role, atop and mop through sanitizeItem", () => {
    const maskItem = makeItem({
      expiresAt: null,
      lid: "LayerMask0000001",
      role: "mask",
      style: { mop: "hide", atop: true },
    });
    const out = sanitizeItem(toWire(maskItem), {
      author: GM,
      scene: SCENE,
      now: 1_000_000,
      allowPermanent: true,
    });
    assert.ok(out);
    assert.equal(out.lid, "LayerMask0000001");
    assert.equal(out.role, "mask");
    assert.equal(out.style.mop, "hide");
    assert.equal(out.style.atop, true);

    // Non-mask items strip mop.
    const normalItem = makeItem({ lid: "LayerNorm0000002", style: { mop: "hide", atop: true } });
    const out2 = sanitizeItem(toWire(normalItem), {
      author: ALICE,
      scene: SCENE,
      now: 1_000_000,
      allowPermanent: false,
    });
    assert.ok(out2);
    assert.equal(out2.lid, "LayerNorm0000002");
    assert.equal(out2.role, undefined);
    assert.equal(out2.style.mop, undefined);
    assert.equal(out2.style.atop, true);
  });

  it("persists layers and items atomically in SceneWriter and counts layer bytes in storedBytes", async () => {
    const updates: Record<string, unknown>[] = [];
    const scene: any = {
      id: SCENE,
      width: 3000,
      height: 2000,
      flags: { [MODULE_ID]: { items: {}, layers: {} } },
      async update(data: Record<string, unknown>) {
        updates.push(data);
        applySceneUpdate(scene, data);
      },
    };
    const writer = new SceneWriter(() => 1024 * 1024);
    const node = makeNode({ id: "SavedLayer000001", name: "Walls" });
    const item = makeItem({ expiresAt: null });
    assert.equal(
      writer.writeLayer(scene, {
        ...node,
        lock: true,
        alock: true,
        clip: true,
        mask: { on: true, fill: "hide", link: true },
        min: 3,
        aud: "gm",
      }),
      null,
    );
    assert.equal(writer.write(scene, { ...item, lid: node.id, style: { atop: true } }), null);
    assert.equal(writer.queuedLayer(scene, node.id)?.name, "Walls");
    await writer.drain();

    assert.equal(updates.length, 1, "layer and item land in the same Scene update");
    assert.equal(readStoredLayer(node.id, rawLayers(scene)[node.id])?.name, "Walls");
    const usage = storedBytes(scene);
    assert.equal(usage.count, 1);
    assert.equal(usage.layerCount, 1);
    assert.ok(usage.bytes > 0);

    assert.equal(writer.writeLayer(scene, { ...node, rev: 1 }), null);
    assert.equal(writer.write(scene, { ...item, revision: 1 }), null);
    await writer.drain();
    assert.deepEqual(readStoredLayer(node.id, rawLayers(scene)[node.id]), { ...node, rev: 1 });
    const saved = rawItems(scene)[item.id] as ScribbleItem;
    assert.equal(saved.lid, undefined);
    assert.equal(saved.style.atop, undefined);

    writer.deleteLayers(scene, [node.id]);
    writer.delete(scene, [item.id]);
    await writer.drain();
    assert.equal(Object.keys(rawLayers(scene)).length, 0);
    assert.equal(Object.keys(rawItems(scene)).length, 0);
  });

  it("clears nested layer fields with the v14 deletion marker", async () => {
    const node = makeNode({ id: "LayerDelV1400001", lock: true });
    const scene: any = {
      id: SCENE,
      flags: { [MODULE_ID]: { layers: { [node.id]: node } } },
      async update(data: Record<string, unknown>) {
        applySceneUpdate(scene, data);
      },
    };
    G.game.release.generation = 14;
    G._del = Symbol("del");
    try {
      const writer = new SceneWriter(() => 1024 * 1024);
      assert.equal(writer.writeLayer(scene, { ...node, lock: false, rev: 1 }), null);
      await writer.drain();
      assert.equal((rawLayers(scene)[node.id] as LayerNode).lock, undefined);
    } finally {
      delete G._del;
      G.game.release.generation = 13;
    }
  });

  it("undoes and redoes layers and compound commands", () => {
    const items = new Map<string, ScribbleItem>();
    const layers = new Map<string, LayerNode>();
    const exec: HistoryExecutor = {
      items: (changes, undo, done) => {
        for (const c of changes) {
          const target = undo ? c.before : c.after;
          if (target) items.set(c.id, target);
          else items.delete(c.id);
        }
        done(new Map(changes.map((c) => [c.id, (undo ? c.afterRev : c.beforeRev) + 1])));
      },
      usable: () => true,
      restoreLayers: (list) => list.forEach((n) => layers.set(n.id, n)),
      removeLayers: (ids, done) => {
        ids.forEach((id) => layers.delete(id));
        done(true);
      },
      layersUsable: () => true,
    };
    const h = new History();
    const l1 = makeNode({ id: "HistLayer0000001", name: "Ink" });
    const it1 = makeItem({ expiresAt: null, lid: l1.id });
    layers.set(l1.id, l1);
    items.set(it1.id, it1);
    h.record({
      type: "compound",
      cmds: [
        { type: "layers", before: [], after: [l1], scene: SCENE },
        { type: "create", items: [it1] },
      ],
    });

    h.undo(exec);
    assert.equal(layers.size, 0);
    assert.equal(items.size, 0);
    h.redo(exec);
    assert.equal(layers.get(l1.id)?.name, "Ink");
    assert.ok(items.has(it1.id));
  });
});

/* -------------------------------------------- */
/*  6. Session layer permissions & operations   */
/* -------------------------------------------- */

describe("Session layer operations & forged message security", () => {
  function setupSession(selfId: string, opts: { playerFog?: boolean } = {}) {
    const handlers: ((payload: unknown, sender?: unknown) => void)[] = [];
    const sent: unknown[] = [];
    const wire = {
      on: (event: string, fn: (payload: unknown, sender?: unknown) => void) => {
        assert.equal(event, SOCKET_NAME);
        handlers.push(fn);
      },
      off: () => (handlers.length = 0),
      emit: (_event: string, payload: unknown) => sent.push(payload),
      deliver: (payload: unknown, sender: unknown) => handlers.forEach((h) => h(payload, sender)),
    };
    const userList = [
      { id: GM, name: "GM", role: ROLES.GAMEMASTER, isGM: true, active: true, color: "#e0a030" },
      { id: ALICE, name: "Alice", role: ROLES.PLAYER, isGM: false, active: true, color: "#3d8be8" },
      { id: BOB, name: "Bob", role: ROLES.TRUSTED, isGM: false, active: true, color: "#4caf6a" },
      { id: "Assistant000001", name: "Assistant", role: ROLES.ASSISTANT, isGM: false, active: true, color: "#3030dd" },
    ];
    const usersMap = new Map(userList.map((u) => [u.id, u]));
    const users = Object.assign(usersMap, { activeGM: userList[0]! });
    const settingStore = new Map<string, unknown>([["playerFog", !!opts.playerFog]]);
    const scene: any = {
      id: SCENE,
      name: "Test Scene",
      width: 3000,
      height: 2000,
      flags: { [MODULE_ID]: { items: {}, layers: {} } },
      getFlag(scope: string, key: string) {
        return this.flags[scope]?.[key];
      },
      canUserModify: () => true,
      async update(data: Record<string, unknown>) {
        applySceneUpdate(scene, data);
      },
    };
    const oldGame = Object.getOwnPropertyDescriptor(globalThis, "game");
    const oldUi = Object.getOwnPropertyDescriptor(globalThis, "ui");
    const oldCanvas = Object.getOwnPropertyDescriptor(globalThis, "canvas");
    const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "canvas", { configurable: true, value: {} });
    Object.defineProperty(globalThis, "window", { configurable: true, value: { innerWidth: 1920, innerHeight: 1080 } });
    Object.defineProperty(globalThis, "game", {
      configurable: true,
      value: {
        users,
        user: usersMap.get(selfId)!,
        release: { generation: 13 },
        time: { serverTime: 1_000_000 },
        i18n: { localize: (k: string) => k, format: (k: string) => k, has: () => true },
        settings: {
          get: (_m: string, k: string) => settingStore.get(k),
          set: async (_m: string, k: string, v: unknown) => settingStore.set(k, v),
        },
        scenes: { get: (id: string) => (id === SCENE ? scene : undefined) },
      },
    });
    Object.defineProperty(globalThis, "ui", {
      configurable: true,
      value: { notifications: { info() {}, warn() {}, error() {} } },
    });
    const session = new Session(wire);
    session.attach(scene);
    const cleanup = async () => {
      await session.writer.drain();
      session.destroy();
      if (oldGame) Object.defineProperty(globalThis, "game", oldGame);
      else Reflect.deleteProperty(globalThis, "game");
      if (oldUi) Object.defineProperty(globalThis, "ui", oldUi);
      else Reflect.deleteProperty(globalThis, "ui");
      if (oldCanvas) Object.defineProperty(globalThis, "canvas", oldCanvas);
      else Reflect.deleteProperty(globalThis, "canvas");
      if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow);
      else Reflect.deleteProperty(globalThis, "window");
    };
    return { session, wire, sent, scene, cleanup };
  }

  it("enforces default 'layers' permission threshold", () => {
    assert.ok(!allowed(ROLES.PLAYER, "layers", DEFAULT_THRESHOLDS));
    assert.ok(!allowed(ROLES.TRUSTED, "layers", DEFAULT_THRESHOLDS));
    assert.ok(allowed(ROLES.ASSISTANT, "layers", DEFAULT_THRESHOLDS));
    assert.ok(allowed(ROLES.GAMEMASTER, "layers", DEFAULT_THRESHOLDS));
  });

  it("keeps local reorder and visibility edits on the buffered layer path, including Scene echoes", async () => {
    const { session, scene, cleanup } = setupSession(GM);
    try {
      const layer = session.createLayer({ name: "Ink", plane: "above" })!;
      const item = makeItem({ lid: layer.id, expiresAt: null });
      session.store.put(item, "stored");
      assert.equal(session.writer.write(scene, item), null);
      let refreshes = 0;
      let compiles = 0;
      session.onRefresh = () => refreshes++;
      session.onLayersChange = () => compiles++;

      assert.ok(session.reorderLayer(layer.id, { parent: null, plane: "above", aboveId: BASE_LAYER_ID.above }));
      session.updateLayer(layer.id, { vis: false });
      session.toggleLocalHidden(layer.id);
      session.updateLayer(layer.id, { vis: true });
      await session.writer.drain();
      session.onSceneUpdate(scene, { flags: { [MODULE_ID]: { layers: rawLayers(scene) } } });

      assert.equal(refreshes, 0, "metadata and persistence echoes must not clear displayed segments");
      assert.equal(compiles, 5);
      assert.ok(session.store.has(item.id), "the Scene echo must retain the stored mark");
    } finally {
      await cleanup();
    }
  });

  it("buffers remote layer metadata but still refreshes changed item routing", async () => {
    const { session, wire, scene, cleanup } = setupSession(ALICE);
    const deliver = (node: LayerNode) =>
      wire.deliver({ v: PROTOCOL_VERSION, scene: SCENE, t: "L", layers: [node] }, GM);
    try {
      const layer = makeNode({ id: "BufferedLayer001" });
      deliver(layer);
      const item = makeItem({ lid: layer.id, author: ALICE, expiresAt: null });
      session.store.put(item, "stored");
      scene.flags[MODULE_ID].items[item.id] = toWire(item);
      let refreshes = 0;
      session.onRefresh = () => refreshes++;

      deliver({ ...layer, vis: false, key: "W", rev: 1 });
      scene.flags[MODULE_ID].layers[layer.id] = { ...layer, vis: false, key: "W", rev: 1 };
      session.onSceneUpdate(scene, { flags: { [MODULE_ID]: { layers: rawLayers(scene) } } });
      assert.equal(refreshes, 0);

      const moved = { ...layer, plane: "below" as const, rev: 2 };
      deliver(moved);
      assert.equal(refreshes, 1, "a cross-plane move must re-route existing items");
      scene.flags[MODULE_ID].layers[layer.id] = moved;
      session.onSceneUpdate(scene, { flags: { [MODULE_ID]: { layers: rawLayers(scene) } } });
      assert.equal(refreshes, 1, "an unchanged Scene echo needs no second routing refresh");

      delete scene.flags[MODULE_ID].layers[layer.id];
      session.onSceneUpdate(scene, { flags: { [MODULE_ID]: { layers: { [`-=${layer.id}`]: null } } } });
      assert.equal(refreshes, 2, "removing an item's layer must restore its fallback routing");
    } finally {
      await cleanup();
    }
  });

  it("refreshes routing when a late layer or a mask group changes plane", async () => {
    const { session, wire, cleanup } = setupSession(ALICE);
    const deliver = (node: LayerNode) =>
      wire.deliver({ v: PROTOCOL_VERSION, scene: SCENE, t: "L", layers: [node] }, GM);
    try {
      const layer = makeNode({ id: "LateBuffered001" });
      session.store.put(makeItem({ lid: layer.id }), "temp");
      let refreshes = 0;
      session.onRefresh = () => refreshes++;
      deliver(layer);
      assert.equal(refreshes, 1, "item-before-layer arrival must resolve the real layer");

      const group = makeNode({
        id: "MaskGroup000001",
        kind: "group",
        blend: "pass",
        mask: { on: true, fill: "reveal", link: true },
      });
      deliver(group);
      session.store.put(makeItem({ lid: group.id, role: "mask" }), "temp");
      deliver({ ...group, plane: "below", rev: 1 });
      assert.equal(refreshes, 2, "group mask strokes must follow a cross-plane group move");
    } finally {
      await cleanup();
    }
  });

  it("supports layer CRUD, alpha-lock stamping, mask editing, duplicate, mergeDown and undo", async () => {
    const { session, cleanup } = setupSession(GM);
    try {
      const l1 = session.createLayer({ name: "Ink", plane: "above" });
      assert.ok(l1);
      assert.equal(session.activeLayerId, l1.id);
      assert.ok(session.layers.has(l1.id));

      // Alpha lock stamps atop: true on new items.
      session.updateLayer(l1.id, { alock: true });
      const space = { widthFor: (v: number) => v } as any;
      const atopItem = session.makeItem({ mode: "map", space }, "stroke", "pen", 4, [0, 0, 0.5, 10, 10, 0.5]);
      assert.equal(atopItem.lid, l1.id);
      assert.equal(atopItem.style.atop, true);
      session.commit(atopItem);

      // Mask editing creates mask items with role: "mask" and mop.
      assert.equal(session.addLayerMask(l1.id, "reveal"), true);
      assert.equal(session.editingMaskLid, l1.id);
      session.setPrefs({ color: "#000000" });
      const maskStroke = session.makeItem({ mode: "map", space }, "stroke", "pen", 8, [2, 2, 0.5, 8, 8, 0.5]);
      assert.equal(maskStroke.role, "mask");
      assert.equal(maskStroke.lid, l1.id);
      assert.equal(maskStroke.style.mop, "hide");
      session.commit(maskStroke);

      // Duplicate layer copies layer + items + mask items.
      session.setEditingMask(null);
      const copy = session.duplicateLayer(l1.id);
      assert.ok(copy && copy.id !== l1.id);
      const copyItems = [...session.store.values()].filter((e) => e.item.lid === copy.id);
      assert.equal(copyItems.length, 2, "copied normal item + mask item");

      // Undo duplicate removes both copied layer and copied items; the permanent copies are
      // confirmed (and the layer removed after them) once the Scene write lands.
      await session.writer.drain();
      assert.equal(session.undo(), true);
      await session.writer.drain();
      assert.ok(!session.layers.has(copy.id));
      assert.equal([...session.store.values()].filter((e) => e.item.lid === copy.id).length, 0);

      // Merge down moves items from a clean layer to base layer and deletes the layer.
      const l2 = session.createLayer({ name: "OverlayNotes", plane: "above" });
      assert.ok(l2);
      const item2 = session.makeItem({ mode: "map", space }, "stroke", "pen", 4, [5, 5, 0.5, 15, 15, 0.5]);
      session.commit(item2);
      // Reorder l2 right above base layer so mergeDown target is base layer.
      session.reorderLayer(l2.id, { parent: null, plane: "above", belowId: BASE_LAYER_ID.above, aboveId: l1.id });
      assert.equal(session.mergeLayerDown(l2.id), true);
      await session.writer.drain();
      assert.ok(!session.layers.has(l2.id));
      assert.equal(session.store.get(item2.id)?.item.lid, undefined, "merged into base layer (omitted lid)");
      assert.equal(session.undo(), true);
      await session.writer.drain();
      assert.equal(session.store.get(item2.id)?.item.lid, l2.id);
      assert.equal(session.redo(), true);
      await session.writer.drain();
      assert.ok(!session.layers.has(l2.id));
      assert.equal(session.store.get(item2.id)?.item.lid, undefined);

      // Media layer opacity/visibility updates cleanly.
      assert.equal(session.setMediaLayer({ op: 0.4, vis: false }), true);
      assert.equal(session.mediaOpacity(), 0.4);
      assert.equal(session.mediaVisible(), false);
      assert.ok(session.layers.media.id === MEDIA_LAYER_ID);
    } finally {
      await cleanup();
    }
  });

  it("rejects forged remote messages targeting locked, min-role, mask or playerFog top layers", async () => {
    const { session, wire, cleanup } = setupSession(GM, { playerFog: true });
    try {
      const lockedLayer = session.createLayer({ name: "Locked", plane: "above" })!;
      session.updateLayer(lockedLayer.id, { lock: true });
      const gmOnlyRole = session.createLayer({ name: "GMDraw", plane: "above" })!;
      session.updateLayer(gmOnlyRole.id, { min: ROLES.GAMEMASTER });
      const topLayer = session.createLayer({ name: "TopNotes", plane: "top" })!;
      const openLayer = session.createLayer({ name: "Open", plane: "above" })!;
      session.addLayerMask(openLayer.id, "reveal");

      const env = (m: Record<string, unknown>) => ({ v: PROTOCOL_VERSION, scene: SCENE, ...m });

      // 1. Player tries to send L message to modify layers -> rejected.
      wire.deliver(env({ t: "L", layers: [makeNode({ id: "ForgedLayer00001" })] }), ALICE);
      assert.ok(!session.layers.has("ForgedLayer00001"));

      // 2. Player tries to draw on locked layer -> rejected.
      const onLocked = makeItem({ id: "ForgedLock000001", author: ALICE, lid: lockedLayer.id });
      wire.deliver(env({ t: "e", item: toWire(onLocked), persist: false }), ALICE);
      assert.ok(!session.store.has(onLocked.id));

      // 3. Trusted player tries to draw on GM-min-role layer -> rejected.
      const onMin = makeItem({ id: "ForgedRole000002", author: BOB, lid: gmOnlyRole.id });
      wire.deliver(env({ t: "e", item: toWire(onMin), persist: false }), BOB);
      assert.ok(!session.store.has(onMin.id));

      // 4. Trusted player (no "layers" perm) tries to draw a mask item -> rejected.
      const forgedMask = makeItem({
        id: "ForgedMask000003",
        author: BOB,
        lid: openLayer.id,
        role: "mask",
        style: { mop: "hide" },
      });
      wire.deliver(env({ t: "e", item: toWire(forgedMask), persist: false }), BOB);
      assert.ok(!session.store.has(forgedMask.id));

      // 5. Player tries to write into a top-plane layer while playerFog is enabled -> rejected.
      const onTop = makeItem({ id: "ForgedTop0000004", author: ALICE, layer: "top", lid: topLayer.id });
      wire.deliver(env({ t: "e", item: toWire(onTop), persist: false }), ALICE);
      assert.ok(!session.store.has(onTop.id));

      // 6. Legitimate player draw on open above layer -> accepted!
      const valid = makeItem({ id: "ValidAbove000005", author: ALICE, layer: "above", lid: openLayer.id });
      wire.deliver(env({ t: "e", item: toWire(valid), persist: false }), ALICE);
      assert.ok(session.store.has(valid.id));
      const replay = makeItem({ author: ALICE, lid: openLayer.id });
      wire.deliver(env({ t: "r", to: GM, items: [onLocked, onMin, forgedMask, onTop, replay].map(toWire) }), ALICE);
      assert.ok(session.store.has(replay.id));
      for (const denied of [onLocked, onMin, forgedMask, onTop]) assert.ok(!session.store.has(denied.id));
    } finally {
      await cleanup();
    }
  });

  it("refuses to remove layers occupied by pending and off-scene in-flight writes", async () => {
    const { session, wire, scene, cleanup } = setupSession(GM);
    const env = (msg: Record<string, unknown>) => ({ v: PROTOCOL_VERSION, scene: SCENE, ...msg });
    let release = () => {};
    let flush = Promise.resolve();
    try {
      const deleted = session.createLayer({ name: "Deleted" })!;
      const moved = session.createLayer({ name: "Moved" })!;
      await session.writer.drain();
      const pending = makeItem({ author: BOB, expiresAt: null, lid: deleted.id });
      const writing = makeItem({ author: BOB, expiresAt: null, lid: moved.id });
      wire.deliver(env({ t: "e", item: toWire(pending), persist: true }), BOB);
      assert.ok(session.writer.queued(scene, pending.id));
      wire.deliver(env({ t: "Ld", ids: [deleted.id], to: GM, opId: "DeletePending001" }), "Assistant000001");

      let started = () => {};
      const startedPromise = new Promise<void>((resolve) => (started = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const update = scene.update.bind(scene);
      scene.update = async (data: Record<string, unknown>) => {
        started();
        await gate;
        await update(data);
      };
      wire.deliver(env({ t: "e", item: toWire(writing), persist: true }), BOB);
      flush = session.writer.drain();
      await startedPromise;
      session.detach();
      wire.deliver(env({ t: "Ld", ids: [moved.id], to: GM, opId: "MoveInFlight0001" }), "Assistant000001");
      release();
      await session.writer.drain();
      assert.equal((rawItems(scene)[pending.id] as ScribbleItem).lid, deleted.id);
      assert.equal((rawItems(scene)[writing.id] as ScribbleItem).lid, moved.id);
      assert.ok(rawLayers(scene)[deleted.id]);
      assert.ok(rawLayers(scene)[moved.id]);
    } finally {
      release();
      await flush;
      await cleanup();
    }
  });

  it("does not replace an existing permanent mark through the stroke-finalization path", async () => {
    const { session, wire, scene, cleanup } = setupSession(GM);
    const final = (item: ScribbleItem) =>
      wire.deliver({ v: PROTOCOL_VERSION, scene: SCENE, t: "e", item: toWire(item), persist: true }, BOB);
    try {
      const layer = session.createLayer({ name: "Locked source" })!;
      const saved = makeItem({ author: BOB, lid: layer.id, expiresAt: null });
      final(saved);
      await session.writer.drain();
      session.syncStored();
      session.updateLayer(layer.id, { lock: true });
      final({ ...saved, lid: undefined, revision: 1 });
      await session.writer.drain();
      assert.equal((rawItems(scene)[saved.id] as ScribbleItem).lid, layer.id);
      assert.equal(session.store.get(saved.id)?.state, "stored");
    } finally {
      await cleanup();
    }
  });

  it("disables a merge when chronological sorting would move newer lower marks above older upper marks", async () => {
    const { session, cleanup } = setupSession(GM);
    try {
      const layer = session.createLayer({ name: "Upper paint", plane: "above" })!;
      const upper = makeItem({ lid: layer.id, createdAt: 999_900, expiresAt: null });
      const lower = makeItem({ createdAt: 999_950, expiresAt: null });
      session.store.put(upper, "stored");
      session.store.put(lower, "stored");
      assert.deepEqual(session.canMergeLayerDown(layer.id), { ok: false, reason: "order" });
      assert.equal(session.mergeLayerDown(layer.id), false);
      assert.ok(session.layers.has(layer.id));
    } finally {
      await cleanup();
    }
  });

  it("handles item-before-layer race by retaining lid and rendering in base layer until layer arrives", async () => {
    const { session, wire, cleanup } = setupSession(GM);
    try {
      const futureLid = "FutureLayer00001";
      const item = makeItem({ id: "EarlyItem0000001", author: ALICE, layer: "above", lid: futureLid });
      wire.deliver({ v: PROTOCOL_VERSION, scene: SCENE, t: "e", item: toWire(item), persist: false }, ALICE);
      const stored = session.store.get(item.id)?.item;
      assert.ok(stored);
      assert.equal(stored.lid, futureLid, "lid is preserved untouched");
      assert.equal(session.layers.resolveItemLayer(stored).id, BASE_LAYER_ID.above, "falls back to base layer");

      // Once the layer node arrives, resolveItemLayer routes it to the real layer.
      const arrived = makeNode({ id: futureLid, plane: "below", name: "Arrived" });
      const tree = sanitizeTree([arrived]);
      assert.equal(tree.resolveItemLayer(stored).id, futureLid);
      assert.equal(tree.planeOf(stored.lid, stored.layer), "below");
    } finally {
      await cleanup();
    }
  });
});
