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

const BANNER_TONE_VARS = Object.freeze({
  led: "var(--omt-led-on)",
  accent: "var(--c-accent, var(--omt-led-on))",
  muted: "var(--omt-muted)",
  neutral: "var(--omt-muted)",
  ok: "var(--c-ok, #34d399)",
  warn: "var(--c-warn, #fbbf24)",
  danger: "var(--c-err, #f87171)"
});

/**
 * Build an electronic dot-matrix LED SVG banner strictly via createElementNS.
 */
export function buildDotMatrixBanner(
  doc,
  text,
  { cols = 0, rows = 7, cell = 5, gap = 3, tone = "led", ariaLabel = text, className = "omt-dotmatrix" } = {}
) {
  const raw = String(text ?? "").toUpperCase();
  const safeRows = Math.max(5, Math.floor(Number(rows) || 7));
  const topOffset = Math.max(0, Math.floor((safeRows - 5) / 2));
  const lit = new Set();
  let cursor = 0;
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

  const contentCols = Math.max(1, cursor - 1);
  const requestedCols = Math.floor(Number(cols) || 0);
  const totalCols = requestedCols > contentCols ? requestedCols : contentCols;
  const offsetX = Math.floor((totalCols - contentCols) / 2);
  // Default 5px dot / 8px pitch aligns with buildDotMatrixCanvas; render ONLY lit glyph dots
  // so the seamless background dot-matrix canvas itself provides all unlit dots with zero halo.
  const safeCell = Number.isFinite(Number(cell)) && Number(cell) > 0 ? Number(cell) : 5;
  const safeGap = Number.isFinite(Number(gap)) && Number(gap) >= 0 ? Number(gap) : 3;
  const step = safeCell + safeGap;
  const rx = safeCell === 5 ? "1.2" : Math.max(0.6, safeCell * 0.24).toFixed(1);
  const fillColor = BANNER_TONE_VARS[tone] || BANNER_TONE_VARS.led;
  const svgW = totalCols * step - safeGap;
  const svgH = safeRows * step - safeGap;

  const rects = [];
  for (let r = 0; r < safeRows; r += 1) {
    for (let c = 0; c < totalCols; c += 1) {
      if (!lit.has(`${c - offsetX},${r}`)) continue;
      rects.push(
        svgNode(doc, "rect", {
          x: c * step,
          y: r * step,
          width: safeCell,
          height: safeCell,
          rx,
          fill: fillColor,
          class: "omt-led-dot is-lit"
        })
      );
    }
  }

  const label = ariaLabel === undefined || ariaLabel === null ? "" : String(ariaLabel);
  return svgNode(
    doc,
    "svg",
    {
      width: svgW,
      height: svgH,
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
 * Build a deterministic right-edge CSS-driven pixel-mosaic dissolve SVG tail
 * locked to the exact same 5px dot / 8px pitch as the full-canvas dot-matrix.
 */
export function buildPixelMosaicTail(
  doc,
  toneKey = "neutral",
  { seed = 11, cols = 15, rows = 8, className = "" } = {}
) {
  const safeTone = resolvePixelToneForVendor(toneKey);
  const safeCols = Math.max(2, Math.floor(Number(cols) || 15));
  const safeRows = Math.max(2, Math.floor(Number(rows) || 8));
  const cell = 5;
  const gap = 3;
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
            x: c * step,
            y: r * step,
            width: cell,
            height: cell,
            rx: "1.2",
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
      width: w,
      height: h,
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
 * Build a full-bleed continuous 1:1 CSS-pixel 8px-pitch / 5px-dot canvas substrate
 * with soft grid-aligned ambient color-lit dot clusters. Pure createElementNS, zero innerHTML.
 */
export function buildDotMatrixCanvas(
  doc,
  { id = "mw-dm-canvas", width = 1440, height = 1080, className = "omt-dot-canvas" } = {}
) {
  const safeW = Math.max(480, Math.floor(Number(width) || 1440));
  const safeH = Math.max(480, Math.floor(Number(height) || 1080));
  const step = 8;
  const cell = 5;
  const offset = 1.5;
  const rx = "1.2";
  const cols = Math.ceil(safeW / step);
  const rows = Math.ceil(safeH / step);
  const patId = `dm-base-${String(id).replace(/[^a-zA-Z0-9_-]/g, "") || "bg"}`;

  const pat = svgNode(
    doc,
    "pattern",
    { id: patId, width: step, height: step, patternUnits: "userSpaceOnUse" },
    svgNode(doc, "rect", {
      x: offset,
      y: offset,
      width: cell,
      height: cell,
      rx,
      fill: "var(--omt-canvas-dot)"
    })
  );
  const defs = svgNode(doc, "defs", {}, pat);

  const clusters = [
    { cx: 14, cy: 10, rx: 24, ry: 14, color: "var(--omt-ambient-1)", peak: 0.28 },
    { cx: 64, cy: 18, rx: 26, ry: 16, color: "var(--omt-ambient-4)", peak: 0.22 },
    { cx: 42, cy: 74, rx: 28, ry: 18, color: "var(--omt-ambient-2)", peak: 0.22 },
    { cx: 12, cy: 96, rx: 22, ry: 15, color: "var(--omt-ambient-3)", peak: 0.18 }
  ];

  let seed = Array.from(String(id || "mw")).reduce((a, ch) => a + ch.charCodeAt(0) * 31, 97) % 2147483647 || 97;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const litDots = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      for (const cl of clusters) {
        const dx = (c - cl.cx) / cl.rx;
        const dy = (r - cl.cy) / cl.ry;
        const d2 = dx * dx + dy * dy;
        if (d2 < 1.0) {
          const falloff = Math.pow(1 - d2, 1.75);
          if (rand() < falloff * 0.82) {
            const opacity = (cl.peak * falloff * (0.55 + 0.45 * rand())).toFixed(2);
            litDots.push(
              svgNode(doc, "rect", {
                x: (c * step + offset).toFixed(1),
                y: (r * step + offset).toFixed(1),
                width: cell,
                height: cell,
                rx,
                fill: cl.color,
                "fill-opacity": opacity
              })
            );
            break;
          }
        }
      }
    }
  }

  // Omit viewBox intentionally so 1 SVG user unit === 1 exact CSS pixel at all viewport sizes.
  return svgNode(
    doc,
    "svg",
    {
      width: "100%",
      height: "100%",
      class: className,
      "aria-hidden": "true",
      focusable: "false"
    },
    defs,
    svgNode(doc, "rect", { x: 0, y: 0, width: "100%", height: "100%", fill: `url(#${patId})` }),
    ...litDots
  );
}

const DOT_GLYPHS = Object.freeze({
  spark: ["010", "111", "010"],
  flow: ["110", "011", "110"],
  plan: ["111", "101", "111"],
  code: ["101", "010", "101"],
  review: ["011", "111", "110"],
  provider: ["010", "111", "101"],
  storage: ["111", "101", "111"],
  updater: ["010", "010", "111"],
  palette: ["101", "010", "101"],
  agent: ["101", "111", "010"]
});

/**
 * Build a crisp 3x3 dot-matrix micro-glyph matching the canvas LED language.
 */
export function buildDotGlyph(doc, name = "spark", tone = "accent") {
  const pat = DOT_GLYPHS[name] || DOT_GLYPHS.spark;
  const colorVar =
    tone === "ok"
      ? "var(--c-ok, #34d399)"
      : tone === "warn"
        ? "var(--c-warn, #fbbf24)"
        : tone === "purple"
          ? "var(--c-accent, #a78bfa)"
          : tone === "danger"
            ? "var(--c-err, #f87171)"
            : "var(--omt-led-on)";
  const cell = 3.1;
  const gap = 1.4;
  const step = cell + gap;
  const size = (3 * step - gap).toFixed(1);
  const rects = [];
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      const on = pat[r][c] === "1";
      rects.push(
        svgNode(doc, "rect", {
          x: (c * step).toFixed(1),
          y: (r * step).toFixed(1),
          width: cell,
          height: cell,
          rx: "0.8",
          fill: on ? colorVar : "var(--omt-led-off)"
        })
      );
    }
  }
  return svgNode(
    doc,
    "svg",
    {
      width: size,
      height: size,
      viewBox: `0 0 ${size} ${size}`,
      class: "omt-dot-glyph",
      "aria-hidden": "true",
      focusable: "false"
    },
    ...rects
  );
}

/**
 * Build a crisp 1-row or 2-row dot-matrix LED meter bar strictly via createElementNS.
 */
export function buildDotMatrixMeter(
  doc,
  { cols = 32, rows = 2, ratio = 0, tone = "ok", activeCol = -1, ariaLabel = "", className = "omt-dm-meter" } = {}
) {
  const safeCols = Math.max(6, Math.min(64, Math.floor(Number(cols) || 32)));
  const safeRows = Math.max(1, Math.min(3, Math.floor(Number(rows) || 2)));
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
  const filledCols = Math.round(clamped * safeCols);
  const colorVar =
    tone === "danger"
      ? "var(--c-err, #f87171)"
      : tone === "warn"
        ? "var(--c-warn, #fbbf24)"
        : tone === "accent"
          ? "var(--omt-led-on)"
          : "var(--c-ok, #34d399)";
  const cell = 5;
  const gap = 3;
  const step = cell + gap;
  const w = safeCols * step - gap;
  const h = safeRows * step - gap;
  const rects = [];
  for (let r = 0; r < safeRows; r += 1) {
    for (let c = 0; c < safeCols; c += 1) {
      let fill = "var(--omt-led-off)";
      let opacity = "0.9";
      if (c === activeCol) {
        fill = "var(--omt-led-on)";
        opacity = "1";
      } else if (c < filledCols) {
        fill = colorVar;
        opacity = r === 0 ? "0.92" : "0.72";
      }
      rects.push(
        svgNode(doc, "rect", {
          x: c * step,
          y: r * step,
          width: cell,
          height: cell,
          rx: "1.2",
          fill,
          "fill-opacity": opacity
        })
      );
    }
  }
  return svgNode(
    doc,
    "svg",
    {
      width: w,
      height: h,
      viewBox: `0 0 ${w} ${h}`,
      class: className,
      role: ariaLabel ? "img" : undefined,
      "aria-label": ariaLabel || undefined,
      "aria-hidden": ariaLabel ? undefined : "true",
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
