import { App } from "@modelcontextprotocol/ext-apps";
import { TABS, DEFAULT_PROVIDER_PRESETS } from "./settings/constants.js";
import {
  captureFocus,
  createElFactory,
  escapeCss,
  fmtBytes,
  fmtResetCountdown,
  fmtTokenCell,
  fmtTokens,
  formatModelOptionLabel,
  restoreFocus
} from "./settings/format.js";
import {
  assertSettingsPayload,
  assertUsageSnapshot,
  findProvider,
  isSelectableExternalModel,
  parseExternalCodingSpec,
  providerSupportsModel
} from "./settings/validation.js";
import {
  buildRebasedSwarm,
  connectSettingsApp,
  createSettingsController,
  rebaseTargetSettings,
  resolveTargetNativeFamilyEffort,
  syncSettingsTheme
} from "./settings/controller.js";
import { THIRD_PARTY_ICON_ATTRIBUTION } from "./settings/icons.js";
import { createDialogs } from "./settings/dialogs.js";
import { createAppearanceRenderer } from "./settings/render-appearance.js";
import {
  buildCodingPickerModel,
  computeLiveSliderBindingKey,
  createOrchestrationRenderer
} from "./settings/render-orchestration.js";
import { createProvidersRenderer } from "./settings/render-providers.js";
import { createStorageRenderer } from "./settings/render-storage.js";
import { createUpdaterRenderer } from "./settings/render-updater.js";
import { createUsageRenderer } from "./settings/render-usage.js";
import {
  applyAppearanceAttributes,
  bindTileGlintPointer,
  buildDotMatrixBanner,
  buildDotMatrixCanvas,
  buildTopoBackdrop
} from "./visual-primitives.js";

const CLIENT_VERSION = "3.1.0";
const SVG_NS = "http://www.w3.org/2000/svg";

function formatDisplayVersion(version) {
  return String(version).replace(/^(\d+\.\d+)\.0$/, "$1");
}

function buildToolbarIcon(doc, kind) {
  const mk = (tag, attrs, ...kids) => {
    const n = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v !== undefined && v !== null && v !== false) n.setAttribute(k, String(v));
    }
    for (const kid of kids) {
      if (kid) n.append(kid);
    }
    return n;
  };
  const svgAttrs = {
    viewBox: "0 0 24 24",
    width: 16,
    height: 16,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 1.8,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    focusable: "false"
  };
  if (kind === "appearance") {
    return mk(
      "svg",
      svgAttrs,
      mk("circle", { cx: 12, cy: 12, r: 3.2 }),
      mk("path", { d: "M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6" })
    );
  }
  if (kind === "update") {
    return mk(
      "svg",
      svgAttrs,
      mk("path", { d: "M12 3v11" }),
      mk("path", { d: "M7.5 10.5L12 15l4.5-4.5" }),
      mk("path", { d: "M4.5 17.5v1.5a1.5 1.5 0 001.5 1.5h12a1.5 1.5 0 001.5-1.5v-1.5" })
    );
  }
  if (kind === "sync") {
    return mk(
      "svg",
      svgAttrs,
      mk("path", { d: "M20 12a8 8 0 11-2.34-5.66L20 8.5" }),
      mk("path", { d: "M20 4v4.5h-4.5" })
    );
  }
  return mk(
    "svg",
    svgAttrs,
    mk("path", { d: "M4 12a8 8 0 1013.66-5.66L16 8" }),
    mk("path", { d: "M4 7v5h5" }),
    mk("path", { d: "M12 8.5v4l2.5 1.5" })
  );
}

if (typeof globalThis !== "undefined") {
  globalThis.__MY_WORKFLOW_ICON_ATTRIBUTION__ = THIRD_PARTY_ICON_ATTRIBUTION;
}

export {
  TABS,
  DEFAULT_PROVIDER_PRESETS,
  THIRD_PARTY_ICON_ATTRIBUTION,
  fmtTokens,
  fmtTokenCell,
  fmtBytes,
  fmtResetCountdown,
  formatModelOptionLabel,
  assertSettingsPayload,
  assertUsageSnapshot,
  findProvider,
  isSelectableExternalModel,
  parseExternalCodingSpec,
  providerSupportsModel,
  buildRebasedSwarm,
  rebaseTargetSettings,
  resolveTargetNativeFamilyEffort,
  buildCodingPickerModel,
  computeLiveSliderBindingKey,
  createSettingsController,
  connectSettingsApp,
  syncSettingsTheme
};

/**
 * Pure zero-innerHTML DOM renderer for the 3-Tab My Workflow Control Center.
 * Exported for direct testing with createMockDocument().
 */
export function createSettingsRenderer({ rootEl, controller, doc = document }) {
  const el = createElFactory(doc);
  let renderToken = 0;
  let isDisposed = false;
  let isDocumentHidden = Boolean(doc?.hidden);
  let isSyncingDom = false;
  let openPopoverId = null;
  let mountedSliderHandles = new Map();
  const sliderRuntimeState = {
    canvasClock: new Map(),
    transitions: new Map()
  };
  let sliderGesture = {
    phase: "idle",
    mode: "none",
    popoverId: null,
    bindingKey: null,
    token: 0,
    dirty: false
  };
  let pendingRenderAfterDrag = false;
  let sliderPointerUpTimer = null;
  let pickerMoreUserOpen = false;
  let pendingReturnFocusKey = null;
  let deferredFocusKey = null;
  let lastActiveTab = null;
  const jobLogScrollMap = new Map();

  function clearSliderPointerUpTimer() {
    if (sliderPointerUpTimer !== null) {
      clearTimeout(sliderPointerUpTimer);
      sliderPointerUpTimer = null;
    }
  }

  function resetGestureState() {
    clearSliderPointerUpTimer();
    sliderGesture = {
      phase: "idle",
      mode: "none",
      popoverId: null,
      bindingKey: null,
      token: 0,
      dirty: false
    };
  }

  function disposeMountedSliderHandles() {
    const handles = Array.from(mountedSliderHandles.values());
    mountedSliderHandles.clear();
    for (const handle of handles) {
      handle.dispose();
    }
  }

  function activateSliderHandles(activeTab) {
    for (const [id, handle] of mountedSliderHandles) {
      handle.setHidden(isDocumentHidden);
      handle.setOpen(id === openPopoverId && activeTab === "orchestration");
    }
  }

  function handlePopoverToggle(popoverId, ev) {
    if (isDisposed || isSyncingDom) return;
    const target = ev?.currentTarget;
    if (target && target._renderToken !== undefined && target._renderToken !== renderToken) return;
    const nextOpen = ev?.newState ? ev.newState === "open" : Boolean(target?.matches?.(":popover-open"));
    if (ev?.type === "beforetoggle") {
      if (nextOpen) {
        openPopoverId = popoverId;
      } else if (openPopoverId === popoverId) {
        openPopoverId = null;
        pickerMoreUserOpen = false;
      }
      return;
    }
    if (nextOpen) {
      openPopoverId = popoverId;
      const beforeToken = renderToken;
      const otherHandles = Array.from(mountedSliderHandles.entries()).filter(([id]) => id !== popoverId);
      for (const [, handle] of otherHandles) {
        handle.setOpen(false);
      }
      if (renderToken === beforeToken && !isDisposed) {
        const ownHandle = mountedSliderHandles.get(popoverId);
        if (ownHandle) {
          ownHandle.setHidden(isDocumentHidden);
          ownHandle.setOpen(true);
        }
      }
    } else {
      if (openPopoverId === popoverId) {
        openPopoverId = null;
        pickerMoreUserOpen = false;
      }
      mountedSliderHandles.get(popoverId)?.setOpen(false);
    }
  }

  function closePopover(popoverId, returnFocusKey = null) {
    if (isDisposed) return;
    mountedSliderHandles.get(popoverId)?.setOpen(false);
    if (openPopoverId === popoverId) {
      openPopoverId = null;
      pickerMoreUserOpen = false;
    }
    if (returnFocusKey) {
      pendingReturnFocusKey = returnFocusKey;
    }
    const popoverEl = rootEl.querySelector?.(`#${escapeCss(popoverId)}`);
    if (
      popoverEl &&
      popoverEl.isConnected !== false &&
      typeof popoverEl.hidePopover === "function" &&
      popoverEl.matches?.(":popover-open")
    ) {
      isSyncingDom = true;
      try {
        popoverEl.hidePopover();
      } finally {
        isSyncingDom = false;
      }
    }
  }

  function handleSliderDragState(phase, info = {}) {
    if (info.mode === "pointer") {
      if (phase === "pointerdown") {
        clearSliderPointerUpTimer();
        sliderGesture = {
          phase: "dragging",
          mode: "pointer",
          popoverId: info.popoverId ?? null,
          bindingKey: info.bindingKey ?? null,
          token: info.token ?? 0,
          dirty: false
        };
        return;
      }
      if (phase === "settling") {
        if (
          sliderGesture.mode === "pointer" &&
          sliderGesture.popoverId === info.popoverId &&
          sliderGesture.token === info.token
        ) {
          sliderGesture.phase = "settling";
        }
        return;
      }
      if (phase === "change") {
        const matchesToken =
          sliderGesture.mode === "pointer" &&
          sliderGesture.popoverId === info.popoverId &&
          sliderGesture.token === info.token;
        if (matchesToken) {
          resetGestureState();
        }
        const liveKey = computeLiveSliderBindingKey(controller.state, info.popoverId);
        if (info.bindingKey && liveKey === info.bindingKey) {
          info.commit();
        }
        if (
          !isDisposed &&
          info.reason !== "tab-switch" &&
          pendingRenderAfterDrag &&
          sliderGesture.phase === "idle"
        ) {
          pendingRenderAfterDrag = false;
          render();
        }
        return;
      }
      if (phase === "cancel" || phase === "interrupt") {
        if (
          sliderGesture.mode === "pointer" &&
          sliderGesture.popoverId === info.popoverId &&
          sliderGesture.token === info.token
        ) {
          resetGestureState();
        }
        if (
          !isDisposed &&
          info.reason !== "binding-changed" &&
          info.reason !== "tab-switch" &&
          pendingRenderAfterDrag &&
          sliderGesture.phase === "idle"
        ) {
          pendingRenderAfterDrag = false;
          render();
        }
        return;
      }
      return;
    }

    // Native / synthetic mock-DOM slider fallback path (v2.1.0 contract preserved verbatim).
    if (phase === "pointerdown") {
      clearSliderPointerUpTimer();
      sliderGesture = {
        phase: "dragging",
        mode: "native",
        popoverId: info.popoverId ?? null,
        bindingKey: info.bindingKey ?? null,
        token: 0,
        dirty: false
      };
      return;
    }
    if (phase === "input") {
      if (sliderGesture.mode === "native") {
        sliderGesture.dirty = true;
      }
      return;
    }
    if (phase === "pointerup") {
      if (sliderGesture.phase !== "dragging" || sliderGesture.mode !== "native") return;
      if (sliderGesture.dirty) {
        clearSliderPointerUpTimer();
        sliderPointerUpTimer = setTimeout(() => {
          sliderPointerUpTimer = null;
          resetGestureState();
          if (!isDisposed && pendingRenderAfterDrag) {
            pendingRenderAfterDrag = false;
            render();
          }
        }, 0);
      } else {
        resetGestureState();
        if (!isDisposed && pendingRenderAfterDrag) {
          pendingRenderAfterDrag = false;
          render();
        }
      }
      return;
    }
    if (phase === "change") {
      clearSliderPointerUpTimer();
      info.commit();
      resetGestureState();
      if (!isDisposed && pendingRenderAfterDrag) {
        pendingRenderAfterDrag = false;
        render();
      }
      return;
    }
    if (phase === "pointercancel") {
      resetGestureState();
      if (!isDisposed && pendingRenderAfterDrag) {
        pendingRenderAfterDrag = false;
        render();
      }
    }
  }

  function restoreOpenPopover(activeTab) {
    if (!openPopoverId || activeTab !== "orchestration") return;
    const popoverEl = rootEl.querySelector?.(`#${escapeCss(openPopoverId)}`);
    if (!popoverEl || typeof popoverEl.showPopover !== "function" || popoverEl.isConnected === false) return;
    const triggerEl = rootEl.querySelector?.(`[popovertarget="${escapeCss(openPopoverId)}"]`);
    isSyncingDom = true;
    try {
      if (triggerEl) {
        popoverEl.showPopover({ source: triggerEl });
      } else {
        popoverEl.showPopover();
      }
    } finally {
      isSyncingDom = false;
    }
  }

  function captureJobLogScrolls() {
    if (typeof rootEl.querySelectorAll !== "function") return;
    for (const pre of rootEl.querySelectorAll(".detail-log-pre")) {
      const card = pre.closest?.("details");
      if (card && !card.open) continue;
      if (pre.closest?.("[hidden]")) continue;
      const jobId = pre.getAttribute?.("data-job-log-id");
      if (!jobId) continue;
      const maxTop = Math.max(0, (pre.scrollHeight || 0) - (pre.clientHeight || 0));
      const wasNearBottom = maxTop > 0 && maxTop - (pre.scrollTop || 0) <= 24;
      jobLogScrollMap.set(jobId, { scrollTop: pre.scrollTop || 0, wasNearBottom });
    }
  }

  function restoreJobLogScrolls() {
    if (typeof rootEl.querySelectorAll !== "function") return;
    for (const pre of rootEl.querySelectorAll(".detail-log-pre")) {
      const jobId = pre.getAttribute?.("data-job-log-id");
      if (!jobId) continue;
      const saved = jobLogScrollMap.get(jobId);
      if (!saved) continue;
      if (saved.wasNearBottom) {
        pre.scrollTop = pre.scrollHeight || 0;
      } else {
        pre.scrollTop = saved.scrollTop;
      }
    }
  }

  const savePillEl = el("span", {
    className: "save-pill saved",
    role: "status",
    "aria-live": "polite",
    hidden: true,
    "aria-hidden": "true",
    textContent: "已保存"
  });
  const savePillAnchor = el("div", { className: "save-pill-anchor" }, savePillEl);
  const contentHost = el("div", { className: "cc-content-host" });
  let hostMounted = false;

  function updateSavePill(status) {
    const nextClass = `save-pill ${status.key}${status.visible ? " is-visible" : ""}`;
    if (savePillEl.className !== nextClass) {
      savePillEl.className = nextClass;
    }
    if (savePillEl.textContent !== status.label) {
      savePillEl.textContent = status.label;
    }
    savePillEl.hidden = !status.visible;
    if (status.visible) {
      savePillEl.removeAttribute?.("aria-hidden");
    } else {
      savePillEl.setAttribute?.("aria-hidden", "true");
    }
  }

  function syncRootChildren(nodes, incomingHandles) {
    if (openPopoverId && typeof rootEl.querySelector === "function") {
      const mountedPopover = rootEl.querySelector(`#${escapeCss(openPopoverId)}`);
      if (
        mountedPopover &&
        typeof mountedPopover.matches === "function" &&
        !mountedPopover.matches(":popover-open")
      ) {
        openPopoverId = null;
        pickerMoreUserOpen = false;
      }
    }
    captureJobLogScrolls();
    disposeMountedSliderHandles();
    isSyncingDom = true;
    try {
      if (!hostMounted) {
        rootEl.replaceChildren(savePillAnchor, contentHost);
        hostMounted = true;
      }
      contentHost.replaceChildren(...nodes);
    } finally {
      isSyncingDom = false;
    }
    mountedSliderHandles = incomingHandles;
    restoreJobLogScrolls();
  }

  const getRenderToken = () => renderToken;
  const getIsSyncingDom = () => isSyncingDom;

  const { openDeleteProviderDialog, openProviderEditorDialog } = createDialogs({
    el,
    doc,
    rootEl,
    controller,
    onAfterError: () => render()
  });

  const renderOrchestrationPanel = createOrchestrationRenderer({
    el,
    doc,
    rootEl,
    controller,
    getRenderToken,
    onPopoverToggle: handlePopoverToggle,
    onPopoverEscape: (id) => closePopover(id),
    closePopover,
    onSliderDragState: handleSliderDragState,
    getPickerMoreOpen: () => pickerMoreUserOpen,
    setPickerMoreOpen: (nextOpen) => {
      pickerMoreUserOpen = Boolean(nextOpen);
    },
    sliderRuntimeState
  });

  const renderProvidersPanel = createProvidersRenderer({
    el,
    doc,
    controller,
    openProviderEditorDialog,
    openDeleteProviderDialog,
    onAfterError: () => render()
  });

  const renderStorageSection = createStorageRenderer({
    el,
    doc,
    controller
  });

  const renderAppearanceDrawer = createAppearanceRenderer({
    el,
    doc,
    controller
  });

  const renderUpdaterDrawer = createUpdaterRenderer({
    el,
    doc,
    controller
  });

  const renderUsagePanel = createUsageRenderer({
    el,
    doc,
    controller,
    getRenderToken,
    getIsSyncingDom,
    renderStorageSection
  });

  const unbindGlint = bindTileGlintPointer(
    rootEl,
    doc?.defaultView || (typeof window !== "undefined" ? window : null)
  );

  function render() {
    if (isDisposed) return;
    const st = controller.state;

    // Pre-deferral live binding validation and tab-switch check.
    if (sliderGesture.phase !== "idle") {
      const liveKey = computeLiveSliderBindingKey(st, sliderGesture.popoverId);
      if (liveKey !== sliderGesture.bindingKey) {
        pendingRenderAfterDrag = false;
        const preToken = renderToken;
        const activeHandle = mountedSliderHandles.get(sliderGesture.popoverId);
        if (sliderGesture.mode === "pointer" && activeHandle) {
          activeHandle.interrupt("binding-changed");
        }
        if (sliderGesture.phase !== "idle") {
          resetGestureState();
        }
        if (renderToken !== preToken || isDisposed) return;
      } else if (st.activeTab !== "orchestration") {
        pendingRenderAfterDrag = false;
        const preToken = renderToken;
        const activeHandle = mountedSliderHandles.get(sliderGesture.popoverId);
        if (sliderGesture.mode === "pointer" && activeHandle) {
          activeHandle.interrupt("tab-switch");
        }
        if (sliderGesture.phase !== "idle") {
          resetGestureState();
        }
        if (renderToken !== preToken || isDisposed) return;
      }
    }

    if (sliderGesture.phase !== "idle") {
      pendingRenderAfterDrag = true;
      return;
    }

    renderToken += 1;
    const savedFocus = captureFocus(rootEl, doc);
    const incomingSliderHandles = new Map();
    const registerSliderHandle = (popoverId, handle) => {
      incomingSliderHandles.set(popoverId, handle);
    };
    if (lastActiveTab !== null && st.activeTab !== lastActiveTab) {
      deferredFocusKey = null;
    }
    lastActiveTab = st.activeTab;
    if (st.activeTab !== "orchestration") {
      openPopoverId = null;
      pickerMoreUserOpen = false;
      pendingReturnFocusKey = null;
    }
    const status = controller.getSaveStatus();
    updateSavePill(status);
    const appearance = applyAppearanceAttributes(doc, st.draftSettings?.appearance);
    const showTopo = appearance.backgroundEffect === "topo-contour";
    const hasUpdateDot = Boolean(st.updateInfo?.updateAvailable);

    const header = el(
      "header",
      { className: "settings-header omt-hero" },
      el(
        "div",
        { className: "omt-hero-banner" },
        buildDotMatrixBanner(doc, "MY WORKFLOW", {
          cols: 0,
          rows: 5,
          ariaLabel: "MY WORKFLOW",
          className: "omt-dotmatrix"
        }),
        buildDotMatrixBanner(doc, `V${formatDisplayVersion(CLIENT_VERSION)}`, {
          cols: 0,
          rows: 5,
          cell: 3,
          gap: 1,
          tone: "accent",
          ariaLabel: `版本 ${formatDisplayVersion(CLIENT_VERSION)}`,
          className: "omt-dotmatrix-version"
        })
      )
    );

    const appearanceBtn = el(
      "button",
      {
        type: "button",
        className: `omt-circle-btn${st.appearanceDrawerOpen ? " is-active" : ""}`,
        "data-focus-key": "btn:appearance",
        "aria-label": "外观与材质",
        "aria-pressed": st.appearanceDrawerOpen ? "true" : "false",
        title: "外观与材质",
        onclick: () => controller.toggleAppearanceDrawer()
      },
      buildToolbarIcon(doc, "appearance")
    );

    const updateBtn = el(
      "button",
      {
        type: "button",
        className: `omt-circle-btn${st.updateDrawerOpen ? " is-active" : ""}`,
        "data-focus-key": "btn:update",
        "aria-label": hasUpdateDot ? "检查更新（发现新版本）" : "检查更新",
        "aria-pressed": st.updateDrawerOpen ? "true" : "false",
        title: hasUpdateDot ? "发现新版本，点击查看" : "检查更新",
        onclick: () => controller.toggleUpdateDrawer()
      },
      buildToolbarIcon(doc, "update"),
      hasUpdateDot ? el("span", { className: "omt-notif-dot", "aria-hidden": "true" }) : null
    );

    const syncBtn = el(
      "button",
      {
        type: "button",
        className: "btn omt-circle-btn",
        "data-focus-key": "btn:sync",
        "aria-label": st.syncing ? "同步中" : "同步线路",
        title: st.syncing ? "同步中…" : "同步线路",
        disabled: st.syncing || st.loading,
        onclick: () => void controller.loadSettings()
      },
      buildToolbarIcon(doc, "sync")
    );

    const resetBtn = el(
      "button",
      {
        type: "button",
        className: "btn omt-circle-btn",
        "data-focus-key": "btn:reset",
        "aria-label": "恢复默认设置",
        title: "恢复默认设置",
        disabled: st.loading || st.saving,
        onclick: () => void controller.resetToDefaults()
      },
      buildToolbarIcon(doc, "reset")
    );

    const headerActions = el("div", { className: "header-actions omt-utility-group" }, syncBtn, resetBtn);

    const loadErrorBanner = st.loadError
      ? el(
          "div",
          { className: "error-banner" },
          el("div", { className: "error-banner-title", textContent: "读取设置失败" }),
          el("div", { className: "error-banner-msg", textContent: st.loadError }),
          el(
            "div",
            { className: "error-banner-actions" },
            el("button", {
              type: "button",
              className: "btn danger",
              textContent: "重试加载",
              onclick: () => void controller.loadSettings()
            })
          )
        )
      : null;

    const saveErrorBanner =
      !st.saving && (st.saveError || controller.isDirty())
        ? el(
            "div",
            { className: "error-banner" },
            el("div", { className: "error-banner-title", textContent: "保存失败（未落盘）" }),
            st.saveError ? el("div", { className: "error-banner-msg", textContent: st.saveError }) : null,
            el(
              "div",
              { className: "error-banner-actions" },
              el("button", {
                type: "button",
                className: "btn danger",
                textContent: "重试保存",
                onclick: () => void controller.retrySave()
              }),
              el("button", {
                type: "button",
                className: "btn",
                disabled: !st.savedSettings,
                textContent: "放弃未保存更改",
                onclick: () => controller.discardUnsaved()
              })
            )
          )
        : null;

    if (!st.draftSettings) {
      syncRootChildren(
        [
          el(
            "div",
            { className: "shell omt-shell" },
            showTopo ? buildTopoBackdrop(doc) : null,
            el(
              "div",
              { className: "shell-content" },
              header,
              el("div", { className: "omt-nav-bar" }, el("div", { className: "omt-utility-group" }, appearanceBtn, updateBtn), headerActions),
              renderAppearanceDrawer(st),
              renderUpdaterDrawer(st),
              loadErrorBanner,
              el("div", {
                className: "empty-hint",
                textContent: st.loading ? "正在加载全局设置…" : "暂无可显示的设置数据"
              })
            )
          )
        ],
        new Map()
      );
      restoreFocus(rootEl, savedFocus);
      return;
    }

    const tabButtons = TABS.map((t, idx) => {
      const isSelected = st.activeTab === t.id;
      const btn = el("button", {
        type: "button",
        role: "tab",
        id: `cc-tab-${t.id}`,
        "data-tab-id": t.id,
        "data-focus-key": `tab:${t.id}`,
        "aria-selected": isSelected ? "true" : "false",
        textContent: t.label,
        onclick: (ev) => {
          ev.currentTarget?.scrollIntoView?.({ block: "nearest", inline: "nearest", container: "nearest" });
          controller.setActiveTab(t.id);
        },
        onkeydown: (ev) => {
          let nextIdx = -1;
          if (ev.key === "ArrowRight") nextIdx = (idx + 1) % TABS.length;
          else if (ev.key === "ArrowLeft") nextIdx = (idx - 1 + TABS.length) % TABS.length;
          else if (ev.key === "Home") nextIdx = 0;
          else if (ev.key === "End") nextIdx = TABS.length - 1;
          if (nextIdx >= 0) {
            ev.preventDefault?.();
            const targetTab = TABS[nextIdx];
            controller.setActiveTab(targetTab.id);
            const nextBtn = rootEl.querySelector?.(`[data-focus-key="tab:${targetTab.id}"]`);
            if (nextBtn) {
              nextBtn.focus?.({ preventScroll: true });
              nextBtn.scrollIntoView?.({ block: "nearest", inline: "nearest", container: "nearest" });
            }
          }
        }
      });
      btn.toggleAttribute?.("focusgroupstart", isSelected);
      if (!btn.toggleAttribute && isSelected) {
        btn.setAttribute("focusgroupstart", "");
      }
      return btn;
    });

    const tablist = el(
      "div",
      {
        className: "cc-tablist omt-pill",
        focusgroup: "tablist nomemory",
        role: "tablist",
        "aria-label": "My Workflow 总控中心"
      },
      tabButtons
    );

    const navBar = el(
      "div",
      { className: "omt-nav-bar" },
      el("div", { className: "omt-utility-group" }, appearanceBtn, updateBtn),
      tablist,
      headerActions
    );

    const panels = TABS.map((t) => {
      const isSelected = st.activeTab === t.id;
      const bodyNode =
        t.id === "orchestration"
          ? renderOrchestrationPanel(st, registerSliderHandle)
          : t.id === "providers"
            ? renderProvidersPanel(st)
            : renderUsagePanel(st);

      const panelNode = el(
        "div",
        {
          role: "tabpanel",
          id: `cc-panel-${t.id}`,
          "aria-labelledby": `cc-tab-${t.id}`,
          hidden: isSelected ? false : "until-found"
        },
        bodyNode
      );
      const onBeforeMatch = () => {
        if (controller.state.activeTab !== t.id) {
          controller.setActiveTab(t.id);
        }
      };
      if (typeof panelNode.addEventListener === "function") {
        panelNode.addEventListener("beforematch", onBeforeMatch);
      } else {
        panelNode.onbeforematch = onBeforeMatch;
      }
      return panelNode;
    });

    const tabsWrap = el("div", { className: "cc-tabs-wrap" }, panels);

    syncRootChildren(
      [
        el(
          "div",
          { className: "shell omt-shell" },
          buildDotMatrixCanvas(doc, { id: "cc-dm-bg", width: 1120, height: 920 }),
          showTopo ? buildTopoBackdrop(doc) : null,
          el(
            "div",
            { className: "shell-content" },
            header,
            navBar,
            renderAppearanceDrawer(st),
            renderUpdaterDrawer(st),
            loadErrorBanner,
            saveErrorBanner,
            tabsWrap
          )
        )
      ],
      incomingSliderHandles
    );
    restoreOpenPopover(st.activeTab);
    activateSliderHandles(st.activeTab);
    const desiredFocusKey = pendingReturnFocusKey || savedFocus.activeKey || deferredFocusKey;
    if (pendingReturnFocusKey) {
      pendingReturnFocusKey = null;
    }
    if (savedFocus.activeKey) {
      deferredFocusKey = null;
    }
    const desiredEl =
      desiredFocusKey && typeof rootEl.querySelector === "function"
        ? rootEl.querySelector(`[data-focus-key="${escapeCss(desiredFocusKey)}"]`)
        : null;
    if (desiredEl && desiredEl.disabled) {
      deferredFocusKey = desiredFocusKey;
      restoreFocus(rootEl, { ...savedFocus, activeKey: null });
    } else {
      deferredFocusKey = null;
      restoreFocus(rootEl, { ...savedFocus, activeKey: desiredFocusKey });
    }
  }

  render.setHidden = (hidden) => {
    isDocumentHidden = Boolean(hidden);
    for (const handle of mountedSliderHandles.values()) {
      handle.setHidden(isDocumentHidden);
    }
  };

  render.dispose = () => {
    if (isDisposed) return;
    isDisposed = true;
    unbindGlint();
    clearSliderPointerUpTimer();
    const handles = Array.from(mountedSliderHandles.values());
    mountedSliderHandles.clear();
    for (const handle of handles) {
      handle.interrupt("dispose");
      handle.dispose();
    }
    resetGestureState();
    sliderRuntimeState.canvasClock.clear();
    sliderRuntimeState.transitions.clear();
    jobLogScrollMap.clear();
  };

  return render;
}

function mountSettings() {
  const rootEl = document.getElementById("app");
  if (!rootEl) return;

  const app = new App({ name: "My Workflow 总控中心", version: CLIENT_VERSION }, {});
  let renderFn = () => {};
  const controller = createSettingsController({ app, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller, doc: document });
  syncSettingsTheme({ doc: document, win: window });

  document.addEventListener("visibilitychange", () => {
    controller.handleVisibilityChange();
    renderFn.setHidden(Boolean(document.hidden));
  });
  window.addEventListener("pagehide", () => {
    renderFn.dispose();
    controller.dispose();
  });
  window.addEventListener("beforeunload", () => {
    renderFn.dispose();
    controller.dispose();
  });

  renderFn();

  void connectSettingsApp({ app, controller, doc: document, win: window })
    .then(() => {
      void controller.ensureUsageLoaded({ silent: true });
      void controller.scanStorage({ silent: true });
      void controller.checkUpdate({ force: false });
    })
    .catch((err) => {
      controller.state.loading = false;
      controller.state.loadError = err?.message ? `连接宿主失败：${err.message}` : "连接宿主失败";
      renderFn();
    });
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  mountSettings();
}
