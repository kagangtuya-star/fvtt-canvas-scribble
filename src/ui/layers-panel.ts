import { paintItemLayer } from "../brush/paint.ts";
import {
  isBaseLayerId,
  isMediaLayerId,
  LAYER_BLENDS,
  MEDIA_LAYER_ID,
  NATIVE_GPU_BLENDS,
  STANDARD_LAYER_BLENDS,
} from "../core/layers.ts";
import type { LayerBlend, LayerNode } from "../core/layers.ts";
import { ROLES } from "../core/permissions.ts";
import type { Entry } from "../core/store.ts";
import type { MapLayer } from "../core/types.ts";
import { confirm, detectBackdropBlendSupport, escapeHTML, isWebGLRenderer } from "../foundry/compat.ts";
import * as settings from "../foundry/settings.ts";
import { t, tf } from "../i18n.ts";
import type { Session } from "../session.ts";
import { h, icon, iconButton, themeClass } from "./dom.ts";

/**
 * Floating / dockable Layers panel (`#canvas-scribble-layers`).
 *
 * Displays all three Foundry planes (`top`, `above`, `below` + fixed wet-media node)
 * with groups, visibility (shared + Alt+click local hide), lock, alpha lock, clipping
 * indicators, layer & mask thumbnails (batched every 500 ms while open), inline double-click
 * rename, opacity slider (live GPU preview), blend mode selector, custom pointer
 * drag-and-drop (insert above / below / into group / Alt-drop as clip), and bottom actions.
 */

const THUMB_W = 48;
const THUMB_H = 32;
const THUMB_DELAY_MS = 500;

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function blendKey(blend: LayerBlend): string {
  return blend
    .split("-")
    .map((p) => cap(p))
    .join("");
}

type DropKind = "above" | "below" | "inside" | "clip";

interface DragState {
  pointerId: number;
  sourceId: string;
  startX: number;
  startY: number;
  active: boolean;
  ghost: HTMLElement | null;
  targetRow: HTMLElement | null;
  targetId: string | null;
  targetPlane: MapLayer | null;
  dropKind: DropKind;
}

export class LayersPanel {
  readonly element: HTMLElement;
  readonly #session: Session;
  readonly #body: HTMLElement;
  readonly #collapsed = new Set<string>();
  readonly #thumbCanvases = new Map<string, HTMLCanvasElement>();
  readonly #maskCanvases = new Map<string, HTMLCanvasElement>();
  readonly #thumbContents = new WeakMap<HTMLCanvasElement, { entries: readonly Entry[]; key: string }>();
  #shown = false;
  #offSession: () => void;
  #offStore: () => void;
  #thumbTimer: ReturnType<typeof setTimeout> | null = null;
  #panelDrag: { dx: number; dy: number; id: number } | null = null;
  #rowDrag: DragState | null = null;
  #renamingId: string | null = null;

  constructor(session: Session) {
    this.#session = session;
    const header = h(
      "header",
      { class: "cs-layers-header" },
      h("span", { class: "cs-layers-title" }, icon("fa-solid fa-layer-group"), h("span", {}, t("Layers.Title"))),
      h(
        "div",
        { class: "cs-layers-header-actions" },
        iconButton("fa-solid fa-xmark", t("Layers.Close"), () => this.#session.setPrefs({ layersPanelOpen: false }), {
          extra: "cs-layers-close",
        }),
      ),
    );
    header.addEventListener("pointerdown", (e) => this.#panelDragStart(e));
    header.addEventListener("dblclick", () => {
      this.#session.setPrefs({ layersPanel: null });
      this.#position();
    });

    this.#body = h("div", { class: "cs-layers-body" });
    this.element = h(
      "section",
      {
        id: "canvas-scribble-layers",
        class: `cs-layers-panel themed ${themeClass()}`,
        role: "region",
        "aria-label": t("Layers.Title"),
      },
      header,
      this.#body,
    );
    this.element.hidden = true;
    this.#offSession = session.onChange(() => {
      if (this.#shown && !this.#renamingId) this.render();
    });
    this.#offStore = session.store.on((e) => {
      if (e.type === "reset") {
        this.#thumbCanvases.clear();
        this.#maskCanvases.clear();
      }
      this.#scheduleThumbs();
    });
  }

  get shown(): boolean {
    return this.#shown;
  }

  show(on: boolean): void {
    if (on === this.#shown && this.element.isConnected) return;
    this.#shown = on;
    if (!on) {
      this.element.hidden = true;
      this.#clearThumbTimer();
      return;
    }
    if (!this.element.isConnected) document.body.append(this.element);
    this.element.hidden = false;
    this.#position();
    this.render();
    this.#scheduleThumbs();
  }

  #position(): void {
    const pos = this.#session.prefs.layersPanel;
    if (pos) {
      const r = this.element.getBoundingClientRect();
      const w = r.width || 272;
      const hgt = r.height || 360;
      const x = Math.max(8, Math.min(window.innerWidth - w - 8, pos.x));
      const y = Math.max(8, Math.min(window.innerHeight - hgt - 8, pos.y));
      this.element.style.left = `${Math.round(x)}px`;
      this.element.style.top = `${Math.round(y)}px`;
      this.element.style.right = "auto";
    } else {
      this.element.style.left = "";
      this.element.style.top = "72px";
      this.element.style.right = "320px";
    }
  }

  #panelDragStart(e: PointerEvent): void {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const r = this.element.getBoundingClientRect();
    this.#panelDrag = { dx: e.clientX - r.left, dy: e.clientY - r.top, id: e.pointerId };
    this.element.style.left = `${Math.round(r.left)}px`;
    this.element.style.top = `${Math.round(r.top)}px`;
    this.element.style.right = "auto";
    const move = (ev: PointerEvent) => {
      if (!this.#panelDrag || ev.pointerId !== this.#panelDrag.id) return;
      const rr = this.element.getBoundingClientRect();
      const x = Math.max(8, Math.min(window.innerWidth - (rr.width || 272) - 8, ev.clientX - this.#panelDrag.dx));
      const y = Math.max(8, Math.min(window.innerHeight - (rr.height || 360) - 8, ev.clientY - this.#panelDrag.dy));
      this.element.style.left = `${Math.round(x)}px`;
      this.element.style.top = `${Math.round(y)}px`;
    };
    const up = (ev: PointerEvent) => {
      if (!this.#panelDrag || ev.pointerId !== this.#panelDrag.id) return;
      this.#panelDrag = null;
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      const rr = this.element.getBoundingClientRect();
      this.#session.setPrefs({ layersPanel: { x: Math.round(rr.left), y: Math.round(rr.top) } });
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
  }

  /* -------------------------------------------- */
  /*  Render                                      */
  /* -------------------------------------------- */

  render(): void {
    if (!this.#shown) return;
    const s = this.#session;
    const canEdit = s.can("layers");
    const tree = s.layers;
    const activeId = s.activeLayerId;
    const activeNode = isMediaLayerId(activeId) ? tree.media : tree.get(activeId);

    this.#body.replaceChildren();
    // Keep canvas pixels across metadata edits and collapsed groups. Changing
    // width/height or replacing these canvases would blank them until the timer.
    for (const id of this.#thumbCanvases.keys()) {
      if (tree.get(id)?.kind !== "layer") this.#thumbCanvases.delete(id);
    }
    for (const id of this.#maskCanvases.keys()) {
      if (!tree.get(id)?.mask) this.#maskCanvases.delete(id);
    }

    // 1. Property bar for selected node
    if (activeNode) this.#body.append(this.#buildPropertyBar(activeNode, canEdit));

    // 2. Mask editing banner
    if (s.editingMaskLid) {
      const mNode = tree.get(s.editingMaskLid);
      const banner = h(
        "div",
        { class: "cs-layers-mask-banner" },
        h("span", {}, icon("fa-solid fa-mask"), " ", tf("Layers.EditingMask", { name: mNode?.name ?? "" })),
        h(
          "button",
          {
            type: "button",
            class: "cs-preset",
            onclick: () => s.setEditingMask(null),
          },
          t("Layers.DoneMask"),
        ),
      );
      this.#body.append(banner);
    }

    // 3. Tree list by plane (top → above → below)
    const list = h("div", { class: "cs-layers-list" });
    for (const section of tree.displayList()) {
      const planeHeader = h(
        "div",
        { class: "cs-plane-header", "data-plane": section.plane },
        h("span", {}, t(`Layer.${cap(section.plane)}.Name`)),
      );
      list.append(planeHeader);

      let hiddenGroupDepth: number | null = null;
      for (const entry of section.entries) {
        if (hiddenGroupDepth !== null) {
          if (entry.depth > hiddenGroupDepth) continue;
          hiddenGroupDepth = null;
        }
        list.append(this.#buildRow(entry.node, entry.depth, entry.clipped, canEdit));
        if (entry.node.kind === "group" && this.#collapsed.has(entry.node.id)) {
          hiddenGroupDepth = entry.depth;
        }
      }

      // Fixed wet-media node at the bottom of the `below` plane
      if (section.plane === "below") {
        list.append(this.#buildMediaRow(tree.media, canEdit));
      }
    }
    this.#body.append(list);

    // 4. Bottom action toolbar
    this.#body.append(this.#buildFooter(activeNode ?? null, canEdit));

    this.#scheduleThumbs();
  }

  #buildPropertyBar(node: LayerNode, canEdit: boolean): HTMLElement {
    const s = this.#session;
    const isMedia = isMediaLayerId(node.id);
    const wrap = h("div", { class: "cs-layers-props" });

    // Row 1: Blend mode + Opacity slider
    const row1 = h("div", { class: "cs-layers-prop-row" });

    if (!isMedia) {
      const blends = node.kind === "group" ? LAYER_BLENDS : STANDARD_LAYER_BLENDS;
      const select = h("select", {
        class: "cs-layers-blend",
        disabled: !canEdit,
        "aria-label": t("Studio.Blend"),
      }) as HTMLSelectElement;
      for (const b of blends) {
        const opt = h("option", { value: b }, t(`LayerBlend.${blendKey(b)}`));
        if (b === node.blend) opt.selected = true;
        select.append(opt);
      }
      select.addEventListener("change", () => {
        s.updateLayer(node.id, { blend: select.value as LayerBlend });
      });
      row1.append(select);

      // Show honest warning when a plane-level advanced blend cannot blend with the Foundry scene on WebGL.
      const isPlaneLevel =
        node.parent === null ||
        s.layers
          .ancestors(node.id)
          .slice(1)
          .every((a) => a.blend === "pass" && a.op === 1 && !a.mask?.on);
      const advanced = node.blend !== "pass" && !NATIVE_GPU_BLENDS.has(node.blend);
      const backdropOk = settings.advancedBlend() && detectBackdropBlendSupport();
      if (isPlaneLevel && advanced && isWebGLRenderer() && !backdropOk) {
        row1.append(
          h(
            "span",
            {
              class: "cs-layers-warn",
              "data-tooltip": t("Layers.BlendSceneWarn"),
              "aria-label": t("Layers.BlendSceneWarn"),
            },
            "⚠",
          ),
        );
      }
    }

    const opPct = Math.round(node.op * 100);
    const opOut = h("output", { class: "cs-layers-op-val" }, `${opPct}%`);
    const slider = h("input", {
      type: "range",
      class: "cs-layers-op",
      min: 0,
      max: 100,
      step: 1,
      value: opPct,
      disabled: !canEdit,
      "aria-label": t("Studio.Opacity"),
    }) as HTMLInputElement;
    slider.addEventListener("input", () => {
      const v = Number(slider.value) / 100;
      opOut.textContent = `${slider.value}%`;
      if (isMedia) s.setLayerPreview(null);
      else s.setLayerPreview(node.id, { op: v });
    });
    slider.addEventListener("change", () => {
      const v = Number(slider.value) / 100;
      s.setLayerPreview(null);
      if (isMedia) s.setMediaLayer({ op: v });
      else s.updateLayer(node.id, { op: v });
    });
    row1.append(slider, opOut);
    wrap.append(row1);

    // Row 2 (for non-media nodes when canEdit): plane selector (root non-base), min role, audience filter
    if (!isMedia && canEdit) {
      const row2 = h("div", { class: "cs-layers-prop-row cs-layers-prop-meta" });
      if (node.parent === null && !isBaseLayerId(node.id)) {
        const planeSel = h("select", {
          class: "cs-layers-plane-sel",
          "aria-label": t("Layers.Plane"),
          "data-tooltip": t("Layers.Plane"),
        }) as HTMLSelectElement;
        for (const pl of ["top", "above", "below"] as const) {
          const opt = h("option", { value: pl }, t(`Layer.${cap(pl)}.Name`));
          if (pl === node.plane) opt.selected = true;
          planeSel.append(opt);
        }
        planeSel.addEventListener("change", () => {
          s.reorderLayer(node.id, { parent: null, plane: planeSel.value as MapLayer });
        });
        row2.append(planeSel);
      }

      const roleSel = h("select", {
        class: "cs-layers-role-sel",
        "aria-label": t("Layers.MinRole"),
        "data-tooltip": t("Layers.MinRole"),
      }) as HTMLSelectElement;
      const roleOpts: [string, string][] = [
        ["", t("Layers.RoleDefault")],
        [String(ROLES.PLAYER), game.i18n.localize("USER.RolePlayer")],
        [String(ROLES.TRUSTED), game.i18n.localize("USER.RoleTrusted")],
        [String(ROLES.ASSISTANT), game.i18n.localize("USER.RoleAssistant")],
        [String(ROLES.GAMEMASTER), game.i18n.localize("USER.RoleGamemaster")],
      ];
      for (const [val, label] of roleOpts) {
        const opt = h("option", { value: val }, label);
        if ((node.min === undefined && val === "") || String(node.min) === val) opt.selected = true;
        roleSel.append(opt);
      }
      roleSel.addEventListener("change", () => {
        const v = roleSel.value ? Number(roleSel.value) : undefined;
        s.updateLayer(node.id, { min: v });
      });
      row2.append(roleSel);

      const gmOnlyBtn = iconButton(
        node.aud === "gm" ? "fa-solid fa-user-shield" : "fa-solid fa-users",
        t(node.aud === "gm" ? "Layers.AudGMHint" : "Layers.AudAllHint"),
        () => s.updateLayer(node.id, { aud: node.aud === "gm" ? "all" : "gm" }),
        { pressed: node.aud === "gm", extra: "cs-layers-mini" },
      );
      row2.append(gmOnlyBtn);
      wrap.append(row2);
    }

    return wrap;
  }

  #buildRow(node: LayerNode, depth: number, clipped: boolean, canEdit: boolean): HTMLElement {
    const s = this.#session;
    const isSelected = s.activeLayerId === node.id;
    const localHidden = s.localHidden.has(node.id);
    const effVis = s.layers.effectiveVisible(node.id, s.localHidden, s.isGMViewer());
    const locked = s.layers.effectiveLocked(node.id);
    const isGroup = node.kind === "group";

    const row = h("div", {
      class: [
        "cs-layer-row",
        isSelected ? "selected" : "",
        !effVis ? "hidden-layer" : "",
        localHidden ? "local-hidden" : "",
        locked ? "locked-layer" : "",
        isGroup ? "is-group" : "",
        clipped ? "is-clipped" : "",
      ]
        .filter(Boolean)
        .join(" "),
      "data-id": node.id,
      "data-plane": node.plane,
      "data-kind": node.kind,
      style: `--cs-depth:${depth}`,
    });

    // Eye button (click = shared vis if canEdit else local hide; Alt+click = always local hide)
    const eyeBtn = h(
      "button",
      {
        type: "button",
        class: `cs-layer-eye ${!node.vis ? "off" : ""} ${localHidden ? "local-off" : ""}`,
        "data-tooltip": t(canEdit ? "Layers.VisibilityHint" : "Layers.LocalVisibilityHint"),
        "aria-label": t("Layers.Visibility"),
      },
      icon(!node.vis || localHidden ? "fa-solid fa-eye-slash" : "fa-solid fa-eye"),
    );
    eyeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.altKey || !canEdit) s.toggleLocalHidden(node.id);
      else s.updateLayer(node.id, { vis: !node.vis });
    });
    row.append(eyeBtn);

    // Indentation / group collapse / clip indicator
    if (isGroup) {
      const collapsed = this.#collapsed.has(node.id);
      const chev = h(
        "button",
        {
          type: "button",
          class: "cs-layer-chev",
          "aria-label": t("Layers.ToggleGroup"),
        },
        icon(collapsed ? "fa-solid fa-caret-right" : "fa-solid fa-caret-down"),
      );
      chev.addEventListener("click", (e) => {
        e.stopPropagation();
        if (collapsed) this.#collapsed.delete(node.id);
        else this.#collapsed.add(node.id);
        this.render();
      });
      row.append(chev);
    }
    if (clipped) {
      row.append(h("span", { class: "cs-layer-clip-mark", "data-tooltip": t("Layers.Clipped") }, "↳"));
    }

    // Layer thumbnail (or folder icon for groups)
    if (isGroup) {
      row.append(h("span", { class: "cs-layer-group-icon" }, icon("fa-solid fa-folder")));
    } else {
      const canvas = this.#thumbCanvases.get(node.id) ?? h("canvas", { width: THUMB_W, height: THUMB_H });
      canvas.className = `cs-layer-thumb ${s.editingMaskLid === node.id ? "" : isSelected ? "active-target" : ""}`;
      canvas.onclick = (e) => {
        e.stopPropagation();
        s.setEditingMask(null);
        s.setActiveLayer(node.id);
      };
      this.#thumbCanvases.set(node.id, canvas);
      row.append(canvas);
    }

    // Optional mask thumbnail
    if (node.mask) {
      const mWrap = h("span", { class: "cs-layer-mask-wrap" });
      if (node.mask.link) {
        const linkBtn = h(
          "button",
          {
            type: "button",
            class: "cs-layer-mask-link",
            "data-tooltip": t("Layers.MaskUnlink"),
            disabled: !canEdit,
          },
          icon("fa-solid fa-link"),
        );
        linkBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (canEdit && node.mask) s.updateLayer(node.id, { mask: { ...node.mask, link: false } });
        });
        mWrap.append(linkBtn);
      } else {
        const linkBtn = h(
          "button",
          {
            type: "button",
            class: "cs-layer-mask-link unlinked",
            "data-tooltip": t("Layers.MaskLink"),
            disabled: !canEdit,
          },
          icon("fa-solid fa-link-slash"),
        );
        linkBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (canEdit && node.mask) s.updateLayer(node.id, { mask: { ...node.mask, link: true } });
        });
        mWrap.append(linkBtn);
      }
      const mCanvas =
        this.#maskCanvases.get(node.id) ??
        h("canvas", { width: THUMB_W, height: THUMB_H, "data-tooltip": t("Layers.MaskThumbHint") });
      mCanvas.className = `cs-layer-thumb cs-mask-thumb ${s.editingMaskLid === node.id ? "active-target" : ""} ${!node.mask.on ? "mask-off" : ""}`;
      mCanvas.onclick = (e) => {
        e.stopPropagation();
        if (!canEdit) return;
        if (e.altKey && node.mask) {
          s.updateLayer(node.id, { mask: { ...node.mask, on: !node.mask.on } });
        } else {
          s.setEditingMask(s.editingMaskLid === node.id ? null : node.id);
        }
      };
      this.#maskCanvases.set(node.id, mCanvas);
      mWrap.append(mCanvas);
      row.append(mWrap);
    }

    // Name (double-click to rename)
    const nameEl = h("span", { class: "cs-layer-name" }, node.name);
    if (canEdit) {
      nameEl.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        this.#startRename(node, nameEl);
      });
    }
    row.append(nameEl);

    // Status badges (alpha lock, lock, GM-only)
    const badges = h("div", { class: "cs-layer-badges" });
    if (node.aud === "gm") {
      badges.append(
        h("span", { class: "cs-layer-badge", "data-tooltip": t("Layers.AudGMHint") }, icon("fa-solid fa-user-shield")),
      );
    }
    if (!isGroup && (node.alock || (isSelected && canEdit))) {
      const aBtn = h(
        "button",
        {
          type: "button",
          class: `cs-layer-badge-btn ${node.alock ? "on" : ""}`,
          "data-tooltip": t("Layers.AlphaLock"),
          disabled: !canEdit,
        },
        icon("fa-solid fa-chess-board"),
      );
      aBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (canEdit) s.updateLayer(node.id, { alock: !node.alock });
      });
      badges.append(aBtn);
    }
    if (node.lock || (isSelected && canEdit)) {
      const lBtn = h(
        "button",
        {
          type: "button",
          class: `cs-layer-badge-btn ${node.lock ? "on" : ""}`,
          "data-tooltip": t("Layers.Lock"),
          disabled: !canEdit,
        },
        icon(node.lock ? "fa-solid fa-lock" : "fa-solid fa-lock-open"),
      );
      lBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (canEdit) s.updateLayer(node.id, { lock: !node.lock });
      });
      badges.append(lBtn);
    }
    row.append(badges);

    // Select & drag-and-drop handlers
    row.addEventListener("click", () => s.setActiveLayer(node.id));
    if (canEdit) {
      row.addEventListener("pointerdown", (e) => this.#rowDragStart(e, node));
    }
    return row;
  }

  #buildMediaRow(media: LayerNode, canEdit: boolean): HTMLElement {
    const s = this.#session;
    const isSelected = s.activeLayerId === MEDIA_LAYER_ID;
    const localHidden = s.localHidden.has(MEDIA_LAYER_ID);
    const effVis = s.layers.effectiveVisible(MEDIA_LAYER_ID, s.localHidden, s.isGMViewer());
    const row = h("div", {
      class: `cs-layer-row cs-media-row ${isSelected ? "selected" : ""} ${!effVis ? "hidden-layer" : ""}`,
      "data-id": MEDIA_LAYER_ID,
      "data-plane": "below",
    });
    const eyeBtn = h(
      "button",
      {
        type: "button",
        class: `cs-layer-eye ${!media.vis ? "off" : ""} ${localHidden ? "local-off" : ""}`,
        "data-tooltip": t(canEdit ? "Layers.VisibilityHint" : "Layers.LocalVisibilityHint"),
      },
      icon(!media.vis || localHidden ? "fa-solid fa-eye-slash" : "fa-solid fa-eye"),
    );
    eyeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.altKey || !canEdit) s.toggleLocalHidden(MEDIA_LAYER_ID);
      else s.setMediaLayer({ vis: !media.vis });
    });
    row.append(
      eyeBtn,
      h("span", { class: "cs-layer-group-icon" }, icon("fa-solid fa-paintbrush")),
      h("span", { class: "cs-layer-name" }, t("Layers.MediaName")),
      h("span", { class: "cs-layer-op-tag" }, `${Math.round(media.op * 100)}%`),
    );
    row.addEventListener("click", () => s.setActiveLayer(MEDIA_LAYER_ID));
    return row;
  }

  #buildFooter(active: LayerNode | null, canEdit: boolean): HTMLElement {
    const s = this.#session;
    const isReal = !!active && !isMediaLayerId(active.id);
    const isLayer = isReal && active.kind === "layer";
    const isBase = isReal && isBaseLayerId(active.id);
    const mergeCheck = isLayer ? s.canMergeLayerDown(active.id) : { ok: false, reason: "noTarget" as const };
    const mergeTip = mergeCheck.ok
      ? t("Layers.MergeDown")
      : `${t("Layers.MergeDown")} — ${t(`Layers.MergeDisabled.${cap(mergeCheck.reason ?? "noTarget")}`)}`;

    const bar = h(
      "footer",
      { class: "cs-layers-footer" },
      iconButton("fa-solid fa-plus", t("Layers.NewLayer"), () => s.createLayer({ kind: "layer" }), {
        disabled: !canEdit,
        extra: "cs-layers-act",
      }),
      iconButton("fa-solid fa-folder-plus", t("Layers.NewGroup"), () => s.createLayer({ kind: "group" }), {
        disabled: !canEdit,
        extra: "cs-layers-act",
      }),
      iconButton(
        "fa-solid fa-mask",
        t(isReal && active.mask ? "Layers.RemoveMask" : "Layers.AddMask"),
        () => {
          if (!isReal) return;
          if (active.mask) s.removeLayerMask(active.id);
          else s.addLayerMask(active.id, "reveal");
        },
        { disabled: !canEdit || !isReal, pressed: isReal && !!active.mask, extra: "cs-layers-act" },
      ),
      iconButton(
        "fa-solid fa-turn-down",
        t("Layers.ToggleClip"),
        () => {
          if (isReal && !isBase) s.updateLayer(active.id, { clip: !active.clip });
        },
        { disabled: !canEdit || !isReal || isBase, pressed: isReal && !!active.clip, extra: "cs-layers-act" },
      ),
      iconButton(
        "fa-solid fa-copy",
        t("Layers.Duplicate"),
        () => {
          if (isLayer) s.duplicateLayer(active.id);
        },
        { disabled: !canEdit || !isLayer, extra: "cs-layers-act" },
      ),
      iconButton(
        "fa-solid fa-compress",
        mergeTip,
        () => {
          if (isLayer && mergeCheck.ok) s.mergeLayerDown(active.id);
        },
        { disabled: !canEdit || !mergeCheck.ok, extra: "cs-layers-act" },
      ),
      iconButton(
        "fa-solid fa-object-group",
        t("Layers.SelectContents"),
        () => {
          if (isLayer) {
            s.setPrefs({ tool: "select" });
            s.selectLayerContents(active.id);
          }
        },
        { disabled: !isLayer, extra: "cs-layers-act" },
      ),
      iconButton(
        "fa-solid fa-trash",
        t("Layers.Delete"),
        () => {
          if (isReal && !isBase) void this.#confirmDelete(active);
        },
        { disabled: !canEdit || !isReal || isBase, extra: "cs-layers-act cs-danger" },
      ),
    );
    return bar;
  }

  async #confirmDelete(node: LayerNode): Promise<void> {
    const s = this.#session;
    const delIds = new Set([node.id, ...s.layers.descendants(node.id).map((d) => d.id)]);
    let count = 0;
    for (const e of s.store.values()) {
      if (e.item.mode === "map" && e.item.lid && delIds.has(e.item.lid)) count++;
    }
    if (count > 0) {
      const ok = await confirm(
        t("Layers.Delete"),
        `<p>${escapeHTML(tf("Layers.DeleteConfirm", { name: node.name, count }))}</p>`,
        t("Layers.Delete"),
      );
      if (!ok) return;
    }
    s.deleteLayers([node.id], "delete");
  }

  /* -------------------------------------------- */
  /*  Inline rename                               */
  /* -------------------------------------------- */

  #startRename(node: LayerNode, nameEl: HTMLElement): void {
    this.#renamingId = node.id;
    const input = h("input", {
      type: "text",
      class: "cs-layer-rename",
      value: node.name,
      maxlength: 64,
    }) as HTMLInputElement;
    nameEl.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const commit = (save: boolean) => {
      if (done) return;
      done = true;
      this.#renamingId = null;
      const next = input.value.trim();
      if (save && next && next !== node.name) this.#session.updateLayer(node.id, { name: next });
      else this.render();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        commit(false);
      }
    });
    input.addEventListener("blur", () => commit(true));
  }

  /* -------------------------------------------- */
  /*  Pointer drag-and-drop reordering            */
  /* -------------------------------------------- */

  #rowDragStart(e: PointerEvent, node: LayerNode): void {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button,input,canvas")) return;
    const state: DragState = {
      pointerId: e.pointerId,
      sourceId: node.id,
      startX: e.clientX,
      startY: e.clientY,
      active: false,
      ghost: null,
      targetRow: null,
      targetId: null,
      targetPlane: null,
      dropKind: "above",
    };
    this.#rowDrag = state;

    const clearHighlight = () => {
      if (state.targetRow) {
        state.targetRow.classList.remove("drop-above", "drop-below", "drop-inside", "drop-clip");
        state.targetRow = null;
      }
    };

    const move = (ev: PointerEvent) => {
      if (!this.#rowDrag || ev.pointerId !== state.pointerId) return;
      if (!state.active) {
        if (Math.hypot(ev.clientX - state.startX, ev.clientY - state.startY) < 6) return;
        state.active = true;
        state.ghost = h("div", { class: "cs-layer-ghost" }, node.name);
        document.body.append(state.ghost);
      }
      if (state.ghost) {
        state.ghost.style.left = `${ev.clientX + 12}px`;
        state.ghost.style.top = `${ev.clientY + 12}px`;
      }
      clearHighlight();
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>(".cs-layer-row");
      if (!hit || hit.dataset.id === state.sourceId || hit.dataset.id === MEDIA_LAYER_ID) {
        state.targetId = null;
        return;
      }
      const rect = hit.getBoundingClientRect();
      const frac = (ev.clientY - rect.top) / Math.max(1, rect.height);
      const isGroup = hit.dataset.kind === "group";
      let kind: DropKind;
      if (ev.altKey && !isGroup && !isBaseLayerId(state.sourceId)) kind = "clip";
      else if (isGroup && frac > 0.25 && frac < 0.75) kind = "inside";
      else kind = frac < 0.5 ? "above" : "below";

      state.targetRow = hit;
      state.targetId = hit.dataset.id ?? null;
      state.targetPlane = (hit.dataset.plane as MapLayer | undefined) ?? null;
      state.dropKind = kind;
      hit.classList.add(`drop-${kind}`);
    };

    const finish = (ev: PointerEvent) => {
      if (!this.#rowDrag || ev.pointerId !== state.pointerId) return;
      this.#rowDrag = null;
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", finish, true);
      clearHighlight();
      state.ghost?.remove();
      if (!state.active || !state.targetId || !state.targetPlane) return;
      this.#applyDrop(state.sourceId, state.targetId, state.targetPlane, state.dropKind);
    };

    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", finish, true);
  }

  #applyDrop(sourceId: string, targetId: string, targetPlane: MapLayer, kind: DropKind): void {
    const s = this.#session;
    const target = s.layers.get(targetId);
    if (!target) return;
    if (kind === "inside" && target.kind === "group") {
      const kids = s.layers.childrenOf(target.id, target.plane).filter((k) => k.id !== sourceId);
      s.reorderLayer(sourceId, {
        parent: target.id,
        plane: target.plane,
        belowId: kids.at(-1)?.id ?? null,
        aboveId: null,
        clip: false,
      });
      return;
    }
    // UI shows top-most first, so "above" in UI = higher z-order (after target in bottom-to-top sibling array).
    const sibs = s.layers.childrenOf(target.parent, target.plane).filter((k) => k.id !== sourceId);
    const idx = sibs.findIndex((k) => k.id === target.id);
    if (idx < 0) return;
    if (kind === "above" || kind === "clip") {
      s.reorderLayer(sourceId, {
        parent: target.parent,
        plane: targetPlane,
        belowId: target.id,
        aboveId: sibs[idx + 1]?.id ?? null,
        ...(kind === "clip" ? { clip: true } : {}),
      });
    } else {
      s.reorderLayer(sourceId, {
        parent: target.parent,
        plane: targetPlane,
        belowId: sibs[idx - 1]?.id ?? null,
        aboveId: target.id,
        clip: false,
      });
    }
  }

  /* -------------------------------------------- */
  /*  Batched low-res thumbnails (48×32)          */
  /* -------------------------------------------- */

  #clearThumbTimer(): void {
    if (this.#thumbTimer !== null) {
      clearTimeout(this.#thumbTimer);
      this.#thumbTimer = null;
    }
  }

  #scheduleThumbs(): void {
    if (!this.#shown || this.#thumbTimer !== null) return;
    this.#thumbTimer = setTimeout(() => {
      this.#thumbTimer = null;
      if (this.#shown) this.#renderThumbs();
    }, THUMB_DELAY_MS);
  }

  #thumbChanged(canvas: HTMLCanvasElement, entries: readonly Entry[], key: string): boolean {
    const previous = this.#thumbContents.get(canvas);
    if (
      previous?.key === key &&
      previous.entries.length === entries.length &&
      entries.every((entry, i) => entry === previous.entries[i])
    )
      return false;
    this.#thumbContents.set(canvas, { entries, key });
    return true;
  }

  #renderThumbs(): void {
    const s = this.#session;
    const map = s.map();
    const refW = map?.frame.refW ?? 3000;
    const refH = map?.frame.refH ?? 2000;
    const scale = Math.min(THUMB_W / Math.max(1, refW), THUMB_H / Math.max(1, refH));
    const ox = (THUMB_W - refW * scale) / 2;
    const oy = (THUMB_H - refH * scale) / 2;
    const view = { scale, ox, oy };

    // Group items by layer id once.
    const byLayer = new Map<string, Entry[]>();
    const masksByLayer = new Map<string, Entry[]>();
    for (const e of s.store.ordered()) {
      if (e.item.mode !== "map" || e.item.kind === "laser") continue;
      if (e.item.role === "mask" && e.item.lid) {
        let list = masksByLayer.get(e.item.lid);
        if (!list) masksByLayer.set(e.item.lid, (list = []));
        list.push(e);
      } else {
        const lid = s.layers.resolveItemLayer(e.item).id;
        let list = byLayer.get(lid);
        if (!list) byLayer.set(lid, (list = []));
        list.push(e);
      }
    }

    for (const [lid, canvas] of this.#thumbCanvases) {
      const ctx = canvas.getContext("2d");
      const list = byLayer.get(lid) ?? [];
      if (!ctx || !this.#thumbChanged(canvas, list, `${refW}:${refH}`)) continue;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, THUMB_W, THUMB_H);
      for (const e of list) {
        ctx.save();
        ctx.globalAlpha = e.item.opacity;
        paintItemLayer(ctx, e.item, view);
        ctx.restore();
      }
    }

    for (const [lid, canvas] of this.#maskCanvases) {
      const ctx = canvas.getContext("2d");
      const node = s.layers.get(lid);
      if (!ctx || !node?.mask) continue;
      const list = masksByLayer.get(lid) ?? [];
      if (!this.#thumbChanged(canvas, list, `${refW}:${refH}:${node.mask.fill}`)) continue;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = node.mask.fill === "reveal" ? "#ffffff" : "#111111";
      ctx.fillRect(0, 0, THUMB_W, THUMB_H);
      for (const e of list) {
        ctx.save();
        ctx.globalAlpha = e.item.opacity;
        paintItemLayer(ctx, { ...e.item, color: e.item.style.mop === "hide" ? "#111111" : "#ffffff" }, view);
        ctx.restore();
      }
    }
  }

  destroy(): void {
    this.#clearThumbTimer();
    this.#offSession();
    this.#offStore();
    this.element.remove();
  }
}
