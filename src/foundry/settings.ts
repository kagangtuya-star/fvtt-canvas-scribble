import { guidesEmpty, normalizeGuides, normalizeSceneGuides } from "../assist/guides-model.ts";
import type { SceneGuides } from "../assist/guides-model.ts";
import { MODULE_ID } from "../constants.ts";
import { DEFAULT_THRESHOLDS, ROLES } from "../core/permissions.ts";
import type { PermissionThresholds } from "../core/permissions.ts";
import { k } from "../i18n.ts";
import { PAPER_IDS } from "../media/brushes.ts";
import type { PaperId } from "../media/brushes.ts";
import { normalizePrefs } from "../state/prefs.ts";
import type { Prefs } from "../state/prefs.ts";
import { registerClientMenu } from "./compat.ts";

/**
 * Module settings.
 *
 * World (GM): role thresholds, the per-scene storage budget, fog policy.
 * Client: pen pressure, map size behaviour, palette visibility, confirmation,
 * debug overlay, plus the hidden tool preferences and per-scene drawing guides.
 */

export const SETTING = {
  permScreen: "permScreen",
  permMap: "permMap",
  permPermanent: "permPermanent",
  permManage: "permManage",
  permMedia: "permMedia",
  permLayers: "permLayers",
  mediaBudget: "mediaBudgetMB",
  mediaDrying: "mediaDrying",
  mediaPaper: "mediaPaper",
  mediaBackend: "mediaBackend",
  budget: "storageBudgetKB",
  playerFog: "playerFog",
  pressure: "pressure",
  followZoom: "followZoom",
  palette: "palette",
  confirmOwnClear: "confirmOwnClear",
  showNames: "showNames",
  advancedBlend: "advancedBlend",
  advancedBlendGuideSeen: "advancedBlendGuideSeen",
  debug: "debug",
  prefs: "prefs",
  guides: "guides",
  layerUI: "layerUI",
} as const;

export type PressureSetting = "auto" | "simulate" | "never";
export type PaletteSetting = "auto" | "always" | "never";

const roleChoices = (): Record<number, string> => ({
  [ROLES.PLAYER]: "USER.RolePlayer",
  [ROLES.TRUSTED]: "USER.RoleTrusted",
  [ROLES.ASSISTANT]: "USER.RoleAssistant",
  [ROLES.GAMEMASTER]: "USER.RoleGamemaster",
});

type Listener = () => void;
const listeners = new Set<Listener>();

/** Notify on any setting change of this module (UI refresh). */
export function onSettingsChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const changed = () => {
  for (const fn of listeners) fn();
};

export function registerSettings(openBlendGuide: () => void): void {
  const reg = (key: string, config: FoundrySettingConfig) => game.settings.register(MODULE_ID, key, config);
  const role = (key: string, label: string, def: number) =>
    reg(key, {
      name: k(`Settings.${label}.Name`),
      hint: k(`Settings.${label}.Hint`),
      scope: "world",
      config: true,
      type: Number,
      choices: roleChoices(),
      default: def,
      onChange: changed,
    });
  role(SETTING.permScreen, "PermScreen", DEFAULT_THRESHOLDS.screen);
  role(SETTING.permMap, "PermMap", DEFAULT_THRESHOLDS.map);
  role(SETTING.permPermanent, "PermPermanent", DEFAULT_THRESHOLDS.permanent);
  role(SETTING.permManage, "PermManage", DEFAULT_THRESHOLDS.manage);
  role(SETTING.permMedia, "PermMedia", DEFAULT_THRESHOLDS.media);
  role(SETTING.permLayers, "PermLayers", DEFAULT_THRESHOLDS.layers);
  reg(SETTING.budget, {
    name: k("Settings.Budget.Name"),
    hint: k("Settings.Budget.Hint"),
    scope: "world",
    config: true,
    type: Number,
    range: { min: 128, max: 8192, step: 128 },
    default: 1024,
    onChange: changed,
  });
  reg(SETTING.mediaBudget, {
    name: k("Settings.MediaBudget.Name"),
    hint: k("Settings.MediaBudget.Hint"),
    scope: "world",
    config: true,
    type: Number,
    range: { min: 2, max: 256, step: 2 },
    default: 32,
    onChange: changed,
  });
  reg(SETTING.mediaDrying, {
    name: k("Settings.MediaDrying.Name"),
    hint: k("Settings.MediaDrying.Hint"),
    scope: "world",
    config: true,
    type: Number,
    range: { min: 0.25, max: 8, step: 0.25 },
    default: 1,
    onChange: changed,
  });
  reg(SETTING.mediaPaper, {
    name: k("Settings.MediaPaper.Name"),
    hint: k("Settings.MediaPaper.Hint"),
    scope: "world",
    config: true,
    type: String,
    choices: Object.fromEntries(
      PAPER_IDS.map((id) => [id, k(`Media.Paper.${id.charAt(0).toUpperCase()}${id.slice(1)}`)]),
    ),
    default: "cold",
    onChange: changed,
  });
  reg(SETTING.playerFog, {
    name: k("Settings.PlayerFog.Name"),
    hint: k("Settings.PlayerFog.Hint"),
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
    onChange: changed,
  });
  reg(SETTING.pressure, {
    name: k("Settings.Pressure.Name"),
    hint: k("Settings.Pressure.Hint"),
    scope: "client",
    config: true,
    type: String,
    choices: {
      auto: k("Settings.Pressure.Auto"),
      simulate: k("Settings.Pressure.Simulate"),
      never: k("Settings.Pressure.Never"),
    },
    default: "auto",
    onChange: changed,
  });
  reg(SETTING.followZoom, {
    name: k("Settings.FollowZoom.Name"),
    hint: k("Settings.FollowZoom.Hint"),
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
    onChange: changed,
  });
  reg(SETTING.palette, {
    name: k("Settings.Palette.Name"),
    hint: k("Settings.Palette.Hint"),
    scope: "client",
    config: true,
    type: String,
    choices: {
      auto: k("Settings.Palette.Auto"),
      always: k("Settings.Palette.Always"),
      never: k("Settings.Palette.Never"),
    },
    default: "auto",
    onChange: changed,
  });
  reg(SETTING.confirmOwnClear, {
    name: k("Settings.ConfirmOwnClear.Name"),
    hint: k("Settings.ConfirmOwnClear.Hint"),
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
    onChange: changed,
  });
  reg(SETTING.showNames, {
    name: k("Settings.ShowNames.Name"),
    hint: k("Settings.ShowNames.Hint"),
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: changed,
  });
  reg(SETTING.mediaBackend, {
    name: k("Settings.MediaBackend.Name"),
    hint: k("Settings.MediaBackend.Hint"),
    scope: "client",
    config: true,
    type: String,
    choices: {
      auto: k("Settings.MediaBackend.Auto"),
      gpu: k("Settings.MediaBackend.Gpu"),
      cpu: k("Settings.MediaBackend.Cpu"),
    },
    default: "auto",
    requiresReload: true,
  });
  reg(SETTING.advancedBlend, {
    scope: "client",
    config: false,
    type: Boolean,
    default: false,
    onChange: changed,
  });
  reg(SETTING.advancedBlendGuideSeen, { scope: "client", config: false, type: Boolean, default: false });
  registerClientMenu(
    "advancedBlendTest",
    {
      name: k("Settings.AdvancedBlend.Name"),
      label: k("Settings.AdvancedBlend.Label"),
      hint: k("Settings.AdvancedBlend.Hint"),
      icon: "fa-solid fa-gauge-high",
    },
    openBlendGuide,
  );
  reg(SETTING.debug, {
    name: k("Settings.Debug.Name"),
    hint: k("Settings.Debug.Hint"),
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
    onChange: changed,
  });
  reg(SETTING.prefs, {
    scope: "client",
    config: false,
    type: Object,
    default: {},
  });
  reg(SETTING.guides, {
    scope: "client",
    config: false,
    type: Object,
    default: {},
  });
  reg(SETTING.layerUI, {
    scope: "client",
    config: false,
    type: Object,
    default: {},
  });
}

const get = (key: string): unknown => {
  try {
    return game.settings.get(MODULE_ID, key);
  } catch {
    return undefined;
  }
};

export function thresholds(): PermissionThresholds {
  const n = (key: string, def: number) => {
    const v = Number(get(key));
    return Number.isFinite(v) && v >= ROLES.PLAYER ? v : def;
  };
  return {
    screen: n(SETTING.permScreen, DEFAULT_THRESHOLDS.screen),
    map: n(SETTING.permMap, DEFAULT_THRESHOLDS.map),
    permanent: n(SETTING.permPermanent, DEFAULT_THRESHOLDS.permanent),
    manage: n(SETTING.permManage, DEFAULT_THRESHOLDS.manage),
    media: n(SETTING.permMedia, DEFAULT_THRESHOLDS.media),
    layers: n(SETTING.permLayers, DEFAULT_THRESHOLDS.layers),
  };
}

export const budgetBytes = (): number => Math.max(128, Number(get(SETTING.budget)) || 1024) * 1024;
/** Bytes of wet-media bakes kept per scene. */
export const mediaBudgetBytes = (): number => Math.max(2, Number(get(SETTING.mediaBudget)) || 32) * 1024 * 1024;
/** Drying speed factor (2 = dries twice as fast). */
export const mediaDrying = (): number => {
  const v = Number(get(SETTING.mediaDrying));
  return Number.isFinite(v) && v > 0 ? Math.min(8, Math.max(0.25, v)) : 1;
};
/** Default paper of scenes without their own. */
export const mediaPaper = (): PaperId => {
  const v = get(SETTING.mediaPaper);
  return typeof v === "string" && (PAPER_IDS as readonly string[]).includes(v) ? (v as PaperId) : "cold";
};
export const mediaBackend = (): "auto" | "cpu" | "gpu" => {
  const v = get(SETTING.mediaBackend);
  return v === "cpu" || v === "gpu" ? v : "auto";
};
export const playerFog = (): boolean => get(SETTING.playerFog) === true;
export const pressureSetting = (): PressureSetting => (get(SETTING.pressure) as PressureSetting) ?? "auto";
export const followZoom = (): boolean => get(SETTING.followZoom) === true;
export const paletteSetting = (): PaletteSetting => (get(SETTING.palette) as PaletteSetting) ?? "auto";
export const confirmOwnClear = (): boolean => get(SETTING.confirmOwnClear) === true;
export const showNames = (): boolean => get(SETTING.showNames) !== false;
export const advancedBlend = (): boolean => get(SETTING.advancedBlend) === true;
export const blendGuideSeen = (): boolean => get(SETTING.advancedBlendGuideSeen) === true;
export const markBlendGuideSeen = (): Promise<unknown> =>
  game.settings.set(MODULE_ID, SETTING.advancedBlendGuideSeen, true);
export const setAdvancedBlend = (enabled: boolean): Promise<unknown> =>
  game.settings.set(MODULE_ID, SETTING.advancedBlend, enabled);
export const debugEnabled = (): boolean => get(SETTING.debug) === true;

export function loadPrefs(): Prefs {
  return normalizePrefs(get(SETTING.prefs));
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

/** Persist preferences (debounced: sliders and wheel resizing fire often). */
export function savePrefs(prefs: Prefs): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (typeof game === "undefined") return;
    void game.settings.set(MODULE_ID, SETTING.prefs, prefs).catch(() => undefined);
  }, 400);
}

/** Drawing guides (symmetry centre, rulers) of one scene. */
export function loadGuides(sceneId: string): SceneGuides {
  const all = get(SETTING.guides);
  return normalizeSceneGuides(all && typeof all === "object" ? (all as Record<string, unknown>)[sceneId] : undefined);
}

let guidesTimer: ReturnType<typeof setTimeout> | null = null;
const pendingGuides = new Map<string, SceneGuides>();

/** Persist one scene's guides (debounced: handles are dragged). */
export function saveGuides(sceneId: string, guides: SceneGuides): void {
  pendingGuides.set(sceneId, guides);
  if (guidesTimer) clearTimeout(guidesTimer);
  guidesTimer = setTimeout(() => {
    guidesTimer = null;
    const all = normalizeGuides(get(SETTING.guides));
    for (const [id, g] of pendingGuides) {
      delete all[id];
      if (!guidesEmpty(g)) all[id] = g;
    }
    pendingGuides.clear();
    void game.settings.set(MODULE_ID, SETTING.guides, all).catch(() => undefined);
  }, 400);
}

/** Per-scene local layer UI state (active layer id and locally hidden layer ids). */
export interface SceneLayerUI {
  active?: string;
  hidden: string[];
}

const SCENE_LAYER_ID_RE = /^[A-Za-z0-9_-]{8,32}$/;

function normalizeSceneLayerUI(raw: unknown): SceneLayerUI {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { hidden: [] };
  const r = raw as Record<string, unknown>;
  const active = typeof r.active === "string" && SCENE_LAYER_ID_RE.test(r.active) ? r.active : undefined;
  const hidden = Array.isArray(r.hidden)
    ? [...new Set(r.hidden.filter((v): v is string => typeof v === "string" && SCENE_LAYER_ID_RE.test(v)))].slice(
        0,
        256,
      )
    : [];
  return active ? { active, hidden } : { hidden };
}

export function loadLayerUI(sceneId: string): SceneLayerUI {
  const all = get(SETTING.layerUI);
  return normalizeSceneLayerUI(all && typeof all === "object" ? (all as Record<string, unknown>)[sceneId] : undefined);
}

let layerUITimer: ReturnType<typeof setTimeout> | null = null;
const pendingLayerUI = new Map<string, SceneLayerUI>();

export function saveLayerUI(sceneId: string, state: SceneLayerUI): void {
  pendingLayerUI.set(sceneId, state);
  if (layerUITimer) clearTimeout(layerUITimer);
  layerUITimer = setTimeout(() => {
    layerUITimer = null;
    if (typeof game === "undefined") {
      pendingLayerUI.clear();
      return;
    }
    const prev = get(SETTING.layerUI);
    const all: Record<string, SceneLayerUI> = {};
    if (prev && typeof prev === "object" && !Array.isArray(prev)) {
      for (const [k, v] of Object.entries(prev as Record<string, unknown>).slice(-40)) {
        const norm = normalizeSceneLayerUI(v);
        if (norm.active || norm.hidden.length) all[k] = norm;
      }
    }
    for (const [id, st] of pendingLayerUI) {
      delete all[id];
      if (st.active || st.hidden.length) all[id] = st;
    }
    pendingLayerUI.clear();
    void game.settings.set(MODULE_ID, SETTING.layerUI, all).catch(() => undefined);
  }, 300);
}
