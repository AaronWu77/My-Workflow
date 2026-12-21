/**
 * Shared Antigravity-grade Popover Model Picker + 28px Dual-Skin Optical Slider.
 *
 * Follows modern-web-guidance verbatim:
 * - `viewport-aware-dropdowns`: button-revealing-a-button-group via
 *   `popovertarget` + `popover="auto"` (no role="menu", role="menuitem",
 *   aria-haspopup, or commandfor).
 * - `slider`: labeled native `<input type="range">` inside `.effort-capsule-wrap`
 *   syncing --attr-min, --attr-max, --control-value, --slider-visual-ratio,
 *   aria-valuetext, and visible label in place (zero tick-button row).
 * - `content-first-noise-reduction`: secondary presets & custom ID input live
 *   inside collapsible `<details class="picker-more">`.
 *
 * Zero innerHTML: all DOM/SVG/canvas nodes are built strictly via `el(...)` and `createElementNS`.
 */
import { renderVendorIcon } from "./icons.js";
import {
  SLIDER_DRAG_TAP_THRESHOLD_PX,
  SLIDER_KNOB_INSET_PX,
  SLIDER_MAX_GLOW_DURATION_MS,
  SLIDER_RISE_DURATION_MS,
  SLIDER_SNAP_EPS,
  SLIDER_STAR_COUNT,
  buildStarfieldSpecs,
  computeEffortFillGradient,
  computeEffortValueStyle,
  computeStarRuntimeStyle,
  effortVisualState,
  indexFromRatio,
  hysteresisIndex,
  knobTranslateXPx,
  paintClaudeDitherFrame,
  ratioFromIndex,
  ratioFromTrackX,
  resolveReleaseIndex,
  resolveSliderSkin,
  stepCatchupMotion
} from "./slider-engine.js";

const STAR_SPECS = buildStarfieldSpecs(SLIDER_STAR_COUNT);
const SLIDER_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown"
]);
const IDLE_CANVAS_FRAME_INTERVAL_MS = 32;

function defaultNowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/** Centralized DOM/browser capability boundary for theme, motion, and DPR. */
export function readEnvironmentState(doc, win) {
  const explicitTheme = doc?.documentElement?.getAttribute?.("data-theme") || "";
  const isDark =
    explicitTheme === "dark"
      ? true
      : explicitTheme === "light"
        ? false
        : Boolean(win?.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  const reducedMotion = Boolean(win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  const rawDpr = Number(win?.devicePixelRatio);
  const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(rawDpr, 3) : 1;
  return { isDark, reducedMotion, dpr };
}

function setClassToken(node, token, enabled) {
  const parts = String(node.className || "")
    .split(/\s+/)
    .filter((p) => p && p !== token);
  if (enabled) parts.push(token);
  node.className = parts.join(" ");
}

function syncCapsuleCssVars(wrapEl, minVal, maxVal, curVal) {
  wrapEl.style.setProperty("--attr-min", String(minVal));
  wrapEl.style.setProperty("--attr-max", String(maxVal));
  wrapEl.style.setProperty("--control-value", String(curVal));
}

function applyTransitionClasses(valueTextEl, remRiseMs, remGlowMs) {
  const rising = remRiseMs > 16;
  const glowing = remGlowMs > 16;
  setClassToken(valueTextEl, "is-rising", rising);
  setClassToken(valueTextEl, "is-glowing", glowing);
  if (rising && glowing) {
    const dRise = Math.max(0, Math.round(SLIDER_RISE_DURATION_MS - remRiseMs));
    const dGlow = Math.max(0, Math.round(SLIDER_MAX_GLOW_DURATION_MS - remGlowMs));
    valueTextEl.style.setProperty("animation-delay", `-${dRise}ms, -${dGlow}ms`);
    valueTextEl.style.setProperty("--slider-glow-delay", `-${dGlow}ms`);
  } else if (rising) {
    const dRise = Math.max(0, Math.round(SLIDER_RISE_DURATION_MS - remRiseMs));
    valueTextEl.style.setProperty("animation-delay", `-${dRise}ms`);
    valueTextEl.style.removeProperty("--slider-glow-delay");
  } else if (glowing) {
    const dGlow = Math.max(0, Math.round(SLIDER_MAX_GLOW_DURATION_MS - remGlowMs));
    valueTextEl.style.setProperty("animation-delay", `-${dGlow}ms`);
    valueTextEl.style.setProperty("--slider-glow-delay", `-${dGlow}ms`);
  } else {
    valueTextEl.style.removeProperty("animation-delay");
    valueTextEl.style.removeProperty("--slider-glow-delay");
  }
}

export function renderModelPickerPopover({
  el,
  doc = document,
  id,
  triggerFocusKey,
  ariaLabel,
  selectedSummary,
  groups = [],
  moreSection = null,
  sliderSpec = null,
  disabled = false,
  renderToken = 0,
  onToggle = () => {},
  onEscape = () => {},
  onRefresh = null,
  onSelectItem = () => {},
  onSelectEffort = () => {},
  onSliderDragState = () => {},
  runtimeState = null,
  registerSliderHandle = null,
  nowFn = defaultNowMs
}) {
  const triggerBtn = el(
    "button",
    {
      type: "button",
      className: `model-picker-trigger${selectedSummary?.hasWarning ? " has-warning" : ""}`,
      popovertarget: id,
      "data-focus-key": triggerFocusKey,
      "aria-label": ariaLabel,
      disabled
    },
    el(
      "span",
      {
        className: `picker-vendor-mark ${selectedSummary?.vendorClass || "vendor-antigravity"}`,
        "aria-hidden": "true"
      },
      renderVendorIcon(doc, selectedSummary?.iconKey || "custom", { size: 18 })
    ),
    el(
      "span",
      { className: "picker-trigger-label" },
      el("span", { className: "picker-trigger-title", textContent: selectedSummary?.title || "" }),
      selectedSummary?.subtitle
        ? el("span", { className: "picker-trigger-sub", textContent: selectedSummary.subtitle })
        : null
    ),
    selectedSummary?.effortLabel
      ? el("span", {
          className: `picker-effort-inline${selectedSummary.effortMuted ? " is-muted" : ""}`,
          textContent: selectedSummary.effortLabel
        })
      : null,
    el(
      "span",
      { className: "picker-chevron", "aria-hidden": "true" },
      renderVendorIcon(doc, "chevron", { size: 14 })
    )
  );

  const popoverHeader = el(
    "div",
    { className: "picker-header" },
    el("span", { className: "picker-header-title", textContent: "模型" }),
    onRefresh
      ? el(
          "button",
          {
            type: "button",
            className: "picker-refresh-btn",
            "data-focus-key": `${triggerFocusKey}:refresh`,
            "aria-label": "刷新模型列表",
            title: "刷新模型列表",
            disabled,
            onclick: () => onRefresh()
          },
          renderVendorIcon(doc, "refresh", { size: 14 })
        )
      : null
  );

  const groupNodes = groups.map((group) =>
    el(
      "div",
      { className: "picker-group" },
      el("div", { className: "picker-group-header", textContent: group.label }),
      el(
        "div",
        { className: "picker-group-items" },
        group.items.map((item) => renderOptionButton(el, doc, item, disabled, onSelectItem))
      )
    )
  );

  let moreNode = null;
  if (moreSection) {
    const moreDetails = el(
      "details",
      {
        className: "picker-more",
        open: Boolean(moreSection.open),
        ontoggle: (ev) => {
          moreSection.onToggle?.(Boolean(ev?.currentTarget?.open), ev);
        }
      },
      el(
        "summary",
        { className: "picker-more-summary" },
        el("span", { textContent: moreSection.label || "更多选项 / 自定义模型 ID" })
      ),
      el(
        "div",
        { className: "picker-more-body" },
        Array.isArray(moreSection.presets) && moreSection.presets.length > 0
          ? el(
              "div",
              { className: "picker-more-presets" },
              moreSection.presets.map((item) => renderOptionButton(el, doc, item, disabled, onSelectItem))
            )
          : null,
        el(
          "div",
          { className: "picker-more-custom" },
          el("label", {
            for: moreSection.inputId,
            className: "field-label",
            textContent: "自定义模型 ID"
          }),
          el(
            "div",
            { className: "custom-row" },
            el("input", {
              id: moreSection.inputId,
              type: "text",
              className: "text-input",
              "data-focus-key": moreSection.inputFocusKey || "swarm:custom-input",
              placeholder: moreSection.placeholder || "输入模型 ID，如 gemini-helium-high",
              autocorrect: "off",
              autocapitalize: "none",
              spellcheck: "false",
              value: moreSection.customInput || "",
              disabled,
              oninput: (e) => moreSection.onInput?.(e.target.value),
              onkeydown: (e) => {
                if (e.key === "Enter" && !e.isComposing) {
                  e.preventDefault?.();
                  moreSection.onApply?.(e.target.value);
                }
              }
            }),
            el("button", {
              type: "button",
              className: "btn primary",
              "data-focus-key": moreSection.applyFocusKey || "swarm:custom-apply",
              disabled,
              textContent: "应用",
              onclick: () => moreSection.onApply?.()
            })
          )
        )
      )
    );
    moreDetails._renderToken = renderToken;
    moreNode = moreDetails;
  }

  let sliderFooter = null;
  if (sliderSpec && Array.isArray(sliderSpec.steps) && sliderSpec.steps.length > 0) {
    const win = doc?.defaultView || (typeof window !== "undefined" ? window : null);
    const reqFrame = typeof win?.requestAnimationFrame === "function" ? (cb) => win.requestAnimationFrame(cb) : null;
    const cancelFrame = typeof win?.cancelAnimationFrame === "function" ? (fid) => win.cancelAnimationFrame(fid) : () => {};

    const steps = sliderSpec.steps;
    const maxIdx = steps.length - 1;
    const foundIdx = steps.findIndex((s) => s.value === sliderSpec.activeValue);
    const activeIndex = foundIdx >= 0 ? foundIdx : 0;
    const activeStep = steps[activeIndex];
    const sliderId = `${id}-effort-slider`;
    const isSingleStep = steps.length <= 1;
    const bindingKey = sliderSpec.bindingKey ?? null;
    const skin = resolveSliderSkin(sliderSpec.skin || sliderSpec.iconKey || selectedSummary?.iconKey);

    const committedIndex = activeIndex;
    let detentIndex = activeIndex;
    let visualRatio = isSingleStep ? 0.5 : ratioFromIndex(activeIndex, steps.length);
    let pointerMode = "idle"; // "idle" | "dragging" | "settling"
    let activePointerId = null;
    let lastReleasedIndex = null;
    let pendingFinalIndex = null;
    let gestureToken = 0;
    let dragStartX = 0;
    let didDragBeyondTap = false;
    let cachedRect = null;
    let dragTargetRatio = visualRatio;
    let dragRafId = null;
    let dragLastTs = 0;
    let settleRafId = null;
    let settleLastTs = 0;
    let idleCanvasRafId = null;
    let idleCanvasLastTs = 0;
    let openMeasureRafId = null;
    let feedbackTimer = null;
    let isOpen = false;
    let isHidden = false;
    let isDisposed = false;
    let lastStarBand = -1;
    let env = readEnvironmentState(doc, win);
    let flowTime = Number(runtimeState?.canvasClock?.get(id) || 0);
    let canvasCssW = 0;
    let canvasCssH = 0;
    let canvasDpr = 0;

    const valueTextEl = el("span", {
      className: "picker-slider-value",
      textContent: activeStep.label
    });

    const dotNodes = steps.map((step, idx) => {
      const dot = el("span", {
        className: "effort-capsule-dot",
        "data-effort-value": step.value,
        "data-step-index": String(idx)
      });
      const leftExpr = isSingleStep
        ? "50%"
        : `calc(14px + (100% - 28px) * ${idx / maxIdx})`;
      dot.style.setProperty("left", leftExpr);
      return dot;
    });

    let starNodes = [];
    let starDotNodes = [];
    let energyNode = null;
    let starsContainer = null;
    let canvasEl = null;

    if (skin === "starfield") {
      energyNode = el(
        "div",
        { className: "effort-capsule-energy" },
        el("div", { className: "effort-capsule-sweep" })
      );
      starNodes = STAR_SPECS.map((spec) => {
        const dotEl = el("span", { className: "effort-star-dot" });
        const starEl = el("span", { className: "effort-star" }, dotEl);
        starEl.style.setProperty("top", `${spec.topPct}%`);
        starDotNodes.push(dotEl);
        return starEl;
      });
      starsContainer = el("div", { className: "effort-capsule-stars" }, starNodes);
    } else {
      canvasEl = el("canvas", { className: "effort-claude-canvas" });
    }

    const knobEl = el(
      "div",
      { className: "effort-capsule-knob", "aria-hidden": "true" },
      el("span", { className: "effort-knob-notch" })
    );

    const sliderInput = el("input", {
      type: "range",
      id: sliderId,
      className: `effort-range-slider${isSingleStep ? " is-single-step" : ""}`,
      "data-focus-key": `${triggerFocusKey}:slider`,
      min: "0",
      max: String(maxIdx),
      step: "1",
      value: String(activeIndex),
      "aria-valuetext": activeStep.label,
      disabled: disabled || isSingleStep,
      onpointerdown: handlePointerDown,
      onpointermove: handlePointerMove,
      onpointerup: handlePointerUp,
      onpointercancel: handlePointerCancel,
      onlostpointercapture: handleLostPointerCapture,
      onkeydown: handleKeyDown,
      oninput: handleNativeInput,
      onchange: handleNativeChange
    });

    const capsuleWrap = el(
      "div",
      {
        className: `effort-capsule-wrap${isSingleStep ? " is-single-step" : ""}`,
        "data-slider-skin": skin
      },
      el(
        "div",
        { className: "effort-capsule-visual", "aria-hidden": "true" },
        el("div", { className: "effort-capsule-fill" }),
        energyNode,
        starsContainer,
        canvasEl,
        el("div", { className: "effort-capsule-dots" }, dotNodes)
      ),
      knobEl,
      sliderInput
    );

    sliderFooter = el(
      "div",
      { className: "picker-slider-footer" },
      el(
        "div",
        { className: "picker-slider-head" },
        el("label", { for: sliderId, className: "picker-slider-label", textContent: "推理等级" }),
        valueTextEl
      ),
      capsuleWrap,
      sliderSpec.note
        ? el("div", { className: "picker-slider-note", textContent: sliderSpec.note })
        : null
    );

    function measureTrackWidth() {
      if (cachedRect && cachedRect.width > 0) return cachedRect.width;
      if (typeof capsuleWrap.getBoundingClientRect !== "function") return 0;
      const rect = capsuleWrap.getBoundingClientRect();
      return rect && Number.isFinite(rect.width) && rect.width > 0 ? rect.width : 0;
    }

    function clearKnobInlineTransform() {
      knobEl.style.removeProperty("left");
      knobEl.style.removeProperty("transform");
    }

    function applyKnobTransform(ratio) {
      const trackWidth = measureTrackWidth();
      if (trackWidth > 0) {
        const xPx = knobTranslateXPx(ratio, trackWidth, SLIDER_KNOB_INSET_PX);
        knobEl.style.setProperty("left", "0px");
        knobEl.style.setProperty("transform", `translate3d(${xPx.toFixed(1)}px, 0, 0)`);
      }
    }

    function syncStarfield(ratio) {
      if (skin !== "starfield") return;
      const band = Math.round(ratio * 50);
      if (band === lastStarBand) return;
      lastStarBand = band;
      for (let i = 0; i < STAR_SPECS.length; i += 1) {
        const st = computeStarRuntimeStyle(STAR_SPECS[i], ratio);
        if (st.visible) {
          starNodes[i].style.removeProperty("display");
          starNodes[i].style.setProperty("animation-duration", `${st.durationSec}s`);
          starNodes[i].style.setProperty("animation-delay", `${st.delaySec}s`);
          starDotNodes[i].style.setProperty("--star-b", String(st.brightness));
        } else {
          starNodes[i].style.setProperty("display", "none");
        }
      }
    }

    function paintClaudeNow() {
      if (skin !== "claude" || !canvasEl || !isOpen || isDisposed) return;
      if (typeof capsuleWrap.getBoundingClientRect !== "function") return;
      const rect = capsuleWrap.getBoundingClientRect();
      if (!rect || rect.width < 4 || rect.height < 4) {
        if (reqFrame && openMeasureRafId === null && !isHidden) {
          openMeasureRafId = reqFrame(() => {
            openMeasureRafId = null;
            paintClaudeNow();
          });
        }
        return;
      }
      env = readEnvironmentState(doc, win);
      if (rect.width !== canvasCssW || rect.height !== canvasCssH || env.dpr !== canvasDpr) {
        canvasCssW = rect.width;
        canvasCssH = rect.height;
        canvasDpr = env.dpr;
        canvasEl.width = Math.max(1, Math.round(canvasCssW * canvasDpr));
        canvasEl.height = Math.max(1, Math.round(canvasCssH * canvasDpr));
        canvasEl.style.setProperty("width", `${canvasCssW}px`);
        canvasEl.style.setProperty("height", `${canvasCssH}px`);
      }
      const ctx = typeof canvasEl.getContext === "function" ? canvasEl.getContext("2d") : null;
      if (!ctx) return;
      ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
      const fillWidth = knobTranslateXPx(visualRatio, canvasCssW, SLIDER_KNOB_INSET_PX);
      const { energy } = effortVisualState(visualRatio, isSingleStep);
      paintClaudeDitherFrame(ctx, {
        width: canvasCssW,
        height: canvasCssH,
        fillWidth,
        energy,
        flowTime,
        isDark: env.isDark,
        reducedMotion: env.reducedMotion
      });
    }

    function applyDiscreteDisplay(idx) {
      const step = steps[idx];
      const isMax = !isSingleStep && idx === maxIdx;
      sliderInput.value = String(idx);
      syncCapsuleCssVars(capsuleWrap, 0, maxIdx, idx);
      sliderInput.setAttribute("aria-valuetext", step.label);
      valueTextEl.textContent = step.label;
      sliderFooter.setAttribute("data-is-max", isMax ? "true" : "false");
      capsuleWrap.setAttribute("data-is-max", isMax ? "true" : "false");
      return { index: idx, step };
    }

    function applyVisualFrame(ratio, idx, { useKnobTransform = false } = {}) {
      const { step } = applyDiscreteDisplay(idx);
      const vis = effortVisualState(ratio, isSingleStep);
      const valueStyle = computeEffortValueStyle(vis.ratio, env.isDark);
      capsuleWrap.style.setProperty("--slider-visual-ratio", vis.ratio.toFixed(6));
      capsuleWrap.style.setProperty("--slider-energy", vis.energy.toFixed(4));
      capsuleWrap.style.setProperty("--slider-fill-bg", computeEffortFillGradient(vis.ratio));
      capsuleWrap.style.setProperty("--slider-star-opacity", vis.starOpacity.toFixed(4));
      capsuleWrap.setAttribute("data-energy-active", String(vis.energyActive));
      valueTextEl.style.setProperty("color", valueStyle.color);
      valueTextEl.style.setProperty("--slider-glow-color", valueStyle.glowColor);

      for (let i = 0; i < dotNodes.length; i += 1) {
        const dotRatio = isSingleStep ? 0.5 : i / maxIdx;
        const isFilled = isSingleStep || dotRatio <= vis.ratio + 1e-4;
        const isAct = i === idx;
        dotNodes[i].className = `effort-capsule-dot${isFilled ? " is-filled" : ""}${isAct ? " is-active" : ""}`;
      }

      if (skin === "starfield") {
        syncStarfield(vis.ratio);
      } else {
        paintClaudeNow();
      }

      if (useKnobTransform) {
        applyKnobTransform(vis.ratio);
      } else {
        clearKnobInlineTransform();
      }
      return step;
    }

    function clearFeedbackTimer() {
      if (feedbackTimer !== null) {
        clearTimeout(feedbackTimer);
        feedbackTimer = null;
      }
    }

    function scheduleFeedbackClear(remRiseMs, remGlowMs) {
      clearFeedbackTimer();
      const maxRem = Math.max(remRiseMs, remGlowMs);
      if (maxRem <= 16) return;
      feedbackTimer = setTimeout(() => {
        feedbackTimer = null;
        if (isDisposed) return;
        const entry = runtimeState?.transitions?.get(id);
        if (entry && entry.bindingKey === bindingKey) {
          const now = nowFn();
          const r = entry.riseUntilMs - now;
          const g = entry.maxGlowUntilMs - now;
          if (r > 16 || g > 16) {
            applyTransitionClasses(valueTextEl, r, g);
            scheduleFeedbackClear(r, g);
            return;
          }
          runtimeState.transitions.delete(id);
        }
        applyTransitionClasses(valueTextEl, 0, 0);
      }, Math.ceil(maxRem) + 16);
    }

    function recordTransitionFeedback(newIdx, prevIdx, { preserveExistingIfSame = false } = {}) {
      const now = nowFn();
      const existing = runtimeState?.transitions?.get(id);
      const wantsMaxGlow = !isSingleStep && newIdx === maxIdx && newIdx !== prevIdx;
      if (
        preserveExistingIfSame &&
        existing &&
        bindingKey &&
        existing.bindingKey === bindingKey &&
        existing.riseUntilMs > now
      ) {
        const nextMaxGlowUntilMs =
          wantsMaxGlow && existing.maxGlowUntilMs <= now
            ? now + SLIDER_MAX_GLOW_DURATION_MS
            : existing.maxGlowUntilMs;
        if (nextMaxGlowUntilMs !== existing.maxGlowUntilMs) {
          runtimeState.transitions.set(id, {
            bindingKey,
            riseUntilMs: existing.riseUntilMs,
            maxGlowUntilMs: nextMaxGlowUntilMs
          });
        }
        const remRise = existing.riseUntilMs - now;
        const remGlow = nextMaxGlowUntilMs - now;
        applyTransitionClasses(valueTextEl, remRise, remGlow);
        scheduleFeedbackClear(remRise, remGlow);
        return;
      }
      const riseUntilMs = now + SLIDER_RISE_DURATION_MS;
      const maxGlowUntilMs = wantsMaxGlow ? now + SLIDER_MAX_GLOW_DURATION_MS : 0;
      if (runtimeState?.transitions && bindingKey) {
        runtimeState.transitions.set(id, { bindingKey, riseUntilMs, maxGlowUntilMs });
      }
      const remRise = riseUntilMs - now;
      const remGlow = maxGlowUntilMs - now;
      applyTransitionClasses(valueTextEl, remRise, remGlow);
      scheduleFeedbackClear(remRise, remGlow);
    }

    function hydrateMountTransition() {
      const entry = runtimeState?.transitions?.get(id);
      if (!entry) return;
      if (!bindingKey || entry.bindingKey !== bindingKey) {
        runtimeState.transitions.delete(id);
        return;
      }
      const now = nowFn();
      const remRise = entry.riseUntilMs - now;
      const remGlow = entry.maxGlowUntilMs - now;
      if (remRise <= 16 && remGlow <= 16) {
        runtimeState.transitions.delete(id);
        applyTransitionClasses(valueTextEl, 0, 0);
        return;
      }
      applyTransitionClasses(valueTextEl, remRise, remGlow);
      scheduleFeedbackClear(remRise, remGlow);
    }

    function stopDragRaf() {
      if (dragRafId !== null) {
        cancelFrame(dragRafId);
        dragRafId = null;
      }
    }

    function stopSettleRaf() {
      if (settleRafId !== null) {
        cancelFrame(settleRafId);
        settleRafId = null;
      }
    }

    function stopIdleCanvasLoop() {
      if (idleCanvasRafId !== null) {
        cancelFrame(idleCanvasRafId);
        idleCanvasRafId = null;
      }
    }

    function stopOpenMeasureRaf() {
      if (openMeasureRafId !== null) {
        cancelFrame(openMeasureRafId);
        openMeasureRafId = null;
      }
    }

    function syncIdleCanvasLoop() {
      const shouldRun =
        skin === "claude" &&
        isOpen &&
        !isHidden &&
        !isDisposed &&
        !env.reducedMotion &&
        pointerMode === "idle" &&
        reqFrame !== null;
      if (!shouldRun) {
        stopIdleCanvasLoop();
        return;
      }
      if (idleCanvasRafId !== null) return;
      idleCanvasLastTs = nowFn();
      const tick = (ts) => {
        idleCanvasRafId = null;
        if (isDisposed || !isOpen || isHidden || env.reducedMotion || pointerMode !== "idle") return;
        const now = Number.isFinite(ts) ? ts : nowFn();
        const elapsedMs = now - idleCanvasLastTs;
        if (elapsedMs >= IDLE_CANVAS_FRAME_INTERVAL_MS) {
          flowTime += Math.min(0.1, elapsedMs / 1000);
          idleCanvasLastTs = now;
          runtimeState?.canvasClock?.set(id, flowTime);
          paintClaudeNow();
        }
        idleCanvasRafId = reqFrame(tick);
      };
      idleCanvasRafId = reqFrame(tick);
    }

    function resetToIdle() {
      stopDragRaf();
      stopSettleRaf();
      pointerMode = "idle";
      activePointerId = null;
      lastReleasedIndex = null;
      pendingFinalIndex = null;
      didDragBeyondTap = false;
      cachedRect = null;
      capsuleWrap.removeAttribute("data-dragging");
      clearKnobInlineTransform();
      syncIdleCanvasLoop();
    }

    function releaseCaptureIfHeld(ptrId) {
      if (ptrId === null || ptrId === undefined) return;
      if (typeof sliderInput.releasePointerCapture !== "function") return;
      if (typeof sliderInput.hasPointerCapture === "function" && !sliderInput.hasPointerCapture(ptrId)) {
        return;
      }
      sliderInput.releasePointerCapture(ptrId);
    }

    function startDragRaf() {
      if (!reqFrame || dragRafId !== null) return;
      dragLastTs = nowFn();
      const tick = (ts) => {
        dragRafId = null;
        if (isDisposed || pointerMode !== "dragging") return;
        const now = Number.isFinite(ts) ? ts : nowFn();
        const dt = Math.max(0.001, Math.min(0.1, (now - dragLastTs) / 1000));
        dragLastTs = now;
        if (skin === "claude" && !env.reducedMotion) {
          flowTime += dt;
          runtimeState?.canvasClock?.set(id, flowTime);
        }
        let done;
        if (didDragBeyondTap) {
          visualRatio = dragTargetRatio;
          done = true;
        } else {
          const next = stepCatchupMotion(visualRatio, dragTargetRatio, dt, { stiffness: 36 });
          visualRatio = next.value;
          done = next.done;
        }
        applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: true });
        if (!done || (skin === "claude" && !env.reducedMotion)) {
          dragRafId = reqFrame(tick);
        }
      };
      dragRafId = reqFrame(tick);
    }

    function finishSettlement() {
      if (pointerMode !== "settling") return;
      const finalIdx = pendingFinalIndex;
      const token = gestureToken;
      const targetRatio = ratioFromIndex(finalIdx, steps.length);
      visualRatio = targetRatio;
      detentIndex = finalIdx;
      applyVisualFrame(visualRatio, finalIdx, { useKnobTransform: false });
      resetToIdle();
      if (finalIdx !== null && finalIdx !== committedIndex) {
        recordTransitionFeedback(finalIdx, committedIndex, { preserveExistingIfSame: true });
        const step = steps[finalIdx];
        onSliderDragState("change", {
          sliderId,
          popoverId: id,
          bindingKey,
          token,
          mode: "pointer",
          value: step.value,
          commit: () => onSelectEffort(step.value)
        });
      } else {
        onSliderDragState("cancel", {
          popoverId: id,
          bindingKey,
          token,
          mode: "pointer",
          reason: "settled-unchanged"
        });
      }
    }

    function startSettleRaf(targetRatio) {
      stopSettleRaf();
      settleLastTs = nowFn();
      const tick = (ts) => {
        settleRafId = null;
        if (isDisposed || pointerMode !== "settling") return;
        const now = Number.isFinite(ts) ? ts : nowFn();
        const dt = Math.max(0.001, Math.min(0.1, (now - settleLastTs) / 1000));
        settleLastTs = now;
        if (skin === "claude" && !env.reducedMotion) {
          flowTime += dt;
          runtimeState?.canvasClock?.set(id, flowTime);
        }
        const next = stepCatchupMotion(visualRatio, targetRatio, dt, { stiffness: 48 });
        visualRatio = next.value;
        if (next.done) {
          finishSettlement();
          return;
        }
        applyVisualFrame(visualRatio, pendingFinalIndex, { useKnobTransform: true });
        settleRafId = reqFrame(tick);
      };
      settleRafId = reqFrame(tick);
    }

    function interrupt(reason = "cancel") {
      if (pointerMode === "idle") return;
      const prevMode = pointerMode;
      const token = gestureToken;
      const fallbackIdx = lastReleasedIndex;
      const targetIdx = pendingFinalIndex;
      releaseCaptureIfHeld(activePointerId);
      resetToIdle();

      if (reason === "binding-changed") {
        visualRatio = ratioFromIndex(committedIndex, steps.length);
        detentIndex = committedIndex;
        applyVisualFrame(visualRatio, committedIndex, { useKnobTransform: false });
        onSliderDragState("interrupt", {
          popoverId: id,
          bindingKey,
          token,
          mode: "pointer",
          reason,
          didCommit: false
        });
        return;
      }

      const commitIdx = prevMode === "dragging" ? fallbackIdx : targetIdx;
      if (commitIdx !== null && commitIdx !== committedIndex) {
        visualRatio = ratioFromIndex(commitIdx, steps.length);
        detentIndex = commitIdx;
        applyVisualFrame(visualRatio, commitIdx, { useKnobTransform: false });
        recordTransitionFeedback(commitIdx, committedIndex, { preserveExistingIfSame: true });
        const step = steps[commitIdx];
        onSliderDragState("change", {
          sliderId,
          popoverId: id,
          bindingKey,
          token,
          mode: "pointer",
          reason,
          value: step.value,
          commit: () => onSelectEffort(step.value)
        });
        return;
      }

      visualRatio = ratioFromIndex(committedIndex, steps.length);
      detentIndex = committedIndex;
      applyVisualFrame(visualRatio, committedIndex, { useKnobTransform: false });
      onSliderDragState("interrupt", {
        popoverId: id,
        bindingKey,
        token,
        mode: "pointer",
        reason,
        didCommit: false
      });
    }

    function isAcceptedCustomPointer(ev) {
      if (disabled || isSingleStep) return false;
      if (!ev || typeof ev !== "object") return false;
      if (ev.pointerType === "mouse" && ev.button !== 0) return false;
      if (!Number.isFinite(ev.clientX)) return false;
      if (typeof capsuleWrap.getBoundingClientRect !== "function") return false;
      const rect = capsuleWrap.getBoundingClientRect();
      if (!rect || !Number.isFinite(rect.width) || rect.width <= 0) return false;
      return rect;
    }

    function handlePointerDown(ev) {
      if (isDisposed) return;
      const rect = isAcceptedCustomPointer(ev);
      if (!rect) {
        if (pointerMode !== "idle") return;
        onSliderDragState("pointerdown", { sliderId, popoverId: id, bindingKey, mode: "native" });
        return;
      }
      if (pointerMode === "dragging") {
        // Strictly ignore secondary pointers while a primary pointer owns the drag.
        return;
      }
      if (pointerMode === "settling") {
        stopSettleRaf();
        // Unconditionally record the interrupted settlement target (even if equal to committedIndex).
        lastReleasedIndex = pendingFinalIndex;
      }
      ev.preventDefault?.();
      sliderInput.focus?.({ preventScroll: true });
      stopIdleCanvasLoop();
      activePointerId = ev.pointerId ?? 0;
      if (ev.pointerId !== undefined && typeof sliderInput.setPointerCapture === "function") {
        sliderInput.setPointerCapture(ev.pointerId);
      }
      pointerMode = "dragging";
      cachedRect = rect;
      dragStartX = ev.clientX;
      didDragBeyondTap = false;
      pendingFinalIndex = null;
      gestureToken += 1;
      capsuleWrap.setAttribute("data-dragging", "1");
      onSliderDragState("pointerdown", {
        sliderId,
        popoverId: id,
        bindingKey,
        token: gestureToken,
        mode: "pointer"
      });

      dragTargetRatio = ratioFromTrackX(ev.clientX, rect.left, rect.width, SLIDER_KNOB_INSET_PX);
      const nextIdx = indexFromRatio(dragTargetRatio, steps.length);
      if (nextIdx !== detentIndex) {
        const prevIdx = detentIndex;
        detentIndex = nextIdx;
        recordTransitionFeedback(nextIdx, prevIdx);
      }
      if (env.reducedMotion || !reqFrame) {
        visualRatio = dragTargetRatio;
        applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: true });
      } else {
        applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: true });
        startDragRaf();
      }
    }

    function handlePointerMove(ev) {
      if (isDisposed || pointerMode !== "dragging") return;
      if ((ev?.pointerId ?? 0) !== activePointerId) return;
      if (!Number.isFinite(ev.clientX)) return;
      const rect = cachedRect || capsuleWrap.getBoundingClientRect();
      if (Math.abs(ev.clientX - dragStartX) >= SLIDER_DRAG_TAP_THRESHOLD_PX) {
        didDragBeyondTap = true;
      }
      dragTargetRatio = ratioFromTrackX(ev.clientX, rect.left, rect.width, SLIDER_KNOB_INSET_PX);
      const nextIdx = didDragBeyondTap
        ? hysteresisIndex(detentIndex, dragTargetRatio, steps.length)
        : indexFromRatio(dragTargetRatio, steps.length);
      if (nextIdx !== detentIndex) {
        const prevIdx = detentIndex;
        detentIndex = nextIdx;
        recordTransitionFeedback(nextIdx, prevIdx);
        applyDiscreteDisplay(detentIndex);
      }
      if (env.reducedMotion || !reqFrame) {
        visualRatio = dragTargetRatio;
        applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: true });
      } else {
        startDragRaf();
      }
    }

    function handlePointerUp(ev) {
      if (isDisposed) return;
      if (pointerMode === "idle") {
        onSliderDragState("pointerup", { sliderId, popoverId: id, bindingKey, mode: "native" });
        return;
      }
      if (pointerMode !== "dragging") return;
      if ((ev?.pointerId ?? 0) !== activePointerId) return;

      releaseCaptureIfHeld(activePointerId);
      activePointerId = null;
      stopDragRaf();

      if (Number.isFinite(ev.clientX)) {
        const rect = cachedRect || capsuleWrap.getBoundingClientRect();
        if (Math.abs(ev.clientX - dragStartX) >= SLIDER_DRAG_TAP_THRESHOLD_PX) {
          didDragBeyondTap = true;
        }
        const finalRatio = ratioFromTrackX(ev.clientX, rect.left, rect.width, SLIDER_KNOB_INSET_PX);
        pendingFinalIndex = resolveReleaseIndex({
          startIndex: detentIndex,
          ratio: finalRatio,
          count: steps.length,
          didDragBeyondTap
        });
      } else {
        pendingFinalIndex = detentIndex;
      }

      const finalIdx = pendingFinalIndex;
      if (finalIdx !== detentIndex) {
        const prevIdx = detentIndex;
        detentIndex = finalIdx;
        recordTransitionFeedback(finalIdx, prevIdx);
      }
      const targetRatio = ratioFromIndex(finalIdx, steps.length);
      if (finalIdx === committedIndex && Math.abs(visualRatio - targetRatio) <= SLIDER_SNAP_EPS) {
        visualRatio = targetRatio;
        applyVisualFrame(visualRatio, finalIdx, { useKnobTransform: false });
        const token = gestureToken;
        resetToIdle();
        onSliderDragState("cancel", {
          popoverId: id,
          bindingKey,
          token,
          mode: "pointer",
          reason: "noop-release"
        });
        return;
      }

      pointerMode = "settling";
      capsuleWrap.removeAttribute("data-dragging");
      onSliderDragState("settling", {
        sliderId,
        popoverId: id,
        bindingKey,
        token: gestureToken,
        mode: "pointer"
      });

      if (env.reducedMotion || !reqFrame || Math.abs(visualRatio - targetRatio) <= SLIDER_SNAP_EPS) {
        finishSettlement();
        return;
      }
      startSettleRaf(targetRatio);
    }

    function handlePointerCancel(ev) {
      if (isDisposed) return;
      if (pointerMode === "idle") {
        onSliderDragState("pointercancel", { sliderId, popoverId: id, bindingKey, mode: "native" });
        return;
      }
      if (pointerMode !== "dragging") return;
      if ((ev?.pointerId ?? 0) !== activePointerId) return;
      interrupt("pointercancel");
    }

    function handleLostPointerCapture(ev) {
      // Strictly ignored during "settling" so post-pointerup capture release never aborts glide.
      if (isDisposed || pointerMode !== "dragging") return;
      if ((ev?.pointerId ?? 0) !== activePointerId) return;
      interrupt("lostpointercapture");
    }

    function handleKeyDown(ev) {
      if (isDisposed || !ev || !SLIDER_KEYS.has(ev.key)) return;
      if (pointerMode === "dragging") {
        ev.preventDefault?.();
        return;
      }
      if (pointerMode === "settling") {
        ev.preventDefault?.();
        const baseIdx = pendingFinalIndex;
        let keyTargetIdx = baseIdx;
        if (ev.key === "ArrowLeft" || ev.key === "ArrowDown" || ev.key === "PageDown") {
          keyTargetIdx = Math.max(0, baseIdx - 1);
        } else if (ev.key === "ArrowRight" || ev.key === "ArrowUp" || ev.key === "PageUp") {
          keyTargetIdx = Math.min(maxIdx, baseIdx + 1);
        } else if (ev.key === "Home") {
          keyTargetIdx = 0;
        } else if (ev.key === "End") {
          keyTargetIdx = maxIdx;
        }
        const token = gestureToken;
        visualRatio = ratioFromIndex(keyTargetIdx, steps.length);
        detentIndex = keyTargetIdx;
        applyVisualFrame(visualRatio, keyTargetIdx, { useKnobTransform: false });
        resetToIdle();
        if (keyTargetIdx !== committedIndex) {
          recordTransitionFeedback(keyTargetIdx, committedIndex, { preserveExistingIfSame: true });
          const step = steps[keyTargetIdx];
          onSliderDragState("change", {
            sliderId,
            popoverId: id,
            bindingKey,
            token,
            mode: "pointer",
            reason: "keyboard-during-settle",
            value: step.value,
            commit: () => onSelectEffort(step.value)
          });
        } else {
          onSliderDragState("cancel", {
            popoverId: id,
            bindingKey,
            token,
            mode: "pointer",
            reason: "keyboard-during-settle-noop"
          });
        }
      }
    }

    function handleNativeInput(ev) {
      if (isDisposed || pointerMode !== "idle") return;
      const raw = Number(ev?.target?.value ?? sliderInput.value);
      const nextIdx = Math.max(0, Math.min(maxIdx, Number.isFinite(raw) ? Math.round(raw) : 0));
      if (nextIdx !== detentIndex) {
        const prevIdx = detentIndex;
        detentIndex = nextIdx;
        recordTransitionFeedback(nextIdx, prevIdx);
      }
      visualRatio = isSingleStep ? 0.5 : ratioFromIndex(detentIndex, steps.length);
      const step = applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: false });
      onSliderDragState("input", {
        sliderId,
        popoverId: id,
        bindingKey,
        mode: "native",
        value: step.value,
        label: step.label
      });
    }

    function handleNativeChange(ev) {
      if (isDisposed || pointerMode !== "idle") return;
      const raw = Number(ev?.target?.value ?? sliderInput.value);
      const nextIdx = Math.max(0, Math.min(maxIdx, Number.isFinite(raw) ? Math.round(raw) : 0));
      detentIndex = nextIdx;
      visualRatio = isSingleStep ? 0.5 : ratioFromIndex(detentIndex, steps.length);
      if (nextIdx !== committedIndex) {
        recordTransitionFeedback(nextIdx, committedIndex, { preserveExistingIfSame: true });
      }
      const step = applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: false });
      onSliderDragState("change", {
        sliderId,
        popoverId: id,
        bindingKey,
        mode: "native",
        value: step.value,
        commit: () => onSelectEffort(step.value)
      });
    }

    // Initial frame sync + deadline-based transition restoration across rerenders.
    applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: false });
    hydrateMountTransition();

    const cleanups = [];
    if (typeof registerSliderHandle === "function") {
      const onResize = () => {
        if (isDisposed) return;
        cachedRect = null;
        if (pointerMode !== "idle") {
          applyKnobTransform(visualRatio);
        }
        if (skin === "claude" && isOpen) {
          paintClaudeNow();
        }
      };
      if (typeof win?.ResizeObserver === "function") {
        const ro = new win.ResizeObserver(onResize);
        ro.observe(capsuleWrap);
        cleanups.push(() => ro.disconnect());
      } else if (typeof win?.addEventListener === "function") {
        win.addEventListener("resize", onResize);
        cleanups.push(() => win.removeEventListener?.("resize", onResize));
      }

      const refreshTheme = () => {
        if (isDisposed) return;
        env = readEnvironmentState(doc, win);
        applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: pointerMode !== "idle" });
      };
      if (typeof win?.MutationObserver === "function" && doc?.documentElement) {
        const mo = new win.MutationObserver(refreshTheme);
        mo.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        cleanups.push(() => mo.disconnect());
      }
      const darkMedia = typeof win?.matchMedia === "function" ? win.matchMedia("(prefers-color-scheme: dark)") : null;
      if (darkMedia && typeof darkMedia.addEventListener === "function") {
        darkMedia.addEventListener("change", refreshTheme);
        cleanups.push(() => darkMedia.removeEventListener?.("change", refreshTheme));
      }

      const onMotionChange = () => {
        if (isDisposed) return;
        env = readEnvironmentState(doc, win);
        if (env.reducedMotion) {
          stopIdleCanvasLoop();
          if (pointerMode === "dragging") {
            stopDragRaf();
            visualRatio = dragTargetRatio;
            applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: true });
          } else if (pointerMode === "settling") {
            finishSettlement();
          } else if (skin === "claude" && isOpen) {
            paintClaudeNow();
          }
        } else {
          syncIdleCanvasLoop();
        }
      };
      const motionMedia = typeof win?.matchMedia === "function" ? win.matchMedia("(prefers-reduced-motion: reduce)") : null;
      if (motionMedia && typeof motionMedia.addEventListener === "function") {
        motionMedia.addEventListener("change", onMotionChange);
        cleanups.push(() => motionMedia.removeEventListener?.("change", onMotionChange));
      }

      registerSliderHandle(id, {
        setOpen(nextOpen) {
          if (isDisposed) return;
          const flag = Boolean(nextOpen);
          if (flag === isOpen) return;
          isOpen = flag;
          if (!isOpen) {
            stopOpenMeasureRaf();
            stopIdleCanvasLoop();
            if (pointerMode !== "idle") interrupt("popover-close");
            return;
          }
          env = readEnvironmentState(doc, win);
          applyVisualFrame(visualRatio, detentIndex, { useKnobTransform: pointerMode !== "idle" });
          if (skin === "claude") {
            syncIdleCanvasLoop();
          }
        },
        setHidden(nextHidden) {
          if (isDisposed) return;
          const flag = Boolean(nextHidden);
          if (flag === isHidden) return;
          isHidden = flag;
          if (isHidden) {
            stopOpenMeasureRaf();
            stopIdleCanvasLoop();
            if (pointerMode !== "idle") interrupt("hidden");
            return;
          }
          env = readEnvironmentState(doc, win);
          if (isOpen && skin === "claude") {
            paintClaudeNow();
            syncIdleCanvasLoop();
          }
        },
        interrupt,
        dispose() {
          if (isDisposed) return;
          isDisposed = true;
          clearFeedbackTimer();
          stopDragRaf();
          stopSettleRaf();
          stopIdleCanvasLoop();
          stopOpenMeasureRaf();
          for (const fn of cleanups) fn();
          cleanups.length = 0;
        }
      });
    }
  } else if (sliderSpec?.disabledNote) {
    sliderFooter = el(
      "div",
      { className: "picker-slider-footer is-disabled" },
      el("span", { className: "picker-slider-note", textContent: sliderSpec.disabledNote })
    );
  }

  const popoverEl = el(
    "div",
    {
      id,
      popover: "auto",
      className: "model-picker-popover",
      onbeforetoggle: (ev) => onToggle(id, ev),
      ontoggle: (ev) => onToggle(id, ev),
      onkeydown: (ev) => {
        if (ev?.key === "Escape") {
          onEscape(id, ev);
        }
      }
    },
    popoverHeader,
    el("div", { className: "picker-groups-scroll" }, groupNodes, moreNode),
    sliderFooter
  );
  popoverEl._renderToken = renderToken;

  return el("div", { className: "model-picker-field" }, triggerBtn, popoverEl);
}

function renderOptionButton(el, doc, item, disabled, onSelectItem) {
  return el(
    "button",
    {
      type: "button",
      className: `picker-option${item.selected ? " is-selected" : ""}${item.unavailable ? " is-unavailable" : ""}`,
      "data-focus-key": item.focusKey,
      "data-picker-value": item.value,
      "aria-pressed": item.selected ? "true" : "false",
      disabled: Boolean(disabled || item.disabled),
      onclick: () => onSelectItem(item)
    },
    el(
      "span",
      {
        className: `picker-option-mark ${item.vendorClass || "vendor-antigravity"}`,
        "aria-hidden": "true"
      },
      renderVendorIcon(doc, item.iconKey || "custom", { size: 18 })
    ),
    el(
      "span",
      { className: "picker-option-main" },
      el("span", { className: "picker-option-label", textContent: item.label }),
      item.effortText
        ? el("span", { className: "picker-option-effort", textContent: item.effortText })
        : null,
      item.hint ? el("span", { className: "picker-option-hint", textContent: item.hint }) : null
    ),
    item.selected
      ? el(
          "span",
          { className: "picker-option-check", "aria-hidden": "true" },
          renderVendorIcon(doc, "check", { size: 16 })
        )
      : null
  );
}
