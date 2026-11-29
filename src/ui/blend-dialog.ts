import { tf, t } from "../i18n.ts";
import { BENCHMARK_BLEND, EXAMPLE_MODES, drawBlendPreview } from "../render/blend-example.ts";
import type { ExampleBlend } from "../render/blend-example.ts";
import { blendBenchmarkSize } from "../render/blend-benchmark.ts";
import type { BlendGuideActions, BlendGuideView } from "./blend-guide.ts";
import { h, icon, themeClass } from "./dom.ts";

const modeLabel: Record<ExampleBlend, () => string> = {
  overlay: () => t("LayerBlend.Overlay"),
  "soft-light": () => t("LayerBlend.SoftLight"),
  color: () => t("LayerBlend.Color"),
};

export function showBlendDialog(
  current: boolean,
  renderer: () => PIXI.Renderer | undefined,
  actions: BlendGuideActions,
): BlendGuideView {
  const fmt = new Intl.NumberFormat(game.i18n.lang, { minimumFractionDigits: 2, maximumFractionDigits: 3 });
  const percent = new Intl.NumberFormat(game.i18n.lang, { maximumFractionDigits: 1 });
  const title = h("h2", { id: "cs-blend-title" }, t("Settings.AdvancedBlend.Name"));
  const status = h("p", { role: "status", "aria-live": "polite", "aria-atomic": "true" });
  const workload = h("p", { class: "cs-blend-note" });
  const problem = h("p", { role: "alert", hidden: true }, t("BlendTest.SaveFailed"));
  const closeLabel = t("BlendTest.Close");
  const close = h(
    "button",
    { type: "button", class: "cs-blend-close", "aria-label": closeLabel, title: closeLabel, autofocus: true },
    icon("fa-solid fa-xmark"),
  );
  const test = h("button", { type: "button" }, icon("fa-solid fa-rotate-right"), t("BlendTest.Retest"));
  const enable = h("button", { type: "button" }, t("BlendTest.Enable"));
  const disable = h("button", { type: "button" }, current ? t("BlendTest.Disable") : t("BlendTest.KeepOff"));
  let running = false;
  let saving = false;
  const buttons = () => {
    test.disabled = running || saving;
    enable.disabled = disable.disabled = saving;
  };
  close.addEventListener("click", actions.close);
  test.addEventListener("click", actions.rerun);
  enable.addEventListener("click", () => actions.choose(true));
  disable.addEventListener("click", () => actions.choose(false));

  const offLabel = t("BlendTest.OffPreview");
  const onLabel = t("BlendTest.OnPreview");
  const previews = h("div", { class: "cs-blend-previews" });
  previews.append(h("div"), h("span", {}, offLabel), h("span", {}, onLabel));
  const rows = EXAMPLE_MODES.map((mode) => {
    const label = modeLabel[mode]();
    const off = h("canvas", { role: "img", "aria-label": `${label}: ${offLabel}` });
    const on = h("canvas", { role: "img", "aria-label": `${label}: ${onLabel}` });
    previews.append(h("strong", {}, label), off, on);
    return { mode, off, on };
  });
  const previewKind = h("p", { class: "cs-blend-note", hidden: true }, t("BlendTest.ReferencePreview"));
  const dialog = h(
    "dialog",
    { class: `cs-blend-dialog ${themeClass()}`, "aria-labelledby": title.id },
    h("header", {}, title, close),
    h(
      "div",
      { class: "cs-blend-content" },
      h("p", {}, current ? t("BlendTest.CurrentOn") : t("BlendTest.CurrentOff")),
      previews,
      h("p", { class: "cs-blend-note" }, t("BlendTest.Example")),
      previewKind,
      h("div", { class: "cs-blend-result" }, workload, status, problem),
      h("p", { class: "cs-blend-note" }, t("BlendTest.Experimental")),
    ),
    h("footer", {}, test, disable, enable),
  );
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    actions.close();
  });
  dialog.addEventListener("close", actions.close);
  document.body.append(dialog);
  try {
    dialog.showModal();
  } catch (error) {
    dialog.remove();
    throw error;
  }

  // Populate the small previews before the first benchmark batch. Never rerender them inside a query.
  let previewTask: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    previewTask = undefined;
    const active = renderer();
    previewKind.hidden = rows.map(({ mode, off, on }) => drawBlendPreview(mode, off, on, active)).every(Boolean);
  }, 0);
  return {
    focus: () => close.focus(),
    close() {
      clearTimeout(previewTask);
      dialog.close();
      dialog.remove();
    },
    update(result) {
      running = result.status === "running" || result.status === "unstable";
      if (result.status === "running") {
        const size = blendBenchmarkSize(renderer());
        const mode = modeLabel[BENCHMARK_BLEND]();
        workload.textContent = size
          ? tf("BlendTest.Workload", { mode, width: size.width, height: size.height })
          : tf("BlendTest.WorkloadNoSize", { mode });
      }
      switch (result.status) {
        case "running":
          status.textContent = t("BlendTest.Running");
          break;
        case "complete":
          status.textContent = tf("BlendTest.Complete", {
            off: fmt.format(result.off),
            on: fmt.format(result.on),
            extra: fmt.format(result.extra),
            percent: percent.format(result.percent),
          });
          break;
        case "unstable":
          status.textContent = t("BlendTest.Unstable");
          break;
        case "belowPrecision":
          status.textContent = t("BlendTest.BelowPrecision");
          break;
        case "failed":
          status.textContent = t("BlendTest.Failed");
          break;
        case "cancelled":
          status.textContent = t("BlendTest.Cancelled");
          break;
        case "unavailable":
          status.textContent = {
            renderer: t("BlendTest.NoRenderer"),
            timer: t("BlendTest.NoTimer"),
            size: t("BlendTest.SizeLimit"),
            timeout: t("BlendTest.Timeout"),
          }[result.reason];
      }
      buttons();
    },
    saving(value) {
      saving = value;
      if (value) problem.hidden = true;
      buttons();
    },
    saveFailed: () => {
      problem.hidden = false;
    },
  };
}
