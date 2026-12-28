import {
  APPEARANCE_BACKGROUNDS,
  APPEARANCE_DEFAULTS,
  APPEARANCE_MATERIALS,
  APPEARANCE_PALETTES
} from "./constants.js";
import { buildCornerReticles, buildPixelMosaicTail } from "../visual-primitives.js";

/**
 * Inline Appearance Drawer renderer (Surface Material, Background Effect, Neutral Palette).
 * Zero innerHTML: pure createElFactory DOM nodes + createElementNS pixel mosaic tail.
 */
export function createAppearanceRenderer({ el, doc, controller }) {
  return function renderAppearanceDrawer(st) {
    if (!st.appearanceDrawerOpen) return null;
    const appearance = {
      ...APPEARANCE_DEFAULTS,
      ...(st.draftSettings?.appearance || {})
    };

    const materialButtons = APPEARANCE_MATERIALS.map((opt) => {
      const active = appearance.surfaceMaterial === opt.value;
      return el(
        "button",
        {
          type: "button",
          className: `omt-seg-btn${active ? " is-active" : ""}`,
          "data-focus-key": `appearance:material:${opt.value}`,
          "aria-pressed": active ? "true" : "false",
          onclick: () => void controller.updateAppearance({ surfaceMaterial: opt.value })
        },
        el("span", { className: "omt-seg-title", textContent: opt.label }),
        el("span", { className: "omt-seg-desc", textContent: opt.desc })
      );
    });

    const bgButtons = APPEARANCE_BACKGROUNDS.map((opt) => {
      const active = appearance.backgroundEffect === opt.value;
      return el(
        "button",
        {
          type: "button",
          className: `omt-seg-btn${active ? " is-active" : ""}`,
          "data-focus-key": `appearance:bg:${opt.value}`,
          "aria-pressed": active ? "true" : "false",
          onclick: () => void controller.updateAppearance({ backgroundEffect: opt.value })
        },
        el("span", { className: "omt-seg-title", textContent: opt.label }),
        el("span", { className: "omt-seg-desc", textContent: opt.desc })
      );
    });

    const paletteButtons = APPEARANCE_PALETTES.map((opt) => {
      const active = appearance.palette === opt.value;
      return el(
        "button",
        {
          type: "button",
          className: `omt-palette-btn${active ? " is-active" : ""}`,
          "data-focus-key": `appearance:palette:${opt.value}`,
          "aria-pressed": active ? "true" : "false",
          onclick: () => void controller.updateAppearance({ palette: opt.value })
        },
        el("span", {
          className: `palette-swatch swatch-${opt.value}`,
          "aria-hidden": "true"
        }),
        el(
          "span",
          { className: "omt-palette-copy" },
          el("span", { className: "omt-seg-title", textContent: opt.label }),
          el("span", { className: "omt-seg-desc", textContent: opt.desc })
        )
      );
    });

    return el(
      "section",
      {
        className: "omt-group omt-drawer appearance-drawer hw-reticle-host",
        "aria-label": "外观与材质设置"
      },
      buildCornerReticles(doc, { tone: "accent" }),
      el(
        "div",
        { className: "omt-tile omt-drawer-head-tile" },
        buildPixelMosaicTail(doc, "neutral", { seed: 31, cols: 16, rows: 6 }),
        el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
        el(
          "div",
          { className: "omt-tile-content" },
          el("div", { className: "omt-drawer-title", textContent: "外观与材质" }),
          el("div", {
            className: "omt-drawer-sub",
            textContent: "自动跟随宿主深浅色，设置会持久化并实时同步至右侧工作流面板"
          })
        ),
        el(
          "div",
          { className: "omt-tile-aside" },
          el("button", {
            type: "button",
            className: "btn btn-sm hw-key",
            "data-focus-key": "appearance:close",
            textContent: "收起",
            onclick: () => controller.toggleAppearanceDrawer(false)
          })
        )
      ),
      el("div", { className: "hw-px-rule", "aria-hidden": "true" }),
      el(
        "div",
        { className: "appearance-grid" },
        el(
          "div",
          { className: "field-group" },
          el("span", { className: "field-label", textContent: "表面材质" }),
          el("div", { className: "omt-seg-grid hw-seg-rail" }, materialButtons)
        ),
        el(
          "div",
          { className: "field-group" },
          el("span", { className: "field-label", textContent: "背景氛围" }),
          el("div", { className: "omt-seg-grid hw-seg-rail" }, bgButtons)
        )
      ),
      el(
        "div",
        { className: "field-group" },
        el("span", { className: "field-label", textContent: "中性色板" }),
        el("div", { className: "omt-palette-grid" }, paletteButtons)
      )
    );
  };
}
