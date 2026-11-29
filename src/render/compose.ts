import { effectiveBlend } from "../brush/paint.ts";
import { BASE_LAYER_ID, isBaseLayerId } from "../core/layers.ts";
import type { LayerBlend, LayerNode, LayerTree } from "../core/layers.ts";
import type { Entry } from "../core/store.ts";
import type { MapLayer } from "../core/types.ts";

/**
 * Pure layer-tree → render-segment compiler.
 *
 * Compiles one plane (`below`, `above`, `top`) of a {@link LayerTree} into an
 * ordered list of bottom-to-top render segments:
 *   - `pass`: legacy passthrough layer (exact equivalence with original Root)
 *   - `flat`: Canvas2D tile program coalescing consecutive flattenable layers & groups
 *   - `blend`: plane-level non-normal layer/group composited against the Foundry scene on GPU
 *   - `hot`: active/live/preview layer (tiles + live sprites + isolated AlphaFilter)
 *
 * Designed to be 100% pure (zero DOM/PIXI dependencies) so it can be snapshot-tested in Node.
 */

export const MAX_HOT_PER_PLANE = 3;

export interface MaskRef {
  lid: string;
  fill: "reveal" | "hide";
}

/** Compositing program executed inside a Canvas2D tile. */
export type Op =
  | { t: "items"; lid: string; atopAware: boolean }
  | {
      t: "iso";
      id: string;
      blend: LayerBlend;
      alpha: number;
      body: Op[];
      mask?: MaskRef;
      clipped?: Op[];
    };

export type SegmentSpec =
  | {
      kind: "pass";
      id: string;
      lid: string;
      alpha: number;
      blend: LayerBlend;
      lids: string[];
      maskLids: string[];
    }
  | {
      kind: "flat";
      id: string;
      ops: Op[];
      lids: string[];
      maskLids: string[];
      /** Topmost bare normal/opaque/unmasked/non-atop layer id eligible for in-place tile append, or null. */
      appendableLid: string | null;
    }
  | {
      kind: "blend";
      id: string;
      blend: LayerBlend;
      alpha: number;
      ops: Op[];
      lids: string[];
      maskLids: string[];
    }
  | {
      kind: "hot";
      id: string;
      lid: string;
      alpha: number;
      blend: LayerBlend;
      ops: Op[];
      /** Include live entries in the program when separating them would change the result. */
      compositeTransient: boolean;
      lids: string[];
      maskLids: string[];
    };

export interface PlaneCompileState {
  /** All non-mask entries grouped by resolved layer id in drawing order. */
  itemsByLayer: ReadonlyMap<string, readonly Entry[]>;
  /** Mask entries grouped by layer id. */
  masksByLayer: ReadonlyMap<string, readonly Entry[]>;
  /** Layer ids that currently have live, temp, pending or transient items (non-mask). */
  hasTransient: ReadonlySet<string>;
  transformedLayers?: ReadonlySet<string>;
  /** Layer ids that should stay promoted as hot (active draw target, remote live, cooldown). */
  hotLayers: ReadonlySet<string>;
  /** Locally hidden layer/group ids (client-only). */
  localHidden: ReadonlySet<string>;
  /** Whether the viewer is a GM (controls `aud: "gm"` visibility). */
  isGM: boolean;
  /** Optional real-time slider drag preview override. */
  preview?: { id: string; op?: number; blend?: LayerBlend } | null;
}

interface ClipUnit {
  base: LayerNode;
  clipped: LayerNode[];
}

function effOp(node: LayerNode, preview?: PlaneCompileState["preview"]): number {
  return preview?.id === node.id && preview.op !== undefined ? preview.op : node.op;
}

function effBlend(node: LayerNode, preview?: PlaneCompileState["preview"]): LayerBlend {
  if (preview?.id === node.id && preview.blend !== undefined) {
    if (node.kind === "layer" && preview.blend === "pass") return "normal";
    return preview.blend;
  }
  return node.blend;
}

function activeMask(node: LayerNode): MaskRef | undefined {
  return node.mask?.on ? { lid: node.id, fill: node.mask.fill } : undefined;
}

function layerHasAtop(lid: string, state: PlaneCompileState): boolean {
  const items = state.itemsByLayer.get(lid);
  if (!items) return false;
  for (const e of items) if (e.item.style.atop) return true;
  return false;
}

function layerHasItemBlend(lid: string, state: PlaneCompileState): boolean {
  const items = state.itemsByLayer.get(lid);
  if (!items) return false;
  for (const e of items) if (effectiveBlend(e.item) !== "normal") return true;
  return false;
}

function groupClipUnits(siblings: readonly LayerNode[], tree: LayerTree): ClipUnit[] {
  const units: ClipUnit[] = [];
  for (const node of siblings) {
    if (tree.effectiveClip(node.id) && units.length > 0) {
      units[units.length - 1]!.clipped.push(node);
    } else {
      units.push({ base: node, clipped: [] });
    }
  }
  return units;
}

function collectOpIds(ops: readonly Op[], lids: Set<string>, maskLids: Set<string>): void {
  for (const op of ops) {
    if (op.t === "items") {
      lids.add(op.lid);
    } else {
      if (op.mask) maskLids.add(op.mask.lid);
      collectOpIds(op.body, lids, maskLids);
      if (op.clipped) collectOpIds(op.clipped, lids, maskLids);
    }
  }
}

/** Compile a single node (without its clipped siblings) into Canvas2D ops. */
function compileNodeBody(node: LayerNode, tree: LayerTree, state: PlaneCompileState): Op[] {
  if (node.kind === "layer") {
    const atop = !!node.alock || layerHasAtop(node.id, state);
    return [{ t: "items", lid: node.id, atopAware: atop }];
  }
  const kids = tree.childrenOf(node.id, node.plane);
  return compileSiblingList(kids, tree, state);
}

/** Compile a sibling list inside an isolated context (Canvas2D). */
function compileSiblingList(siblings: readonly LayerNode[], tree: LayerTree, state: PlaneCompileState): Op[] {
  const out: Op[] = [];
  for (const unit of groupClipUnits(siblings, tree)) {
    const { base } = unit;
    if (!tree.effectiveVisible(base.id, state.localHidden, state.isGM)) continue;
    const op = compileUnitOp(unit, tree, state, false);
    if (op) out.push(...op);
  }
  return out;
}

/** Compile one ClipUnit into Canvas2D Ops. When `stripOuter` is true, outer blend/alpha are applied on GPU instead. */
function compileUnitOp(unit: ClipUnit, tree: LayerTree, state: PlaneCompileState, stripOuter: boolean): Op[] {
  const { base } = unit;
  const visibleClipped = unit.clipped.filter((c) => tree.effectiveVisible(c.id, state.localHidden, state.isGM));
  const alpha = stripOuter ? 1 : effOp(base, state.preview);
  const blend = stripOuter ? "normal" : effBlend(base, state.preview);
  const mask = activeMask(base);
  const atop = base.kind === "layer" && (!!base.alock || layerHasAtop(base.id, state));

  // Passthrough group inside Canvas2D: emit children directly if unmasked, opaque, no clip children, blend === "pass".
  if (base.kind === "group" && blend === "pass" && alpha === 1 && !mask && visibleClipped.length === 0) {
    return compileNodeBody(base, tree, state);
  }

  const body = compileNodeBody(base, tree, state);
  const clippedOps: Op[] = [];
  for (const c of visibleClipped) {
    const cAlpha = effOp(c, state.preview);
    const cBlend = effBlend(c, state.preview);
    const cMask = activeMask(c);
    const cBody = compileNodeBody(c, tree, state);
    clippedOps.push({
      t: "iso",
      id: c.id,
      blend: cBlend === "pass" ? "normal" : cBlend,
      alpha: cAlpha,
      body: cBody,
      ...(cMask ? { mask: cMask } : {}),
    });
  }

  const needsIso =
    alpha < 1 ||
    (blend !== "normal" && blend !== "pass") ||
    !!mask ||
    clippedOps.length > 0 ||
    atop ||
    (base.kind === "group" && blend !== "pass");

  if (!needsIso) return body;

  return [
    {
      t: "iso",
      id: base.id,
      blend: blend === "pass" ? "normal" : blend,
      alpha,
      body,
      ...(mask ? { mask } : {}),
      ...(clippedOps.length ? { clipped: clippedOps } : {}),
    },
  ];
}

/** Check if a FlatSegment's topmost op allows in-place tile appends. */
function findAppendableLid(ops: readonly Op[]): string | null {
  const top = ops.at(-1);
  if (!top || top.t !== "items" || top.atopAware) return null;
  return top.lid;
}

/**
 * Compile one plane of a {@link LayerTree} into an ordered list of render segments.
 */
export function compilePlane(tree: LayerTree, plane: MapLayer, state: PlaneCompileState): SegmentSpec[] {
  // Fast path (§3.4): unmodified default plane compiles to one PassSegment identical to original Root.
  const rootKids = tree.childrenOf(null, plane);
  if (rootKids.length === 1) {
    const only = rootKids[0]!;
    if (
      isBaseLayerId(only.id) &&
      only.id === BASE_LAYER_ID[plane] &&
      tree.effectiveVisible(only.id, state.localHidden, state.isGM) &&
      effOp(only, state.preview) === 1 &&
      effBlend(only, state.preview) === "normal" &&
      !only.alock &&
      !activeMask(only) &&
      !layerHasAtop(only.id, state)
    ) {
      return [
        {
          kind: "pass",
          id: `pass:${only.id}`,
          lid: only.id,
          alpha: 1,
          blend: "normal",
          lids: [only.id],
          maskLids: [],
        },
      ];
    }
  }

  const segments: SegmentSpec[] = [];
  let flatOps: Op[] = [];
  let flatIdx = 0;
  let hotCount = 0;

  const flushFlat = () => {
    if (!flatOps.length) return;
    const lids = new Set<string>();
    const maskLids = new Set<string>();
    collectOpIds(flatOps, lids, maskLids);
    const id = `flat:${plane}:${flatIdx++}:${[...lids].join(",")}`;
    segments.push({
      kind: "flat",
      id,
      ops: flatOps,
      lids: [...lids],
      maskLids: [...maskLids],
      appendableLid: findAppendableLid(flatOps),
    });
    flatOps = [];
  };

  const emitPlaneSiblings = (siblings: readonly LayerNode[]) => {
    for (const unit of groupClipUnits(siblings, tree)) {
      const { base } = unit;
      if (!tree.effectiveVisible(base.id, state.localHidden, state.isGM)) continue;
      const visibleClipped = unit.clipped.filter((c) => tree.effectiveVisible(c.id, state.localHidden, state.isGM));
      const alpha = effOp(base, state.preview);
      const blend = effBlend(base, state.preview);
      const mask = activeMask(base);

      // 1. Passthrough group at plane level: flatten its children into the plane sequence.
      if (base.kind === "group" && blend === "pass" && alpha === 1 && !mask && visibleClipped.length === 0) {
        emitPlaneSiblings(tree.childrenOf(base.id, plane));
        continue;
      }

      const isSingleLayer = base.kind === "layer" && visibleClipped.length === 0;
      const isPreviewTarget = state.preview?.id === base.id;
      const isHotCandidate =
        isSingleLayer && (isPreviewTarget || state.hotLayers.has(base.id) || state.hasTransient.has(base.id));
      const atopAware = !!base.alock || layerHasAtop(base.id, state);
      const hasItemBlend = layerHasItemBlend(base.id, state);

      // Scene-facing item blends must keep the legacy split even while a stroke is live.
      if (isSingleLayer && alpha === 1 && blend === "normal" && !mask && !atopAware && hasItemBlend) {
        flushFlat();
        segments.push({
          kind: "pass",
          id: `pass:${base.id}`,
          lid: base.id,
          alpha: 1,
          blend: "normal",
          lids: [base.id],
          maskLids: [],
        });
        continue;
      }

      // 2. Hot layer (within per-plane cap, or active slider preview).
      if (isSingleLayer && (isPreviewTarget || (isHotCandidate && hotCount < MAX_HOT_PER_PLANE))) {
        flushFlat();
        hotCount++;
        let sawTransient = false;
        let interleaved = false;
        for (const entry of state.itemsByLayer.get(base.id) ?? []) {
          if (entry.state !== "stored") sawTransient = true;
          else if (sawTransient) interleaved = true;
        }
        const bodyOps: Op[] = [{ t: "items", lid: base.id, atopAware }];
        const ops: Op[] =
          mask || atopAware
            ? [{ t: "iso", id: base.id, blend: "normal", alpha: 1, body: bodyOps, ...(mask ? { mask } : {}) }]
            : bodyOps;
        segments.push({
          kind: "hot",
          id: `hot:${base.id}`,
          lid: base.id,
          alpha,
          blend: blend === "pass" ? "normal" : blend,
          ops,
          compositeTransient:
            !!mask || atopAware || hasItemBlend || interleaved || !!state.transformedLayers?.has(base.id),
          lids: [base.id],
          maskLids: mask ? [base.id] : [],
        });
        continue;
      }

      // 3. Plane-level non-normal blend (or group being previewed on slider): GPU BlendSegment.
      const effectivePlaneBlend: LayerBlend = blend === "pass" ? "normal" : blend;
      if (effectivePlaneBlend !== "normal" || isPreviewTarget) {
        flushFlat();
        const ops = compileUnitOp(unit, tree, state, true);
        const lids = new Set<string>();
        const maskLids = new Set<string>();
        collectOpIds(ops, lids, maskLids);
        segments.push({
          kind: "blend",
          id: `blend:${base.id}`,
          blend: effectivePlaneBlend,
          alpha,
          ops,
          lids: [...lids],
          maskLids: [...maskLids],
        });
        continue;
      }

      // 4. Everything else flattens into the current Canvas2D FlatSegment.
      flatOps.push(...compileUnitOp(unit, tree, state, false));
    }
  };

  emitPlaneSiblings(rootKids);
  flushFlat();
  return segments;
}

/** Structural fingerprint of a compiled segment list (for detecting topology changes vs content updates). */
export function segmentSignature(specs: readonly SegmentSpec[]): string {
  return specs
    .map((s) => {
      switch (s.kind) {
        case "pass":
          return `P:${s.lid}:${s.alpha}:${s.blend}`;
        case "flat":
          return `F:${JSON.stringify(s.ops)}`;
        case "blend":
          return `B:${s.id}:${JSON.stringify(s.ops)}`;
        case "hot":
          return `H:${s.lid}:${s.compositeTransient ? 1 : 0}:${JSON.stringify(s.ops)}`;
      }
    })
    .join("|");
}
