import { renderMarkdownNodes } from "./markdown.js";
import {
  APPEARANCE_DEFAULTS,
  applyAppearanceAttributes,
  bindTileGlintPointer,
  buildCornerReticles,
  buildDotGlyph,
  buildDotMatrixBanner,
  buildDotMatrixCanvas,
  buildPixelMosaicTail,
  buildPxIcon,
  buildTopoBackdrop,
  createOpticalMeterManager,
  formatDisplayVersion,
  resolvePixelToneForVendor
} from "./visual-primitives.js";

/* global __MY_WORKFLOW_VERSION__ */
export const CLIENT_VERSION =
  typeof __MY_WORKFLOW_VERSION__ === "string" ? __MY_WORKFLOW_VERSION__ : "3.3.0";

const POLL_INTERVAL_MS = 1500;
const EMPTY_POLL_INTERVAL_MS = 2500;
const IDLE_POLL_INTERVAL_MS = 3000;
const ELAPSED_INTERVAL_MS = 1000;
const SAFE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const POLICY_LABELS = Object.freeze({
  converge_5: "5轮智能收敛",
  converge_3: "3轮智能收敛",
  pass_early: "2轮智能收敛",
  strict_2: "2轮强制跑满（旧）",
  quick_1: "1轮快速模式"
});

function stripEtagQuotes(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bare = trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
  if (bare.length >= 2 && bare.startsWith('"') && bare.endsWith('"')) {
    return bare.slice(1, -1);
  }
  return bare;
}

/** HTTP error thrown by the Sidecar transport on non-2xx or invalid responses. */
export class SidecarHttpError extends Error {
  constructor(status, message, body = null) {
    super(message);
    this.name = "SidecarHttpError";
    this.status = status;
    this.body = body;
  }
}

/**
 * Create the Sidecar HTTP + host UI bridge transport.
 * In host mode (window.sidecar exists), conversationId comes strictly from window.sidecar.conversationId.
 * URL ?conversationId= is read only in standalone browser mode (!window.sidecar).
 */
export function createSidecarTransport({ win = globalThis.window, fetchImpl, search } = {}) {
  function getConversationId() {
    if (win?.sidecar && typeof win.sidecar === "object") {
      return String(win.sidecar.conversationId || "").trim();
    }
    const rawSearch = search ?? win?.location?.search ?? "";
    return new URLSearchParams(rawSearch).get("conversationId")?.trim() || "";
  }

  function getFetcher() {
    return typeof win?.sidecar?.fetch === "function"
      ? win.sidecar.fetch.bind(win.sidecar)
      : (fetchImpl || globalThis.fetch);
  }

  function readServerVersion(res, body = null) {
    const headerVer = res?.headers?.get?.("x-my-workflow-version");
    if (typeof headerVer === "string" && headerVer.trim()) return headerVer.trim();
    if (typeof body?.serverVersion === "string" && body.serverVersion.trim()) {
      return body.serverVersion.trim();
    }
    return null;
  }

  async function fetchJson(url, { backgroundPoll = false, method = "GET", jsonBody = undefined } = {}) {
    const fetcher = getFetcher();
    const headers = {};
    let hasHeaders = false;
    if (backgroundPoll) {
      headers["X-Sidecar-Background-Poll"] = "1";
      hasHeaders = true;
    }
    if (jsonBody !== undefined) {
      headers["Content-Type"] = "application/json";
      hasHeaders = true;
    }
    const needsOpts = method !== "GET" || hasHeaders || jsonBody !== undefined;
    const opts = needsOpts
      ? {
          ...(method !== "GET" ? { method } : {}),
          ...(hasHeaders ? { headers } : {}),
          ...(jsonBody !== undefined ? { body: JSON.stringify(jsonBody) } : {})
        }
      : undefined;
    const res = opts ? await fetcher(url, opts) : await fetcher(url);
    const body = await res.json().catch(() => null);
    const serverVersion = readServerVersion(res, body);
    if (!res.ok) {
      throw new SidecarHttpError(res.status, body?.error || `HTTP ${res.status}`, body);
    }
    if (!body || typeof body !== "object") {
      throw new SidecarHttpError(res.status || 500, "响应数据格式无效", body);
    }
    return { ...body, serverVersion };
  }

  async function fetchSnapshot({ conversationId = "", etag = null, archiveId = null, backgroundPoll = false } = {}) {
    const params = new URLSearchParams();
    if (conversationId) params.set("conversationId", conversationId);
    if (etag) {
      params.set("etag", etag);
      params.set("notModified", "1");
    }
    if (archiveId) params.set("archiveId", archiveId);
    const qs = params.toString();
    const url = qs ? `/api/snapshot?${qs}` : "/api/snapshot";
    const fetcher = getFetcher();
    const res = backgroundPoll
      ? await fetcher(url, { headers: { "X-Sidecar-Background-Poll": "1" } })
      : await fetcher(url);
    const headerVer = readServerVersion(res);
    if (res.status === 304) {
      return {
        unchanged: true,
        etag: stripEtagQuotes(res.headers?.get?.("etag")) || etag || null,
        serverVersion: headerVer
      };
    }
    const body = await res.json().catch(() => null);
    const serverVersion = headerVer || readServerVersion(null, body);
    if (!res.ok) {
      throw new SidecarHttpError(res.status, body?.error || `HTTP ${res.status}`, body);
    }
    if (!body || typeof body !== "object") {
      throw new SidecarHttpError(res.status || 500, "响应数据格式无效", body);
    }
    return { ...body, serverVersion };
  }

  function fetchAgentDetail({ conversationId, agentId }) {
    const params = new URLSearchParams({ conversationId, agentId });
    return fetchJson(`/api/agent-detail?${params.toString()}`);
  }

  function cancelAudit({ conversationId, auditKey, runId }) {
    return fetchJson("/api/cancel-audit", {
      method: "POST",
      jsonBody: { conversationId, auditKey, runId }
    });
  }

  function canOpenConversation() {
    return Boolean(typeof win?.sidecar?.ui?.toggleConversation === "function");
  }

  function openConversation(convId) {
    if (!canOpenConversation()) {
      throw new Error("当前宿主不支持打开子对话");
    }
    return win.sidecar.ui.toggleConversation(convId);
  }

  function openAuxPaneFile(uri) {
    if (typeof win?.sidecar?.ui?.toggleAuxPane !== "function") {
      throw new Error("当前宿主不支持在侧边栏打开文件");
    }
    return win.sidecar.ui.toggleAuxPane({ tabType: "fileView", uri });
  }

  return {
    getConversationId,
    fetchJson,
    fetchSnapshot,
    fetchAgentDetail,
    cancelAudit,
    canOpenConversation,
    openConversation,
    openAuxPaneFile
  };
}

function parseBackgroundLuminance(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return null;

  const srgbMatch = s.match(
    /^color\(\s*srgb\s+([\d.]+%?)\s+([\d.]+%?)\s+([\d.]+%?)(?:\s*\/\s*[\d.]+%?)?\s*\)$/
  );
  if (srgbMatch) {
    const channels = srgbMatch.slice(1, 4).map((v) =>
      v.endsWith("%") ? Number.parseFloat(v) / 100 : Number.parseFloat(v)
    );
    if (channels.some((c) => !Number.isFinite(c))) return null;
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  const rgbMatch = s.match(
    /^rgba?\(\s*([\d.]+%?)(?:\s*,\s*|\s+)([\d.]+%?)(?:\s*,\s*|\s+)([\d.]+%?)(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/
  );
  if (rgbMatch) {
    const channels = rgbMatch.slice(1, 4).map((v) =>
      v.endsWith("%") ? Number.parseFloat(v) / 100 : Number.parseFloat(v) / 255
    );
    if (channels.some((c) => !Number.isFinite(c))) return null;
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  const hexMatch = s.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hexMatch) {
    const h = hexMatch[1];
    const [r, g, b] =
      h.length <= 4
        ? [h[0] + h[0], h[1] + h[1], h[2] + h[2]]
        : [h.slice(0, 2), h.slice(2, 4), h.slice(4, 6)];
    return (0.2126 * parseInt(r, 16) + 0.7152 * parseInt(g, 16) + 0.0722 * parseInt(b, 16)) / 255;
  }

  return null;
}

/** Synchronize document root data-theme from Sidecar /preload.js --background luminance. */
export function syncSidecarTheme(doc = globalThis.document, win = globalThis.window) {
  const root = doc?.documentElement;
  if (!root) return null;
  const bgRaw = win?.getComputedStyle?.(root)?.getPropertyValue?.("--background")?.trim() || "";
  let lum = parseBackgroundLuminance(bgRaw);
  if (lum === null && bgRaw && typeof doc.createElement === "function" && typeof root.appendChild === "function") {
    const probe = doc.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;color:var(--background)";
    root.appendChild(probe);
    const resolved = win?.getComputedStyle?.(probe)?.color || "";
    probe.remove();
    lum = parseBackgroundLuminance(resolved);
  }
  const theme =
    lum !== null
      ? lum < 0.5
        ? "dark"
        : "light"
      : win?.matchMedia?.("(prefers-color-scheme: dark)")?.matches
        ? "dark"
        : "light";
  root.dataset.theme = theme;
  if (root.style) root.style.colorScheme = theme;
  return theme;
}

function seedFromKey(raw) {
  const s = String(raw || "default");
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 9973 + 7;
}

function normalizeClientAppearance(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  return {
    surfaceMaterial:
      raw.surfaceMaterial === "liquid-glass" ? "liquid-glass" : APPEARANCE_DEFAULTS.surfaceMaterial,
    backgroundEffect:
      raw.backgroundEffect === "topo-contour" ? "topo-contour" : APPEARANCE_DEFAULTS.backgroundEffect,
    palette:
      raw.palette === "neutral" || raw.palette === "sand" || raw.palette === "mauve" || raw.palette === "slate"
        ? raw.palette
        : APPEARANCE_DEFAULTS.palette
  };
}

function resolveStageBannerText(st, snap) {
  const isReadOnlyArchive = Boolean(st.selectedArchiveId || snap?.readOnlyArchive === true);
  if (!st.hasWorkflow || !snap) {
    return isReadOnlyArchive ? "ARCHIVE" : "IDLE";
  }
  if (snap.readOnlyArchive === true) return "ARCHIVE";
  const wf = snap.workflow;
  const num = Number(wf?.stepNumber);
  if (num === 6 && !wf?.isRunning) return "DONE";
  if (Number.isInteger(num) && num >= 1 && num <= 6) return `STEP ${num}/6`;
  return "IDLE";
}

/** Format token count cleanly for compact UI badges. */
export function fmtTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(v));
}

/** Clean raw plan/conversation titles by stripping Markdown noise and mechanical plan-doc prefixes. */
export function cleanTaskDisplayTitle(raw) {
  if (typeof raw !== "string") return "";
  let s = raw
    .replace(/^#+\s*/, "")
    .replace(/`/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const stripped = s
    .replace(
      /^(?:(?:final|execution|implementation|technical|detailed)\s+)*plan(?:\s+v?\d+(?:\.\d+)*)?(?:\s*\([^)]*\))?\s*[:：—–-]\s*/i,
      ""
    )
    .replace(/^(?:最终|初版|详细|执行)?计划(?:\s*v?\d+(?:\.\d+)*)?\s*[:：—–-]\s*/i, "")
    .trim();
  return stripped || s;
}

/** Format an ISO timestamp as relative time or short MM-DD HH:MM. */
export function fmtTimeAgo(iso) {
  if (!iso) return "";
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec}s 前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m 前`;
  const d = new Date(ms);
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${mo}-${day} ${hh}:${mm}`;
}

/** Format an ISO timestamp or clock string concisely as HH:MM. */
export function fmtShortTime(isoOrStr) {
  if (!isoOrStr) return "";
  const raw = String(isoOrStr).trim();
  if (!raw) return "";
  const clockMatch = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (clockMatch) {
    return `${clockMatch[1].padStart(2, "0")}:${clockMatch[2]}`;
  }
  const ms = Date.parse(raw);
  if (Number.isFinite(ms)) {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  return raw;
}

/** Format elapsed duration since a start timestamp as Xs or XmYYs. */
export function formatElapsedSince(startedAt, nowMs = Date.now()) {
  if (startedAt === null || startedAt === undefined || startedAt === "") return "";
  const startMs = typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "";
  const totalSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${mins}m${secs}s`;
}

function formatArchiveOptionLabel(arch) {
  const iso = arch?.runStartedAt || arch?.updatedAt || "";
  const ms = iso ? Date.parse(iso) : NaN;
  let ts = "";
  if (Number.isFinite(ms)) {
    const d = new Date(ms);
    const mo = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    ts = `${mo}-${day} ${hh}:${mm}`;
  }
  const title = String(arch?.title || arch?.id || "历史轮次").trim();
  return ts ? `${ts} · ${title}` : title;
}

/** Convert a file:// URI to a human-readable filesystem path for toast fallback. */
export function uriToDisplayPath(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return String(uri || "");
  let raw = decodeURIComponent(uri.slice("file://".length));
  if (/^\/[A-Za-z]:/.test(raw)) raw = raw.slice(1);
  else if (!raw.startsWith("/")) raw = `//${raw}`;
  return raw;
}

function pathToFileUri(fsPath) {
  const norm = String(fsPath || "").replace(/\\/g, "/");
  if (!norm) return "";
  if (norm.startsWith("file://")) return norm;
  if (norm.startsWith("//") && !norm.startsWith("///")) {
    const parts = norm.slice(2).split("/");
    const host = parts.shift() || "";
    const rest = parts.map((seg) => encodeURIComponent(seg)).join("/");
    return `file://${host}/${rest}`;
  }
  const encoded = norm
    .replace(/^\/+/, "")
    .split("/")
    .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join("/");
  return `file:///${encoded}`;
}

function escapeCss(str) {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(str);
  }
  return String(str).replace(/([^\w-])/g, "\\$1");
}

/**
 * Pure controller managing Sidecar workflow snapshot polling, strict conversation binding,
 * stall-free conversation switching, disclosure persistence, tab/section jumps,
 * and agent detail drawer synchronization.
 */
export function createPanelController({
  transport,
  onRender = () => {},
  pollIntervalMs = POLL_INTERVAL_MS,
  emptyPollIntervalMs = EMPTY_POLL_INTERVAL_MS,
  idlePollIntervalMs = IDLE_POLL_INTERVAL_MS,
  convWatchIntervalMs = Math.min(250, pollIntervalMs),
  elapsedIntervalMs = ELAPSED_INTERVAL_MS,
  clientVersion = CLIENT_VERSION,
  reloadImpl = () => {
    globalThis.window?.location?.reload?.();
  },
  nowImpl = () => Date.now(),
  isHidden = () => false,
  setTimer = globalThis.setTimeout,
  clearTimer = globalThis.clearTimeout
}) {
  const state = {
    conversationId: "",
    hasWorkflow: false,
    emptyReason: null,
    snapshot: null,
    etag: null,
    loadedDetailEtag: null,
    loading: true,
    refreshing: false,
    activeTab: "agents",
    pendingScrollTargetId: null,
    expandedAgentId: null,
    agentDetails: {},
    openDisclosures: {},
    toast: "",
    toastCopyText: null,
    clientVersion,
    serverVersion: null,
    upgradeAvailableVersion: null,
    selectedArchiveId: null,
    archives: [],
    appearance: { ...APPEARANCE_DEFAULTS },
    viewGen: 0,
    confirmCancelRunId: null,
    cancellingRunId: null,
    elapsedTick: 0,
    convGen: 0,
    refreshSeq: 0,
    detailGen: 0,
    disposed: false
  };

  let pollTimer = null;
  let convWatchTimer = null;
  let toastTimer = null;
  let elapsedTimer = null;
  let pollInFlight = false;
  let pollSeq = 0;

  function captureViewCtx() {
    return {
      startConvId: state.conversationId,
      startArchiveId: state.selectedArchiveId,
      startViewGen: state.viewGen,
      startConvGen: state.convGen
    };
  }

  function isViewCurrent(ctx) {
    return (
      !state.disposed &&
      state.conversationId === ctx.startConvId &&
      state.selectedArchiveId === ctx.startArchiveId &&
      state.viewGen === ctx.startViewGen &&
      state.convGen === ctx.startConvGen
    );
  }

  function updateServerVersion(version) {
    if (typeof version !== "string") return false;
    const trimmed = version.trim();
    if (!trimmed) return false;
    const changed = state.serverVersion !== trimmed;
    state.serverVersion = trimmed;
    const nextUpgrade = trimmed !== state.clientVersion ? trimmed : null;
    const upgradeChanged = state.upgradeAvailableVersion !== nextUpgrade;
    state.upgradeAvailableVersion = nextUpgrade;
    return changed || upgradeChanged;
  }

  function applySnapshotAppearance(rawAppearance) {
    const next = normalizeClientAppearance(rawAppearance);
    if (!next) return false;
    const prev = state.appearance;
    if (
      prev &&
      prev.surfaceMaterial === next.surfaceMaterial &&
      prev.backgroundEffect === next.backgroundEffect &&
      prev.palette === next.palette
    ) {
      return false;
    }
    state.appearance = next;
    return true;
  }

  function hasLiveAuditTimerTarget() {
    const snap = state.snapshot;
    if (!snap || snap.readOnlyArchive === true) return false;
    if (snap.liveAudit) return true;
    return Array.isArray(snap.agents) && snap.agents.some((a) => Boolean(a?.canCancelAudit));
  }

  function isRunIdCancellable(snap, runId) {
    if (!snap || snap.readOnlyArchive === true || !runId) return false;
    if (snap.liveAudit?.canCancel && snap.liveAudit.runId === runId) return true;
    return (
      Array.isArray(snap.agents) &&
      snap.agents.some((a) => Boolean(a?.canCancelAudit && a.auditRunId === runId))
    );
  }

  function clearElapsedTimer() {
    if (elapsedTimer) {
      clearTimer(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function scheduleElapsedTimer() {
    clearElapsedTimer();
    if (state.disposed || isHidden() || !hasLiveAuditTimerTarget() || !(elapsedIntervalMs > 0)) {
      return;
    }
    elapsedTimer = setTimer(() => {
      elapsedTimer = null;
      if (state.disposed || isHidden() || !hasLiveAuditTimerTarget()) return;
      state.elapsedTick += 1;
      onRender(state);
      scheduleElapsedTimer();
    }, elapsedIntervalMs);
  }

  function detailKey(conversationId, agentId) {
    return `${conversationId}:${agentId}`;
  }

  function disclosureKey(conversationId, runKey, itemKey) {
    return `${conversationId || "none"}:${runKey || "default"}:${itemKey}`;
  }

  function isDisclosureOpen(key, defaultOpen = false) {
    if (Object.prototype.hasOwnProperty.call(state.openDisclosures, key)) {
      return Boolean(state.openDisclosures[key]);
    }
    return Boolean(defaultOpen);
  }

  function setDisclosureOpen(key, isOpen) {
    if (!key) return;
    state.openDisclosures[key] = Boolean(isOpen);
  }

  function clearPollTimer() {
    if (pollTimer) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
  }

  function clearConvWatchTimer() {
    if (convWatchTimer) {
      clearTimer(convWatchTimer);
      convWatchTimer = null;
    }
  }

  function scheduleConvWatch() {
    clearConvWatchTimer();
    if (state.disposed || isHidden() || !(convWatchIntervalMs > 0)) return;
    convWatchTimer = setTimer(() => {
      convWatchTimer = null;
      if (state.disposed || isHidden()) return;
      if (!syncConversation()) {
        scheduleConvWatch();
      }
    }, convWatchIntervalMs);
  }

  function stopPolling() {
    clearPollTimer();
    clearConvWatchTimer();
    clearElapsedTimer();
  }

  function clearToastTimer() {
    if (toastTimer) {
      clearTimer(toastTimer);
      toastTimer = null;
    }
  }

  function currentPollInterval() {
    if (!state.conversationId) return idlePollIntervalMs;
    return state.hasWorkflow ? pollIntervalMs : emptyPollIntervalMs;
  }

  function showToast(msg, durationMs = 3000, copyText = null) {
    clearToastTimer();
    state.toast = msg;
    state.toastCopyText = copyText;
    onRender(state);
    if (msg && durationMs > 0) {
      toastTimer = setTimer(() => {
        toastTimer = null;
        if (state.toast === msg) {
          state.toast = "";
          state.toastCopyText = null;
          onRender(state);
        }
      }, durationMs);
    }
  }

  function clearToast() {
    clearToastTimer();
    state.toast = "";
    state.toastCopyText = null;
    onRender(state);
  }

  function schedulePoll() {
    clearPollTimer();
    if (state.disposed || isHidden()) return;
    pollTimer = setTimer(() => {
      pollTimer = null;
      void runPollTick();
    }, currentPollInterval());
  }

  function resetViewStateForTransition() {
    clearPollTimer();
    clearElapsedTimer();
    state.snapshot = null;
    state.hasWorkflow = false;
    state.etag = null;
    state.loadedDetailEtag = null;
    state.expandedAgentId = null;
    state.agentDetails = {};
    state.confirmCancelRunId = null;
    state.cancellingRunId = null;
    state.pendingScrollTargetId = null;
    state.refreshing = false;
    pollInFlight = false;
    state.viewGen += 1;
    state.refreshSeq += 1;
    state.detailGen += 1;
    pollSeq += 1;
  }

  function handleConversationSwitch(nextConv) {
    clearToastTimer();
    state.toast = "";
    state.toastCopyText = null;
    state.emptyReason = nextConv ? null : "no_conversation";
    state.openDisclosures = {};
    state.archives = [];
    state.selectedArchiveId = null;
    resetViewStateForTransition();
    state.convGen += 1;
    state.conversationId = nextConv;
    state.loading = Boolean(nextConv);
    onRender(state);

    if (!state.disposed && !isHidden()) {
      scheduleConvWatch();
      if (nextConv) {
        void runPollTick({ force: true });
      } else {
        schedulePoll();
      }
    }
  }

  function selectArchive(nextArchiveId) {
    if (state.disposed) return;
    if (syncConversation()) return;
    const normalized = nextArchiveId ? String(nextArchiveId).trim() || null : null;
    if (normalized === state.selectedArchiveId && !state.loading) return;

    resetViewStateForTransition();
    state.selectedArchiveId = normalized;
    state.emptyReason = null;
    state.loading = true;
    onRender(state);

    if (!state.disposed && !isHidden() && state.conversationId) {
      void runPollTick({ force: true });
    }
  }

  function syncConversation() {
    const liveConv = transport.getConversationId();
    if (liveConv !== state.conversationId) {
      handleConversationSwitch(liveConv);
      return true;
    }
    return false;
  }

  async function fetchAgentDetail(conversationId, agentId, { silent = false, expectedEtag = state.etag } = {}) {
    if (!conversationId || !agentId || state.disposed) return null;
    if (syncConversation()) return null;
    const viewCtx = captureViewCtx();
    const gen = ++state.detailGen;

    let data;
    try {
      data = await transport.fetchAgentDetail({ conversationId, agentId });
    } catch (err) {
      if (state.disposed) return null;
      if (transport.getConversationId() !== viewCtx.startConvId) {
        syncConversation();
        return null;
      }
      if (!isViewCurrent(viewCtx) || gen !== state.detailGen || agentId !== state.expandedAgentId) {
        return null;
      }
      if (updateServerVersion(err?.body?.serverVersion)) onRender(state);
      if (err instanceof SidecarHttpError && err.status === 404) {
        state.expandedAgentId = null;
        state.loadedDetailEtag = null;
        delete state.agentDetails[detailKey(conversationId, agentId)];
        showToast("该子代理已不存在");
        return null;
      }
      if (!silent) {
        showToast(err?.message ? `获取代理详情失败：${err.message}` : "获取代理详情失败");
      }
      return null;
    }

    if (state.disposed) return null;
    if (transport.getConversationId() !== viewCtx.startConvId) {
      syncConversation();
      return null;
    }
    if (!isViewCurrent(viewCtx) || gen !== state.detailGen || agentId !== state.expandedAgentId) {
      return null;
    }
    const versionChanged = updateServerVersion(data?.serverVersion);
    if (!data || typeof data !== "object") {
      if (versionChanged) onRender(state);
      return null;
    }

    state.agentDetails[detailKey(conversationId, agentId)] = data;
    state.loadedDetailEtag = expectedEtag ?? state.etag;
    onRender(state);
    return data;
  }

  async function syncExpandedAgentDetail(snap) {
    if (!snap || !state.expandedAgentId || !state.conversationId) return;
    const agentExists = snap.agents.some((a) => a.agentId === state.expandedAgentId);
    if (!agentExists) {
      state.expandedAgentId = null;
      state.loadedDetailEtag = null;
      onRender(state);
      return;
    }
    if (state.loadedDetailEtag === state.etag) return;
    await fetchAgentDetail(state.conversationId, state.expandedAgentId, {
      silent: true,
      expectedEtag: state.etag
    });
  }

  async function refreshSnapshot({ force = false, silent = false, backgroundPoll = silent } = {}) {
    if (state.disposed) return false;
    if (syncConversation()) return false;
    const viewCtx = captureViewCtx();
    const targetConvId = viewCtx.startConvId;
    const seq = ++state.refreshSeq;

    if (!targetConvId) {
      state.hasWorkflow = false;
      state.emptyReason = "no_conversation";
      state.snapshot = null;
      state.etag = null;
    }

    if (!silent) {
      state.refreshing = true;
      onRender(state);
    }

    let data;
    try {
      data = await transport.fetchSnapshot({
        conversationId: targetConvId || "",
        etag: targetConvId && !force ? state.etag : null,
        archiveId: targetConvId ? viewCtx.startArchiveId : null,
        backgroundPoll
      });
    } catch (err) {
      if (state.disposed) return false;
      if (transport.getConversationId() !== targetConvId) {
        syncConversation();
        return false;
      }
      if (!isViewCurrent(viewCtx) || seq !== state.refreshSeq) {
        return false;
      }
      updateServerVersion(err?.body?.serverVersion);
      if (err instanceof SidecarHttpError && err.status === 404 && viewCtx.startArchiveId) {
        const missingId = viewCtx.startArchiveId;
        state.archives = state.archives.filter((a) => a.id !== missingId);
        showToast("该历史归档已不存在，已切回当前轮次");
        selectArchive(null);
        return false;
      }
      state.loading = false;
      state.refreshing = false;
      if (!targetConvId) {
        state.hasWorkflow = false;
        state.emptyReason = "no_conversation";
        state.snapshot = null;
      }
      scheduleElapsedTimer();
      if (targetConvId && (!silent || !state.snapshot)) {
        showToast(err?.message ? `刷新失败：${err.message}` : "刷新失败");
      } else {
        onRender(state);
      }
      return false;
    }

    if (state.disposed) return false;
    if (transport.getConversationId() !== targetConvId) {
      syncConversation();
      return false;
    }
    if (!isViewCurrent(viewCtx) || seq !== state.refreshSeq) {
      return false;
    }
    const versionChanged = updateServerVersion(data?.serverVersion);
    const appearanceChanged = applySnapshotAppearance(data?.appearance);

    if (data.unchanged === true) {
      state.loading = false;
      state.refreshing = false;
      if (typeof data.etag === "string") state.etag = data.etag;
      if (data.hasWorkflow === false) {
        state.hasWorkflow = false;
        state.snapshot = null;
        state.emptyReason = data.reason || "no_workflow";
        scheduleElapsedTimer();
        onRender(state);
        return false;
      }
      scheduleElapsedTimer();
      if (!silent || versionChanged || appearanceChanged) onRender(state);
      if (state.snapshot) {
        await syncExpandedAgentDetail(state.snapshot);
      }
      return false;
    }

    if (Array.isArray(data.archives)) {
      state.archives = data.archives;
    }

    if (data.hasWorkflow === false) {
      state.loading = false;
      state.refreshing = false;
      state.snapshot = null;
      state.hasWorkflow = false;
      state.emptyReason = data.reason || "no_workflow";
      state.etag = typeof data.etag === "string" ? data.etag : null;
      state.expandedAgentId = null;
      state.loadedDetailEtag = null;
      state.confirmCancelRunId = null;
      scheduleElapsedTimer();
      onRender(state);
      return true;
    }

    if (data.hasWorkflow === true) {
      state.loading = false;
      state.refreshing = false;
      if (data.conversationId !== targetConvId) {
        showToast("返回的会话快照与当前会话不一致，已忽略");
        return false;
      }
      const wasReadOnly = Boolean(state.snapshot?.readOnlyArchive);
      if (data.readOnlyArchive === true && !wasReadOnly && state.activeTab === "agents") {
        state.activeTab = data.plan?.exists ? "plan" : "reviews";
      }
      if (data.readOnlyArchive === true) {
        state.confirmCancelRunId = null;
        state.cancellingRunId = null;
      } else {
        if (state.confirmCancelRunId && !isRunIdCancellable(data, state.confirmCancelRunId)) {
          state.confirmCancelRunId = null;
        }
        if (state.cancellingRunId && !isRunIdCancellable(data, state.cancellingRunId)) {
          state.cancellingRunId = null;
        }
      }
      state.snapshot = data;
      state.hasWorkflow = true;
      state.emptyReason = null;
      state.etag = typeof data.etag === "string" ? data.etag : null;
      scheduleElapsedTimer();
      onRender(state);
      await syncExpandedAgentDetail(data);
      return true;
    }

    state.loading = false;
    state.refreshing = false;
    scheduleElapsedTimer();
    if (!state.snapshot) {
      showToast("未获取到工作流数据");
    } else if (!silent || versionChanged) {
      onRender(state);
    }
    return false;
  }

  async function runPollTick({ force = false } = {}) {
    if (state.disposed || isHidden()) return;
    if (syncConversation()) return;
    if (!force && (state.refreshing || pollInFlight)) {
      schedulePoll();
      return;
    }
    const myPollSeq = ++pollSeq;
    pollInFlight = true;
    try {
      await refreshSnapshot({ force, silent: true, backgroundPoll: !force });
    } finally {
      if (myPollSeq === pollSeq) {
        pollInFlight = false;
        schedulePoll();
      }
    }
  }

  function requestCancelAudit(runId) {
    if (!runId || state.disposed) return;
    if (syncConversation()) return;
    if (state.snapshot?.readOnlyArchive === true) return;
    state.confirmCancelRunId = runId;
    onRender(state);
  }

  function dismissCancelAudit(runId) {
    if (!runId || state.confirmCancelRunId === runId) {
      state.confirmCancelRunId = null;
      onRender(state);
    }
  }

  function isAuditRunCurrent(auditKey, runId) {
    const snap = state.snapshot;
    if (!snap || snap.readOnlyArchive === true) return false;
    if (snap.liveAudit?.runId && snap.liveAudit.runId !== runId) return false;
    if (
      Array.isArray(snap.agents) &&
      snap.agents.some((a) => a?.auditKey === auditKey && a?.auditRunId && a.auditRunId !== runId)
    ) {
      return false;
    }
    return true;
  }

  async function cancelAudit({ auditKey, runId }) {
    if (!auditKey || !runId || state.disposed) return false;
    if (syncConversation()) return false;
    if (state.snapshot?.readOnlyArchive === true) return false;
    if (state.cancellingRunId === runId) return false;

    const viewCtx = captureViewCtx();
    state.cancellingRunId = runId;
    if (state.confirmCancelRunId === runId) {
      state.confirmCancelRunId = null;
    }
    onRender(state);

    try {
      const res = await transport.cancelAudit({
        conversationId: viewCtx.startConvId,
        auditKey,
        runId
      });
      if (state.disposed) return false;
      if (transport.getConversationId() !== viewCtx.startConvId) {
        syncConversation();
        return false;
      }
      if (!isViewCurrent(viewCtx) || !isAuditRunCurrent(auditKey, runId)) {
        return false;
      }
      updateServerVersion(res?.serverVersion);
      if (state.cancellingRunId === runId) {
        state.cancellingRunId = null;
      }
      showToast("已中止本次 Codex 审查（未计入轮次）");
      await runPollTick({ force: true });
      return true;
    } catch (err) {
      if (state.disposed) return false;
      if (transport.getConversationId() !== viewCtx.startConvId) {
        syncConversation();
        return false;
      }
      if (!isViewCurrent(viewCtx) || !isAuditRunCurrent(auditKey, runId)) {
        return false;
      }
      updateServerVersion(err?.body?.serverVersion);
      if (state.cancellingRunId === runId) {
        state.cancellingRunId = null;
      }
      if (err instanceof SidecarHttpError && err.status === 504) {
        showToast("进程终止超时，可点击重试中止");
      } else if (err instanceof SidecarHttpError && err.status === 409) {
        showToast(err.message || "当前审查已结束或正在提交暂存文件，无法中止");
      } else {
        showToast(err?.message ? `中止审查失败：${err.message}` : "中止审查失败");
      }
      await runPollTick({ force: true });
      return false;
    }
  }

  function triggerUpgradeReload() {
    reloadImpl();
  }

  function start() {
    if (state.disposed) return;
    const initialConv = transport.getConversationId();
    state.conversationId = initialConv;
    if (initialConv) {
      state.loading = true;
      state.hasWorkflow = false;
      state.emptyReason = null;
      onRender(state);
      if (!isHidden()) {
        scheduleConvWatch();
        void runPollTick({ force: true });
      }
      return;
    }
    state.loading = false;
    state.hasWorkflow = false;
    state.emptyReason = "no_conversation";
    onRender(state);
    if (!isHidden()) {
      scheduleConvWatch();
      void runPollTick({ force: true, silent: true });
    }
  }

  async function toggleAgent(agentId) {
    if (!agentId) return;
    if (syncConversation()) return;
    if (state.expandedAgentId === agentId) {
      state.detailGen += 1;
      state.expandedAgentId = null;
      state.loadedDetailEtag = null;
      onRender(state);
      return;
    }
    state.expandedAgentId = agentId;
    state.loadedDetailEtag = null;
    onRender(state);
    if (state.conversationId) {
      await fetchAgentDetail(state.conversationId, agentId, { silent: false, expectedEtag: state.etag });
    }
  }

  function setTab(tab) {
    if (tab !== "agents" && tab !== "plan" && tab !== "reviews") return;
    if (state.activeTab === tab) return;
    state.activeTab = tab;
    onRender(state);
  }

  function jumpToTab(tab, targetSectionId = null) {
    if (tab !== "agents" && tab !== "plan" && tab !== "reviews") return;
    state.pendingScrollTargetId = targetSectionId || null;
    state.activeTab = tab;
    onRender(state);
  }

  async function openFileUri(uri) {
    if (syncConversation()) return false;
    const viewCtx = captureViewCtx();
    if (typeof uri !== "string" || !uri.startsWith("file://")) {
      showToast("无效的文件链接");
      return false;
    }
    const displayPath = uriToDisplayPath(uri);
    try {
      const result = await transport.openAuxPaneFile(uri);
      if (state.disposed) return false;
      if (transport.getConversationId() !== viewCtx.startConvId) {
        syncConversation();
        return false;
      }
      if (!isViewCurrent(viewCtx)) return false;
      if (result?.isError) {
        showToast(`侧边栏暂不支持打开，路径: ${displayPath}`, 6000, displayPath);
        return false;
      }
      return true;
    } catch {
      if (state.disposed) return false;
      if (transport.getConversationId() !== viewCtx.startConvId) {
        syncConversation();
        return false;
      }
      if (!isViewCurrent(viewCtx)) return false;
      showToast(`侧边栏暂不支持打开，路径: ${displayPath}`, 6000, displayPath);
      return false;
    }
  }

  async function openConversation(convId) {
    if (syncConversation()) return false;
    const viewCtx = captureViewCtx();
    if (typeof convId !== "string" || !SAFE_UUID_RE.test(convId)) {
      showToast("无效的会话标识");
      return false;
    }
    if (!transport.canOpenConversation()) {
      showToast("当前宿主不支持打开子对话");
      return false;
    }
    try {
      const result = await transport.openConversation(convId);
      if (state.disposed) return false;
      if (transport.getConversationId() !== viewCtx.startConvId) {
        syncConversation();
        return false;
      }
      if (!isViewCurrent(viewCtx)) return false;
      if (result?.isError) {
        showToast("无法打开目标对话");
        return false;
      }
      return true;
    } catch (err) {
      if (state.disposed) return false;
      if (transport.getConversationId() !== viewCtx.startConvId) {
        syncConversation();
        return false;
      }
      if (!isViewCurrent(viewCtx)) return false;
      showToast(err?.message ? `无法打开目标对话：${err.message}` : "无法打开目标对话");
      return false;
    }
  }

  function handleVisibilityChange() {
    if (isHidden()) {
      stopPolling();
    } else if (!state.disposed && !syncConversation()) {
      scheduleConvWatch();
      scheduleElapsedTimer();
      void runPollTick();
    }
  }

  function dispose() {
    state.disposed = true;
    stopPolling();
    clearToastTimer();
  }

  return {
    start,
    syncConversation,
    selectArchive,
    requestCancelAudit,
    dismissCancelAudit,
    cancelAudit,
    triggerUpgradeReload,
    getNowMs: () => nowImpl(),
    canOpenConversation: () => transport.canOpenConversation(),
    openConversation,
    openFileUri,
    refreshSnapshot,
    runPollTick,
    toggleAgent,
    setTab,
    jumpToTab,
    showToast,
    clearToast,
    schedulePoll,
    stopPolling,
    handleVisibilityChange,
    dispose,
    detailKey,
    disclosureKey,
    isDisclosureOpen,
    setDisclosureOpen,
    state
  };
}

// ---------- Safe DOM Builder Helpers (Zero innerHTML) ----------

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "className") node.className = v;
      else if (k === "textContent") node.textContent = String(v);
      else if (k === "selected") node.selected = Boolean(v);
      else if (k === "disabled") node.disabled = Boolean(v);
      else if (k === "value") node.value = String(v);
      else if (k === "open") {
        node.open = Boolean(v);
        if (v) node.setAttribute("open", "");
      } else if (k.startsWith("on") && typeof v === "function") node[k] = v;
      else if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    if (Array.isArray(child)) {
      for (const nested of child) {
        if (nested !== undefined && nested !== null && nested !== false) {
          node.append(typeof nested === "string" ? document.createTextNode(nested) : nested);
        }
      }
    } else {
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
  }
  return node;
}

function renderMentionText(text) {
  const str = String(text ?? "");
  const frag = document.createDocumentFragment();
  const re = /(@[a-zA-Z0-9_-]+)/g;
  let lastIdx = 0;
  let match;
  while ((match = re.exec(str)) !== null) {
    if (match.index > lastIdx) {
      frag.append(document.createTextNode(str.slice(lastIdx, match.index)));
    }
    frag.append(el("span", { className: "mention", textContent: match[1] }));
    lastIdx = re.lastIndex;
  }
  if (lastIdx < str.length) {
    frag.append(document.createTextNode(str.slice(lastIdx)));
  }
  return frag;
}

function outcomeMeta(outcome) {
  if (outcome === "running") return { cls: "running", badgeCls: "ok", label: "运行中" };
  if (outcome === "waiting") return { cls: "waiting", badgeCls: "warn", label: "等待中" };
  if (outcome === "completed") return { cls: "completed", badgeCls: "ok", label: "已完成" };
  if (outcome === "closed") return { cls: "closed", badgeCls: "neutral", label: "已关闭" };
  return { cls: "error", badgeCls: "err", label: "异常" };
}

function verdictBadge(verdict) {
  if (verdict === "PASS") return el("span", { className: "badge ok", textContent: "PASS" });
  if (verdict === "REVISE") return el("span", { className: "badge warn", textContent: "REVISE" });
  return el("span", { className: "badge", textContent: verdict ? String(verdict) : "未定论" });
}

const SEVERITY_TIERS = [
  { re: /\b(critical|crit|p0|blocker)\b/, cls: "badge crit", label: "CRITICAL" },
  { re: /\b(high|p1|major)\b/, cls: "badge err", label: "HIGH" },
  { re: /\b(medium|med|p2|warning|warn)\b/, cls: "badge warn", label: "MEDIUM" },
  { re: /\b(low|p3|minor|info)\b/, cls: "badge blue", label: "LOW" }
];

function severityBadge(severity) {
  const raw = String(severity || "").trim();
  const lower = raw.toLowerCase();
  const tier = SEVERITY_TIERS.find((t) => t.re.test(lower));
  if (tier) {
    return el("span", { className: tier.cls, textContent: tier.label });
  }
  return el("span", { className: "badge", textContent: raw || "Note" });
}

function captureViewPositions(rootEl) {
  const scrolls = new Map();
  if (typeof rootEl.querySelectorAll === "function") {
    for (const node of rootEl.querySelectorAll("[data-scroll-key]")) {
      scrolls.set(node.getAttribute("data-scroll-key"), {
        top: node.scrollTop,
        left: node.scrollLeft
      });
    }
  }
  const activeKey =
    typeof document !== "undefined" ? document.activeElement?.getAttribute?.("data-focus-key") || null : null;
  const winX = typeof window !== "undefined" ? window.scrollX || 0 : 0;
  const winY = typeof window !== "undefined" ? window.scrollY || 0 : 0;
  return { scrolls, activeKey, winX, winY };
}

function restoreViewPositions(rootEl, saved) {
  if (typeof rootEl.querySelectorAll === "function") {
    for (const node of rootEl.querySelectorAll("[data-scroll-key]")) {
      const pos = saved.scrolls.get(node.getAttribute("data-scroll-key"));
      if (pos) {
        node.scrollTop = pos.top;
        node.scrollLeft = pos.left;
      }
    }
  }
  if (saved.activeKey && typeof rootEl.querySelector === "function") {
    const focusTarget = rootEl.querySelector(`[data-focus-key="${escapeCss(saved.activeKey)}"]`);
    if (focusTarget && typeof focusTarget.focus === "function") {
      focusTarget.focus({ preventScroll: true });
    }
  }
  if ((saved.winX || saved.winY) && typeof window !== "undefined" && typeof window.scrollTo === "function") {
    window.scrollTo(saved.winX, saved.winY);
  }
}

function sortReviewsNewestFirst(reviews) {
  const modeRank = (m) => (m === "code" ? 1 : 0);
  return [...reviews].sort((a, b) => {
    const mDiff = modeRank(b.mode) - modeRank(a.mode);
    if (mDiff !== 0) return mDiff;
    const rDiff = (Number(b.round) || 0) - (Number(a.round) || 0);
    if (rDiff !== 0) return rDiff;
    const tA = a.updatedAt ? Date.parse(a.updatedAt) || 0 : 0;
    const tB = b.updatedAt ? Date.parse(b.updatedAt) || 0 : 0;
    return tB - tA;
  });
}

function statusDotTone(cls) {
  if (cls === "running" || cls === "completed" || cls === "done") return "ok";
  if (cls === "waiting") return "warn";
  if (cls === "error" || cls === "killed") return "danger";
  return "muted";
}

function makeFileChip(item, openFileUri, doc = typeof document !== "undefined" ? document : null) {
  const uri = typeof item === "string" ? pathToFileUri(item) : item?.uri;
  const label = typeof item === "string" ? item.split(/[\\/]/).pop() || item : item?.label || uriToDisplayPath(uri);
  const fullPath = typeof item === "string" ? item : item?.path || uriToDisplayPath(uri);
  const accessLabel = fullPath ? `打开文件 ${fullPath}` : `打开文件 ${label}`;
  return el(
    "button",
    {
      type: "button",
      className: "file-chip",
      title: fullPath ? `在侧边栏打开 ${fullPath}` : `在侧边栏打开 ${label}`,
      "aria-label": accessLabel,
      onclick: async (ev) => {
        ev.stopPropagation();
        const btn = ev.currentTarget;
        btn.disabled = true;
        try {
          await openFileUri(uri);
        } finally {
          btn.disabled = false;
        }
      }
    },
    doc ? buildPxIcon(doc, "openExternal", { size: 10 }) : null,
    el("span", { textContent: label })
  );
}

/**
 * Pure DOM renderer bound to a root element and panel controller.
 * Exported so unit/DOM tests can exercise the exact production render pipeline.
 */
export function createPanelRenderer({ rootEl, controller, doc = null, win = null }) {
  function activeDoc() {
    return doc || (typeof document !== "undefined" ? document : null);
  }

  function activeWin() {
    return win || (typeof window !== "undefined" ? window : null);
  }

  const meterDoc = activeDoc();
  const meterManager = meterDoc ? createOpticalMeterManager(meterDoc, activeWin()) : null;

  function syncRoot(shellNode) {
    rootEl.replaceChildren(shellNode);
  }

  function scopedDisclosure(convId, runKey, itemKey, defaultOpen, summaryChildren, bodyChildren, cls) {
    const dKey = controller.disclosureKey(convId, runKey, itemKey);
    const isOpen = controller.isDisclosureOpen(dKey, defaultOpen);
    return el(
      "details",
      {
        className: cls || undefined,
        "data-disclosure-key": dKey,
        open: isOpen,
        ontoggle: (ev) => controller.setDisclosureOpen(dKey, Boolean(ev.currentTarget?.open))
      },
      el("summary", { className: "disclosure-summary" }, summaryChildren),
      bodyChildren
    );
  }

  function makeOpenConvButton(agent, focusKey) {
    const label = agent.name || agent.agentId;
    return el("button", {
      type: "button",
      className: "icon-btn hw-key agent-open-conv-btn",
      "data-focus-key": focusKey,
      "aria-label": `打开 ${label} 对话`,
      title: `打开 ${label} 对话`,
      textContent: "打开对话",
      onclick: async (ev) => {
        ev.stopPropagation();
        const btn = ev.currentTarget;
        btn.disabled = true;
        try {
          await controller.openConversation(agent.conversationId);
        } finally {
          btn.disabled = false;
        }
      }
    });
  }

  function renderAgentDrawer(agent, convId) {
    const canJumpConv = Boolean(agent.canOpenConversation && controller.canOpenConversation());
    const detail = controller.state.agentDetails[controller.detailKey(convId, agent.agentId)];
    if (!detail) {
      return el(
        "div",
        { className: "agent-drawer" },
        canJumpConv ? el("div", { className: "drawer-actions" }, makeOpenConvButton(agent, `drawer-open-conv:${agent.agentId}`)) : null,
        el("div", { className: "empty-hint", textContent: "正在加载代理详情…" })
      );
    }

    const blocks = [];

    if (canJumpConv) {
      blocks.push(
        el(
          "div",
          { className: "drawer-actions" },
          makeOpenConvButton(agent, `drawer-open-conv:${agent.agentId}`)
        )
      );
    }

    if (agent.taskGoal) {
      blocks.push(
        el(
          "div",
          { className: "drawer-block" },
          el("div", { className: "drawer-label", textContent: "任务目标" }),
          el("div", { className: "drawer-goal", textContent: agent.taskGoal })
        )
      );
    }

    if (detail.prompt) {
      blocks.push(
        el(
          "div",
          { className: "drawer-block" },
          el("div", { className: "drawer-label", textContent: "Prompt / 任务指派" }),
          el(
            "pre",
            {
              className: "code-box",
              role: "region",
              "aria-label": "Prompt / 任务指派",
              tabindex: "0",
              "data-scroll-key": `prompt:${agent.agentId}`
            },
            el("code", { textContent: detail.prompt })
          )
        )
      );
    }

    if (detail.steps.length > 0) {
      blocks.push(
        el(
          "div",
          { className: "drawer-block" },
          el("div", {
            className: "drawer-label",
            textContent: `步骤时间线 (${detail.steps.length})`
          }),
          el(
            "div",
            { className: "timeline", "data-scroll-key": `timeline:${agent.agentId}` },
            detail.steps.map((s) =>
              el(
                "div",
                { className: "timeline-item" },
                el("span", {
                  className: "timeline-step",
                  textContent: `#${s.stepIndex}${s.time ? ` ${fmtTimeAgo(s.time)}` : ""}`
                }),
                el("span", { className: "timeline-summary", textContent: s.summary || s.kind }),
                s.detail
                  ? el("span", {
                      className: "timeline-detail",
                      title: s.detail,
                      textContent: s.detail
                    })
                  : null
              )
            )
          )
        )
      );
    }

    if (detail.latestOutput) {
      blocks.push(
        el(
          "div",
          { className: "drawer-block" },
          el("div", { className: "drawer-label", textContent: "最新输出" }),
          el(
            "pre",
            {
              className: "code-box",
              role: "region",
              "aria-label": "最新输出",
              tabindex: "0",
              "data-scroll-key": `output:${agent.agentId}`
            },
            el("code", { textContent: detail.latestOutput })
          )
        )
      );
    }

    if (detail.codexJob) {
      const job = detail.codexJob;
      blocks.push(
        el(
          "div",
          { className: "drawer-block" },
          el("div", { className: "drawer-label", textContent: "关联 Codex 任务" }),
          el(
            "div",
            { className: "codex-box" },
            el(
              "div",
              { className: "codex-meta" },
              el("span", { className: "badge accent", textContent: job.jobId }),
              el("span", {
                className: `badge ${job.status === "completed" ? "ok" : job.status === "failed" ? "err" : "blue"}`,
                textContent: job.status
              }),
              job.phase ? el("span", { className: "badge", textContent: job.phase }) : null,
              job.model ? el("span", { className: "badge", textContent: job.model }) : null,
              job.effort ? el("span", { className: "badge", textContent: job.effort }) : null,
              job.providerLabel ? el("span", { className: "badge", textContent: job.providerLabel }) : null,
              job.sessionId ? el("span", { textContent: `Session: ${job.sessionId}` }) : null,
              job.elapsed ? el("span", { textContent: `耗时: ${job.elapsed}` }) : null
            ),
            job.logTail
              ? el(
                  "pre",
                  {
                    className: "code-box",
                    "data-scroll-key": `codexlog:${agent.agentId}`
                  },
                  el("code", { textContent: job.logTail })
                )
              : null,
            job.outputPreview
              ? el(
                  "pre",
                  {
                    className: "code-box",
                    "data-scroll-key": `codexout:${agent.agentId}`
                  },
                  el("code", { textContent: job.outputPreview })
                )
              : null
          )
        )
      );
    }

    if (detail.fileUris.length > 0) {
      const d = activeDoc();
      blocks.push(
        el(
          "div",
          { className: "drawer-block" },
          el("div", { className: "drawer-label", textContent: "相关文件" }),
          el(
            "div",
            { className: "file-chip-list" },
            detail.fileUris.map((f) => makeFileChip(f, (uri) => controller.openFileUri(uri), d))
          )
        )
      );
    }

    const shellModel = detail.shellModel || agent.shellModel;
    if (shellModel) {
      blocks.push(
        el("div", {
          className: "drawer-shell-note",
          textContent: `转发壳子代理模型: ${shellModel}`
        })
      );
    }

    if (blocks.length === 0) {
      blocks.push(el("div", { className: "empty-hint", textContent: "暂无更多详细记录" }));
    }

    return el("div", { className: "agent-drawer" }, blocks);
  }

  function renderAgentCard(a, convId) {
    const meta = outcomeMeta(a.outcome);
    const isExpanded = controller.state.expandedAgentId === a.agentId;
    const scopeLabel = a.statsScope === "recent-window" ? "近期" : "累计";
    const isLiveOutcome = a.outcome === "running" || a.outcome === "waiting" || a.outcome === "error";
    const liveCopy = a.liveAction || a.currentAction;
    const doneCopy = a.resultSummary || a.taskGoal;
    const touchedFiles = a.touchedFiles;
    const touchedCount = a.touchedFileCount;
    const primaryModel = a.primaryModelLabel || a.model;
    const modelLabel = primaryModel
      ? a.isReviewEngineModel
        ? `${a.typeName === "codex-rescue" ? "执行引擎 " : "审查引擎 "}${primaryModel}`
        : primaryModel
      : null;

    const canJumpConv = Boolean(a.canOpenConversation && controller.canOpenConversation());
    const showAgentCancel = Boolean(
      !controller.state.snapshot?.readOnlyArchive && a.canCancelAudit && a.auditKey && a.auditRunId
    );
    const agentElapsed = showAgentCancel && a.auditStartedAt
      ? formatElapsedSince(a.auditStartedAt, controller.getNowMs())
      : "";
    const isHighlightedAgent = Boolean(
      a.outcome === "running" || a.auditRunId || (a.kind === "swarm" && a.group !== "archived")
    );
    const d = activeDoc();
    const agentTone = resolvePixelToneForVendor(
      a.provider || a.providerId || a.primaryModelLabel || a.model || (a.kind === "swarm" ? "gemini" : "neutral")
    );

    return el(
      "article",
      {
        className: `agent-card${isHighlightedAgent ? " omt-tile" : " omt-tile-quiet"} outcome-${meta.cls}`,
        "data-agent-id": a.agentId
      },
      isHighlightedAgent && d
        ? buildPixelMosaicTail(d, agentTone, {
            seed: seedFromKey(a.agentId),
            cols: 16,
            rows: 8,
            className: "omt-pixel-tail"
          })
        : null,
      isHighlightedAgent ? el("div", { className: "omt-tile-glint", "aria-hidden": "true" }) : null,
      el(
        "div",
        { className: "agent-header-wrap" },
        el(
          "button",
          {
            type: "button",
            className: "agent-header",
            "data-focus-key": `agent:${a.agentId}`,
            "aria-expanded": isExpanded ? "true" : "false",
            onclick: () => void controller.toggleAgent(a.agentId)
          },
          el(
            "div",
            { className: "agent-row1" },
            el(
              "div",
              { className: "agent-identity" },
              el("span", { className: `status-dot ${meta.cls} hw-led-sq ${statusDotTone(meta.cls)}`, "aria-hidden": "true" }),
              el("span", { className: "agent-name", textContent: a.name || a.agentId }),
              modelLabel
                ? el("span", {
                    className: `meta-chip model-pill${a.isReviewEngineModel ? " model-engine" : ""}`,
                    textContent: modelLabel
                  })
                : null,
              el("span", {
                className: `badge ${a.kind === "swarm" ? "teal" : "blue"}`,
                textContent: a.roleLabel || (a.kind === "swarm" ? "Swarm" : "Subagent")
              }),
              a.auditVerdict ? verdictBadge(a.auditVerdict) : null,
              a.codexJobId ? el("span", { className: "badge accent", textContent: a.codexJobId }) : null
            ),
            el(
              "div",
              { className: "agent-stats" },
              el("span", { className: `badge ${meta.badgeCls}`, textContent: meta.label }),
              el("span", { className: "expand-caret", "aria-hidden": "true", textContent: isExpanded ? "▾" : "▸" })
            )
          ),
          isLiveOutcome && liveCopy
            ? el(
                "div",
                {
                  className: `action-bar ${meta.cls === "running" ? "live" : meta.cls === "error" ? "error" : ""}`
                },
                el("span", {
                  className: "action-bar-text",
                  title: liveCopy,
                  textContent: liveCopy
                })
              )
            : !isLiveOutcome && doneCopy
              ? el("div", {
                  className: "agent-summary",
                  title: doneCopy,
                  textContent: doneCopy
                })
              : null,
          el(
            "div",
            { className: "agent-meta-row" },
            a.workspaceLabel
              ? el("span", {
                  className: "meta-chip",
                  title: a.workspaceTooltip || "",
                  textContent: a.workspaceLabel
                })
              : null,
            el("span", { className: "meta-stat" }, "步数 ", el("b", { textContent: String(a.stepCount ?? 0) })),
            el(
              "span",
              { className: "meta-stat", title: `统计范围: ${scopeLabel}` },
              `${scopeLabel} `,
              el("b", { textContent: fmtTokens(a.totalTokens) })
            ),
            a.updatedAt
              ? el("span", {
                  className: "meta-time",
                  title: a.updatedAt,
                  textContent: fmtShortTime(a.updatedAt)
                })
              : null
          )
        ),
        canJumpConv ? makeOpenConvButton(a, `open-conv:${a.agentId}`) : null
      ),
      showAgentCancel
        ? el(
            "div",
            { className: "agent-audit-footer" },
            el(
              "div",
              { className: "agent-audit-meta" },
              a.auditStatus === "cancelling"
                ? el("span", { className: "badge warn", textContent: "正在中止…" })
                : null,
              agentElapsed
                ? el("span", {
                    className: "badge audit-elapsed",
                    "data-elapsed-started-at": String(a.auditStartedAt),
                    textContent: agentElapsed
                  })
                : null
            ),
            renderCancelAuditControls({
              auditKey: a.auditKey,
              runId: a.auditRunId,
              status: a.auditStatus,
              labelSuffix: a.name || a.agentId
            })
          )
        : null,
      touchedFiles.length > 0
        ? el(
            "div",
            { className: "agent-files-footer" },
            el("span", {
              className: "files-label",
              textContent: `已改 ${touchedCount}${a.touchedFilesScope === "recent-window" ? " (近期)" : ""}`
            }),
            el(
              "div",
              { className: "file-chip-list" },
              touchedFiles.map((f) => makeFileChip(f, (uri) => controller.openFileUri(uri), d))
            )
          )
        : null,
      isExpanded ? renderAgentDrawer(a, convId) : null
    );
  }

  function renderSwarmCard(sw, snap, convId, runKey) {
    const memberConvSet = new Set(sw.memberConvIds);
    const members = snap.agents.filter(
      (a) => a.conversationId && memberConvSet.has(a.conversationId) && a.swarmRunId === sw.runId
    );
    const startupMilestones = sw.startupMilestones;
    const milestones = sw.milestones;
    const rawMilestones = members.length === 0 && startupMilestones.length > 0 ? startupMilestones : milestones;
    const tail = sw.boardTail;
    const rawCount = Math.max(tail.length, rawMilestones.length);
    const totalTouchedFiles = snap.digest.swarmSummary.touchedFileCount;

    let statusPill = sw.isStarting ? { cls: "warn", text: "准备中" } : { cls: "", text: "监控中" };
    if (members.length > 0) {
      const runningCount = members.filter((m) => m.outcome === "running").length;
      const waitingCount = members.filter((m) => m.outcome === "waiting").length;
      const errorCount = members.filter((m) => m.outcome === "error").length;
      const completedCount = members.filter((m) => m.outcome === "completed").length;
      if (errorCount > 0) statusPill = { cls: "err", text: "含异常" };
      else if (runningCount > 0) statusPill = { cls: "teal", text: `${runningCount} 运行中` };
      else if (waitingCount > 0) statusPill = { cls: "warn", text: `${waitingCount} 等待` };
      else if (completedCount === 0) statusPill = { cls: "", text: "已关闭" };
      else if (completedCount < members.length) statusPill = { cls: "warn", text: `已完工 ${completedCount}/${members.length}` };
      else statusPill = { cls: "ok", text: `已完工 ${completedCount}/${members.length}` };
    }

    const latestStartup =
      startupMilestones.length > 0
        ? startupMilestones[startupMilestones.length - 1]
        : milestones.length > 0
          ? milestones[milestones.length - 1]
          : null;

    const boardContent = el(
      "div",
      { className: "board-raw-wrap" },
      rawMilestones.length > 0
        ? el(
            "div",
            { className: "milestone-list" },
            rawMilestones.map((ms) =>
              el(
                "div",
                { className: "milestone-item" },
                el("span", { className: "milestone-seq", textContent: `#${ms.seq}` }),
                el("span", { className: "milestone-agent", textContent: ms.agent }),
                el("span", { className: "milestone-summary", title: ms.summary, textContent: ms.summary }),
                ms.time
                  ? el("span", {
                      className: "milestone-time",
                      title: ms.time,
                      textContent: fmtShortTime(ms.time)
                    })
                  : null
              )
            )
          )
        : null,
      tail.length > 0
        ? el(
            "div",
            { className: "board-list", "data-scroll-key": "swarm-board" },
            tail.map((m) =>
              m.isBrief
                ? el(
                    "div",
                    { className: "board-msg board-msg-brief" },
                    el(
                      "div",
                      { className: "board-msg-head" },
                      el(
                        "span",
                        {},
                        el("span", { className: "board-msg-agent", textContent: `#${m.seq} ${m.agent}` }),
                        m.kind ? el("span", { className: "badge", textContent: m.kind }) : null
                      ),
                      el("span", { title: m.time || undefined, textContent: fmtShortTime(m.time) })
                    ),
                    scopedDisclosure(
                      convId,
                      runKey,
                      `brief:${m.seq}`,
                      false,
                      el("span", {
                        className: "brief-preview",
                        textContent: m.preview || "展开任务指派 (brief)"
                      }),
                      el("div", { className: "board-msg-text" }, renderMentionText(m.text)),
                      "brief-disclosure"
                    )
                  )
                : el(
                    "div",
                    { className: "board-msg" },
                    el(
                      "div",
                      { className: "board-msg-head" },
                      el(
                        "span",
                        {},
                        el("span", { className: "board-msg-agent", textContent: `#${m.seq} ${m.agent}` }),
                        m.kind ? el("span", { className: "badge", textContent: m.kind }) : null
                      ),
                      el("span", { title: m.time || undefined, textContent: fmtShortTime(m.time) })
                    ),
                    el("div", { className: "board-msg-text" }, renderMentionText(m.text))
                  )
            )
          )
        : rawMilestones.length === 0
          ? el("div", { className: "empty-hint", textContent: "留言板暂无消息" })
          : null
    );

    return el(
      "section",
      { className: "swarm-panel", "data-section-id": "swarm-section", "aria-label": "并行编码协作进展" },
      el(
        "div",
        { className: "pipeline-head" },
        el("span", { className: "pipeline-title", textContent: "并行编码" }),
        el(
          "div",
          { className: "badge-row" },
          el("span", { className: `badge ${statusPill.cls}`, textContent: statusPill.text }),
          totalTouchedFiles > 0
            ? el("span", { className: "badge", textContent: `改 ${totalTouchedFiles} 文件` })
            : null
        )
      ),
      members.length > 0
        ? el(
            "div",
            { className: "swarm-member-list" },
            members.map((m) => {
              const meta = outcomeMeta(m.outcome);
              const isLive = m.outcome === "running" || m.outcome === "waiting" || m.outcome === "error";
              const summaryText = isLive
                ? m.liveAction || m.currentAction || ""
                : m.resultSummary || m.taskGoal || "";
              const detailParts = [];
              if (m.touchedFileCount > 0) detailParts.push(`改 ${m.touchedFileCount} 文件`);
              if (summaryText) detailParts.push(summaryText);
              const detailText = detailParts.join(" · ");
              const memberModel = m.primaryModelLabel || m.model || null;
              return el(
                "div",
                { className: "swarm-member-row", "data-member-conv-id": m.conversationId },
                el(
                  "div",
                  { className: "swarm-member-row1" },
                  el(
                    "div",
                    { className: "swarm-member-identity" },
                    el("span", { className: `status-dot ${meta.cls} hw-led-sq ${statusDotTone(meta.cls)}`, "aria-hidden": "true" }),
                    el("span", { className: "swarm-member-name", textContent: m.name || m.agentId }),
                    memberModel ? el("span", { className: "meta-chip model-pill", textContent: memberModel }) : null
                  ),
                  el("span", { className: `badge ${meta.badgeCls}`, textContent: meta.label })
                ),
                detailText || m.updatedAt
                  ? el(
                      "div",
                      { className: "swarm-member-row2" },
                      el("span", {
                        className: "swarm-member-detail",
                        title: detailText || undefined,
                        textContent: detailText
                      }),
                      m.updatedAt
                        ? el("span", {
                            className: "swarm-member-time",
                            title: m.updatedAt,
                            textContent: fmtShortTime(m.updatedAt)
                          })
                        : null
                    )
                  : null
              );
            })
          )
        : sw.isStarting
          ? el(
              "div",
              { className: "swarm-startup-row" },
              el("span", { className: "status-dot waiting hw-led-sq warn", "aria-hidden": "true" }),
              el("span", {
                className: "swarm-member-detail",
                title: latestStartup?.summary || undefined,
                textContent: latestStartup?.summary || "协调者已启动协作，等待成员加入…"
              }),
              latestStartup?.time
                ? el("span", {
                    className: "swarm-member-time",
                    title: latestStartup.time,
                    textContent: fmtShortTime(latestStartup.time)
                  })
                : null
            )
          : null,
      scopedDisclosure(
        convId,
        runKey,
        "swarm-board",
        false,
        el("span", { textContent: `原始协作留言板 (${rawCount})` }),
        boardContent,
        "swarm-board-disclosure"
      )
    );
  }

  function renderAgentsTab(snap) {
    const agents = snap.agents;
    const convId = controller.state.conversationId;
    const runKey = snap.workflow.runStartedAt || "default";
    const children = [];

    if (snap.swarm && snap.swarm.isCurrentRun) {
      children.push(renderSwarmCard(snap.swarm, snap, convId, runKey));
    }

    const activeGroup = agents.filter((a) => a.group === "active");
    const currentGroup = agents.filter((a) => a.group === "current");
    const archivedGroup = agents.filter((a) => a.group === "archived");

    if (activeGroup.length > 0) {
      children.push(
        el("div", { className: "section-subhead", textContent: `正在运行 / 等待响应 (${activeGroup.length})` }),
        ...activeGroup.map((a) => renderAgentCard(a, convId))
      );
    }

    if (currentGroup.length > 0) {
      children.push(
        el("div", { className: "section-subhead", textContent: `本轮任务代理 (${currentGroup.length})` }),
        ...currentGroup.map((a) => renderAgentCard(a, convId))
      );
    }

    if (activeGroup.length === 0 && currentGroup.length === 0) {
      children.push(
        el("div", {
          className: "empty-hint",
          textContent: archivedGroup.length > 0 ? "本轮暂无活跃或当前任务代理" : "当前会话暂无子代理或 Swarm 成员"
        })
      );
    }

    if (archivedGroup.length > 0) {
      children.push(
        scopedDisclosure(
          convId,
          runKey,
          "archived-agents",
          false,
          el("span", { textContent: `历史归档与巡检辅助 (${archivedGroup.length})` }),
          el(
            "div",
            { className: "archived-list" },
            archivedGroup.map((a) => renderAgentCard(a, convId))
          ),
          "archived-group"
        )
      );
    }

    return el("div", { className: "section-stack", role: "tabpanel" }, children);
  }

  function renderPlanTab(snap) {
    const plan = snap.plan;
    if (!plan || !plan.exists) {
      return el(
        "div",
        { className: "section-stack", role: "tabpanel" },
        el("div", { className: "empty-hint", textContent: "当前会话尚未生成 plan.md" })
      );
    }
    const sections = plan.sections;
    const totalKb = plan.totalBytes ? (plan.totalBytes / 1024).toFixed(0) : "512+";

    return el(
      "div",
      { className: "section-stack", role: "tabpanel" },
      el(
        "div",
        { className: "doc-card" },
        el(
          "div",
          { className: "doc-head" },
          el("span", { className: "pipeline-title", textContent: plan.title || "当前计划 (plan.md)" }),
          el(
            "div",
            { className: "doc-meta" },
            plan.updatedAt ? el("span", { textContent: `更新于 ${fmtTimeAgo(plan.updatedAt)}` }) : null,
            plan.path
              ? el("button", {
                  type: "button",
                  className: "file-chip",
                  textContent: plan.shortPath || plan.path,
                  title: plan.path,
                  onclick: async (ev) => {
                    const btn = ev.currentTarget;
                    btn.disabled = true;
                    try {
                      await controller.openFileUri(pathToFileUri(plan.path));
                    } finally {
                      btn.disabled = false;
                    }
                  }
                })
              : null
          )
        ),
        plan.truncated
          ? el("div", {
              className: "truncation-banner",
              role: "note",
              textContent: `内容已截断（仅预览前 512 KB），点击上方文件查看全部 ${totalKb} KB`
            })
          : null,
        sections.length > 0
          ? el(
              "div",
              { className: "chapter-pills", role: "navigation", "aria-label": "计划章节跳转" },
              sections.map((sec) =>
                el("button", {
                  type: "button",
                  className: "chapter-pill",
                  textContent: sec.title,
                  onclick: () => controller.jumpToTab("plan", sec.id)
                })
              )
            )
          : null,
        el(
          "div",
          { className: "md-body", "data-scroll-key": "plan-body" },
          renderMarkdownNodes(plan.content || "", document)
        )
      )
    );
  }

  function formatConvergenceStep(r) {
    const roundLabel = `R${r.round}`;
    const sc = r.severityCounts;
    if (sc === null || sc === undefined) {
      return `${roundLabel} ${r.verdict || "无分级数据"}`;
    }
    const c = Number(sc.CRITICAL) || 0;
    const h = Number(sc.HIGH) || 0;
    const m = Number(sc.MEDIUM) || 0;
    const l = Number(sc.LOW) || 0;
    if (r.verdict === "PASS") {
      return l > 0 ? `${roundLabel} L${l} PASS` : `${roundLabel} PASS`;
    }
    if (r.verdict === "REVISE") {
      const parts = [];
      if (c > 0) parts.push(`C${c}`);
      if (h > 0) parts.push(`H${h}`);
      if (m > 0) parts.push(`M${m}`);
      const summary = parts.length > 0 ? parts.join("/") : "C0/H0/M0";
      return `${roundLabel} ${summary} REVISE`;
    }
    const parts = [];
    if (c > 0) parts.push(`C${c}`);
    if (h > 0) parts.push(`H${h}`);
    if (m > 0) parts.push(`M${m}`);
    if (l > 0) parts.push(`L${l}`);
    return `${roundLabel} ${parts.length > 0 ? `${parts.join("/")} ` : ""}${r.verdict || "无分级数据"}`;
  }

  function renderConvergenceStrip(reviews) {
    const groups = [
      { mode: "plan", label: "计划审核" },
      { mode: "code", label: "代码审核" }
    ]
      .map((g) => ({
        ...g,
        items: reviews
          .filter((r) => r.mode === g.mode)
          .sort((a, b) => (Number(a.round) || 0) - (Number(b.round) || 0))
      }))
      .filter((g) => g.items.length > 0);

    if (groups.length === 0) return null;

    return el(
      "section",
      { className: "convergence-strip", "aria-label": "审核收敛轨迹" },
      el("div", { className: "convergence-head", textContent: "收敛轨迹" }),
      groups.map((g) => {
        const last = g.items[g.items.length - 1];
        const esc = last?.meta?.escalation;
        const escLabel =
          esc === "CONFIRM_WITH_USER"
            ? "待确认"
            : esc === "GEMINI_FINALIZE_AND_DISCLOSE"
              ? "终修披露"
              : null;
        const trailChildren = [];
        for (let i = 0; i < g.items.length; i++) {
          const r = g.items[i];
          if (i > 0) {
            trailChildren.push(el("span", { className: "convergence-arrow", "aria-hidden": "true", textContent: "→" }));
          }
          const badgeCls =
            r.verdict === "PASS"
              ? "ok"
              : r.verdict === "REVISE"
                ? (Number(r.severityCounts?.CRITICAL) || 0) > 0 || (Number(r.severityCounts?.HIGH) || 0) > 0
                  ? "err"
                  : "warn"
                : "";
          trailChildren.push(
            el("span", {
              className: `badge convergence-pill${badgeCls ? ` ${badgeCls}` : ""}`,
              textContent: formatConvergenceStep(r)
            })
          );
        }
        if (escLabel) {
          trailChildren.push(
            el("span", { className: "badge warn convergence-esc", textContent: escLabel })
          );
        }
        return el(
          "div",
          { className: "convergence-row", "data-convergence-mode": g.mode },
          el("span", { className: "convergence-label", textContent: g.label }),
          el("div", { className: "convergence-trail" }, trailChildren)
        );
      })
    );
  }

  function renderReviewsTab(snap) {
    const reviews = snap.reviews || [];
    if (reviews.length === 0) {
      return el(
        "div",
        { className: "section-stack", role: "tabpanel" },
        el("div", { className: "empty-hint", textContent: "暂无 Codex 审核记录" })
      );
    }
    const convId = controller.state.conversationId;
    const runKey = snap.workflow?.runStartedAt || "default";
    const sorted = sortReviewsNewestFirst(reviews);
    let seenPlanAnchor = false;
    let seenCodeAnchor = false;

    return el(
      "div",
      { className: "section-stack", role: "tabpanel" },
      renderConvergenceStrip(reviews),
      sorted.map((r) => {
        const meta = r.meta;
        const findings = r.findings;
        const bodyText = r.cleanBody;
        const totalKb = r.totalBytes ? (r.totalBytes / 1024).toFixed(0) : "512+";
        let sectionId;
        if (r.mode === "plan" && !seenPlanAnchor) {
          sectionId = "reviews-plan";
          seenPlanAnchor = true;
        } else if (r.mode === "code" && !seenCodeAnchor) {
          sectionId = "reviews-code";
          seenCodeAnchor = true;
        }
        const metaPills = [
          meta.model ? { cls: "blue", text: meta.model } : null,
          meta.effort ? { cls: "", text: meta.effort } : null,
          meta.provider ? { cls: "accent", text: meta.provider } : null,
          meta.elapsed ? { cls: "", text: `耗时 ${meta.elapsed}` } : null,
          meta.tokens ? { cls: "", text: `Tokens ${meta.tokens}` } : null,
          meta.policy ? { cls: "", text: POLICY_LABELS[meta.policy] || meta.policy } : null,
          meta.nextAction ? { cls: "teal", text: meta.nextAction } : null
        ].filter(Boolean);

        return el(
          "article",
          { className: "doc-card", "data-section-id": sectionId },
          el(
            "div",
            { className: "doc-head" },
            el(
              "div",
              { className: "badge-row" },
              el("span", {
                className: "pipeline-title",
                textContent: `${r.mode === "code" ? "代码审核" : "计划审核"} · R${r.round}`
              }),
              verdictBadge(r.verdict),
              r.meta?.escalation === "CONFIRM_WITH_USER"
                ? el("span", { className: "badge warn", textContent: "已达轮次上限 · 待确认分歧" })
                : r.meta?.escalation === "GEMINI_FINALIZE_AND_DISCLOSE"
                  ? el("span", { className: "badge warn", textContent: "已达轮次上限 · 主模型终修" })
                  : null
            ),
            el(
              "div",
              { className: "doc-meta" },
              r.jobId ? el("span", { className: "badge", textContent: r.jobId }) : null,
              r.updatedAt ? el("span", { textContent: fmtTimeAgo(r.updatedAt) }) : null,
              r.path
                ? el("button", {
                    type: "button",
                    className: "file-chip",
                    textContent: r.shortPath || "打开审查文件",
                    title: r.path,
                    onclick: async (ev) => {
                      const btn = ev.currentTarget;
                      btn.disabled = true;
                      try {
                        await controller.openFileUri(pathToFileUri(r.path));
                      } finally {
                        btn.disabled = false;
                      }
                    }
                  })
                : null
            )
          ),
          metaPills.length > 0
            ? el(
                "div",
                { className: "badge-row" },
                metaPills.map((p) => el("span", { className: `badge ${p.cls}`.trim(), textContent: p.text }))
              )
            : null,
          r.leadSummary ? el("p", { className: "review-lead", textContent: r.leadSummary }) : null,
          findings.length > 0
            ? el(
                "div",
                { className: "findings-box" },
                el("div", { className: "drawer-label", textContent: `检出要点清单 (${findings.length})` }),
                el(
                  "ul",
                  { className: "findings-list" },
                  findings.map((f) =>
                    el(
                      "li",
                      { className: "finding-item" },
                      severityBadge(f.severity),
                      el("span", { className: "finding-title", textContent: f.title })
                    )
                  )
                )
              )
            : null,
          r.truncated
            ? el("div", {
                className: "truncation-banner",
                role: "note",
                textContent: `审核内容已截断（仅预览前 512 KB），总计 ${totalKb} KB`
              })
            : null,
          scopedDisclosure(
            convId,
            runKey,
            `review-body:${r.key}`,
            findings.length === 0,
            el("span", { textContent: "完整审核正文" }),
            el(
              "div",
              { className: "md-body", "data-scroll-key": `review:${r.key}` },
              renderMarkdownNodes(bodyText, document)
            ),
            "review-body-disclosure"
          )
        );
      })
    );
  }

  function formatVerdictDigest(summary) {
    const { roundCount, latestFindingsCount, latestBlockingCount, latestVerdict } = summary;
    if (roundCount === 0) return "待审核";
    if (latestVerdict === "PASS") {
      return latestFindingsCount > 0
        ? `第 ${roundCount} 轮已通过 · 含 ${latestFindingsCount} 项建议`
        : `第 ${roundCount} 轮已通过`;
    }
    if (latestVerdict === "REVISE") {
      if (latestBlockingCount !== null && latestBlockingCount > 0) {
        return `已审 ${roundCount} 轮 · 末轮待修 ${latestBlockingCount} 项`;
      }
      if (latestFindingsCount > 0) {
        return `已审 ${roundCount} 轮 · 末轮要点 ${latestFindingsCount} 项`;
      }
      return `已审 ${roundCount} 轮 · 待修订`;
    }
    return `已审 ${roundCount} 轮 · ${latestVerdict || "待审核"}`;
  }

  function formatVerdictTrailTitle(summary, fallback) {
    if (summary.verdictTrail.length > 0) {
      return summary.verdictTrail.map((v, idx) => `R${idx + 1} ${v}`).join(" → ");
    }
    return fallback;
  }

  function localizePhaseBadge(raw) {
    return raw.replace(/^Plan\s+/, "计划 ").replace(/^Code\s+/, "代码 ");
  }

  function renderDigestCard(snap) {
    const wf = snap.workflow;
    const d = snap.digest;
    const active = d.activeAgents;
    const planS = d.planSummary;
    const swarmS = d.swarmSummary;
    const codeS = d.codeSummary;
    const agentById = new Map(snap.agents.map((ag) => [ag.agentId, ag]));
    const waitingWorkers = snap.agents.filter(
      (ag) => ag.kind === "swarm" && ag.group !== "archived" && ag.outcome === "waiting"
    ).length;

    const planDetail = formatVerdictDigest(planS);
    const planTitle = formatVerdictTrailTitle(planS, planDetail);
    const planKpi = wf.planMax > 0 ? `${wf.planRound}/${wf.planMax}` : String(wf.planRound);
    const planTag = planS.latestVerdict === "PASS" ? "通过" : planS.latestVerdict === "REVISE" ? "待修" : "";
    const planTone = planS.latestVerdict === "PASS" ? "ok" : planS.latestVerdict === "REVISE" ? "warn" : "neutral";
    const planDotCls =
      planS.latestVerdict === "PASS" ? "completed" : planS.latestVerdict === "REVISE" ? "waiting" : "closed";
    const planTab = planS.targetTab || "reviews";
    const hasPlanReview = (snap.reviews || []).some((r) => r.mode === "plan");
    const planSection = planTab === "reviews" && hasPlanReview ? "reviews-plan" : null;

    const swarmParts = [];
    if (swarmS.totalWorkers > 0) {
      if (swarmS.runningWorkers > 0) swarmParts.push(`${swarmS.runningWorkers} 运行`);
      if (waitingWorkers > 0) swarmParts.push(`${waitingWorkers} 等待`);
      if (swarmS.errorWorkers > 0) swarmParts.push(`${swarmS.errorWorkers} 异常`);
      if (swarmS.touchedFileCount > 0) swarmParts.push(`改 ${swarmS.touchedFileCount} 文件`);
    }
    const swarmAllCompleted = swarmS.totalWorkers > 0 && swarmS.completedWorkers === swarmS.totalWorkers;
    const swarmDetail =
      swarmParts.length > 0
        ? swarmParts.join(" · ")
        : swarmS.totalWorkers === 0
          ? snap.swarm?.isCurrentRun && snap.swarm?.isStarting
            ? "准备中"
            : "尚未启动"
          : swarmAllCompleted
            ? "协作完成"
            : swarmS.completedWorkers > 0
              ? "部分已关闭"
              : "已关闭";
    const swarmKpi = `${swarmS.completedWorkers}/${swarmS.totalWorkers}`;
    const swarmTag =
      swarmS.errorWorkers > 0
        ? "异常"
        : swarmS.runningWorkers > 0
          ? "运行"
          : swarmAllCompleted
            ? "完成"
            : "";
    const swarmTone =
      swarmS.errorWorkers > 0
        ? "err"
        : swarmS.runningWorkers > 0
          ? "teal"
          : swarmAllCompleted
            ? "ok"
            : "neutral";
    const swarmDotCls =
      swarmS.errorWorkers > 0
        ? "error"
        : swarmS.runningWorkers > 0
          ? "running"
          : swarmAllCompleted
            ? "completed"
            : "closed";
    const swarmTab = swarmS.targetTab || "agents";
    const hasSwarmSection = Boolean(snap.swarm && snap.swarm.isCurrentRun);
    const swarmSection = swarmTab === "agents" && hasSwarmSection ? "swarm-section" : null;

    const codeDetail = formatVerdictDigest(codeS);
    const codeTitle = formatVerdictTrailTitle(codeS, codeDetail);
    const codeKpi = wf.codeMax > 0 ? `${wf.codeRound}/${wf.codeMax}` : String(wf.codeRound);
    const codeTag = codeS.latestVerdict === "PASS" ? "通过" : codeS.latestVerdict === "REVISE" ? "待修" : "";
    const codeTone = codeS.latestVerdict === "PASS" ? "ok" : codeS.latestVerdict === "REVISE" ? "warn" : "neutral";
    const codeDotCls =
      codeS.latestVerdict === "PASS" ? "completed" : codeS.latestVerdict === "REVISE" ? "waiting" : "closed";
    const codeTab = codeS.targetTab || "reviews";
    const hasCodeReview = (snap.reviews || []).some((r) => r.mode === "code");
    const codeSection = codeTab === "reviews" && hasCodeReview ? "reviews-code" : null;

    const docRef = activeDoc();
    return el(
      "section",
      { className: "digest-card", "aria-label": "当前阶段结论速览" },
      active.length > 0
        ? el(
            "div",
            { className: "digest-live-banner" },
            active.map((a) => {
              const dotCls = outcomeMeta(agentById.get(a.agentId).outcome).cls;
              return el(
                "button",
                {
                  type: "button",
                  className: "digest-live-item",
                  onclick: () => controller.jumpToTab("agents")
                },
                el("span", { className: `status-dot ${dotCls} hw-led-sq ${statusDotTone(dotCls)}`, "aria-hidden": "true" }),
                el("span", { className: "digest-live-name", textContent: a.name }),
                a.roleLabel ? el("span", { className: "badge teal", textContent: a.roleLabel }) : null,
                a.liveAction
                  ? el("span", { className: "digest-live-action", title: a.liveAction, textContent: a.liveAction })
                  : null
              );
            })
          )
        : null,
      el(
        "div",
        { className: "digest-grid" },
        el(
          "button",
          {
            type: "button",
            className: "digest-tile omt-tile",
            title: planTitle,
            onclick: () => controller.jumpToTab(planTab, planSection)
          },
          docRef
            ? buildPixelMosaicTail(docRef, "updater", {
                seed: 11,
                cols: 14,
                rows: 7,
                className: "omt-pixel-tail omt-pixel-tail-subtle"
              })
            : null,
          el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
          el(
            "div",
            { className: "digest-tile-head" },
            el("span", { className: `status-dot ${planDotCls} hw-led-sq ${statusDotTone(planDotCls)}`, "aria-hidden": "true" }),
            el("span", { className: "digest-tile-title", textContent: "计划审核" })
          ),
          el(
            "div",
            { className: "digest-tile-kpi-row" },
            el("span", { className: "digest-tile-kpi", textContent: planKpi }),
            planTag ? el("span", { className: `digest-tile-tag badge ${planTone}`, textContent: planTag }) : null
          ),
          el("div", { className: "digest-tile-sub", title: planTitle, textContent: planDetail })
        ),
        el(
          "button",
          {
            type: "button",
            className: "digest-tile omt-tile",
            title: swarmDetail,
            onclick: () => controller.jumpToTab(swarmTab, swarmSection)
          },
          docRef
            ? buildPixelMosaicTail(docRef, "gemini", {
                seed: 23,
                cols: 14,
                rows: 7,
                className: "omt-pixel-tail omt-pixel-tail-subtle"
              })
            : null,
          el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
          el(
            "div",
            { className: "digest-tile-head" },
            el("span", { className: `status-dot ${swarmDotCls} hw-led-sq ${statusDotTone(swarmDotCls)}`, "aria-hidden": "true" }),
            el("span", { className: "digest-tile-title", textContent: "并行编码" })
          ),
          el(
            "div",
            { className: "digest-tile-kpi-row" },
            el("span", { className: "digest-tile-kpi", textContent: swarmKpi }),
            swarmTag ? el("span", { className: `digest-tile-tag badge ${swarmTone}`, textContent: swarmTag }) : null
          ),
          el("div", { className: "digest-tile-sub", title: swarmDetail, textContent: swarmDetail })
        ),
        el(
          "button",
          {
            type: "button",
            className: "digest-tile omt-tile",
            title: codeTitle,
            onclick: () => controller.jumpToTab(codeTab, codeSection)
          },
          docRef
            ? buildPixelMosaicTail(docRef, "openai", {
                seed: 37,
                cols: 14,
                rows: 7,
                className: "omt-pixel-tail omt-pixel-tail-subtle"
              })
            : null,
          el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
          el(
            "div",
            { className: "digest-tile-head" },
            el("span", { className: `status-dot ${codeDotCls} hw-led-sq ${statusDotTone(codeDotCls)}`, "aria-hidden": "true" }),
            el("span", { className: "digest-tile-title", textContent: "代码审核" })
          ),
          el(
            "div",
            { className: "digest-tile-kpi-row" },
            el("span", { className: "digest-tile-kpi", textContent: codeKpi }),
            codeTag ? el("span", { className: `digest-tile-tag badge ${codeTone}`, textContent: codeTag }) : null
          ),
          el("div", { className: "digest-tile-sub", title: codeTitle, textContent: codeDetail })
        )
      )
    );
  }

  function renderCancelAuditControls({ auditKey, runId, status, labelSuffix = "" }) {
    const st = controller.state;
    const isCancelling = st.cancellingRunId === runId;
    const isConfirming = !isCancelling && st.confirmCancelRunId === runId;
    const ctxLabel = labelSuffix ? `（${labelSuffix}）` : "";

    if (isCancelling) {
      return el(
        "div",
        { className: "audit-cancel-controls", "data-cancel-run-id": runId },
        el("button", {
          type: "button",
          className: "icon-btn hw-key audit-cancel-btn is-cancelling",
          disabled: true,
          textContent: "中止中…"
        })
      );
    }

    if (isConfirming) {
      return el(
        "div",
        { className: "audit-cancel-controls is-confirming", "data-cancel-run-id": runId },
        el("span", { className: "audit-cancel-prompt", textContent: "确认中止（不计轮次）？" }),
        el("button", {
          type: "button",
          className: "icon-btn hw-key danger audit-cancel-confirm-btn",
          "data-focus-key": `cancel-confirm:${runId}`,
          "aria-label": `确认中止审查${ctxLabel}`,
          textContent: "确认中止",
          onclick: (ev) => {
            ev.stopPropagation();
            void controller.cancelAudit({ auditKey, runId });
          }
        }),
        el("button", {
          type: "button",
          className: "icon-btn hw-key audit-cancel-dismiss-btn",
          "data-focus-key": `cancel-dismiss:${runId}`,
          "aria-label": `取消中止操作${ctxLabel}`,
          textContent: "取消",
          onclick: (ev) => {
            ev.stopPropagation();
            controller.dismissCancelAudit(runId);
          }
        })
      );
    }

    const btnLabel = status === "cancelling" ? "重试中止" : "中止审查";
    return el(
      "div",
      { className: "audit-cancel-controls", "data-cancel-run-id": runId },
      el("button", {
        type: "button",
        className: `icon-btn hw-key audit-cancel-btn${status === "cancelling" ? " is-retry" : ""}`,
        "data-focus-key": `cancel-trigger:${runId}`,
        "aria-label": `${btnLabel}${ctxLabel}`,
        textContent: btnLabel,
        onclick: (ev) => {
          ev.stopPropagation();
          controller.requestCancelAudit(runId);
        }
      })
    );
  }

  function renderUpgradeBanner(st) {
    if (!st.upgradeAvailableVersion) return null;
    const cleanVer = String(st.upgradeAvailableVersion).replace(/^v/i, "");
    return el(
      "div",
      { className: "upgrade-banner", role: "status", "aria-live": "polite" },
      el("span", {
        className: "upgrade-banner-text",
        textContent: `插件后端已更新至 v${cleanVer}`
      }),
      el("button", {
        type: "button",
        className: "icon-btn hw-key upgrade-reload-btn",
        "data-focus-key": "upgrade-reload-btn",
        textContent: "立即刷新界面",
        onclick: () => controller.triggerUpgradeReload()
      })
    );
  }

  function renderArchiveSelect(st) {
    if (!Array.isArray(st.archives) || st.archives.length === 0) return null;
    const currentValue = st.selectedArchiveId || "";
    const selectEl = el(
      "select",
      {
        className: "archive-select",
        "aria-label": "切换本会话历史轮次",
        "data-focus-key": "archive-select",
        onchange: (ev) => controller.selectArchive(ev.currentTarget.value || null)
      },
      el("option", { value: "", selected: !currentValue, textContent: "当前轮次" }),
      st.archives.map((arch) =>
        el("option", {
          value: arch.id,
          selected: currentValue === arch.id,
          textContent: formatArchiveOptionLabel(arch)
        })
      )
    );
    selectEl.value = currentValue;
    return selectEl;
  }

  function renderTopbarMetaAndArchiveBar({
    doc: docRef,
    statusNode,
    archiveSelectNode,
    showReturnLive,
    refreshing,
    onReturnLive,
    onRefresh
  }) {
    const metaRow = el(
      "div",
      { className: "topbar-meta-row" },
      el("div", { className: "topbar-meta-left" }, statusNode, archiveSelectNode),
      el(
        "div",
        { className: "topbar-meta-right" },
        el(
          "button",
          {
            type: "button",
            className: `icon-btn hw-key sq refresh-icon-btn${refreshing ? " is-spinning" : ""}`,
            "data-focus-key": "refresh-btn",
            "aria-label": refreshing ? "正在刷新" : "刷新进度",
            title: refreshing ? "正在刷新…" : "刷新进度",
            disabled: refreshing,
            onclick: onRefresh
          },
          docRef ? buildPxIcon(docRef, "refresh", { size: 12 }) : null
        )
      )
    );
    const archiveBar = showReturnLive
      ? el(
          "div",
          { className: "topbar-archive-bar" },
          el("button", {
            type: "button",
            className: "icon-btn hw-key return-live-btn",
            "data-focus-key": "return-live-btn",
            textContent: "返回当前轮次",
            onclick: onReturnLive
          })
        )
      : null;
    return [metaRow, archiveBar];
  }

  function renderLiveAuditBanner(snap) {
    if (!snap || snap.readOnlyArchive === true || !snap.liveAudit) return null;
    const la = snap.liveAudit;
    const modeLabel = la.mode === "code" ? "代码审查" : "计划审查";
    const roundLabel = la.round ? `R${la.round}` : "";
    const heading = roundLabel ? `${modeLabel} · ${roundLabel}` : modeLabel;
    const activity =
      la.liveActivity ||
      la.phase ||
      (la.status === "cancelling" ? "正在中止审查…" : "正在执行 Codex 审查…");
    const elapsed = formatElapsedSince(la.startedAt, controller.getNowMs());
    const canCancel = Boolean(la.canCancel && la.key && la.runId);
    const d = activeDoc();
    const auditTone = resolvePixelToneForVendor(
      la.provider || la.providerId || la.modelLabel || la.model || "openai"
    );

    return el(
      "section",
      {
        className: `live-audit-banner omt-tile hw-reticle-host${la.status === "cancelling" ? " is-cancelling" : ""}`,
        "aria-label": "运行中 Codex 审查",
        "data-live-audit-run-id": la.runId || undefined
      },
      d ? buildCornerReticles(d, { tone: "accent" }) : null,
      d
        ? buildPixelMosaicTail(d, auditTone, {
            seed: seedFromKey(la.runId || la.key || "live-audit"),
            cols: 16,
            rows: 8,
            className: "omt-pixel-tail"
          })
        : null,
      el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
      el(
        "div",
        { className: "live-audit-head" },
        el(
          "div",
          { className: "live-audit-identity" },
          el("span", {
            className: `status-dot ${la.status === "cancelling" ? "waiting" : "running"} hw-led-sq ${la.status === "cancelling" ? "warn" : "ok"}`,
            "aria-hidden": "true"
          }),
          el("span", { className: "live-audit-title", textContent: heading }),
          la.modelLabel ? el("span", { className: "badge accent", textContent: la.modelLabel }) : null,
          la.jobId ? el("span", { className: "badge", textContent: la.jobId }) : null,
          la.status === "cancelling"
            ? el("span", { className: "badge warn", textContent: "取消中" })
            : null
        ),
        elapsed
          ? el("span", {
              className: "badge audit-elapsed",
              "data-elapsed-started-at": String(la.startedAt),
              textContent: elapsed
            })
          : null
      ),
      el(
        "div",
        { className: "live-audit-row" },
        el("span", { className: "live-audit-activity", title: activity, textContent: activity }),
        canCancel
          ? renderCancelAuditControls({
              auditKey: la.key,
              runId: la.runId,
              status: la.status,
              labelSuffix: heading
            })
          : null
      )
    );
  }

  function renderToastNode(st) {
    if (!st.toast) return null;
    return el(
      "div",
      { className: "toast-bar", role: "alert" },
      el("span", { className: "toast-text", textContent: st.toast }),
      st.toastCopyText && typeof navigator !== "undefined" && navigator.clipboard?.writeText
        ? el("button", {
            type: "button",
            className: "icon-btn hw-key",
            textContent: "复制路径",
            onclick: async () => {
              const startConvGen = st.convGen;
              const startConvId = st.conversationId;
              const copyText = st.toastCopyText;
              try {
                await navigator.clipboard.writeText(copyText);
                if (
                  controller.state.disposed ||
                  controller.syncConversation() ||
                  controller.state.convGen !== startConvGen ||
                  controller.state.conversationId !== startConvId
                ) {
                  return;
                }
                controller.showToast("已复制到剪贴板", 1800);
              } catch {
                if (
                  controller.state.disposed ||
                  controller.syncConversation() ||
                  controller.state.convGen !== startConvGen ||
                  controller.state.conversationId !== startConvId
                ) {
                  return;
                }
                controller.showToast(`无法自动复制，请手动复制: ${copyText}`, 4500, copyText);
              }
            }
          })
        : null,
      el("button", {
        type: "button",
        className: "icon-btn hw-key",
        textContent: "关闭",
        onclick: () => controller.clearToast()
      })
    );
  }

  function render() {
    const savedPos = captureViewPositions(rootEl);
    const st = controller.state;
    const snap = st.snapshot;
    const d = activeDoc();
    const activeAppearance =
      normalizeClientAppearance(snap?.appearance) || st.appearance || APPEARANCE_DEFAULTS;
    if (d) {
      applyAppearanceAttributes(d, activeAppearance);
    }
    const stageText = resolveStageBannerText(st, snap);
    const displayVersion = formatDisplayVersion(CLIENT_VERSION);
    const dotMatrixBanner = d
      ? el(
          "div",
          { className: "omt-stage-banner-wrap" },
          buildDotMatrixBanner(d, stageText, {
            cols: 0,
            rows: 5,
            ariaLabel: `工作流阶段 ${stageText}`,
            className: "omt-dotmatrix stage-dotmatrix"
          }),
          buildDotMatrixBanner(d, `V${displayVersion}`, {
            cols: 0,
            rows: 5,
            cell: 3,
            gap: 1,
            tone: stageText === "DONE" ? "ok" : "accent",
            ariaLabel: `版本 ${displayVersion}`,
            className: "omt-dotmatrix omt-dotmatrix-version"
          })
        )
      : null;
    const dotCanvasNode = d
      ? buildDotMatrixCanvas(d, { id: "sc-dm-bg", width: 640, height: 960 })
      : null;
    const topoNode =
      d && activeAppearance.backgroundEffect === "topo-contour"
        ? buildTopoBackdrop(d, { className: "omt-topo-bg" })
        : null;
    const upgradeNode = renderUpgradeBanner(st);
    const toastNode = renderToastNode(st);
    const archiveSelectNode = renderArchiveSelect(st);
    const isSelectedArchive = Boolean(st.selectedArchiveId || snap?.readOnlyArchive === true);

    if (!st.hasWorkflow || !snap) {
      const topbar = el(
        "header",
        { className: "topbar" },
        dotMatrixBanner,
        el(
          "div",
          { className: "topbar-card omt-group topbar-card-compact" },
          el("div", {
            className: "topbar-conv-title",
            textContent: st.selectedArchiveId ? "正在切换历史轮次…" : "当前会话"
          }),
          ...renderTopbarMetaAndArchiveBar({
            doc: d,
            statusNode: isSelectedArchive
              ? el("span", { className: "badge archive-readonly-badge", textContent: "历史只读" })
              : null,
            archiveSelectNode,
            showReturnLive: isSelectedArchive,
            refreshing: st.refreshing,
            onReturnLive: () => controller.selectArchive(null),
            onRefresh: () => void controller.refreshSnapshot({ force: true })
          })
        )
      );

      let cardContent;
      if (st.loading) {
        cardContent = el("div", { className: "empty-state-body", textContent: "正在加载工作流状态…" });
      } else if (st.emptyReason === "no_conversation" || !st.conversationId) {
        cardContent = [
          el("h2", { className: "empty-state-title", textContent: "请在对话侧边栏中打开 My Workflow" }),
          el("p", {
            className: "empty-state-body",
            textContent: "在任意对话右上角 + 菜单打开 My Workflow 面板，即可自动绑定并追踪当前会话进度。"
          })
        ];
      } else {
        cardContent = [
          el("h2", { className: "empty-state-title", textContent: "当前会话尚未启动 My Workflow" }),
          el("p", {
            className: "empty-state-body",
            textContent: "直接提出开发需求，或在对话中输入「按 My Workflow 推进」后，这里会自动实时显示 6 步进度与子代理动态。"
          }),
          el(
            "div",
            { className: "empty-state-meta" },
            el("span", {
              className: "badge",
              title: st.conversationId,
              textContent: st.conversationId.slice(0, 8)
            })
          )
        ];
      }

      syncRoot(
        el(
          "div",
          { className: "shell hw-pane" },
          dotCanvasNode,
          topoNode,
          el(
            "div",
            { className: "hw-pane-inner" },
            upgradeNode,
            topbar,
            toastNode,
            el("section", { className: "empty-state-card omt-group", "aria-live": "polite" }, cardContent)
          )
        )
      );
      meterManager?.commit(new Set());
      restoreViewPositions(rootEl, savedPos);
      return;
    }

    const wf = snap.workflow;
    const convs = snap.conversations || [];
    const selectedId = st.conversationId;
    const selectedConv = convs.find((c) => c.id === selectedId);
    const steps = wf.steps;
    const currentAgentCount = snap.digest.currentAgentCount;
    const reviewsCount = snap.reviews.length;
    const isReadOnlyArchive = snap.readOnlyArchive === true;
    const isDone = wf.stepNumber === 6 && !wf.isRunning;
    const fallbackTitle = selectedId ? selectedId.slice(0, 8) : "当前会话";
    const rawTitle = selectedConv?.title || fallbackTitle;
    const currentTitle = cleanTaskDisplayTitle(rawTitle) || fallbackTitle;
    const updatedAgo = fmtTimeAgo(snap.generatedAt);
    const waitingStatusText = updatedAgo ? `等待输入 · ${updatedAgo}` : "等待输入";
    const statusNode = isReadOnlyArchive
      ? el("span", { className: "badge archive-readonly-badge", textContent: "历史只读" })
      : el(
          "span",
          {
            className: `status-pill ${wf.isRunning ? "running" : isDone ? "done" : ""}`,
            role: "status",
            "aria-live": "polite"
          },
          el("span", {
            className: `status-dot ${wf.isRunning ? "running" : isDone ? "completed" : "waiting"} hw-led-sq ${wf.isRunning || isDone ? "ok" : "warn"}`,
            "aria-hidden": "true"
          }),
          el("span", {
            className: "status-pill-text",
            textContent: wf.isRunning ? "运行中" : isDone ? "已完成" : waitingStatusText
          })
        );

    const topbar = el(
      "header",
      { className: "topbar" },
      dotMatrixBanner,
      el(
        "div",
        { className: "topbar-card omt-group" },
        el("h1", {
          className: "topbar-conv-title",
          title: currentTitle,
          textContent: currentTitle
        }),
        ...renderTopbarMetaAndArchiveBar({
          doc: d,
          statusNode,
          archiveSelectNode,
          showReturnLive: isReadOnlyArchive,
          refreshing: st.refreshing,
          onReturnLive: () => controller.selectArchive(null),
          onRefresh: () => void controller.refreshSnapshot({ force: true })
        })
      )
    );

    const liveAuditNode = renderLiveAuditBanner(snap);

    const latestPlanVerdict = snap.digest?.planSummary?.latestVerdict;
    const latestCodeVerdict = snap.digest?.codeSummary?.latestVerdict;
    const hasCurrentRunAgentError = (snap.agents || []).some(
      (ag) => ag.group !== "archived" && ag.outcome === "error"
    );
    const hasWorkflowError = Boolean(
      hasCurrentRunAgentError ||
        snap.digest.swarmSummary.errorWorkers > 0
    );
    const hasLatestRevise = latestCodeVerdict
      ? latestCodeVerdict === "REVISE"
      : latestPlanVerdict === "REVISE";
    const hasReviseWarning = hasLatestRevise || snap.liveAudit?.status === "cancelling";
    const pipelineTone = isDone
      ? "ok"
      : hasWorkflowError
        ? "danger"
        : hasReviseWarning
          ? "warn"
          : "accent";
    const stepNum = Math.max(0, Math.min(6, Number(wf.stepNumber || 0)));
    const activeKeys = new Set();

    const pipelinePanel = el(
      "section",
      { className: "panel pipeline-panel omt-group hw-reticle-host", "aria-label": "工作流进度" },
      d ? buildCornerReticles(d, { tone: pipelineTone }) : null,
      el(
        "div",
        { className: "pipeline-head" },
        el(
          "span",
          { className: "pipeline-title omt-title-with-glyph" },
          d ? buildDotGlyph(d, "flow", isDone ? "ok" : pipelineTone) : null,
          el("span", { textContent: "工作流" })
        ),
        el(
          "div",
          { className: "badge-row" },
          el("span", {
            className: `badge ${wf.planRound > 0 ? "accent" : ""}`,
            textContent: localizePhaseBadge(wf.planBadge)
          }),
          el("span", {
            className: `badge ${wf.codeRound > 0 ? "blue" : ""}`,
            textContent: localizePhaseBadge(wf.codeBadge)
          })
        )
      ),
      el(
        "div",
        { className: "pipeline-track" },
        steps.map((s) =>
          el(
            "div",
            {
              className: `step-node ${s.status || "pending"}`,
              title: s.detail || s.title
            },
            el("span", {
              className: "step-num",
              textContent: s.status === "done" ? "✓" : String(s.number)
            }),
            el("span", { className: "step-title", textContent: s.shortTitle })
          )
        )
      ),
      meterManager
        ? meterManager.mount(
            "workflow-progress",
            {
              ratio: stepNum / 6,
              tone: pipelineTone,
              size: "md",
              detents: 6,
              ariaLabel: `工作流总体进度 ${stepNum}/6`
            },
            activeKeys
          )
        : null,
      el("div", { className: "hw-px-rule", "aria-hidden": "true" }),
      el(
        "div",
        { className: "stage-banner" },
        el("span", {
          className: "stage-banner-label",
          textContent: wf.stageLabel || wf.activeStage || "准备中"
        }),
        wf.note ? el("span", { className: "stage-banner-note", title: wf.note, textContent: wf.note }) : null
      )
    );

    const digestCard = renderDigestCard(snap);

    const tabOrder = ["agents", "plan", "reviews"];
    const onTabKeyDown = (ev, currentTab) => {
      const idx = tabOrder.indexOf(currentTab);
      let nextIdx = -1;
      if (ev.key === "ArrowRight") nextIdx = (idx + 1) % tabOrder.length;
      else if (ev.key === "ArrowLeft") nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length;
      else if (ev.key === "Home") nextIdx = 0;
      else if (ev.key === "End") nextIdx = tabOrder.length - 1;
      else return;
      ev.preventDefault();
      const nextTab = tabOrder[nextIdx];
      controller.setTab(nextTab);
      const nextBtn = rootEl.querySelector?.(`[data-focus-key="tab:${nextTab}"]`);
      nextBtn?.focus?.();
    };

    const tabs = el(
      "div",
      {
        className: "tabbar",
        role: "tablist",
        focusgroup: "tablist nomemory",
        "aria-label": "工作流视图切换"
      },
      el(
        "button",
        {
          type: "button",
          role: "tab",
          className: "tab-btn",
          title: "成员与模型动态",
          "data-focus-key": "tab:agents",
          tabindex: st.activeTab === "agents" ? 0 : -1,
          focusgroupstart: st.activeTab === "agents",
          "aria-selected": st.activeTab === "agents" ? "true" : "false",
          onclick: () => controller.setTab("agents"),
          onkeydown: (ev) => onTabKeyDown(ev, "agents")
        },
        el("span", { className: "tab-label", textContent: "成员与模型动态" }),
        el("span", { className: "tab-count", textContent: String(currentAgentCount) })
      ),
      el(
        "button",
        {
          type: "button",
          role: "tab",
          className: "tab-btn",
          title: "当前计划",
          "data-focus-key": "tab:plan",
          tabindex: st.activeTab === "plan" ? 0 : -1,
          focusgroupstart: st.activeTab === "plan",
          "aria-selected": st.activeTab === "plan" ? "true" : "false",
          onclick: () => controller.setTab("plan"),
          onkeydown: (ev) => onTabKeyDown(ev, "plan")
        },
        el("span", { className: "tab-label", textContent: "当前计划" }),
        snap.plan?.exists ? el("span", { className: "tab-count", textContent: "1" }) : null
      ),
      el(
        "button",
        {
          type: "button",
          role: "tab",
          className: "tab-btn",
          title: "审核记录",
          "data-focus-key": "tab:reviews",
          tabindex: st.activeTab === "reviews" ? 0 : -1,
          focusgroupstart: st.activeTab === "reviews",
          "aria-selected": st.activeTab === "reviews" ? "true" : "false",
          onclick: () => controller.setTab("reviews"),
          onkeydown: (ev) => onTabKeyDown(ev, "reviews")
        },
        el("span", { className: "tab-label", textContent: "审核记录" }),
        el("span", { className: "tab-count", textContent: String(reviewsCount) })
      )
    );

    const tabBody =
      st.activeTab === "plan"
        ? renderPlanTab(snap)
        : st.activeTab === "reviews"
          ? renderReviewsTab(snap)
          : renderAgentsTab(snap);

    syncRoot(
      el(
        "div",
        { className: "shell hw-pane" },
        dotCanvasNode,
        topoNode,
        el(
          "div",
          { className: "hw-pane-inner" },
          upgradeNode,
          topbar,
          toastNode,
          liveAuditNode,
          pipelinePanel,
          digestCard,
          el("div", { className: "hw-px-rule", "aria-hidden": "true" }),
          tabs,
          tabBody
        )
      )
    );
    meterManager?.commit(activeKeys);

    const scrollTargetId = st.pendingScrollTargetId;
    if (scrollTargetId) {
      st.pendingScrollTargetId = null;
      const target =
        typeof rootEl.querySelector === "function"
          ? rootEl.querySelector(`[data-section-id="${escapeCss(scrollTargetId)}"]`)
          : null;
      if (target && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ block: "start" });
      } else {
        restoreViewPositions(rootEl, savedPos);
      }
    } else {
      restoreViewPositions(rootEl, savedPos);
    }
  }

  render.dispose = () => meterManager?.dispose?.();
  render.setHidden = (hidden) => meterManager?.setHidden?.(hidden);
  render.meterManager = meterManager;
  return render;
}

function mountPanel() {
  const rootEl = document.getElementById("app");
  if (!rootEl) return;

  syncSidecarTheme(document, window);
  applyAppearanceAttributes(document, APPEARANCE_DEFAULTS);

  const observer =
    typeof MutationObserver === "function"
      ? new MutationObserver(() => syncSidecarTheme(document, window))
      : null;
  if (observer) {
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
  }

  const transport = createSidecarTransport({ win: window });
  let renderFn = () => {};
  const controller = createPanelController({
    transport,
    isHidden: () => Boolean(document.hidden),
    onRender: () => renderFn()
  });
  renderFn = createPanelRenderer({ rootEl, controller, doc: document, win: window });
  const unbindGlint = bindTileGlintPointer(rootEl, window);

  const mediaQuery = window.matchMedia?.("(prefers-color-scheme: dark)");
  const onMediaChange = () => syncSidecarTheme(document, window);
  if (mediaQuery?.addEventListener) {
    mediaQuery.addEventListener("change", onMediaChange);
  }

  const onVisibilityChange = () => {
    renderFn.setHidden?.(Boolean(document.hidden));
    controller.handleVisibilityChange();
  };

  const cleanup = () => {
    observer?.disconnect();
    unbindGlint?.();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (mediaQuery?.removeEventListener) {
      mediaQuery.removeEventListener("change", onMediaChange);
    }
    renderFn.dispose?.();
    controller.dispose();
  };

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", cleanup);
  window.addEventListener("beforeunload", cleanup);

  controller.start();
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  mountPanel();
}
