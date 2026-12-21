/**
 * Pure clean-room MIT optical effort slider engine for My Workflow v2.3.0.
 *
 * Zero DOM dependencies and zero innerHTML: all math, hysteresis, damped
 * catch-up physics, dynamic color progression, deterministic stardust
 * particle layout, and 6-row pixel-dither canvas rendering live here so both
 * the browser UI and Node unit tests share one exact implementation.
 */

export const SLIDER_TRACK_HEIGHT_PX = 28;
export const SLIDER_KNOB_INSET_PX = 14;
export const SLIDER_STAR_COUNT = 22;
export const SLIDER_DRAG_TAP_THRESHOLD_PX = 4;
export const SLIDER_RISE_DURATION_MS = 260;
export const SLIDER_MAX_GLOW_DURATION_MS = 460;
export const SLIDER_SNAP_EPS = 0.002;
export const SLIDER_SETTLE_MIN_MS = 80;
export const SLIDER_SETTLE_MAX_MS = 120;

const GOLDEN_RATIO_CONJUGATE = 0.6180339887498949;
const CLAUDE_MOSAIC_ROWS = 6;

const FILL_START_LOW = [77, 147, 248]; // #4d93f8
const FILL_START_HIGH = [91, 124, 248]; // #5b7cf8
const FILL_MID_LOW = [77, 147, 248]; // #4d93f8
const FILL_MID_MID = [124, 58, 237]; // #7c3aed
const FILL_MID_HIGH = [147, 51, 234]; // #9333ea
const FILL_END_LOW = [77, 147, 248]; // #4d93f8
const FILL_END_MID = [147, 51, 234]; // #9333ea
const FILL_END_HIGH = [76, 29, 149]; // #4c1d95

// WCAG >= 4.5:1 label ramp against dark (#16181d) and light (#f6f7fb / #ffffff) surfaces.
const VALUE_DARK_LOW = [96, 165, 250]; // #60a5fa
const VALUE_DARK_MID = [157, 141, 248]; // #9d8df8
const VALUE_DARK_HIGH = [192, 132, 252]; // #c084fc
const VALUE_LIGHT_LOW = [29, 78, 216]; // #1d4ed8
const VALUE_LIGHT_MID = [91, 33, 182]; // #5b21b6
const VALUE_LIGHT_HIGH = [109, 40, 217]; // #6d28d9

const GLOW_LOW = [77, 147, 248];
const GLOW_HIGH = [147, 51, 234];

const CLAUDE_PALETTE_DARK = [
  [67, 56, 202], // #4338ca
  [109, 40, 217], // #6d28d9
  [147, 51, 234], // #9333ea
  [192, 132, 252], // #c084fc
  [243, 232, 255] // #f3e8ff
];

const CLAUDE_PALETTE_LIGHT = [
  [99, 102, 241], // #6366f1
  [124, 58, 237], // #7c3aed
  [139, 92, 246], // #8b5cf6
  [167, 139, 250], // #a78bfa
  [237, 233, 254] // #ede9fe
];

export function clamp01(value) {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpRgb(a, b, t) {
  return [
    Math.round(lerp(a[0], b[0], t)),
    Math.round(lerp(a[1], b[1], t)),
    Math.round(lerp(a[2], b[2], t))
  ];
}

function lerpRgb3(low, mid, high, t) {
  const c = clamp01(t);
  if (c <= 0.5) return lerpRgb(low, mid, c * 2);
  return lerpRgb(mid, high, (c - 0.5) * 2);
}

function rgbToHex(rgb) {
  const toHex = (n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
}

function rgbaCss(rgb, alpha) {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha.toFixed(3)})`;
}

function hash2d(x, y) {
  let n = Math.imul(x + 374761393, 668265263) ^ Math.imul(y + 1274126177, 2246822519);
  n = Math.imul(n ^ (n >>> 13), 3266489917);
  n ^= n >>> 16;
  return (n >>> 0) / 4294967296;
}

/** Resolve dual-skin mode strictly from vendor icon key. */
export function resolveSliderSkin(iconKey) {
  return iconKey === "claude" ? "claude" : "starfield";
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

/** Pixel center anchor matching CSS `calc(14px + (100% - 28px) * ratio)`. */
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

/** Derive energy, starfield opacity, and active flags from continuous visual ratio. */
export function effortVisualState(visualRatio, isSingleStep = false) {
  const r = isSingleStep ? 0.5 : clamp01(visualRatio);
  const energy = r <= 0 ? 0 : Math.pow(r, 0.9);
  const energyActive = r > 0.01 ? 1 : 0;
  const starOpacity = r <= 0.02 ? 0 : clamp01(0.28 + 0.72 * r);
  return { ratio: r, energy, energyActive, starOpacity };
}

/** Sky-blue (#4d93f8) -> violet (#9333ea) -> deep indigo (#4c1d95) effort fill gradient. */
export function computeEffortFillGradient(visualRatio) {
  const r = clamp01(visualRatio);
  const startHex = rgbToHex(lerpRgb(FILL_START_LOW, FILL_START_HIGH, r));
  const midHex = rgbToHex(lerpRgb3(FILL_MID_LOW, FILL_MID_MID, FILL_MID_HIGH, r));
  const endHex = rgbToHex(lerpRgb3(FILL_END_LOW, FILL_END_MID, FILL_END_HIGH, r));
  return `linear-gradient(90deg, ${startHex} 0%, ${midHex} 56%, ${endHex} 100%)`;
}

/** WCAG >= 4.5:1 right-side effort label color plus matching halo glow color. */
export function computeEffortValueStyle(visualRatio, isDark) {
  const r = clamp01(visualRatio);
  const color = rgbToHex(
    isDark
      ? lerpRgb3(VALUE_DARK_LOW, VALUE_DARK_MID, VALUE_DARK_HIGH, r)
      : lerpRgb3(VALUE_LIGHT_LOW, VALUE_LIGHT_MID, VALUE_LIGHT_HIGH, r)
  );
  const glowColor = rgbaCss(lerpRgb(GLOW_LOW, GLOW_HIGH, r), isDark ? 0.36 + 0.2 * r : 0.26 + 0.16 * r);
  return { color, glowColor };
}

/** Deterministic golden-ratio stardust particle specifications (zero Math.random). */
export function buildStarfieldSpecs(count = SLIDER_STAR_COUNT) {
  const specs = [];
  for (let i = 0; i < count; i += 1) {
    const fracTop = ((i * GOLDEN_RATIO_CONJUGATE) + 0.17) % 1;
    const fracDur = ((i * 0.38196601125) + 0.23) % 1;
    const fracDelay = ((i * 0.75487766624) + 0.11) % 1;
    const fracBright = ((i * 0.56984029099) + 0.09) % 1;
    specs.push({
      index: i,
      topPct: Number((12 + fracTop * 76).toFixed(2)),
      baseDurationSec: Number((3.8 + fracDur * 2.8).toFixed(3)),
      delayFrac: Number((-fracDelay).toFixed(4)),
      brightness: Number((0.45 + fracBright * 0.55).toFixed(3)),
      activationThreshold: Number((i / count).toFixed(4))
    });
  }
  return specs;
}

/** Compute per-particle visibility, drift duration, phase delay, and brightness for current ratio. */
export function computeStarRuntimeStyle(spec, visualRatio) {
  const r = clamp01(visualRatio);
  const visible = r > 0.02 && spec.activationThreshold <= Math.min(1, 0.18 + r * 0.92);
  const speedFactor = 0.65 + r * 1.15;
  const durationSec = Number((spec.baseDurationSec / speedFactor).toFixed(3));
  const delaySec = Number((spec.delayFrac * durationSec).toFixed(3));
  const brightness = Number((spec.brightness * (0.6 + 0.4 * r)).toFixed(3));
  return { visible, durationSec, delaySec, brightness };
}

/**
 * Paint one frame of the clean-room 6-row pixel-dither lavender/violet mosaic
 * onto the Claude effort canvas. Expects a CSS-pixel-scaled Canvas 2D context.
 */
export function paintClaudeDitherFrame(
  ctx,
  { width, height, fillWidth, energy, flowTime, isDark, reducedMotion }
) {
  ctx.clearRect(0, 0, width, height);
  if (width <= 0 || height <= 0 || fillWidth <= 0) return;

  const clampedFill = Math.min(width, Math.max(0, fillWidth));
  const e = clamp01(energy);
  const t = reducedMotion ? 0 : flowTime;
  const speed = 0.8 + e * 1.4;
  const palette = isDark ? CLAUDE_PALETTE_DARK : CLAUDE_PALETTE_LIGHT;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, clampedFill, height);
  ctx.clip();

  const baseGrad = ctx.createLinearGradient(0, 0, Math.max(1, clampedFill), 0);
  if (isDark) {
    baseGrad.addColorStop(0, "rgba(30, 27, 75, 0.96)");
    baseGrad.addColorStop(0.55, "rgba(76, 29, 149, 0.94)");
    baseGrad.addColorStop(1, "rgba(109, 40, 217, 0.96)");
  } else {
    baseGrad.addColorStop(0, "rgba(224, 231, 255, 0.98)");
    baseGrad.addColorStop(0.55, "rgba(221, 214, 254, 0.98)");
    baseGrad.addColorStop(1, "rgba(196, 181, 253, 0.98)");
  }
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, clampedFill, height);

  const stride = height / CLAUDE_MOSAIC_ROWS;
  const tile = Math.max(2, stride - 1);
  const cols = Math.ceil(clampedFill / stride) + 1;

  for (let row = 0; row < CLAUDE_MOSAIC_ROWS; row += 1) {
    const y = row * stride + 0.5;
    for (let col = 0; col < cols; col += 1) {
      const x = col * stride + 0.5;
      if (x >= clampedFill) continue;

      const h = hash2d(col, row);
      const u = clamp01(x / Math.max(1, width));
      const waveA = 0.5 + 0.5 * Math.sin(col * 0.42 - t * (1.8 * speed) + row * 0.55);
      const waveB = 0.5 + 0.5 * Math.sin(col * 0.19 - t * (0.95 * speed) - row * 0.92 + 1.7);
      const intensity = clamp01(
        0.22 + 0.34 * u + 0.3 * waveA + 0.2 * waveB - 0.16 * (1 - e) + (h - 0.5) * 0.24
      );

      if (intensity < 0.28 + (1 - e) * 0.12 && h < 0.45) continue;

      const stopIdx = Math.min(palette.length - 1, Math.floor(intensity * palette.length));
      const edgeBoost = x + stride >= clampedFill - 6 ? 0.14 : 0;
      const alpha = Math.min(1, (isDark ? 0.42 : 0.48) + intensity * 0.52 + edgeBoost);
      ctx.fillStyle = rgbaCss(palette[stopIdx], alpha);
      ctx.fillRect(x, y, tile, tile);
    }
  }

  const edgeWidth = Math.min(18, clampedFill);
  const bloom = ctx.createLinearGradient(clampedFill - edgeWidth, 0, clampedFill, 0);
  bloom.addColorStop(0, "rgba(255, 255, 255, 0)");
  bloom.addColorStop(1, isDark ? "rgba(243, 232, 255, 0.28)" : "rgba(255, 255, 255, 0.42)");
  ctx.fillStyle = bloom;
  ctx.fillRect(clampedFill - edgeWidth, 0, edgeWidth, height);

  ctx.restore();
}
