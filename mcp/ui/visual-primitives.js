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

const VALID_METER_TONES = new Set(["accent", "ok", "info", "warn", "danger"]);
const VALID_RETICLE_TONES = new Set(["accent", "ok", "info", "warn", "danger"]);

/**
 * 5x5 dot-matrix pixel action & UI icon glyphs aligned with lan-gpu-monitor.
 */
export const PX_ICONS = Object.freeze({
  refresh: Object.freeze(["01110", "10001", "00011", "10001", "01110"]),
  theme: Object.freeze(["00100", "01110", "11100", "01110", "00100"]),
  update: Object.freeze(["00100", "00100", "10101", "01110", "11111"]),
  reset: Object.freeze(["01000", "11110", "01001", "00001", "01110"]),
  openExternal: Object.freeze(["00111", "00011", "00101", "01000", "10000"]),
  copy: Object.freeze(["11100", "10111", "10101", "11101", "00111"]),
  check: Object.freeze(["00000", "00001", "00010", "10100", "01000"]),
  alert: Object.freeze(["00100", "00100", "00100", "00000", "00100"]),
  chip: Object.freeze(["01010", "11111", "10101", "11111", "01010"]),
  server: Object.freeze(["11111", "10011", "11111", "10011", "11111"]),
  sliders: Object.freeze(["01000", "11111", "00010", "11111", "01000"]),
  plus: Object.freeze(["00100", "00100", "11111", "00100", "00100"]),
  close: Object.freeze(["10001", "01010", "00100", "01010", "10001"]),
  chevronDown: Object.freeze(["00000", "10001", "01010", "00100", "00000"]),
  chevronRight: Object.freeze(["01000", "00100", "00010", "00100", "01000"]),
  trash: Object.freeze(["01110", "11111", "01010", "01010", "01110"]),
  edit: Object.freeze(["00010", "00101", "01010", "10100", "11000"]),
  bolt: Object.freeze(["00110", "01100", "11111", "00110", "01100"])
});

/**
 * Build a crisp 5x5 dot-matrix pixel SVG icon strictly via createElementNS.
 */
export function buildPxIcon(doc, name, { toneVar = "currentColor", size = 12, className = "" } = {}) {
  const pat = Object.prototype.hasOwnProperty.call(PX_ICONS, name) ? PX_ICONS[name] : null;
  if (!pat) {
    throw new RangeError(`Unknown pixel icon: ${String(name)}`);
  }
  const cell = 2;
  const gap = 0.6;
  const step = cell + gap;
  const vb = Number((5 * step - gap).toFixed(2));
  const rects = [];
  for (let r = 0; r < 5; r += 1) {
    for (let c = 0; c < 5; c += 1) {
      if (pat[r][c] === "1") {
        rects.push(
          svgNode(doc, "rect", {
            x: (c * step).toFixed(2),
            y: (r * step).toFixed(2),
            width: cell,
            height: cell,
            rx: "0.35",
            fill: toneVar
          })
        );
      }
    }
  }
  const svgClass = ["hw-px-icon", className].filter(Boolean).join(" ");
  return svgNode(
    doc,
    "svg",
    {
      width: size,
      height: size,
      viewBox: `0 0 ${vb} ${vb}`,
      class: svgClass,
      "aria-hidden": "true",
      focusable: "false",
      style: "display:block;flex-shrink:0"
    },
    ...rects
  );
}

/**
 * Dual Light/Dark calibrated WCAG >= 3:1 optical LED meter palettes
 * synchronized with hardware.css `.hw-meter-tone-*` legend swatches.
 */
export const OPTICAL_LED_PALETTES = Object.freeze({
  accent: Object.freeze({
    dark: Object.freeze({ bright: "#eef2ff", main: "#818cf8", dim: "#6366f1", glow: "rgba(129, 140, 248, 0.44)" }),
    light: Object.freeze({ bright: "#3b49b6", main: "#4f46e5", dim: "#6663d6", glow: "rgba(79, 70, 229, 0.24)" })
  }),
  ok: Object.freeze({
    dark: Object.freeze({ bright: "#a7f3d0", main: "#34d399", dim: "#16a34a", glow: "rgba(52, 211, 153, 0.42)" }),
    light: Object.freeze({ bright: "#064e3b", main: "#15803d", dim: "#1b8042", glow: "rgba(21, 128, 61, 0.22)" })
  }),
  info: Object.freeze({
    dark: Object.freeze({ bright: "#bfdbfe", main: "#60a5fa", dim: "#3b82f6", glow: "rgba(96, 165, 250, 0.42)" }),
    light: Object.freeze({ bright: "#1e3a8a", main: "#1d4ed8", dim: "#2563eb", glow: "rgba(29, 78, 216, 0.22)" })
  }),
  warn: Object.freeze({
    dark: Object.freeze({ bright: "#fef08a", main: "#fbbf24", dim: "#d97706", glow: "rgba(251, 191, 36, 0.42)" }),
    light: Object.freeze({ bright: "#92400e", main: "#b45309", dim: "#bf6108", glow: "rgba(180, 83, 9, 0.24)" })
  }),
  danger: Object.freeze({
    dark: Object.freeze({ bright: "#fca5a5", main: "#f87171", dim: "#ef4444", glow: "rgba(248, 113, 113, 0.44)" }),
    light: Object.freeze({ bright: "#991b1b", main: "#c82323", dim: "#d63a3a", glow: "rgba(200, 35, 35, 0.22)" })
  })
});

/**
 * Deterministic 2D integer hash shared between the Canvas Effort Fader
 * and the 4-row optical SVG LED meter.
 */
export function hash2d(x, y) {
  let n = Math.imul(x + 374761393, 668265263) ^ Math.imul(y + 1274126177, 2246822519);
  n = Math.imul(n ^ (n >>> 13), 3266489917);
  n ^= n >>> 16;
  return (n >>> 0) / 4294967296;
}

/**
 * Format a package SemVer into its 2-digit hardware display version (e.g. "3.3.0" -> "3.3").
 */
export function formatDisplayVersion(version) {
  return String(version).replace(/^(\d+\.\d+)\.0$/, "$1");
}

/**
 * Build a zero-innerHTML 4-corner hardware reticle overlay frame.
 */
export function buildCornerReticles(doc, { tone = "accent", className = "" } = {}) {
  const safeTone = VALID_RETICLE_TONES.has(tone) ? tone : "accent";
  const frame = doc.createElement("div");
  frame.className = ["hw-reticle-frame", `hw-reticle-${safeTone}`, className].filter(Boolean).join(" ");
  frame.setAttribute("aria-hidden", "true");
  for (const pos of ["is-tl", "is-tr", "is-bl", "is-br"]) {
    const arm = doc.createElement("span");
    arm.className = `hw-reticle-arm ${pos}`;
    frame.append(arm);
  }
  return frame;
}

/**
 * Paint a 4-row adaptive Canvas 2D optical dot-matrix LED meter into `canvas`.
 * Measures `canvas.getBoundingClientRect()` directly to avoid ResizeObserver feedback loops.
 */
export function paintOpticalLedMeter(
  canvas,
  ratio,
  tone = "accent",
  { isDark = false, forcedColors = false, detents = 0, win = globalThis.window } = {}
) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return false;
  const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
  if (!ctx) return false;

  const width = Math.max(60, Math.round(rect.width));
  const height = Math.max(16, Math.round(rect.height));
  const dpr = Math.max(2, win?.devicePixelRatio || 2);
  const targetW = Math.round(width * dpr);
  const targetH = Math.round(height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const isUnavailable = ratio === null;
  const clamped = isUnavailable ? 0 : Math.max(0, Math.min(1, ratio));
  const rows = 4;
  const padX = 5;
  const padY = height < 22 ? 2.2 : 3;
  const gap = height < 22 ? 1.2 : 1.6;
  const cell = Math.max(2, (height - padY * 2 - (rows - 1) * gap) / rows);
  const pitch = cell + gap;
  const cols = Math.max(8, Math.floor((width - padX * 2 + gap) / pitch));
  const gridW = cols * cell + (cols - 1) * gap;
  const gridH = rows * cell + (rows - 1) * gap;
  const startX = (width - gridW) / 2;
  const startY = (height - gridH) / 2;

  const safeTone = VALID_METER_TONES.has(tone) ? tone : "accent";
  const pal = forcedColors
    ? { main: "Highlight", bright: "Highlight", dim: "CanvasText", glow: "rgba(0,0,0,0)" }
    : OPTICAL_LED_PALETTES[safeTone][isDark ? "dark" : "light"];
  const headX = clamped <= 0 ? -1 : startX + gridW * clamped;
  const peakTrail = Math.min(28, gridW * 0.24);
  const travel = Math.max(1, headX - startX);

  if (!forcedColors && !isUnavailable && clamped > 0.01) {
    const grad = ctx.createRadialGradient(
      headX,
      height / 2,
      1,
      headX,
      height / 2,
      Math.max(24, gridW * 0.22)
    );
    grad.addColorStop(0, pal.glow);
    grad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }

  const unlit = forcedColors
    ? "GrayText"
    : isDark
      ? "rgba(255, 255, 255, 0.075)"
      : "rgba(15, 23, 42, 0.09)";
  const tick = forcedColors
    ? "CanvasText"
    : isDark
      ? "rgba(255, 255, 255, 0.20)"
      : "rgba(15, 23, 42, 0.24)";
  const safeDetents = Math.floor(Number(detents) || 0);
  const tickCols = new Set();
  if (safeDetents >= 2) {
    for (let k = 1; k < safeDetents; k += 1) {
      tickCols.add(Math.round((k / safeDetents) * (cols - 1)));
    }
  } else {
    tickCols.add(Math.round((cols - 1) * 0.25));
    tickCols.add(Math.round((cols - 1) * 0.5));
    tickCols.add(Math.round((cols - 1) * 0.75));
  }
  const radius = Math.min(0.9, cell * 0.22);
  const hasRoundRect = typeof ctx.roundRect === "function";

  for (let row = 0; row < rows; row += 1) {
    const y = startY + row * pitch;
    const rowEdge = row === 0 || row === rows - 1 ? 0.86 : 1;
    for (let col = 0; col < cols; col += 1) {
      const x = startX + col * pitch;
      const cx = x + cell / 2;
      let fill = unlit;
      if (isUnavailable) {
        if (tickCols.has(col) && (row === 1 || row === 2)) fill = tick;
      } else if (clamped > 0.005 && cx <= headX + (clamped >= 0.99 ? 2 : 0)) {
        const h = hash2d(col, row);
        const dist = Math.max(0, headX - cx);
        if (forcedColors) {
          fill = pal.main;
        } else if (dist < peakTrail) {
          const peakFactor = (1 - dist / peakTrail) * rowEdge;
          fill = peakFactor > 0.34 || (h > 0.58 && rowEdge === 1) ? pal.bright : pal.main;
        } else {
          const fade = Math.max(0, Math.min(1, 1 - (dist - peakTrail) / travel));
          const dissolve = (0.42 + 0.58 * fade) * rowEdge + (h - 0.5) * 0.28;
          fill = dissolve > 0.44 ? pal.main : pal.dim;
        }
      } else if (tickCols.has(col) && (row === 1 || row === 2)) {
        fill = tick;
      }

      ctx.fillStyle = fill;
      ctx.beginPath();
      if (hasRoundRect) {
        ctx.roundRect(x, y, cell, cell, radius);
      } else {
        ctx.rect(x, y, cell, cell);
      }
      ctx.fill();
    }
  }
  return true;
}

function isInsideHiddenAncestry(node) {
  let cur = node;
  while (cur) {
    if (cur.hasAttribute?.("hidden") || Boolean(cur.hidden)) {
      return true;
    }
    cur = cur.parentElement || cur.parentNode;
    if (cur && cur.nodeType && cur.nodeType !== 1) {
      break;
    }
  }
  return false;
}

/**
 * Persistent keyed manager for Canvas 2D 4-row optical LED meters with
 * critically-damped spring catch-up (omega = 9.0), ResizeObserver repaints,
 * theme/palette MutationObserver, Forced Colors, and Reduced Motion transitions.
 */
export function createOpticalMeterManager(doc = globalThis.document, win = globalThis.window) {
  const entries = new Map();
  const shellToEntry = new WeakMap();
  const hasMatchMedia = typeof win?.matchMedia === "function";
  const reducedMotionMq = hasMatchMedia ? win.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const forcedColorsMq = hasMatchMedia ? win.matchMedia("(forced-colors: active)") : null;
  const scheduleFrame =
    typeof win?.requestAnimationFrame === "function" ? (cb) => win.requestAnimationFrame(cb) : null;
  const cancelFrame =
    typeof win?.cancelAnimationFrame === "function" ? (id) => win.cancelAnimationFrame(id) : null;

  let rafId = 0;
  let lastTickMs = 0;
  let disposed = false;
  let isDocumentHidden = Boolean(doc?.hidden);

  function isDarkTheme() {
    const root = doc?.documentElement;
    const attrTheme = root?.getAttribute?.("data-theme");
    const theme = attrTheme !== null && attrTheme !== undefined ? attrTheme : root?.dataset?.theme;
    return theme === "dark";
  }

  function getThemeKey() {
    const root = doc?.documentElement;
    if (!root) return "";
    const theme = root.getAttribute?.("data-theme") ?? root.dataset?.theme ?? "";
    const palette = root.getAttribute?.("data-palette") ?? root.dataset?.palette ?? "";
    return `${theme}:${palette}`;
  }

  function isReducedMotion() {
    return Boolean(reducedMotionMq?.matches);
  }

  function isForcedColors() {
    return Boolean(forcedColorsMq?.matches);
  }

  function isEntryEligible(entry) {
    return Boolean(
      !disposed &&
        entry.shell.isConnected &&
        !isDocumentHidden &&
        !isInsideHiddenAncestry(entry.shell)
    );
  }

  function paintEntry(entry) {
    return paintOpticalLedMeter(entry.canvas, entry.currentRatio, entry.tone, {
      isDark: isDarkTheme(),
      forcedColors: isForcedColors(),
      detents: entry.detents,
      win
    });
  }

  function cancelPendingRaf() {
    if (rafId && cancelFrame) {
      cancelFrame(rafId);
    }
    rafId = 0;
    lastTickMs = 0;
  }

  const resizeObserver =
    typeof win?.ResizeObserver === "function"
      ? new win.ResizeObserver((records) => {
          if (disposed) return;
          for (const rec of records) {
            const entry = shellToEntry.get(rec.target);
            if (entry && isEntryEligible(entry)) {
              paintEntry(entry);
            }
          }
        })
      : null;

  let lastThemeKey = getThemeKey();
  const mutationObserver =
    typeof win?.MutationObserver === "function" && doc?.documentElement
      ? new win.MutationObserver(() => {
          if (disposed) return;
          const nextKey = getThemeKey();
          if (nextKey !== lastThemeKey) {
            lastThemeKey = nextKey;
            repaintAll();
          }
        })
      : null;
  mutationObserver?.observe(doc.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-palette"]
  });

  function onForcedColorsChange() {
    if (disposed) return;
    repaintAll();
  }

  function onReducedMotionChange() {
    if (disposed) return;
    if (isReducedMotion()) {
      cancelPendingRaf();
      for (const entry of entries.values()) {
        entry.currentRatio = entry.targetRatio;
        entry.velocity = 0;
        if (isEntryEligible(entry)) {
          paintEntry(entry);
          entry.paintedOnce = true;
        }
      }
    }
  }

  reducedMotionMq?.addEventListener?.("change", onReducedMotionChange);
  forcedColorsMq?.addEventListener?.("change", onForcedColorsChange);

  function entryNeedsAnimation(entry) {
    if (entry.targetRatio === null || entry.currentRatio === null) return false;
    return (
      Math.abs(entry.targetRatio - entry.currentRatio) > 0.002 ||
      Math.abs(entry.velocity) > 0.002
    );
  }

  function tick(nowMs) {
    rafId = 0;
    if (disposed || isDocumentHidden || isReducedMotion()) {
      lastTickMs = 0;
      return;
    }
    const rawDt = lastTickMs ? (nowMs - lastTickMs) / 1000 : 1 / 60;
    lastTickMs = nowMs;
    const dt = Math.min(0.05, Math.max(0.001, rawDt));
    const omega = 9.0;
    const stiffness = omega * omega;
    const damping = 2 * omega;

    let active = false;
    for (const entry of entries.values()) {
      if (!isEntryEligible(entry)) continue;
      if (entry.targetRatio === null) {
        if (entry.currentRatio !== null) {
          entry.currentRatio = null;
          entry.velocity = 0;
          paintEntry(entry);
          entry.paintedOnce = true;
        }
        continue;
      }
      if (entry.currentRatio === null) {
        entry.currentRatio = entry.targetRatio;
        entry.velocity = 0;
        paintEntry(entry);
        entry.paintedOnce = true;
        continue;
      }
      const diff = entry.targetRatio - entry.currentRatio;
      if (Math.abs(diff) <= 0.002 && Math.abs(entry.velocity) <= 0.002) {
        if (entry.currentRatio !== entry.targetRatio) {
          entry.currentRatio = entry.targetRatio;
          entry.velocity = 0;
          paintEntry(entry);
          entry.paintedOnce = true;
        }
        continue;
      }
      const accel = diff * stiffness - entry.velocity * damping;
      entry.velocity += accel * dt;
      entry.currentRatio = Math.max(0, Math.min(1, entry.currentRatio + entry.velocity * dt));
      paintEntry(entry);
      entry.paintedOnce = true;
      active = true;
    }

    if (active && scheduleFrame) {
      rafId = scheduleFrame(tick);
    } else {
      lastTickMs = 0;
    }
  }

  function ensureTick() {
    if (disposed || isDocumentHidden || isReducedMotion() || !scheduleFrame) return;
    let hasActive = false;
    for (const entry of entries.values()) {
      if (isEntryEligible(entry) && entryNeedsAnimation(entry)) {
        hasActive = true;
        break;
      }
    }
    if (!hasActive) {
      cancelPendingRaf();
      return;
    }
    if (!rafId) {
      lastTickMs = 0;
      rafId = scheduleFrame(tick);
    }
  }

  function mount(key, options = {}, activeKeys) {
    activeKeys.add(key);

    const {
      ratio,
      tone = "accent",
      size = "md",
      detents = 0,
      ariaLabel = "",
      className = ""
    } = options;
    const safeTone = VALID_METER_TONES.has(tone) ? tone : "accent";
    const safeSize = size === "sm" ? "sm" : "md";
    const targetRatio = ratio === null ? null : Math.max(0, Math.min(1, ratio));

    let entry = entries.get(key);
    if (!entry) {
      const shell = doc.createElement("div");
      const canvas = doc.createElement("canvas");
      canvas.className = "led-meter";
      canvas.setAttribute("aria-hidden", "true");
      const progress = doc.createElement("progress");
      progress.className = "sr-only";
      progress.setAttribute("max", "100");
      shell.append(canvas, progress);
      entry = {
        key,
        shell,
        canvas,
        progress,
        tone: safeTone,
        size: safeSize,
        detents,
        targetRatio,
        currentRatio: targetRatio,
        velocity: 0,
        paintedOnce: false
      };
      entries.set(key, entry);
      shellToEntry.set(shell, entry);
      resizeObserver?.observe(shell);
    } else {
      entry.tone = safeTone;
      entry.size = safeSize;
      entry.detents = detents;
      entry.targetRatio = targetRatio;
    }

    entry.shell.className = [
      "hw-meter-bezel",
      "led-fader-shell",
      safeSize === "sm" ? "sm" : "",
      `is-glow-${safeTone}`,
      className
    ]
      .filter(Boolean)
      .join(" ");
    entry.shell.setAttribute("data-meter-key", key);
    entry.shell.setAttribute("data-meter-tone", safeTone);
    entry.shell.setAttribute("data-meter-ratio", targetRatio === null ? "" : targetRatio.toFixed(4));
    entry.shell.setAttribute("data-meter-detents", String(detents));

    entry.progress.setAttribute("max", "100");
    if (ariaLabel) {
      entry.progress.setAttribute("aria-label", ariaLabel);
    } else {
      entry.progress.removeAttribute("aria-label");
    }
    if (targetRatio === null) {
      entry.progress.removeAttribute("value");
    } else {
      entry.progress.setAttribute("value", String(Math.round(targetRatio * 100)));
    }

    return entry.shell;
  }

  function syncEligibleEntries() {
    const settleImmediately = isReducedMotion() || !scheduleFrame;
    let needsAnim = false;
    for (const entry of entries.values()) {
      if (!isEntryEligible(entry)) {
        if (settleImmediately) {
          entry.currentRatio = entry.targetRatio;
          entry.velocity = 0;
        }
        continue;
      }
      if (
        !entry.paintedOnce ||
        settleImmediately ||
        entry.targetRatio === null ||
        entry.currentRatio === null ||
        !entryNeedsAnimation(entry)
      ) {
        entry.currentRatio = entry.targetRatio;
        entry.velocity = 0;
        paintEntry(entry);
        entry.paintedOnce = true;
      } else {
        paintEntry(entry);
        needsAnim = true;
      }
    }

    if (needsAnim) {
      ensureTick();
    } else {
      cancelPendingRaf();
    }
  }

  function commit(activeKeys) {
    if (disposed) return;
    for (const [key, entry] of entries.entries()) {
      if (!activeKeys.has(key)) {
        resizeObserver?.unobserve(entry.shell);
        entries.delete(key);
      }
    }
    lastThemeKey = getThemeKey();
    syncEligibleEntries();
  }

  function repaintAll() {
    if (disposed || isDocumentHidden) return;
    for (const entry of entries.values()) {
      if (isEntryEligible(entry)) {
        paintEntry(entry);
        entry.paintedOnce = true;
      }
    }
  }

  function setHidden(hidden) {
    isDocumentHidden = Boolean(hidden);
    if (isDocumentHidden) {
      cancelPendingRaf();
    } else if (!disposed) {
      syncEligibleEntries();
    }
  }

  function dispose() {
    disposed = true;
    cancelPendingRaf();
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
    reducedMotionMq?.removeEventListener?.("change", onReducedMotionChange);
    forcedColorsMq?.removeEventListener?.("change", onForcedColorsChange);
    entries.clear();
  }

  return { mount, commit, repaintAll, setHidden, dispose };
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
