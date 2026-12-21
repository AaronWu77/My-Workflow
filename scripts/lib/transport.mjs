// Provider engine schema normalization, preset catalog, and WebSocket-first transport cooldown cache.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { acquireLock, releaseDirLockIfOwned } from "./file-lock.mjs";
import {
  CANONICAL_EFFORTS,
  CODEX_CLI_VERIFIED_MODELS,
  HTTP_CHAT_CAPABILITIES,
  buildEffortWireMap,
  getKnownEndpointCapabilities,
  normalizeModelEfforts,
  resolveEndpointWireMapping,
  resolveLegacyHttpWireEffort,
  resolveWireEffortForModel,
  suggestModelEfforts,
  validateSelectableEfforts
} from "./model-capabilities.mjs";
import { ALLOWED_MODELS, pluginStoreDir } from "./runtime-settings.mjs";

export {
  CANONICAL_EFFORTS,
  CODEX_CLI_VERIFIED_MODELS,
  HTTP_CHAT_CAPABILITIES,
  buildEffortWireMap,
  getKnownEndpointCapabilities,
  normalizeModelEfforts,
  resolveEndpointWireMapping,
  resolveLegacyHttpWireEffort,
  resolveWireEffortForModel,
  suggestModelEfforts,
  validateSelectableEfforts
};

const WS_COOLDOWN_MS = 10 * 60 * 1000;
const CLI_FALLBACK = "cli-fallback";
const WS_HANDSHAKE = "ws-handshake";
const VALID_RETRY_POLICIES = new Set(["default", "none", "aggressive"]);
export const MODEL_ALIAS_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;
export const PROVIDER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const EXTERNAL_PROVIDER_PREFIX = "provider:";

export function parseExternalCodingSpec(value) {
  if (typeof value !== "string" || !value.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
    return null;
  }
  const rest = value.slice(EXTERNAL_PROVIDER_PREFIX.length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) {
    return { valid: false, raw: value };
  }
  const providerId = rest.slice(0, slashIdx);
  const modelAlias = rest.slice(slashIdx + 1);
  if (!PROVIDER_ID_RE.test(providerId) || modelAlias === "follow" || !MODEL_ALIAS_RE.test(modelAlias)) {
    return { valid: false, raw: value };
  }
  return { valid: true, providerId, modelAlias };
}

export function isSelectableExternalModel(provider, model) {
  return Boolean(
    provider &&
      model &&
      PROVIDER_ID_RE.test(provider.id) &&
      model.alias !== "follow" &&
      MODEL_ALIAS_RE.test(model.alias)
  );
}

export const DEFAULT_CHATGPT_MODELS = Object.freeze([
  Object.freeze({
    alias: "sol",
    id: "gpt-6.2-sol",
    efforts: Object.freeze([...CANONICAL_EFFORTS]),
    effort: "high"
  }),
  Object.freeze({
    alias: "astra",
    id: "gpt-6.3-astra",
    efforts: Object.freeze([...CANONICAL_EFFORTS]),
    effort: "high"
  })
]);

export const DEFAULT_MODELS = ALLOWED_MODELS.map((id) => {
  const efforts = suggestModelEfforts({ engine: "codex_cli", auth: "chatgpt_oauth", model: id });
  return {
    alias: id,
    id,
    efforts,
    effort: efforts.includes("high") ? "high" : (efforts[0] ?? null)
  };
});

export const PROVIDER_PRESETS = Object.freeze([
  Object.freeze({
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    wireApi: "chat",
    engine: "native_http_chat",
    retryPolicy: "default",
    models: Object.freeze([
      Object.freeze({
        alias: "deepseek-v4-pro",
        id: "deepseek-v4-pro",
        efforts: Object.freeze(["low", "high", "max"]),
        effort: "high"
      }),
      Object.freeze({
        alias: "deepseek-flash",
        id: "deepseek-flash",
        efforts: Object.freeze(["low", "high", "max"]),
        effort: "high"
      })
    ])
  }),
  Object.freeze({
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    wireApi: "chat",
    engine: "native_http_chat",
    retryPolicy: "default",
    models: Object.freeze([
      Object.freeze({
        alias: "gpt-5",
        id: "openai/gpt-5",
        efforts: Object.freeze(["low", "medium", "high"]),
        effort: "high"
      }),
      Object.freeze({
        alias: "deepseek-r1",
        id: "deepseek/deepseek-r1",
        efforts: Object.freeze([]),
        effort: null
      })
    ])
  }),
  Object.freeze({
    id: "siliconflow",
    label: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    wireApi: "chat",
    engine: "native_http_chat",
    retryPolicy: "default",
    models: Object.freeze([
      Object.freeze({
        alias: "deepseek-v3",
        id: "deepseek-ai/DeepSeek-V3",
        efforts: Object.freeze([]),
        effort: null
      }),
      Object.freeze({
        alias: "deepseek-r1",
        id: "deepseek-ai/DeepSeek-R1",
        efforts: Object.freeze([]),
        effort: null
      })
    ])
  }),
  Object.freeze({
    id: "openai",
    label: "OpenAI API",
    baseUrl: "https://api.openai.com/v1",
    wireApi: "responses",
    engine: "codex_cli",
    retryPolicy: "default",
    models: Object.freeze([
      Object.freeze({
        alias: "sol",
        id: "gpt-6.2-sol",
        efforts: Object.freeze([...CANONICAL_EFFORTS]),
        effort: "high"
      }),
      Object.freeze({
        alias: "astra",
        id: "gpt-6.3-astra",
        efforts: Object.freeze([...CANONICAL_EFFORTS]),
        effort: "high"
      })
    ])
  }),
  Object.freeze({
    id: "custom-chat",
    label: "Custom Chat API",
    baseUrl: "",
    wireApi: "chat",
    engine: "native_http_chat",
    retryPolicy: "default",
    models: Object.freeze([])
  })
]);

/**
 * Exhaustively resolve the execution engine from normalized `(auth, wireApi)`.
 * Only 3 combinations are valid; unknown combinations fail fast.
 * @param {{ auth: string, wireApi: string | null }} provider
 * @returns {"codex_cli" | "native_http_chat"}
 */
export function resolveProviderEngine(provider) {
  if (!provider || typeof provider !== "object") {
    throw new Error("Provider record must be an object.");
  }
  const { auth, wireApi } = provider;
  if (auth === "chatgpt_oauth" && wireApi === null) {
    return "codex_cli";
  }
  if (auth === "api_key" && wireApi === "responses") {
    return "codex_cli";
  }
  if (auth === "api_key" && wireApi === "chat") {
    return "native_http_chat";
  }
  throw new Error(`Unsupported provider engine combination (auth=${String(auth)}, wireApi=${String(wireApi)}).`);
}

/**
 * Normalize and validate a provider record at the disk/RPC read boundary.
 * Legacy entries lacking `auth` / `wireApi` are normalized once here.
 */
export function normalizeProviderRecord(raw, { strictNew = false, allowLegacyV1 = false } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.id !== "string" || !raw.id.trim()) {
    throw new Error("Invalid Codex provider entry in providers.json.");
  }
  const id = raw.id.trim();
  const auth = raw.auth === undefined ? (id === "chatgpt" ? "chatgpt_oauth" : "api_key") : raw.auth;
  if (auth !== "chatgpt_oauth" && auth !== "api_key") {
    throw new Error(`Unsupported auth mode "${String(auth)}" on provider "${id}".`);
  }

  let wireApi;
  if (auth === "chatgpt_oauth") {
    if (raw.wireApi !== undefined && raw.wireApi !== null) {
      throw new Error(`Provider "${id}" with auth="chatgpt_oauth" cannot set wireApi="${String(raw.wireApi)}".`);
    }
    wireApi = null;
  } else {
    wireApi = raw.auth === undefined && raw.wireApi === undefined ? "responses" : raw.wireApi;
    if (wireApi !== "responses" && wireApi !== "chat") {
      throw new Error(`Unsupported wireApi "${String(wireApi)}" on provider "${id}". Expected "responses" or "chat".`);
    }
  }

  const engine = resolveProviderEngine({ auth, wireApi });
  const baseUrl = auth === "chatgpt_oauth" ? null : (raw.baseUrl ?? null);

  const retryPolicy = raw.retryPolicy === undefined ? "default" : raw.retryPolicy;
  if (!VALID_RETRY_POLICIES.has(retryPolicy)) {
    throw new Error(`Unsupported retryPolicy "${String(retryPolicy)}" on provider "${id}".`);
  }

  let models;
  if (raw.models === undefined) {
    models =
      auth === "chatgpt_oauth"
        ? DEFAULT_CHATGPT_MODELS.map((m) => ({ alias: m.alias, id: m.id, efforts: [...m.efforts], effort: m.effort }))
        : [];
  } else {
    if (!Array.isArray(raw.models)) {
      throw new Error(`Invalid models list for Codex provider "${id}".`);
    }
    models = raw.models.map((m) => {
      if (!m || typeof m !== "object" || Array.isArray(m) || typeof m.id !== "string" || !m.id.trim()) {
        throw new Error(`Invalid model entry on Codex provider "${id}".`);
      }
      const modelId = m.id.trim();
      const alias = typeof m.alias === "string" && m.alias.trim() ? m.alias.trim() : modelId;

      if (allowLegacyV1 && !strictNew && m.efforts === undefined) {
        const effort = typeof m.effort === "string" && m.effort.trim() ? m.effort.trim().toLowerCase() : "high";
        if (!CANONICAL_EFFORTS.includes(effort)) {
          throw new Error(`Invalid effort "${effort}" on Codex provider "${id}" model "${modelId}".`);
        }
        return { alias, id: modelId, effort };
      }

      if (m.efforts === undefined) {
        throw new Error(`Missing required efforts array on Codex provider "${id}" model "${modelId}".`);
      }
      const efforts = normalizeModelEfforts(m.efforts);
      let effort;
      if (efforts.length === 0) {
        if (m.effort !== null) {
          throw new Error(
            `Model "${modelId}" on provider "${id}" has empty efforts[], so effort must be null (got "${String(m.effort)}").`
          );
        }
        effort = null;
      } else {
        if (typeof m.effort !== "string" || !m.effort.trim()) {
          throw new Error(
            `Model "${modelId}" on provider "${id}" has non-empty efforts[] and requires a default effort in [${efforts.join(", ")}].`
          );
        }
        effort = m.effort.trim().toLowerCase();
        if (!efforts.includes(effort)) {
          throw new Error(
            `Default effort "${effort}" on provider "${id}" model "${modelId}" must be one of its enabled efforts [${efforts.join(", ")}].`
          );
        }
      }

      if (!allowLegacyV1) {
        validateSelectableEfforts({ engine, baseUrl, auth, model: modelId, efforts });
      }

      return { alias, id: modelId, efforts, effort };
    });

    if (new Set(models.map((m) => m.alias)).size !== models.length) {
      throw new Error(`Duplicate model aliases on Codex provider "${id}".`);
    }
    if (!allowLegacyV1 && new Set(models.map((m) => m.id)).size !== models.length) {
      throw new Error(`Duplicate model IDs on Codex provider "${id}". Each upstream model ID may appear only once.`);
    }
  }

  return {
    id,
    label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : id,
    aliases: Array.isArray(raw.aliases) ? raw.aliases.map(String) : [],
    auth,
    baseUrl,
    wireApi,
    engine,
    retryPolicy,
    models
  };
}

function cachePath(ctx) {
  return path.join(pluginStoreDir(ctx), "transport_cache.json");
}

function readCache(ctx) {
  const file = cachePath(ctx);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

function writeCache(cache, ctx) {
  const dir = pluginStoreDir(ctx);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = cachePath(ctx);
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export async function recordWsFailure(providerKey, reason, ctx) {
  const dir = pluginStoreDir(ctx);
  const lock = await acquireLock({ dir, lockName: "transport_cache.lock" });
  try {
    const cache = readCache(ctx);
    const prev = cache[providerKey];
    const generation = (Number.isInteger(prev?.generation) ? prev.generation : 0) + 1;
    cache[providerKey] = {
      active: true,
      reason: [CLI_FALLBACK, WS_HANDSHAKE].includes(reason) ? reason : "unknown",
      timestamp: Date.now(),
      generation
    };
    writeCache(cache, ctx);
    return { generation };
  } finally {
    releaseDirLockIfOwned(lock);
  }
}

export async function clearWsFailure(providerKey, expectedGeneration, ctx) {
  if (!providerKey || !fs.existsSync(cachePath(ctx))) return false;
  const dir = pluginStoreDir(ctx);
  const lock = await acquireLock({ dir, lockName: "transport_cache.lock" });
  try {
    const cache = readCache(ctx);
    const current = cache[providerKey];
    if (!current || current.active === false) return false;
    const currentGen = Number.isInteger(current.generation) ? current.generation : 0;
    if (currentGen !== expectedGeneration) return false;
    cache[providerKey] = {
      active: false,
      reason: null,
      timestamp: null,
      generation: currentGen
    };
    writeCache(cache, ctx);
    return true;
  } finally {
    releaseDirLockIfOwned(lock);
  }
}

export function getWsCooldownState(providerKey, ctx) {
  if (!providerKey) return { inCooldown: false, generation: 0 };
  const failure = readCache(ctx)[providerKey];
  if (!failure) return { inCooldown: false, generation: 0 };
  const generation = Number.isInteger(failure.generation) ? failure.generation : 0;
  const inCooldown =
    failure.active !== false &&
    typeof failure.timestamp === "number" &&
    Date.now() - failure.timestamp < WS_COOLDOWN_MS;
  return { inCooldown, generation };
}

export function isCustomResponsesProvider(provider) {
  const normalized = {
    auth: provider.auth,
    wireApi: provider.auth === "chatgpt_oauth" ? (provider.wireApi ?? null) : provider.wireApi
  };
  const engine = resolveProviderEngine(normalized);
  if (engine === "native_http_chat") {
    throw new Error(`Unsupported wire_api="${provider.wireApi}". Use wire_api="responses" for codex_cli.`);
  }
  return normalized.auth === "api_key";
}

export function resolveTransportPlan(provider, transportMode, ctx) {
  const normalized = {
    auth: provider.auth,
    wireApi: provider.auth === "chatgpt_oauth" ? (provider.wireApi ?? null) : provider.wireApi
  };
  const engine = resolveProviderEngine(normalized);
  if (engine === "native_http_chat") {
    const providerKey = `${provider.id}:${provider.baseUrl}`;
    return {
      transportMode: "http-chat",
      transportPolicy: "native-http-chat",
      providerKey,
      wsGeneration: null,
      engine
    };
  }
  if (normalized.auth === "chatgpt_oauth") {
    return { transportMode, transportPolicy: "cli-default", providerKey: null, wsGeneration: null, engine };
  }
  const providerKey = `${provider.id}:${provider.baseUrl}`;
  const { inCooldown, generation } = getWsCooldownState(providerKey, ctx);
  const supportsWebsockets = transportMode === "ws-first" && !inCooldown;
  return {
    transportMode,
    transportPolicy: supportsWebsockets ? "ws-enabled" : "stream-only",
    providerKey,
    supportsWebsockets,
    wsGeneration: generation,
    engine
  };
}

// Only diagnostic events carry transport signals. Never search agent text or command output.
export function diagnosticMessage(source, line) {
  const text = line.trim();
  if (!text.startsWith("{")) return source === "stderr" ? stripVTControlCharacters(text) : null;
  let event;
  try {
    event = JSON.parse(text);
  } catch {
    return null;
  }
  if (event.type === "turn.failed") return event.error?.message;
  const diagnostic = event.type === "item.completed" ? event.item : event;
  if (diagnostic?.type === "error" || diagnostic?.type === "warning") return diagnostic.message;
  return null;
}

export function detectWsFallback(source, line) {
  const message = diagnosticMessage(source, line);
  if (typeof message !== "string") return null;
  // CLI stderr may prefix the message with a tracing timestamp, level and Rust module.
  const text = message.replace(
    /^(?:\d{4}-\d\d-\d\dT\S+\s+)?(?:\[?(?:WARN(?:ING)?|ERROR)\]?:?\s+)?(?:codex[\w:]*:\s+)?/i,
    ""
  );
  if (/^falling back from websockets? to https transport(?:[.:]|$)/i.test(text)) return CLI_FALLBACK;
  if (
    /^(?:websockets?|ws) (?:handshake|upgrade) (?:failed|failure|error|rejected)\b/i.test(text) ||
    /^(?:websocket: bad handshake|failed to (?:complete|perform) (?:the )?websocket handshake)\b/i.test(text) ||
    /\b(?:websockets?|ws)\b.*\b(?:handshake|upgrade|connect(?:ion)?|transport)\b.*\b(?:failed|failure|error|rejected|refused|closed|reset|timed out|timeout)\b/i.test(text) ||
    /\b(?:failed|unable|error)\b.*\b(?:connect(?:ing)?|upgrad(?:e|ing))\b.*\b(?:websockets?|ws)\b/i.test(text) ||
    /\b(?:426\s+upgrade\s+required|http\s*426|status(?:\s+code)?\s*426)\b/i.test(text) ||
    /tungstenite/i.test(text) ||
    /\bwebsocket\s+protocol\s+error\b/i.test(text)
  ) {
    return WS_HANDSHAKE;
  }
  return null;
}
