// Pure zero-Node-dependency reasoning effort capabilities and wire mapping helpers.
// Shared between backend modules (scripts/lib/*) and frontend UI (mcp/ui/settings/*).

export const CANONICAL_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

const EFFORT_RANK = new Map(CANONICAL_EFFORTS.map((effort, index) => [effort, index]));

export const CODEX_CLI_VERIFIED_MODELS = new Set(["gpt-6.3-astra", "gpt-6.2-sol"]);

const EMPTY_CAPABILITIES = Object.freeze({
  known: false,
  supportedEfforts: Object.freeze([]),
  wireMap: Object.freeze({})
});

const CODEX_CLI_CAPABILITIES = Object.freeze({
  known: true,
  supportedEfforts: CANONICAL_EFFORTS,
  wireMap: Object.freeze({})
});

export const HTTP_CHAT_CAPABILITIES = new Map([
  [
    "api.deepseek.com",
    new Map([
      [
        "deepseek-v4-pro",
        Object.freeze({
          known: true,
          supportedEfforts: Object.freeze(["low", "high", "max"]),
          wireMap: Object.freeze({ medium: "high", xhigh: "high" })
        })
      ],
      [
        "deepseek-flash",
        Object.freeze({
          known: true,
          supportedEfforts: Object.freeze(["low", "high", "max"]),
          wireMap: Object.freeze({ medium: "high", xhigh: "high" })
        })
      ]
    ])
  ],
  [
    "openrouter.ai",
    new Map([
      [
        "openai/gpt-5",
        Object.freeze({
          known: true,
          supportedEfforts: Object.freeze(["low", "medium", "high"]),
          wireMap: Object.freeze({})
        })
      ],
      [
        "deepseek/deepseek-v4-pro",
        Object.freeze({
          known: true,
          supportedEfforts: Object.freeze(["high", "xhigh"]),
          wireMap: Object.freeze({ max: "xhigh" })
        })
      ],
      [
        "deepseek/deepseek-v4-flash",
        Object.freeze({
          known: true,
          supportedEfforts: Object.freeze(["high", "xhigh"]),
          wireMap: Object.freeze({ max: "xhigh" })
        })
      ]
    ])
  ]
]);

function parseHostname(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function normalizeModelEfforts(rawEfforts) {
  if (!Array.isArray(rawEfforts)) {
    throw new Error("Model efforts must be an array of reasoning effort strings.");
  }
  const seen = new Set();
  for (const item of rawEfforts) {
    if (typeof item !== "string") {
      throw new Error(`Invalid reasoning effort "${String(item)}". Expected one of: ${CANONICAL_EFFORTS.join(", ")}.`);
    }
    const normalized = item.trim().toLowerCase();
    if (!EFFORT_RANK.has(normalized)) {
      throw new Error(`Invalid reasoning effort "${item}". Expected one of: ${CANONICAL_EFFORTS.join(", ")}.`);
    }
    seen.add(normalized);
  }
  return [...seen].sort((a, b) => EFFORT_RANK.get(a) - EFFORT_RANK.get(b));
}

export function getKnownEndpointCapabilities({ engine, baseUrl = null, auth = null, model } = {}) {
  const modelKey = typeof model === "string" ? model.trim() : "";
  if (!modelKey) return EMPTY_CAPABILITIES;

  if (engine === "codex_cli") {
    const hostname = parseHostname(baseUrl);
    if (auth === "chatgpt_oauth" || hostname === "api.openai.com") {
      if (CODEX_CLI_VERIFIED_MODELS.has(modelKey)) {
        return CODEX_CLI_CAPABILITIES;
      }
    }
    return EMPTY_CAPABILITIES;
  }

  if (engine === "native_http_chat") {
    const hostname = parseHostname(baseUrl);
    if (!hostname) return EMPTY_CAPABILITIES;
    return HTTP_CHAT_CAPABILITIES.get(hostname)?.get(modelKey) ?? EMPTY_CAPABILITIES;
  }

  return EMPTY_CAPABILITIES;
}

export function suggestModelEfforts(args = {}) {
  const caps = getKnownEndpointCapabilities(args);
  return caps.known ? [...caps.supportedEfforts] : [];
}

export function resolveEndpointWireMapping({ engine, baseUrl = null, auth = null, model, effort } = {}) {
  const normalized = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (!normalized || normalized === "follow") return null;

  const caps = getKnownEndpointCapabilities({ engine, baseUrl, auth, model });
  if (caps.known) {
    if (caps.supportedEfforts.includes(normalized)) return normalized;
    return Object.prototype.hasOwnProperty.call(caps.wireMap, normalized) ? caps.wireMap[normalized] : null;
  }
  return EFFORT_RANK.has(normalized) ? normalized : null;
}

export function resolveWireEffortForModel({ engine, baseUrl = null, auth = null, model, effort, modelEfforts } = {}) {
  const normalized = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (!normalized || normalized === "follow") return null;

  if (Array.isArray(modelEfforts)) {
    if (modelEfforts.length === 0 || !modelEfforts.includes(normalized)) {
      return null;
    }
  }
  return resolveEndpointWireMapping({ engine, baseUrl, auth, model, effort: normalized });
}

// Preserves exact v1 HTTP wire behavior for legacy detached jobs whose invocation omitted modelEfforts.
export function resolveLegacyHttpWireEffort(baseUrl, model, effort) {
  const normalized = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (!normalized || normalized === "follow") return null;
  const caps = getKnownEndpointCapabilities({ engine: "native_http_chat", baseUrl, model });
  if (!caps.known) return null;
  if (caps.supportedEfforts.includes(normalized)) return normalized;
  return Object.prototype.hasOwnProperty.call(caps.wireMap, normalized) ? caps.wireMap[normalized] : null;
}

export function validateSelectableEfforts({ engine, baseUrl = null, auth = null, model, efforts } = {}) {
  const normalized = normalizeModelEfforts(efforts);
  for (const effort of normalized) {
    if (resolveEndpointWireMapping({ engine, baseUrl, auth, model, effort }) === null) {
      throw new Error(
        `Reasoning effort "${effort}" is not supported on model "${String(model || "").trim()}" for this endpoint.`
      );
    }
  }
  return normalized;
}

export function buildEffortWireMap({ engine, baseUrl = null, auth = null, model, efforts = [] } = {}) {
  const normalized = normalizeModelEfforts(efforts);
  const map = {};
  for (const effort of normalized) {
    const mapped = resolveEndpointWireMapping({ engine, baseUrl, auth, model, effort });
    if (mapped !== null) {
      map[effort] = mapped;
    }
  }
  return map;
}
