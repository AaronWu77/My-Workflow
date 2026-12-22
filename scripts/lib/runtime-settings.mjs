// Codex runtime settings, RuntimeContext resolution, model/effort/transport validation,
// and anti-defensive instructions. Pure Node ESM, zero external deps.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "../..");

export const ALLOWED_MODELS = ["gpt-6.3-astra", "gpt-6.2-sol"];
export const ALLOWED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const ALLOWED_TRANSPORT_MODES = ["ws-first", "stream-only"];

const MODEL_ALIASES = new Map([
  ["gpt-6.3-astra", "gpt-6.3-astra"],
  ["6.3-astra", "gpt-6.3-astra"],
  ["6.3astra", "gpt-6.3-astra"],
  ["gpt6.3-astra", "gpt-6.3-astra"],
  ["astra", "gpt-6.3-astra"],
  ["gpt-6.2-sol", "gpt-6.2-sol"],
  ["6.2-sol", "gpt-6.2-sol"],
  ["6.2sol", "gpt-6.2-sol"],
  ["gpt6.2-sol", "gpt-6.2-sol"],
  ["sol", "gpt-6.2-sol"]
]);

export const DEFAULT_SETTINGS = {
  taskModel: "gpt-6.3-astra",
  reviewModel: "gpt-6.2-sol",
  defaultEffort: "high",
  transportMode: "ws-first",
  antiDefensive: true,
  mergeRemote: false,
  remoteHost: ""
};

export const ANTI_DEFENSIVE_INSTRUCTIONS = [
  "Engineering & Communication Contract:",
  "1. No defensive coding: Trust internal types, module invariants, and caller contracts. Fail fast on broken invariants instead of adding speculative try/catch wrappers, silent no-op fallbacks, redundant null/type checks on internal arguments, or unrequested backwards-compatibility shims. Validate only at real external/IO boundaries.",
  "2. Direct, surgical edits: Change target code cleanly in place. Do not leave dead fallback branches, duplicate helper wrappers, or 'just in case' guards.",
  "3. No defensive prose: Lead directly with the root cause, exact file/line evidence, and concrete changes or verdict. Omit disclaimers, hedging ('to be safe...', 'without breaking existing logic...'), and generic caveats."
].join("\n");

const ALLOWED_RUNTIME_CONTEXT_KEYS = new Set([
  "codexHome",
  "storeDir",
  "workflowSettingsPath",
  "brainRoot",
  "timeoutMs"
]);

function isPlainObject(val) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === null || proto === Object.prototype;
}

/**
 * Resolve normalized RuntimeContext from explicit overrides, environment variables,
 * or default host locations.
 * @param {object} [overrides]
 * @returns {{ codexHome: string, storeDir: string, workflowSettingsPath: string, brainRoot: string }}
 */
export function resolveRuntimeContext(overrides) {
  const o = overrides === undefined ? {} : overrides;
  if (!isPlainObject(o)) {
    throw new Error("RuntimeContext overrides must be a plain object.");
  }
  for (const key of Object.keys(o)) {
    if (!ALLOWED_RUNTIME_CONTEXT_KEYS.has(key)) {
      throw new Error(`Invalid RuntimeContext key "${key}". Pass RuntimeContext fields directly.`);
    }
  }
  const codexHome = path.resolve(
    o.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex")
  );
  const storeDir = path.resolve(
    o.storeDir ||
      process.env.MY_WORKFLOW_STORE_DIR ||
      path.join(codexHome, "antigravity-plugin")
  );
  const workflowSettingsPath = path.resolve(
    o.workflowSettingsPath ||
      process.env.MY_WORKFLOW_SETTINGS_PATH ||
      path.join(PLUGIN_ROOT, "data", "settings.json")
  );
  const brainRoot = path.resolve(
    o.brainRoot ||
      process.env.MY_WORKFLOW_BRAIN_ROOT ||
      path.join(
        process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity"),
        "brain"
      )
  );
  return { codexHome, storeDir, workflowSettingsPath, brainRoot };
}

export function pluginStoreDir(ctx) {
  return path.resolve(ctx.storeDir);
}

export function settingsPath(ctx) {
  return path.join(pluginStoreDir(ctx), "settings.json");
}

export function normalizeRuntimeSettings(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("Codex settings.json must be a JSON object.");
  }
  const providerModels = {};
  if (isPlainObject(raw.providerModels)) {
    for (const [providerId, entry] of Object.entries(raw.providerModels)) {
      if (!isPlainObject(entry)) continue;
      const out = {};
      if (typeof entry.taskModel === "string" && entry.taskModel.trim()) {
        out.taskModel = entry.taskModel.trim();
      }
      if (typeof entry.reviewModel === "string" && entry.reviewModel.trim()) {
        out.reviewModel = entry.reviewModel.trim();
      }
      if (typeof entry.defaultEffort === "string" && ALLOWED_EFFORTS.includes(entry.defaultEffort.trim().toLowerCase())) {
        out.defaultEffort = entry.defaultEffort.trim().toLowerCase();
      }
      if (typeof entry.taskEffort === "string" && ALLOWED_EFFORTS.includes(entry.taskEffort.trim().toLowerCase())) {
        out.taskEffort = entry.taskEffort.trim().toLowerCase();
      }
      if (typeof entry.reviewEffort === "string" && ALLOWED_EFFORTS.includes(entry.reviewEffort.trim().toLowerCase())) {
        out.reviewEffort = entry.reviewEffort.trim().toLowerCase();
      }
      if (Object.keys(out).length > 0) {
        providerModels[providerId] = out;
      }
    }
  }
  return {
    taskModel:
      typeof raw.taskModel === "string" && raw.taskModel.trim()
        ? raw.taskModel.trim()
        : DEFAULT_SETTINGS.taskModel,
    reviewModel:
      typeof raw.reviewModel === "string" && raw.reviewModel.trim()
        ? raw.reviewModel.trim()
        : DEFAULT_SETTINGS.reviewModel,
    defaultEffort: ALLOWED_EFFORTS.includes(raw.defaultEffort)
      ? raw.defaultEffort
      : DEFAULT_SETTINGS.defaultEffort,
    transportMode: ALLOWED_TRANSPORT_MODES.includes(raw.transportMode)
      ? raw.transportMode
      : DEFAULT_SETTINGS.transportMode,
    antiDefensive:
      typeof raw.antiDefensive === "boolean" ? raw.antiDefensive : DEFAULT_SETTINGS.antiDefensive,
    mergeRemote:
      typeof raw.mergeRemote === "boolean" ? raw.mergeRemote : DEFAULT_SETTINGS.mergeRemote,
    remoteHost:
      typeof raw.remoteHost === "string" && raw.remoteHost.trim()
        ? raw.remoteHost.trim()
        : DEFAULT_SETTINGS.remoteHost,
    providerModels
  };
}

export const PLUGIN_TX_DIR_NAME = ".my-workflow-tx";
export const PLUGIN_TX_FILE_NAME = ".my-workflow.tx.json";

export function resolvePendingPluginUpdateTxPath(resolvedCtx, opts = {}) {
  if (typeof opts?.configDir === "string" && opts.configDir.trim()) {
    return path.join(path.resolve(opts.configDir), PLUGIN_TX_DIR_NAME, PLUGIN_TX_FILE_NAME);
  }
  const settingsDir = path.dirname(resolvedCtx.workflowSettingsPath);
  const pluginDir = path.dirname(settingsDir);
  const pluginsParent = path.dirname(pluginDir);
  const configDir = path.dirname(pluginsParent);
  if (
    path.basename(settingsDir) === "data" &&
    path.basename(pluginsParent) === "plugins" &&
    configDir !== pluginsParent
  ) {
    return path.join(configDir, PLUGIN_TX_DIR_NAME, PLUGIN_TX_FILE_NAME);
  }
  return null;
}

export function hasPendingPluginUpdateTx(resolvedCtx, opts = {}) {
  const pendingTxPath = resolvePendingPluginUpdateTxPath(resolvedCtx, opts);
  return Boolean(pendingTxPath && fs.existsSync(pendingTxPath));
}

export function isProviderTxOverlayAllowed(resolvedCtx, tx, opts = {}) {
  if (typeof tx?.ownerTxId === "string" && tx.ownerTxId.trim().length > 0) {
    return false;
  }
  return !hasPendingPluginUpdateTx(resolvedCtx, opts);
}

export function loadSettings(ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const txPath = path.join(resolvedCtx.storeDir, "provider.tx.json");
  if (fs.existsSync(txPath)) {
    const tx = JSON.parse(fs.readFileSync(txPath, "utf8"));
    if (
      tx?.version === 1 &&
      tx?.phase === "applying" &&
      tx?.nextRuntimeSettings &&
      isProviderTxOverlayAllowed(resolvedCtx, tx)
    ) {
      return normalizeRuntimeSettings(tx.nextRuntimeSettings);
    }
  }
  const p = settingsPath(resolvedCtx);
  if (!fs.existsSync(p)) {
    return { ...DEFAULT_SETTINGS, providerModels: {} };
  }
  return normalizeRuntimeSettings(JSON.parse(fs.readFileSync(p, "utf8")));
}

export function applyRuntimeSettingsPatch(current, patch) {
  const next = {
    ...current,
    providerModels: Object.fromEntries(
      Object.entries(current.providerModels || {}).map(([k, v]) => [k, { ...v }])
    )
  };
  const targetProvider =
    typeof patch.provider === "string" && patch.provider.trim() ? patch.provider.trim() : "";
  if (targetProvider && targetProvider !== "chatgpt") {
    const prev = next.providerModels[targetProvider] || {};
    const entry = { ...prev };
    if (patch.taskModel !== undefined) {
      const v = String(patch.taskModel ?? "").trim();
      if (v) {
        if (v !== prev.taskModel) delete entry.taskEffort;
        entry.taskModel = v;
      } else {
        delete entry.taskModel;
        delete entry.taskEffort;
      }
    }
    if (patch.reviewModel !== undefined) {
      const v = String(patch.reviewModel ?? "").trim();
      if (v) {
        if (v !== prev.reviewModel) delete entry.reviewEffort;
        entry.reviewModel = v;
      } else {
        delete entry.reviewModel;
        delete entry.reviewEffort;
      }
    }
    if (patch.defaultEffort !== undefined) {
      delete entry.taskEffort;
      delete entry.reviewEffort;
      const rawEffort = String(patch.defaultEffort ?? "").trim().toLowerCase();
      if (!rawEffort || rawEffort === "follow") {
        delete entry.defaultEffort;
      } else {
        entry.defaultEffort = resolveEffort(rawEffort);
      }
    }
    if (Object.keys(entry).length > 0) {
      next.providerModels[targetProvider] = entry;
    } else {
      delete next.providerModels[targetProvider];
    }
  } else {
    const chatgptEntry = next.providerModels.chatgpt ? { ...next.providerModels.chatgpt } : null;
    if (patch.taskModel !== undefined) {
      const nextTask = resolveModel(patch.taskModel, current.taskModel);
      if (chatgptEntry && nextTask !== current.taskModel) {
        delete chatgptEntry.taskEffort;
      }
      next.taskModel = nextTask;
    }
    if (patch.reviewModel !== undefined) {
      const nextReview = resolveModel(patch.reviewModel, current.reviewModel);
      if (chatgptEntry && nextReview !== current.reviewModel) {
        delete chatgptEntry.reviewEffort;
      }
      next.reviewModel = nextReview;
    }
    if (patch.defaultEffort !== undefined) {
      if (chatgptEntry) {
        delete chatgptEntry.taskEffort;
        delete chatgptEntry.reviewEffort;
      }
      const rawEffort = String(patch.defaultEffort ?? "").trim().toLowerCase();
      if (rawEffort && rawEffort !== "follow") {
        next.defaultEffort = resolveEffort(rawEffort, current.defaultEffort);
      }
    }
    if (chatgptEntry) {
      if (Object.keys(chatgptEntry).length > 0) {
        next.providerModels.chatgpt = chatgptEntry;
      } else {
        delete next.providerModels.chatgpt;
      }
    }
  }
  if (patch.transportMode !== undefined) {
    next.transportMode = resolveTransportMode(patch.transportMode, current.transportMode);
  }
  if (typeof patch.antiDefensive === "boolean") {
    next.antiDefensive = patch.antiDefensive;
  }
  if (typeof patch.mergeRemote === "boolean") {
    next.mergeRemote = patch.mergeRemote;
  }
  if (typeof patch.remoteHost === "string" && patch.remoteHost.trim()) {
    next.remoteHost = patch.remoteHost.trim();
  }
  return next;
}

export function writeRuntimeSettingsAtomic(next, ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const dir = resolvedCtx.storeDir;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = settingsPath(resolvedCtx);
  const tmp = `${dest}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, dest);
  return next;
}

/**
 * Resolve a user/agent supplied model name or shorthand alias into one of the
 * two built-in ChatGPT models (`gpt-6.3-astra` or `gpt-6.2-sol`).
 */
export function resolveModel(input, fallback) {
  if (!input || !String(input).trim()) {
    return fallback;
  }
  const key = String(input).trim().toLowerCase().replace(/\s+/g, "");
  const mapped = MODEL_ALIASES.get(key);
  if (!mapped) {
    throw new Error(
      `Unsupported Codex model "${input}". Allowed models: ${ALLOWED_MODELS.join(", ")} (shorthands: astra, sol).`
    );
  }
  return mapped;
}

export function resolveEffort(input, fallback = "high") {
  if (!input || !String(input).trim()) {
    return fallback;
  }
  const key = String(input).trim().toLowerCase();
  if (!ALLOWED_EFFORTS.includes(key)) {
    throw new Error(
      `Unsupported reasoning effort "${input}". Allowed values: ${ALLOWED_EFFORTS.join(", ")}.`
    );
  }
  return key;
}

export function resolveTransportMode(input, fallback = DEFAULT_SETTINGS.transportMode) {
  const mode = String(input ?? "").trim().toLowerCase();
  if (!mode) return fallback;
  if (!ALLOWED_TRANSPORT_MODES.includes(mode)) {
    throw new Error(
      `Unsupported transport mode "${input}". Allowed values: ${ALLOWED_TRANSPORT_MODES.join(", ")}.`
    );
  }
  return mode;
}
