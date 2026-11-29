import { LIMITS } from "../constants.ts";
import { layoutText, textQuad, textToWorld, TEXT_FONT, TEXT_LINE_HEIGHT } from "../core/text-layout.ts";
import { t } from "../i18n.ts";
import type { Session, TextRequest } from "../session.ts";
import { h, iconButton } from "./dom.ts";

/** Native caret, selection and IME while editing; canonical items change only on commit. */
export class TextEditor {
  readonly #session: Session;
  #open: {
    el: HTMLTextAreaElement;
    root: HTMLElement;
    viewport: HTMLElement;
    surface: HTMLElement;
    actions: HTMLElement;
    req: TextRequest;
    tool: string;
  } | null = null;
  #committing = false;

  constructor(session: Session) {
    this.#session = session;
    // Registered before PointerInput, so an outside click commits before selecting/drawing.
    window.addEventListener(
      "pointerdown",
      (e) => {
        const o = this.#open;
        if (
          !o ||
          e.button !== 0 ||
          o.root.contains(e.target as Node) ||
          (e.target as Element)?.closest?.("[data-cs-text-edit-control]")
        )
          return;
        if (!this.commit()) {
          e.preventDefault();
          e.stopImmediatePropagation();
          o.el.focus();
        }
      },
      true,
    );
    session.onChange(() => this.refresh());
  }

  open(req: TextRequest): void {
    if (!this.commit()) return;
    const el = h("textarea", {
      class: "cs-text-input",
      rows: 1,
      maxlength: LIMITS.maxTextLength,
      placeholder: t("Text.Placeholder"),
      "aria-label": t("Tools.Text"),
      "aria-description": t("Text.Hint"),
      spellcheck: "false",
    });
    el.value = req.original?.text ?? "";
    const surface = h("div", { class: "cs-text-surface" }, el);
    const viewport = h("div", { class: "cs-text-viewport" }, surface);
    const actions = h(
      "div",
      { class: "cs-text-actions" },
      iconButton("fa-solid fa-check", t("Text.Done"), () => this.commit()),
      iconButton("fa-solid fa-xmark", t("Text.Cancel"), () => this.cancel()),
      iconButton("fa-solid fa-arrows-left-right", t("Text.AutoWidth"), () => {
        this.#session.updateTextDraft({ textWidth: undefined });
        el.focus();
      }),
    );
    const root = h("div", { class: "cs-text-editor", style: `--cs-color:${req.color}` }, viewport, actions);
    el.addEventListener("input", () => this.#session.updateTextDraft({ text: el.value }));
    el.addEventListener("compositionstart", () => {
      if (this.#session.textDraft) this.#session.textDraft.composing = true;
    });
    el.addEventListener("compositionend", () => {
      if (this.#session.textDraft) this.#session.textDraft.composing = false;
      this.#session.updateTextDraft({ text: el.value });
    });
    el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229 || this.#session.textDraft?.composing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (!this.#session.cancelGesture()) this.cancel();
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.commit();
      }
    });
    document.body.append(root);
    this.#open = { el, root, viewport, surface, actions, req, tool: this.#session.effective().tool };
    this.#session.beginTextDraft(req);
    this.refresh();
    requestAnimationFrame(() => {
      if (this.#open?.el === el) el.focus();
    });
  }

  #space(req: TextRequest) {
    return this.#session.space(req.target.mode) ?? req.target.space;
  }

  /** Re-anchor from space coordinates after canvas pan, zoom, resize or font loading. */
  refresh(): void {
    const o = this.#open;
    if (!o) return;
    const { req, el, root, viewport, surface, actions } = o;
    const draft = this.#session.textDraft;
    if (this.#session.scene?.id !== req.scene || !draft) {
      this.cancel();
      return;
    }
    if (!this.#committing && this.#session.effective().tool !== o.tool) {
      this.commit();
      return;
    }
    const item = draft.item;
    const space = this.#space(req);
    const client = (p: { x: number; y: number }) => space.toClient(p.x, p.y, item.anchor);
    const pos = client(textToWorld(item, 0, 0));
    const px = client(textToWorld(item, 1, 0));
    const py = client(textToWorld(item, 0, 1));
    const a = px.x - pos.x;
    const b = px.y - pos.y;
    const c = py.x - pos.x;
    const d = py.y - pos.y;
    const layout = layoutText(item);
    const width = layout.width;
    root.style.left = `${pos.x}px`;
    root.style.top = `${pos.y}px`;
    // Lay out at the exact same font size/width as Canvas, then transform the result.
    // Measuring a scaled font can change fallback emoji metrics and wrapping thresholds.
    el.style.font = `600 ${item.size}px/${TEXT_LINE_HEIGHT} ${TEXT_FONT}`;
    viewport.style.transform = `matrix(${a},${b},${c},${d},0,0)`;
    el.style.color = item.color;
    el.style.opacity = String(item.opacity);
    el.wrap = item.textWidth === undefined ? "off" : "soft";
    el.style.whiteSpace = item.textWidth === undefined ? "pre" : "break-spaces";
    el.style.width = `${width}px`;
    el.style.height = `${layout.height}px`;
    const height = Math.max(layout.height, el.scrollHeight);
    el.style.height = `${height}px`;
    surface.style.width = `${width}px`;
    surface.style.height = `${height}px`;
    // Only the viewport is constrained, never the canonical width or line breaks.
    viewport.style.width = `${Math.min(width, Math.max(40, window.innerWidth - 32) / Math.hypot(a, b))}px`;
    viewport.style.maxHeight = `${Math.max(item.size * TEXT_LINE_HEIGHT, (window.innerHeight - 32) / Math.hypot(c, d))}px`;
    const quad = textQuad(item).map(client);
    const xs = quad.map((p) => p.x);
    const ys = quad.map((p) => p.y);
    const barW = actions.offsetWidth || 92;
    const barH = actions.offsetHeight || 32;
    actions.style.left = `${Math.max(8, Math.min(window.innerWidth - barW - 8, Math.min(...xs)))}px`;
    const top = Math.max(...ys) + 14;
    actions.style.top = `${Math.max(
      8,
      Math.min(window.innerHeight - barH - 8, top + barH < window.innerHeight - 72 ? top : Math.min(...ys) - barH - 40),
    )}px`;
    actions.hidden = this.#session.transforming;
  }

  get isOpen(): boolean {
    return !!this.#open;
  }

  commit(): boolean {
    const o = this.#open;
    if (!o) return true;
    const draft = this.#session.textDraft;
    if (!draft || draft.composing || this.#session.transforming || this.#committing) return false;
    this.#committing = true;
    try {
      if (!this.#session.commitText(o.req, o.el.value, draft.item.textWidth, draft.item)) return false;
      this.cancel();
      return true;
    } finally {
      this.#committing = false;
    }
  }

  cancel(): void {
    const o = this.#open;
    if (!o) return;
    this.#open = null;
    o.root.remove();
    this.#session.endTextDraft();
  }
}
