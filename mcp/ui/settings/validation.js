import { CANONICAL_EFFORTS } from "../../../scripts/lib/model-capabilities.mjs";
import {
  EXTERNAL_PROVIDER_PREFIX,
  PROVIDER_ID_RE,
  SELECTABLE_STAGE_ALIAS_RE
} from "./constants.js";

const CANONICAL_EFFORT_SET = new Set(CANONICAL_EFFORTS);
const VALID_APPEARANCE_KEYS = new Set(["surfaceMaterial", "backgroundEffect", "palette"]);
const VALID_SURFACE_MATERIALS = new Set(["matte", "liquid-glass"]);
const VALID_BACKGROUND_EFFECTS = new Set(["none", "topo-contour"]);
const VALID_PALETTES = new Set(["slate", "neutral", "sand", "mauve"]);

function assertAppearance(appearance) {
  if (!isPlainObject(appearance)) {
    throw new Error("Invalid settings.appearance in SettingsPayload.");
  }
  for (const key of Object.keys(appearance)) {
    if (!VALID_APPEARANCE_KEYS.has(key)) {
      throw new Error(`Unknown settings.appearance key "${key}".`);
    }
  }
  if (
    appearance.surfaceMaterial !== undefined &&
    !VALID_SURFACE_MATERIALS.has(appearance.surfaceMaterial)
  ) {
    throw new Error("Invalid settings.appearance.surfaceMaterial in SettingsPayload.");
  }
  if (
    appearance.backgroundEffect !== undefined &&
    !VALID_BACKGROUND_EFFECTS.has(appearance.backgroundEffect)
  ) {
    throw new Error("Invalid settings.appearance.backgroundEffect in SettingsPayload.");
  }
  if (appearance.palette !== undefined && !VALID_PALETTES.has(appearance.palette)) {
    throw new Error("Invalid settings.appearance.palette in SettingsPayload.");
  }
}

export function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isValidEffortList(value) {
  return Array.isArray(value) && value.every((e) => typeof e === "string" && CANONICAL_EFFORT_SET.has(e));
}

function isValidNullableEffort(value) {
  return value === undefined || value === null || typeof value === "string";
}

function isValidOptionalWireMap(value) {
  return (
    value === undefined ||
    value === null ||
    (isPlainObject(value) &&
      Object.values(value).every((v) => v === null || typeof v === "string"))
  );
}

export function assertSettingsPayload(sc) {
  if (!isPlainObject(sc)) throw new Error("SettingsPayload must be an object.");
  const { settings, swarmCatalog, codexCatalog, resolvedPreview, providerPresets } = sc;
  if (
    !isPlainObject(settings) ||
    settings.version !== 1 ||
    !isPlainObject(settings.reviewPolicies) ||
    typeof settings.reviewPolicies.plan !== "string" ||
    typeof settings.reviewPolicies.code !== "string" ||
    !isPlainObject(settings.swarm) ||
    typeof settings.swarm.workerModel !== "string" ||
    (settings.swarm.workerEffort !== undefined && typeof settings.swarm.workerEffort !== "string") ||
    !isPlainObject(settings.codexOverrides) ||
    !isPlainObject(settings.codexOverrides.plan) ||
    !isPlainObject(settings.codexOverrides.code)
  ) {
    throw new Error("Invalid settings payload structure.");
  }
  for (const mode of ["plan", "code"]) {
    const ov = settings.codexOverrides[mode];
    if (typeof ov.provider !== "string" || typeof ov.model !== "string" || typeof ov.effort !== "string") {
      throw new Error(`Invalid codexOverrides.${mode} in SettingsPayload.`);
    }
  }
  if (settings.appearance !== undefined) {
    assertAppearance(settings.appearance);
  }
  if (
    !isPlainObject(swarmCatalog) ||
    !Array.isArray(swarmCatalog.models) ||
    !swarmCatalog.models.every(
      (m) =>
        isPlainObject(m) &&
        typeof m.id === "string" &&
        typeof m.label === "string" &&
        [
          "group",
          "kind",
          "providerId",
          "providerLabel",
          "baseUrl",
          "wireApi",
          "modelId",
          "modelAlias",
          "effort",
          "wireEffort",
          "engine",
          "familyId",
          "familyLabel"
        ].every((k) => m[k] === undefined || m[k] === null || typeof m[k] === "string") &&
        (m.efforts === undefined || isValidEffortList(m.efforts)) &&
        isValidOptionalWireMap(m.wireMap) &&
        (m.kind === "external_provider" || m.source === "external"
          ? Array.isArray(m.supportedEfforts) && m.supportedEfforts.every((e) => typeof e === "string")
          : m.supportedEfforts === undefined ||
            (Array.isArray(m.supportedEfforts) && m.supportedEfforts.every((e) => typeof e === "string")))
    )
  ) {
    throw new Error("Invalid swarmCatalog in SettingsPayload.");
  }
  if (
    !isPlainObject(codexCatalog) ||
    typeof codexCatalog.defaultProvider !== "string" ||
    !Array.isArray(codexCatalog.efforts) ||
    !codexCatalog.efforts.every((e) => typeof e === "string") ||
    !Array.isArray(codexCatalog.providers) ||
    !codexCatalog.providers.every(
      (p) =>
        isPlainObject(p) &&
        typeof p.id === "string" &&
        Array.isArray(p.aliases) &&
        Array.isArray(p.models) &&
        p.models.every(
          (m) =>
            isPlainObject(m) &&
            typeof m.id === "string" &&
            typeof m.alias === "string" &&
            isValidEffortList(m.efforts) &&
            isValidNullableEffort(m.effort) &&
            isValidNullableEffort(m.wireEffort) &&
            (m.supportedEfforts === undefined ||
              (Array.isArray(m.supportedEfforts) && m.supportedEfforts.every((e) => typeof e === "string"))) &&
            isValidOptionalWireMap(m.wireMap)
        ) &&
        (p.auth === "chatgpt_oauth" ? p.wireApi === null : p.wireApi === "responses" || p.wireApi === "chat") &&
        (p.engine === "codex_cli" || p.engine === "native_http_chat")
    )
  ) {
    throw new Error("Invalid codexCatalog in SettingsPayload.");
  }
  if (
    !isPlainObject(resolvedPreview) ||
    !isPlainObject(resolvedPreview.plan) ||
    !isPlainObject(resolvedPreview.coding) ||
    !isPlainObject(resolvedPreview.code)
  ) {
    throw new Error("Invalid resolvedPreview in SettingsPayload.");
  }
  if (
    providerPresets !== undefined &&
    (!Array.isArray(providerPresets) ||
      !providerPresets.every(
        (pr) =>
          isPlainObject(pr) &&
          typeof pr.id === "string" &&
          typeof pr.label === "string" &&
          typeof pr.baseUrl === "string" &&
          (pr.wireApi === "responses" || pr.wireApi === "chat")
      ))
  ) {
    throw new Error("Invalid providerPresets in SettingsPayload.");
  }
  return sc;
}

export function assertUsageSnapshot(sc) {
  if (
    !isPlainObject(sc) ||
    typeof sc.defaultProvider !== "string" ||
    !sc.defaultProvider ||
    !Array.isArray(sc.providers) ||
    !sc.providers.every(
      (p) =>
        isPlainObject(p) &&
        typeof p.id === "string" &&
        p.id.length > 0 &&
        Array.isArray(p.models) &&
        (p.auth === "chatgpt_oauth" || p.auth === "api_key") &&
        (p.engine === "codex_cli" || p.engine === "native_http_chat")
    ) ||
    !isPlainObject(sc.settings) ||
    typeof sc.settings.taskModel !== "string" ||
    typeof sc.settings.reviewModel !== "string" ||
    typeof sc.settings.defaultEffort !== "string" ||
    (sc.settings.transportMode !== "ws-first" && sc.settings.transportMode !== "stream-only") ||
    typeof sc.settings.antiDefensive !== "boolean" ||
    typeof sc.settings.mergeRemote !== "boolean" ||
    !isPlainObject(sc.tokenStats) ||
    !Array.isArray(sc.recentRequests)
  ) {
    throw new Error("Invalid UsageSnapshot payload.");
  }
  return sc;
}

export function findProvider(providers, idOrAlias) {
  if (!idOrAlias) return null;
  return (
    providers.find((p) => p.id === idOrAlias) ||
    providers.find((p) => p.aliases.includes(idOrAlias)) ||
    null
  );
}

export function isSelectableStageAlias(alias) {
  return typeof alias === "string" && alias !== "follow" && SELECTABLE_STAGE_ALIAS_RE.test(alias);
}

/** Browser-safe selectable model predicate matching backend isSelectableExternalModel. */
export function isSelectableExternalModel(provider, model) {
  return Boolean(
    provider &&
      model &&
      PROVIDER_ID_RE.test(provider.id) &&
      model.alias !== "follow" &&
      SELECTABLE_STAGE_ALIAS_RE.test(model.alias)
  );
}

export function parseExternalCodingSpec(value) {
  if (typeof value !== "string" || !value.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
    return null;
  }
  const rest = value.slice(EXTERNAL_PROVIDER_PREFIX.length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return { valid: false, raw: value };
  const providerId = rest.slice(0, slashIdx);
  const modelAlias = rest.slice(slashIdx + 1);
  if (!PROVIDER_ID_RE.test(providerId) || modelAlias === "follow" || !SELECTABLE_STAGE_ALIAS_RE.test(modelAlias)) {
    return { valid: false, raw: value };
  }
  return { valid: true, providerId, modelAlias };
}

export function matchProviderModel(models, candidate, auth = "api_key") {
  if (!candidate || candidate === "follow") return null;
  const byAlias = models.find((m) => m.alias === candidate) ?? null;
  if (byAlias) return byAlias;
  return auth === "chatgpt_oauth" ? (models.find((m) => m.id === candidate) ?? null) : null;
}

export function providerSupportsModel(provider, modelName) {
  if (!modelName || modelName === "follow") return true;
  if (!provider) return false;
  if (!isSelectableStageAlias(modelName)) return false;
  return Boolean(matchProviderModel(provider.models, modelName, provider.auth));
}

export function isValidTab(tab) {
  return tab === "orchestration" || tab === "providers" || tab === "usage";
}

export function isTerminalJobStatus(status) {
  return Boolean(status) && status !== "running" && status !== "starting";
}
