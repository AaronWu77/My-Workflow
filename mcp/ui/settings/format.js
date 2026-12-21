import { ORCHESTRATOR_DISPLAY_LABELS } from "./constants.js";

function isBuiltInShorthand(m) {
  return (
    (m.id === "gpt-6.2-sol" && m.alias === "sol") ||
    (m.id === "gpt-6.3-astra" && m.alias === "astra")
  );
}

/** Return the human-readable display label for Orchestrator fixed IDs. */
export function getModelDisplayName(id, fallback = null) {
  if (id && Object.prototype.hasOwnProperty.call(ORCHESTRATOR_DISPLAY_LABELS, id)) {
    return ORCHESTRATOR_DISPLAY_LABELS[id];
  }
  return fallback || id || "";
}

/**
 * Format a compact model option label without arrow or legacy "变体:" noise.
 * Shows custom alias in parentheses only when it differs from id and is not a built-in shorthand.
 */
export function formatModelOptionLabel(m) {
  const displayId = getModelDisplayName(m.id, m.id);
  const showAlias = Boolean(m.alias && m.alias !== m.id && !isBuiltInShorthand(m));
  const effortSuffix = m.effort ? ` [${m.effort}]` : "";
  if (showAlias) {
    return `${displayId} (${m.alias})${effortSuffix}`;
  }
  return `${displayId}${effortSuffix}`;
}

export function fmtTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(2).replace(/\.?0+$/, "")}K`;
  return String(Math.round(v));
}

/** Format a nullable token breakdown cell ("—" for missing/null, measured 0 stays "0"). */
export function fmtTokenCell(n) {
  if (n === null || n === undefined) return "—";
  return fmtTokens(n);
}

export function fmtBytes(bytes) {
  const v = Number(bytes || 0);
  if (!Number.isFinite(v) || v <= 0) return "0B";
  if (v < 1024) return `${Math.round(v)}B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1).replace(/\.0$/, "")}KB`;
  return `${(v / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")}MB`;
}

export function fmtReqTimestamp(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}:${ss}`;
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `${mo}-${da} ${hh}:${mm}`;
}

export function fmtResetCountdown(iso) {
  if (!iso) return "";
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return "";
  const diffMs = target - Date.now();
  if (diffMs <= 0) return "即将重置";
  const mins = Math.floor(diffMs / 60000);
  if (mins < 60) return `${mins}分后重置`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return `${hrs}h${remMins > 0 ? `${remMins}m` : ""}后重置`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return `${days}d${remHrs > 0 ? ` ${remHrs}h` : ""}后重置`;
}

export function fmtTimestampShort(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${mo}-${da} ${hh}:${mm}`;
}

/** Safe DOM builder helper (Zero HTML string injection). */
export function createElFactory(doc = document) {
  return function el(tag, props, ...children) {
    const node = doc.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "className") node.className = v;
        else if (k === "textContent") node.textContent = String(v);
        else if (k === "selected") node.selected = Boolean(v);
        else if (k === "checked") node.checked = Boolean(v);
        else if (k === "disabled") node.disabled = Boolean(v);
        else if (k === "readOnly") node.readOnly = Boolean(v);
        else if (k === "required") node.required = Boolean(v);
        else if (k === "autofocus") {
          node.autofocus = true;
          node.setAttribute("autofocus", "");
        } else if (k === "value") {
          node.value = String(v);
          if (tag === "progress" || tag === "button") node.setAttribute("value", String(v));
        } else if (k === "hidden") {
          if (v === "until-found") {
            node.setAttribute("hidden", "until-found");
          } else if (v === true) {
            node.hidden = true;
            node.setAttribute("hidden", "");
          }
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
            node.append(typeof nested === "string" ? doc.createTextNode(nested) : nested);
          }
        }
      } else {
        node.append(typeof child === "string" ? doc.createTextNode(child) : child);
      }
    }
    return node;
  };
}

export function escapeCss(str) {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(str);
  }
  return String(str).replace(/([^\w-])/g, "\\$1");
}

export function captureFocus(rootEl, doc) {
  const activeKey = doc?.activeElement?.getAttribute?.("data-focus-key") || null;
  const winX = typeof window !== "undefined" ? window.scrollX || 0 : 0;
  const winY = typeof window !== "undefined" ? window.scrollY || 0 : 0;
  return { activeKey, winX, winY };
}

export function restoreFocus(rootEl, saved) {
  if (saved.activeKey && typeof rootEl.querySelector === "function") {
    const target = rootEl.querySelector(`[data-focus-key="${escapeCss(saved.activeKey)}"]`);
    if (target && typeof target.focus === "function") {
      target.focus({ preventScroll: true });
    }
  }
  if ((saved.winX || saved.winY) && typeof window !== "undefined" && typeof window.scrollTo === "function") {
    window.scrollTo(saved.winX, saved.winY);
  }
}

export function codingEngineLabel(engine) {
  if (engine === "codex_cli") return "Codex 写码";
  if (engine === "native_http_chat") return "HTTP 写码";
  return "原生 Swarm";
}

export function vendorThemeClass(preview, { isAnchor = false } = {}) {
  if (isAnchor) return "vendor-gemini";
  if (!preview || preview.ok === false || preview.warning) return "vendor-warn";
  if (preview.kind === "inherit" || preview.kind === "native_swarm" || preview.engine === "native_swarm") {
    return "vendor-antigravity";
  }
  const probe = `${preview.providerId || ""} ${preview.providerLabel || ""} ${preview.baseUrl || ""}`.toLowerCase();
  if (probe.includes("openai") || probe.includes("chatgpt")) return "vendor-openai";
  if (probe.includes("deepseek")) return "vendor-deepseek";
  return "vendor-custom";
}

export function engineBadgeMeta(provider) {
  const isHttpChat = provider?.engine === "native_http_chat" || provider?.wireApi === "chat";
  return isHttpChat
    ? { cls: "badge teal", text: "原生 HTTP · 只读工具" }
    : { cls: "badge blue", text: "Codex CLI" };
}

export function probeCapabilitySummary(res) {
  if (!res) return null;
  const caps = res.capabilities;
  if (!caps) {
    return res.ok ? `连接成功 · ${res.latencyMs ?? 0} ms` : res.error || "连接失败";
  }
  const parts = [
    `模型列表: ${caps.modelsEndpoint || "unknown"}`,
    `对话接口: ${caps.chatCompletions || "unknown"}`,
    `工具调用: ${caps.toolCalling || "unknown"}`
  ];
  if (res.latencyMs != null) parts.push(`${res.latencyMs} ms`);
  return res.ok ? parts.join(" · ") : `${res.error || "连接异常"} (${parts.join(" · ")})`;
}
