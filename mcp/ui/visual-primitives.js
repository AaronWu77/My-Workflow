/**
 * Shared zero-innerHTML Oh My Tab-inspired visual primitives for My Workflow v3.0.0.
 * Original MIT-licensed implementation: every SVG node is constructed via
 * `doc.createElementNS("http://www.w3.org/2000/svg", tag)`.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

export const APPEARANCE_DEFAULTS = Object.freeze({
  surfaceMaterial: "matte",
  backgroundEffect: "none",
  palette: "slate"
});

const VALID_MATERIALS = new Set(["matte", "liquid-glass"]);
const VALID_BACKGROUNDS = new Set(["none", "topo-contour"]);
const VALID_PALETTES = new Set(["slate", "neutral", "sand", "mauve"]);
const VALID_PIXEL_TONES = new Set([
  "gemini",
  "openai",
  "claude",
  "deepseek",
  "openrouter",
  "storage",
  "updater",
  "neutral"
]);

// Compact 5x5 bitmap glyph set for hero dot-matrix LED banners and stage headers.
const BITMAP_FONT = Object.freeze({
  A: ["01110", "10001", "11111", "10001", "10001"],
  B: ["11110", "10001", "11110", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "01111"],
  D: ["11110", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "11110", "10000", "11111"],
  F: ["11111", "10000", "11110", "10000", "10000"],
  G: ["01111", "10000", "10111", "10001", "01110"],
  H: ["10001", "10001", "11111", "10001", "10001"],
  I: ["111", "010", "010", "010", "111"],
  J: ["00111", "00010", "00010", "10010", "01100"],
  K: ["10001", "10010", "11100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001"],
  O: ["01110", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "11110", "10000", "10000"],
  Q: ["01110", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "11110", "10010", "10001"],
  S: ["01111", "10000", "01110", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10101", "11011", "10001"],
  X: ["10001", "01010", "00100", "01010", "10001"],
  Y: ["10001", "01010", "00100", "00100", "00100"],
  Z: ["11111", "00010", "00100", "01000", "11111"],
  0: ["01110", "10011", "10101", "11001", "01110"],
  1: ["010", "110", "010", "010", "111"],
  2: ["11110", "00001", "01110", "10000", "11111"],
  3: ["11110", "00001", "01110", "00001", "11110"],
  4: ["10010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "11110", "00001", "11110"],
  6: ["01110", "10000", "11110", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "00100"],
  8: ["01110", "10001", "01110", "10001", "01110"],
  9: ["01110", "10001", "01111", "00001", "01110"],
  "/": ["00001", "00010", "00100", "01000", "10000"],
  "-": ["0000", "0000", "1111", "0000", "0000"],
  ".": ["0", "0", "0", "0", "1"],
  ":": ["0", "1", "0", "1", "0"],
  " ": ["000", "000", "000", "000", "000"]
});

function svgNode(doc, tag, attrs, ...children) {
  const node = doc.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child) node.append(child);
  }
  return node;
}

/**
 * Normalize an incoming appearance object strictly to valid v3.0.0 enums.
 */
function normalizeAppearanceValues(appearance) {
  const src = appearance && typeof appearance === "object" ? appearance : {};
  return {
    surfaceMaterial: VALID_MATERIALS.has(src.surfaceMaterial)
      ? src.surfaceMaterial
      : APPEARANCE_DEFAULTS.surfaceMaterial,
    backgroundEffect: VALID_BACKGROUNDS.has(src.backgroundEffect)
      ? src.backgroundEffect
      : APPEARANCE_DEFAULTS.backgroundEffect,
    palette: VALID_PALETTES.has(src.palette)
      ? src.palette
      : APPEARANCE_DEFAULTS.palette
  };
}

/**
 * Sync persisted appearance attributes onto `document.documentElement`.
 */
export function applyAppearanceAttributes(doc, appearance) {
  const next = normalizeAppearanceValues(appearance);
  const root = doc?.documentElement;
  if (root && typeof root.setAttribute === "function") {
    root.setAttribute("data-surface", next.surfaceMaterial);
    root.setAttribute("data-bg-effect", next.backgroundEffect);
    root.setAttribute("data-palette", next.palette);
  }
  return next;
}

/**
 * Resolve CSS pixel-mosaic tone key (`--omt-pixel-color`) for a vendor/category key.
 */
export function resolvePixelToneForVendor(vendorKey) {
  const probe = String(vendorKey ?? "").trim().toLowerCase();
  if (!probe) return "neutral";
  if (VALID_PIXEL_TONES.has(probe)) return probe;
  if (probe.includes("gemini") || probe.includes("antigravity") || probe.includes("orchestrator")) {
    return "gemini";
  }
  if (probe.includes("claude") || probe.includes("anthropic")) return "claude";
  if (probe.includes("deepseek")) return "deepseek";
  if (probe.includes("openrouter")) return "openrouter";
  if (probe.includes("openai") || probe.includes("chatgpt") || probe.includes("gpt") || probe.includes("codex")) {
    return "openai";
  }
  if (probe.includes("storage") || probe.includes("archive") || probe.includes("trash")) {
    return "storage";
  }
  if (probe.includes("updater") || probe.includes("update") || probe.includes("git")) {
    return "updater";
  }
  return "neutral";
}

/**
 * Build an electronic dot-matrix LED SVG banner strictly via createElementNS.
 */
export function buildDotMatrixBanner(
  doc,
  text,
  { cols = 48, rows = 9, ariaLabel = text, className = "omt-dotmatrix" } = {}
) {
  const raw = String(text ?? "").toUpperCase();
  const safeRows = Math.max(7, Math.floor(Number(rows) || 9));
  const topOffset = Math.max(1, Math.floor((safeRows - 5) / 2));
  const lit = new Set();
  let cursor = 2;
  for (const ch of raw) {
    const glyph = BITMAP_FONT[ch] || BITMAP_FONT[" "];
    for (let r = 0; r < glyph.length; r += 1) {
      const rowBits = glyph[r];
      for (let c = 0; c < rowBits.length; c += 1) {
        if (rowBits[c] === "1") {
          lit.add(`${cursor + c},${r + topOffset}`);
        }
      }
    }
    cursor += glyph[0].length + 1;
  }

  const totalCols = Math.max(Math.max(1, Math.floor(Number(cols) || 48)), cursor + 1);
  const offsetX = Math.floor((totalCols - (cursor - 1)) / 2);
  const cell = 6;
  const gap = 2;
  const step = cell + gap;
  const svgW = totalCols * step - gap;
  const svgH = safeRows * step - gap;

  const rects = [];
  for (let r = 0; r < safeRows; r += 1) {
    for (let c = 0; c < totalCols; c += 1) {
      const isLit = lit.has(`${c - offsetX},${r}`);
      rects.push(
        svgNode(doc, "rect", {
          x: c * step,
          y: r * step,
          width: cell,
          height: cell,
          rx: "1.8",
          fill: isLit ? "var(--omt-led-on)" : "var(--omt-led-off)",
          class: isLit ? "omt-led-dot is-lit" : "omt-led-dot"
        })
      );
    }
  }

  const label = ariaLabel === undefined || ariaLabel === null ? "" : String(ariaLabel);
  return svgNode(
    doc,
    "svg",
    {
      viewBox: `0 0 ${svgW} ${svgH}`,
      class: className,
      role: label ? "img" : undefined,
      "aria-label": label || undefined,
      "aria-hidden": label ? undefined : "true",
      focusable: "false"
    },
    ...rects
  );
}

/**
 * Build a deterministic right-edge CSS-driven pixel-mosaic dissolve SVG tail.
 */
export function buildPixelMosaicTail(
  doc,
  toneKey = "neutral",
  { seed = 11, cols = 16, rows = 8, className = "" } = {}
) {
  const safeTone = resolvePixelToneForVendor(toneKey);
  const safeCols = Math.max(2, Math.floor(Number(cols) || 16));
  const safeRows = Math.max(2, Math.floor(Number(rows) || 8));
  const cell = 5;
  const gap = 1.5;
  const step = cell + gap;
  const w = safeCols * step - gap;
  const h = safeRows * step - gap;

  let state = (((Math.abs(Math.floor(Number(seed) || 11)) % 200000) || 1) * 9973) % 2147483647;
  const rand = () => {
    state = (state * 16807) % 2147483647;
    return (state - 1) / 2147483646;
  };

  const rects = [];
  for (let c = 0; c < safeCols; c += 1) {
    const progress = c / (safeCols - 1);
    const prob = Math.pow(progress, 1.85);
    for (let r = 0; r < safeRows; r += 1) {
      if (rand() < prob) {
        const alpha = (0.2 + progress * 0.72) * (0.65 + rand() * 0.35);
        rects.push(
          svgNode(doc, "rect", {
            x: (c * step).toFixed(1),
            y: (r * step).toFixed(1),
            width: cell,
            height: cell,
            rx: "1.1",
            fill: "var(--omt-pixel-color)",
            "fill-opacity": alpha.toFixed(2)
          })
        );
      }
    }
  }

  const cls = ["omt-pixel-tail", `omt-pixel-${safeTone}`, className].filter(Boolean).join(" ");
  return svgNode(
    doc,
    "svg",
    {
      viewBox: `0 0 ${w} ${h}`,
      preserveAspectRatio: "xMaxYMin meet",
      class: cls,
      "aria-hidden": "true",
      focusable: "false"
    },
    ...rects
  );
}

/**
 * Build an optional calm topographic contour SVG backdrop strictly via createElementNS.
 */
export function buildTopoBackdrop(doc, { className = "omt-topo-bg" } = {}) {
  return svgNode(
    doc,
    "svg",
    {
      viewBox: "0 0 800 520",
      preserveAspectRatio: "xMidYMid slice",
      class: className,
      "aria-hidden": "true",
      focusable: "false"
    },
    svgNode(
      doc,
      "g",
      {
        fill: "none",
        stroke: "var(--omt-topo)",
        "stroke-width": "1.2"
      },
      svgNode(doc, "path", { d: "M-40 120 C120 40, 260 220, 440 130 S710 60, 860 150" }),
      svgNode(doc, "path", { d: "M-40 165 C140 85, 280 265, 460 175 S720 110, 860 195" }),
      svgNode(doc, "path", { d: "M-40 215 C160 135, 300 315, 480 225 S730 160, 860 245" }),
      svgNode(doc, "path", { d: "M-40 310 C150 240, 320 400, 520 315 S740 260, 860 340" }),
      svgNode(doc, "path", { d: "M-40 365 C170 295, 340 455, 540 370 S750 315, 860 395" }),
      svgNode(doc, "ellipse", { cx: "640", cy: "110", rx: "130", ry: "62" }),
      svgNode(doc, "ellipse", { cx: "640", cy: "110", rx: "86", ry: "38" }),
      svgNode(doc, "ellipse", { cx: "160", cy: "410", rx: "145", ry: "68" }),
      svgNode(doc, "ellipse", { cx: "160", cy: "410", rx: "92", ry: "40" })
    )
  );
}

/**
 * Bind a single delegated pointermove glint handler for `.omt-tile` elements.
 * Active only under `data-surface="liquid-glass"` with motion and transparency allowed.
 * Returns a disposer function.
 */
export function bindTileGlintPointer(rootEl, win = globalThis.window) {
  if (!rootEl || typeof rootEl.addEventListener !== "function") {
    return () => {};
  }

  const onPointerMove = (ev) => {
    const docEl = rootEl.ownerDocument?.documentElement || win?.document?.documentElement;
    if (docEl?.getAttribute?.("data-surface") !== "liquid-glass") return;
    if (win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
    if (win?.matchMedia?.("(prefers-reduced-transparency: reduce)")?.matches) return;
    const tile = ev?.target?.closest?.(".omt-tile");
    if (!tile) return;
    if (typeof rootEl.contains === "function" && !rootEl.contains(tile)) return;
    if (typeof tile.getBoundingClientRect !== "function") return;
    const rect = tile.getBoundingClientRect();
    if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return;
    tile.style?.setProperty?.("--gx", `${(ev.clientX - rect.left).toFixed(1)}px`);
    tile.style?.setProperty?.("--gy", `${(ev.clientY - rect.top).toFixed(1)}px`);
  };

  rootEl.addEventListener("pointermove", onPointerMove);
  return () => {
    rootEl.removeEventListener?.("pointermove", onPointerMove);
  };
}
