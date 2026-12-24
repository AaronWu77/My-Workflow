/**
 * Pure original MIT dot-matrix LED fader engine for My Workflow v3.1.
 *
 * Zero DOM dependencies and zero Math.random: all slider math, 2/3 hysteresis,
 * damped catch-up physics, canonical 5-vendor LED palettes, deterministic
 * detent-to-column mapping, and 4-row rounded dot-matrix Canvas 2D rendering
 * live here so both the browser UI and Node unit tests share one exact source.
 */

export const SLIDER_TRACK_HEIGHT_PX = 30;
export const SLIDER_KNOB_INSET_PX = 10;
export const SLIDER_DRAG_TAP_THRESHOLD_PX = 4;
export const SLIDER_RISE_DURATION_MS = 260;
export const SLIDER_MAX_GLOW_DURATION_MS = 460;
export const SLIDER_SNAP_EPS = 0.002;
export const SLIDER_SETTLE_MIN_MS = 80;
export const SLIDER_SETTLE_MAX_MS = 120;

const MATRIX_ROWS = 4;
const MATRIX_PAD_X = 8;
const MATRIX_PAD_Y = 4;
const MATRIX_GAP = 1.6;
const PEAK_TRAIL_PX = 26;

// Canonical 5-vendor palettes; every `text` hex maintains WCAG AA (>= 4.5:1)
// contrast against dark (#16181d) and light (#f6f7fb / #ffffff) popover surfaces.
export const SLIDER_VENDOR_PALETTES = Object.freeze({
  gemini: Object.freeze({
    dark: Object.freeze({
      main: "#6ea8fe",
      bright: "#b8d6ff",
      dim: "#263a5e",
      glow: "rgba(110, 168, 254, 0.34)",
      text: "#7aa8fb"
    }),
    light: Object.freeze({
      main: "#2563eb",
      bright: "#1d4ed8",
      dim: "#c7dafc",
      glow: "rgba(37, 99, 235, 0.22)",
      text: "#1d4ed8"
    })
  }),
  claude: Object.freeze({
    dark: Object.freeze({
      main: "#ee9766",
      bright: "#ffd2b5",
      dim: "#563628",
      glow: "rgba(238, 151, 102, 0.34)",
      text: "#f2a376"
    }),
    light: Object.freeze({
      main: "#c85a22",
      bright: "#9a3412",
      dim: "#f2d3be",
      glow: "rgba(200, 90, 34, 0.22)",
      text: "#b44510"
    })
  }),
  openai: Object.freeze({
    dark: Object.freeze({
      main: "#4ade80",
      bright: "#bbf7d0",
      dim: "#214937",
      glow: "rgba(74, 222, 128, 0.34)",
      text: "#4ade80"
    }),
    light: Object.freeze({
      main: "#059669",
      bright: "#047857",
      dim: "#bce6d4",
      glow: "rgba(5, 150, 105, 0.22)",
      text: "#047857"
    })
  }),
  deepseek: Object.freeze({
    dark: Object.freeze({
      main: "#8b9afc",
      bright: "#ccd3ff",
      dim: "#2b3864",
      glow: "rgba(139, 154, 252, 0.30)",
      text: "#93a1fb"
    }),
    light: Object.freeze({
      main: "#4f46e5",
      bright: "#4338ca",
      dim: "#ccd2f7",
      glow: "rgba(79, 70, 229, 0.20)",
      text: "#4338ca"
    })
  }),
  custom: Object.freeze({
    dark: Object.freeze({
      main: "#a78bfa",
      bright: "#ddd6fe",
      dim: "#3b2d63",
      glow: "rgba(167, 139, 250, 0.32)",
      text: "#c4b5fd"
    }),
    light: Object.freeze({
      main: "#7c3aed",
      bright: "#6d28d9",
      dim: "#ddd6fe",
      glow: "rgba(124, 58, 237, 0.20)",
      text: "#6d28d9"
    })
  })
});

export function clamp01(value) {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function hash2d(x, y) {
  let n = Math.imul(x + 374761393, 668265263) ^ Math.imul(y + 1274126177, 2246822519);
  n = Math.imul(n ^ (n >>> 13), 3266489917);
  n ^= n >>> 16;
  return (n >>> 0) / 4294967296;
}

/** Resolve canonical 5-vendor slider palette key from vendor icon key. */
export function resolveSliderVendor(iconKey) {
  if (iconKey === "gemini" || iconKey === "orchestrator") return "gemini";
  if (iconKey === "claude") return "claude";
  if (iconKey === "openai") return "openai";
  if (iconKey === "deepseek") return "deepseek";
  return "custom";
}

/** Return dark or light LED palette tokens for the canonical vendor key. */
export function getSliderVendorPalette(vendor, isDark) {
  const entry = SLIDER_VENDOR_PALETTES[vendor];
  return isDark ? entry.dark : entry.light;
}

/** Discrete detent ratio; single-step locks to exact center (0.5). */
export function ratioFromIndex(index, count) {
  if (count <= 1) return 0.5;
  const clamped = Math.max(0, Math.min(count - 1, Math.round(index)));
  return clamped / (count - 1);
}

/** Nearest detent index for tap-to-jump and discrete readout. */
export function indexFromRatio(ratio, count) {
  if (count <= 1) return 0;
  return Math.round(clamp01(ratio) * (count - 1));
}

/** Convert pointer clientX relative to capsule track rect into continuous [0, 1] ratio. */
export function ratioFromTrackX(clientX, rectLeft, rectWidth, insetPx = SLIDER_KNOB_INSET_PX) {
  const usable = rectWidth - insetPx * 2;
  if (usable <= 0) {
    return rectWidth <= 0 ? 0 : clamp01((clientX - rectLeft) / rectWidth);
  }
  return clamp01((clientX - rectLeft - insetPx) / usable);
}

/** Pixel center anchor matching CSS `calc(10px + (100% - 20px) * ratio)`. */
export function knobTranslateXPx(visualRatio, trackWidth, insetPx = SLIDER_KNOB_INSET_PX) {
  return insetPx + Math.max(0, trackWidth - insetPx * 2) * clamp01(visualRatio);
}

/**
 * Non-overlapping 2/3-step Schmitt trigger hysteresis.
 * Deadband between (i + 1/3) * step and (i + 2/3) * step prevents oscillation.
 */
export function hysteresisIndex(currentIndex, ratio, count) {
  if (count <= 1) return 0;
  const step = 1 / (count - 1);
  const r = clamp01(ratio);
  let idx = Math.max(0, Math.min(count - 1, Math.round(currentIndex)));
  while (idx < count - 1 && r >= (idx + 2 / 3) * step - 1e-9) {
    idx += 1;
  }
  while (idx > 0 && r <= (idx - 2 / 3) * step + 1e-9) {
    idx -= 1;
  }
  return idx;
}

/** Resolve release detent using hysteresis for drags >= 4px, nearest for taps < 4px. */
export function resolveReleaseIndex({ startIndex, ratio, count, didDragBeyondTap }) {
  return didDragBeyondTap
    ? hysteresisIndex(startIndex, ratio, count)
    : indexFromRatio(ratio, count);
}

/** Compute expected settle glide duration in the 80-120ms range. */
export function computeSettleDurationMs(distanceRatio) {
  return Math.round(
    SLIDER_SETTLE_MIN_MS + (SLIDER_SETTLE_MAX_MS - SLIDER_SETTLE_MIN_MS) * clamp01(Math.abs(distanceRatio))
  );
}

/**
 * Critically-damped exponential catch-up step with zero overshoot.
 * `stiffness = 48` glides full-track deltas smoothly into [80ms, 120ms].
 */
export function stepCatchupMotion(
  visualRatio,
  targetRatio,
  dtSeconds,
  { stiffness = 48, snapEps = SLIDER_SNAP_EPS } = {}
) {
  const clampedDt = Math.max(0, Math.min(0.1, dtSeconds));
  const delta = targetRatio - visualRatio;
  if (Math.abs(delta) <= snapEps) {
    return { value: clamp01(targetRatio), done: true };
  }
  const alpha = 1 - Math.exp(-stiffness * clampedDt);
  const next = clamp01(visualRatio + delta * alpha);
  if (Math.abs(targetRatio - next) <= snapEps) {
    return { value: clamp01(targetRatio), done: true };
  }
  return { value: next, done: false };
}

/** Derive energy ratio and active LED flag from continuous visual ratio. */
export function effortVisualState(visualRatio, isSingleStep = false) {
  const r = isSingleStep ? 0.5 : clamp01(visualRatio);
  const energy = r <= 0 ? 0 : Math.pow(r, 0.9);
  const energyActive = isSingleStep || r > 0.01 ? 1 : 0;
  return { ratio: r, energy, energyActive };
}

/** Vendor-matched WCAG >= 4.5:1 label color plus matching halo glow color. */
export function computeEffortValueStyle(vendor, isDark) {
  const palette = getSliderVendorPalette(vendor, isDark);
  return { color: palette.text, glowColor: palette.glow };
}

/**
 * Compute symmetric 4-row dot-matrix grid geometry and deterministic
 * nearest-column detent indices for any track size and step count.
 */
export function computeDotMatrixLayout(width, height, detentCount, isSingleStep = false) {
  const rows = MATRIX_ROWS;
  const gap = MATRIX_GAP;
  const cell = Math.max(2, (height - MATRIX_PAD_Y * 2 - (rows - 1) * gap) / rows);
  const pitch = cell + gap;
  const cols = Math.max(1, Math.floor((width - MATRIX_PAD_X * 2 + gap) / pitch));
  const gridW = cols * cell + (cols - 1) * gap;
  const gridH = rows * cell + (rows - 1) * gap;
  const startX = (width - gridW) / 2;
  const startY = (height - gridH) / 2;
  const usableW = Math.max(0, width - SLIDER_KNOB_INSET_PX * 2);
  const count = Math.max(1, Math.round(detentCount));
  const detentXs =
    isSingleStep || count <= 1
      ? [width / 2]
      : Array.from({ length: count }, (_, i) => SLIDER_KNOB_INSET_PX + usableW * (i / (count - 1)));
  const seen = new Set();
  const detentCols = [];
  for (let i = 0; i < detentXs.length; i += 1) {
    const col = Math.max(
      0,
      Math.min(cols - 1, Math.floor((detentXs[i] - startX - cell / 2) / pitch + 0.5 - 1e-9))
    );
    if (!seen.has(col)) {
      seen.add(col);
      detentCols.push(col);
    }
  }
  return { rows, cols, cell, gap, pitch, startX, startY, gridW, detentXs, detentCols };
}

/**
 * Paint one deterministic frame of the 4-row rounded dot-matrix LED fader
 * onto a CSS-pixel-scaled Canvas 2D context. Always isolates each rounded cell
 * with `beginPath()` so subpaths never accumulate across colors or frames.
 */
export function paintDotMatrixSliderFrame(
  ctx,
  { width, height, ratio, detentCount, isSingleStep = false, vendor, isDark = true }
) {
  ctx.clearRect(0, 0, width, height);
  if (width <= 0 || height <= 0) return;

  const layout = computeDotMatrixLayout(width, height, detentCount, isSingleStep);
  const { rows, cols, cell, pitch, startX, startY, detentCols } = layout;
  const detentSet = new Set(detentCols);
  const palette = getSliderVendorPalette(vendor, isDark);
  const r = isSingleStep ? 0.5 : clamp01(ratio);
  const isLitActive = isSingleStep || r > 0.01;
  const knobX = knobTranslateXPx(r, width, SLIDER_KNOB_INSET_PX);
  const unlitColor = isDark ? "rgba(255, 255, 255, 0.085)" : "rgba(15, 23, 42, 0.085)";
  const tickColor = isDark ? "rgba(255, 255, 255, 0.24)" : "rgba(15, 23, 42, 0.24)";
  const radius = Math.min(1.1, cell * 0.25);
  const useRoundRect = typeof ctx.roundRect === "function";
  const travel = Math.max(1, knobX - startX);

  for (let row = 0; row < rows; row += 1) {
    const y = startY + row * pitch;
    const rowEdge = row === 0 || row === rows - 1 ? 0.88 : 1;
    for (let col = 0; col < cols; col += 1) {
      const x = startX + col * pitch;
      const cx = x + cell / 2;
      let fill;
      if (isLitActive && cx <= knobX) {
        const h = hash2d(col, row);
        const dist = knobX - cx;
        if (dist < PEAK_TRAIL_PX) {
          const peakFactor = (1 - dist / PEAK_TRAIL_PX) * rowEdge;
          fill = peakFactor > 0.38 || (h > 0.62 && rowEdge === 1) ? palette.bright : palette.main;
        } else {
          const fade = clamp01(1 - (dist - PEAK_TRAIL_PX) / travel);
          const dissolve = fade * rowEdge + (h - 0.5) * 0.42;
          fill = dissolve > 0.46 ? palette.main : palette.dim;
        }
      } else if (detentSet.has(col) && (row === 1 || row === 2)) {
        fill = tickColor;
      } else {
        fill = unlitColor;
      }

      ctx.fillStyle = fill;
      if (useRoundRect) {
        ctx.beginPath();
        ctx.roundRect(x, y, cell, cell, radius);
        ctx.fill();
      } else {
        ctx.fillRect(x, y, cell, cell);
      }
    }
  }
}
