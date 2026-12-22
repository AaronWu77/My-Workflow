// Authoritative workflow settings schema, strict validation, atomic persistence,
// zero-secret Codex/Swarm catalogs, and single Codex route resolver.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { LOCK_TIMEOUT_MS } from "./file-lock.mjs";
import { readStateSnapshotSync, resolveProviderRouteSpec, withProviderLocks } from "./providers.mjs";
import {
  PLUGIN_ROOT as RUNTIME_PLUGIN_ROOT,
  isProviderTxOverlayAllowed,
  resolveRuntimeContext
} from "./runtime-settings.mjs";
import {
  DEFAULT_CHATGPT_MODELS,
  EXTERNAL_PROVIDER_PREFIX,
  MODEL_ALIAS_RE,
  PROVIDER_ID_RE,
  PROVIDER_PRESETS,
  buildEffortWireMap,
  isSelectableExternalModel,
  normalizeProviderRecord,
  parseExternalCodingSpec,
  resolveProviderEngine,
  resolveWireEffortForModel
} from "./transport.mjs";

export {
  DEFAULT_CHATGPT_MODELS,
  PROVIDER_PRESETS,
  normalizeProviderRecord,
  resolveProviderEngine,
  resolveRuntimeContext
};
export const PLUGIN_ROOT = RUNTIME_PLUGIN_ROOT;

export const POLICY_SPECS = Object.freeze({
  converge_5: Object.freeze({ maxRounds: 5, earlyPass: true }),
  converge_3: Object.freeze({ maxRounds: 3, earlyPass: true }),
  pass_early: Object.freeze({ maxRounds: 2, earlyPass: true }),
  strict_2: Object.freeze({ maxRounds: 2, earlyPass: false }),
  quick_1: Object.freeze({ maxRounds: 1, earlyPass: true })
});
export const SELECTABLE_REVIEW_POLICIES = Object.freeze(["converge_5", "converge_3", "pass_early", "quick_1"]);
export const REVIEW_POLICIES = Object.freeze(["converge_5", "converge_3", "pass_early", "strict_2", "quick_1"]);
export const POLICY_LABELS = Object.freeze({
  converge_5: "5轮智能收敛",
  converge_3: "3轮智能收敛",
  pass_early: "2轮智能收敛",
  strict_2: "2轮强制跑满（旧）",
  quick_1: "1轮快速模式"
});
export const CODEX_EFFORTS = Object.freeze(["follow", "low", "medium", "high", "xhigh", "max"]);
export const APPEARANCE_MATERIALS = Object.freeze(["matte", "liquid-glass"]);
export const APPEARANCE_BACKGROUNDS = Object.freeze(["none", "topo-contour"]);
export const APPEARANCE_PALETTES = Object.freeze(["slate", "neutral", "sand", "mauve"]);
export const DEFAULT_APPEARANCE = Object.freeze({
  surfaceMaterial: "matte",
  backgroundEffect: "none",
  palette: "slate"
});
export const SWARM_NATIVE_FAMILIES = Object.freeze([
  Object.freeze({
    familyId: "gemini-helium",
    familyLabel: "Gemini Helium",
    group: "Antigravity 原生 · Gemini Helium",
    efforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    fixedModels: null
  }),
  Object.freeze({
    familyId: "gemini-4-hydrogen",
    familyLabel: "Gemini Hydrogen",
    group: "Antigravity 原生 · Gemini Hydrogen",
    efforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    fixedModels: null
  }),
  Object.freeze({
    familyId: "gemini-4-neon",
    familyLabel: "Gemini Neon",
    group: "Antigravity 原生 · Gemini Neon",
    efforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    fixedModels: null
  }),
  Object.freeze({
    familyId: "gemini-4-carbon",
    familyLabel: "Gemini Carbon",
    group: "Antigravity 原生 · Gemini Carbon",
    efforts: Object.freeze(["low", "medium", "high"]),
    fixedModels: null
  }),
  Object.freeze({
    familyId: "claude-opus-5-5",
    familyLabel: "Claude Opus 5.5",
    group: "Antigravity 原生 · Claude Opus 5.5",
    efforts: Object.freeze(["low", "medium", "high"]),
    fixedModels: null
  }),
  Object.freeze({
    familyId: "claude-sonnet-5-5",
    familyLabel: "Claude Sonnet 5.5",
    group: "Antigravity 原生 · Claude Sonnet 5.5",
    efforts: Object.freeze(["low", "medium", "high"]),
    fixedModels: null
  }),
  Object.freeze({
    familyId: "orchestrator-fixed",
    familyLabel: "Orchestrator & 通用档位",
    group: "Antigravity 原生 · Orchestrator & 通用档位",
    efforts: Object.freeze([]),
    fixedModels: Object.freeze([
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "pro",
      "flash",
      "flash_lite"
    ]),
    fixedModelLabels: Object.freeze({
      "gemini-pro-orchestrator-neon": "Orchestrator (Neon)",
      "gemini-pro-orchestrator": "Orchestrator (Carbon)"
    })
  })
]);

const LEGACY_HELIUM_RE = /^gemini-4-helium-(low|medium|high|xhigh)$/;
const LEGACY_ORCHESTRATOR_MAP = new Map([
  ["Orchestrator (Carbon)", "gemini-pro-orchestrator"],
  ["Orchestrator (Neon)", "gemini-pro-orchestrator-neon"]
]);

export function canonicalizeSwarmWorkerModel(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  const heliumMatch = LEGACY_HELIUM_RE.exec(trimmed);
  if (heliumMatch) return `gemini-helium-${heliumMatch[1]}`;
  if (LEGACY_ORCHESTRATOR_MAP.has(trimmed)) return LEGACY_ORCHESTRATOR_MAP.get(trimmed);
  return trimmed;
}
export const SWARM_PRESET_GROUPS = Object.freeze(
  SWARM_NATIVE_FAMILIES.map((f) =>
    Object.freeze({
      group: f.group,
      models: Object.freeze(
        f.fixedModels ? [...f.fixedModels] : f.efforts.map((effort) => `${f.familyId}-${effort}`)
      )
    })
  )
);
export const SWARM_PRESET_MODELS = Object.freeze(SWARM_PRESET_GROUPS.flatMap((g) => g.models));

export const DEFAULT_WORKFLOW_SETTINGS = Object.freeze({
  version: 1,
  reviewPolicies: Object.freeze({ plan: "converge_5", code: "converge_5" }),
  swarm: Object.freeze({ workerModel: "inherit", workerEffort: "follow" }),
  codexOverrides: Object.freeze({
    plan: Object.freeze({ provider: "follow", model: "follow", effort: "follow" }),
    code: Object.freeze({ provider: "follow", model: "follow", effort: "follow" })
  }),
  appearance: DEFAULT_APPEARANCE,
  updatedAt: null
});

const SWARM_LEGACY_MODEL_RE = /^[a-zA-Z0-9._-]{2,64}$/;
const SWARM_DISPLAY_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._() -]{0,63}$/;

export function defaultSettingsPath(ctx) {
  return resolveRuntimeContext(ctx).workflowSettingsPath;
}

export function defaultCodexStoreDir(ctx) {
  return resolveRuntimeContext(ctx).storeDir;
}

export function defaultBrainRootDir(ctx) {
  return resolveRuntimeContext(ctx).brainRoot;
}

function isPlainObject(val) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === null || proto === Object.prototype;
}

function assertAllowedKeys(obj, allowed, context) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown ${context} key "${key}".`);
    }
  }
}

function assertRequiredKeys(obj, required, context) {
  for (const key of required) {
    if (obj[key] === undefined) {
      throw new Error(`Missing required ${context} key "${key}".`);
    }
  }
}

function validateNonEmptyString(val, label) {
  if (typeof val !== "string") {
    throw new Error(`${label} must be a string.`);
  }
  const trimmed = val.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`${label} must be a non-empty single-line string.`);
  }
  return trimmed;
}

function validatePolicy(val, label) {
  if (!REVIEW_POLICIES.includes(val)) {
    throw new Error(`${label} must be one of: ${REVIEW_POLICIES.join(", ")}.`);
  }
  return val === "strict_2" ? "pass_early" : val;
}

function validateEffort(val, label) {
  if (!CODEX_EFFORTS.includes(val)) {
    throw new Error(`${label} must be one of: ${CODEX_EFFORTS.join(", ")}.`);
  }
  return val;
}

function isValidSwarmNativeName(trimmed) {
  if (trimmed === "all" || trimmed === "coordinator" || trimmed.startsWith("coordinator-")) {
    return false;
  }
  if (SWARM_LEGACY_MODEL_RE.test(trimmed)) return true;
  if (SWARM_DISPLAY_MODEL_RE.test(trimmed) && !trimmed.includes("  ") && !trimmed.endsWith(" ")) {
    return true;
  }
  return false;
}

export function isValidSwarmWorkerModel(val) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  if (trimmed === "inherit") return true;
  if (trimmed.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
    return parseExternalCodingSpec(trimmed)?.valid === true;
  }
  return isValidSwarmNativeName(trimmed);
}

function validateSwarmWorkerModel(val) {
  const trimmed = validateNonEmptyString(val, "swarm.workerModel");
  if (trimmed === "inherit") return "inherit";
  if (trimmed.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
    const parsed = parseExternalCodingSpec(trimmed);
    if (!parsed?.valid) {
      throw new Error(`swarm.workerModel external route "${trimmed}" must match provider:<providerId>/<modelAlias>.`);
    }
    return trimmed;
  }
  if (trimmed === "all" || trimmed === "coordinator" || trimmed.startsWith("coordinator-")) {
    throw new Error(`swarm.workerModel cannot use reserved name "${trimmed}".`);
  }
  if (!isValidSwarmNativeName(trimmed)) {
    throw new Error(
      'swarm.workerModel must be "inherit", a valid native model/display name, or provider:<providerId>/<modelAlias>.'
    );
  }
  return trimmed;
}

function validateProviderOverride(val, label) {
  const trimmed = validateNonEmptyString(val, label);
  if (trimmed !== "follow" && !PROVIDER_ID_RE.test(trimmed)) {
    throw new Error(`${label} must be "follow" or match /^[a-zA-Z0-9_-]{1,64}$/.`);
  }
  return trimmed;
}

function validateModelOverride(val, label) {
  const trimmed = validateNonEmptyString(val, label);
  if (trimmed !== "follow" && !MODEL_ALIAS_RE.test(trimmed)) {
    throw new Error(`${label} must be "follow" or match /^[a-zA-Z0-9._:/-]{1,128}$/.`);
  }
  return trimmed;
}

function validateOverrideObject(raw, mode, { requireAll = false } = {}) {
  if (!isPlainObject(raw)) {
    throw new Error(`codexOverrides.${mode} must be an object.`);
  }
  assertAllowedKeys(raw, new Set(["provider", "model", "effort"]), `codexOverrides.${mode}`);
  if (requireAll) {
    assertRequiredKeys(raw, ["provider", "model", "effort"], `codexOverrides.${mode}`);
  }
  const out = {};
  if (raw.provider !== undefined) out.provider = validateProviderOverride(raw.provider, `codexOverrides.${mode}.provider`);
  if (raw.model !== undefined) out.model = validateModelOverride(raw.model, `codexOverrides.${mode}.model`);
  if (raw.effort !== undefined) out.effort = validateEffort(raw.effort, `codexOverrides.${mode}.effort`);
  return out;
}

function validateAppearanceObject(raw, { allowPartial = false } = {}) {
  if (!isPlainObject(raw)) {
    throw new Error("appearance must be an object.");
  }
  assertAllowedKeys(raw, new Set(["surfaceMaterial", "backgroundEffect", "palette"]), "appearance");
  const out = {};
  if (raw.surfaceMaterial !== undefined) {
    if (!APPEARANCE_MATERIALS.includes(raw.surfaceMaterial)) {
      throw new Error(`appearance.surfaceMaterial must be one of: ${APPEARANCE_MATERIALS.join(", ")}.`);
    }
    out.surfaceMaterial = raw.surfaceMaterial;
  } else if (!allowPartial) {
    out.surfaceMaterial = DEFAULT_APPEARANCE.surfaceMaterial;
  }
  if (raw.backgroundEffect !== undefined) {
    if (!APPEARANCE_BACKGROUNDS.includes(raw.backgroundEffect)) {
      throw new Error(`appearance.backgroundEffect must be one of: ${APPEARANCE_BACKGROUNDS.join(", ")}.`);
    }
    out.backgroundEffect = raw.backgroundEffect;
  } else if (!allowPartial) {
    out.backgroundEffect = DEFAULT_APPEARANCE.backgroundEffect;
  }
  if (raw.palette !== undefined) {
    if (!APPEARANCE_PALETTES.includes(raw.palette)) {
      throw new Error(`appearance.palette must be one of: ${APPEARANCE_PALETTES.join(", ")}.`);
    }
    out.palette = raw.palette;
  } else if (!allowPartial) {
    out.palette = DEFAULT_APPEARANCE.palette;
  }
  return out;
}

export function normalizeWorkflowSettings(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("Workflow settings must be a JSON object.");
  }
  if (raw.version !== 1) {
    throw new Error(`Unsupported workflow settings version: ${raw.version}. Expected 1.`);
  }
  assertAllowedKeys(
    raw,
    new Set(["version", "reviewPolicies", "swarm", "codexOverrides", "appearance", "updatedAt"]),
    "settings"
  );
  assertRequiredKeys(raw, ["reviewPolicies", "swarm", "codexOverrides"], "settings");

  if (!isPlainObject(raw.reviewPolicies)) throw new Error("reviewPolicies must be an object.");
  assertAllowedKeys(raw.reviewPolicies, new Set(["plan", "code"]), "reviewPolicies");
  assertRequiredKeys(raw.reviewPolicies, ["plan", "code"], "reviewPolicies");

  if (!isPlainObject(raw.swarm)) throw new Error("swarm must be an object.");
  assertAllowedKeys(raw.swarm, new Set(["workerModel", "workerEffort"]), "swarm");
  assertRequiredKeys(raw.swarm, ["workerModel"], "swarm");

  if (!isPlainObject(raw.codexOverrides)) throw new Error("codexOverrides must be an object.");
  assertAllowedKeys(raw.codexOverrides, new Set(["plan", "code"]), "codexOverrides");
  assertRequiredKeys(raw.codexOverrides, ["plan", "code"], "codexOverrides");

  if (raw.updatedAt !== undefined && raw.updatedAt !== null && typeof raw.updatedAt !== "string") {
    throw new Error("updatedAt must be an ISO timestamp string or null.");
  }

  const workerModel = canonicalizeSwarmWorkerModel(validateSwarmWorkerModel(raw.swarm.workerModel));
  const rawWorkerEffort =
    raw.swarm.workerEffort === undefined ? "follow" : validateEffort(raw.swarm.workerEffort, "swarm.workerEffort");
  const workerEffort = workerModel.startsWith(EXTERNAL_PROVIDER_PREFIX) ? rawWorkerEffort : "follow";

  return {
    version: 1,
    reviewPolicies: {
      plan: validatePolicy(raw.reviewPolicies.plan, "reviewPolicies.plan"),
      code: validatePolicy(raw.reviewPolicies.code, "reviewPolicies.code")
    },
    swarm: {
      workerModel,
      workerEffort
    },
    codexOverrides: {
      plan: validateOverrideObject(raw.codexOverrides.plan, "plan", { requireAll: true }),
      code: validateOverrideObject(raw.codexOverrides.code, "code", { requireAll: true })
    },
    appearance:
      raw.appearance === undefined
        ? { ...DEFAULT_APPEARANCE }
        : validateAppearanceObject(raw.appearance, { allowPartial: false }),
    updatedAt: raw.updatedAt ?? null
  };
}

export function serializeWorkflowSettingsForDisk(settings) {
  const normalized = normalizeWorkflowSettings(settings);
  const swarm =
    normalized.swarm.workerEffort === "follow"
      ? { workerModel: normalized.swarm.workerModel }
      : { workerModel: normalized.swarm.workerModel, workerEffort: normalized.swarm.workerEffort };
  return {
    version: 1,
    reviewPolicies: { ...normalized.reviewPolicies },
    swarm,
    codexOverrides: {
      plan: { ...normalized.codexOverrides.plan },
      code: { ...normalized.codexOverrides.code }
    },
    appearance: { ...normalized.appearance },
    updatedAt: normalized.updatedAt ?? null
  };
}

export function readWorkflowSettings(ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const txPath = path.join(resolvedCtx.storeDir, "provider.tx.json");
  if (fs.existsSync(txPath)) {
    const tx = JSON.parse(fs.readFileSync(txPath, "utf8"));
    if (
      tx?.version === 1 &&
      tx?.phase === "applying" &&
      tx?.nextSettings &&
      isProviderTxOverlayAllowed(resolvedCtx, tx)
    ) {
      return normalizeWorkflowSettings(tx.nextSettings);
    }
  }
  if (!fs.existsSync(resolvedCtx.workflowSettingsPath)) {
    return structuredClone(DEFAULT_WORKFLOW_SETTINGS);
  }
  const raw = JSON.parse(fs.readFileSync(resolvedCtx.workflowSettingsPath, "utf8"));
  return normalizeWorkflowSettings(raw);
}

function validateSettingsPatch(input) {
  if (!isPlainObject(input)) {
    throw new Error("Settings update payload must be an object.");
  }
  assertAllowedKeys(
    input,
    new Set(["resetToDefaults", "reviewPolicies", "swarm", "codexOverrides", "appearance"]),
    "settings patch"
  );

  const hasPatchFields =
    input.reviewPolicies !== undefined ||
    input.swarm !== undefined ||
    input.codexOverrides !== undefined ||
    input.appearance !== undefined;

  if (input.resetToDefaults !== undefined) {
    if (input.resetToDefaults !== true) {
      throw new Error("resetToDefaults must be true when provided.");
    }
    if (hasPatchFields) {
      throw new Error("resetToDefaults cannot be combined with partial patch fields.");
    }
    return { resetToDefaults: true };
  }

  const patch = {};
  if (input.reviewPolicies !== undefined) {
    if (!isPlainObject(input.reviewPolicies)) throw new Error("reviewPolicies must be an object.");
    assertAllowedKeys(input.reviewPolicies, new Set(["plan", "code"]), "reviewPolicies");
    patch.reviewPolicies = {};
    if (input.reviewPolicies.plan !== undefined) {
      patch.reviewPolicies.plan = validatePolicy(input.reviewPolicies.plan, "reviewPolicies.plan");
    }
    if (input.reviewPolicies.code !== undefined) {
      patch.reviewPolicies.code = validatePolicy(input.reviewPolicies.code, "reviewPolicies.code");
    }
  }
  if (input.swarm !== undefined) {
    if (!isPlainObject(input.swarm)) throw new Error("swarm must be an object.");
    assertAllowedKeys(input.swarm, new Set(["workerModel", "workerEffort"]), "swarm");
    patch.swarm = {};
    if (input.swarm.workerModel !== undefined) {
      patch.swarm.workerModel = canonicalizeSwarmWorkerModel(validateSwarmWorkerModel(input.swarm.workerModel));
    }
    if (input.swarm.workerEffort !== undefined) {
      patch.swarm.workerEffort = validateEffort(input.swarm.workerEffort, "swarm.workerEffort");
    }
  }
  if (input.codexOverrides !== undefined) {
    if (!isPlainObject(input.codexOverrides)) throw new Error("codexOverrides must be an object.");
    assertAllowedKeys(input.codexOverrides, new Set(["plan", "code"]), "codexOverrides");
    patch.codexOverrides = {};
    if (input.codexOverrides.plan !== undefined) {
      patch.codexOverrides.plan = validateOverrideObject(input.codexOverrides.plan, "plan");
    }
    if (input.codexOverrides.code !== undefined) {
      patch.codexOverrides.code = validateOverrideObject(input.codexOverrides.code, "code");
    }
  }
  if (input.appearance !== undefined) {
    patch.appearance = validateAppearanceObject(input.appearance, { allowPartial: true });
  }
  return patch;
}

export async function saveWorkflowSettings(input, ctx = {}, opts = {}) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const timeoutMs = opts?.timeoutMs ?? ctx?.timeoutMs ?? LOCK_TIMEOUT_MS;
  const validated = validateSettingsPatch(input);
  const dir = path.dirname(resolvedCtx.workflowSettingsPath);

  return withProviderLocks(resolvedCtx, { includeSettingsLock: true, timeoutMs }, (lockedCtx) => {
    const codexCatalog = readCodexCatalog(lockedCtx);
    const now = new Date().toISOString();
    let next;
    if (validated.resetToDefaults) {
      next = { ...structuredClone(DEFAULT_WORKFLOW_SETTINGS), updatedAt: now };
    } else {
      const current = readWorkflowSettings(lockedCtx);
      const rawNextWorkerModel = validated.swarm?.workerModel ?? current.swarm.workerModel;
      let nextWorkerModel = rawNextWorkerModel;
      let nextWorkerEffort;
      if (!nextWorkerModel.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
        nextWorkerEffort = "follow";
      } else if (validated.swarm?.workerEffort !== undefined) {
        nextWorkerEffort = validated.swarm.workerEffort;
      } else if (
        validated.swarm?.workerModel !== undefined &&
        validated.swarm.workerModel !== current.swarm.workerModel
      ) {
        nextWorkerEffort = "follow";
      } else {
        nextWorkerEffort = current.swarm.workerEffort ?? "follow";
      }

      if (nextWorkerModel.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
        const parsed = parseExternalCodingSpec(nextWorkerModel);
        if (parsed?.valid) {
          const matchedProvider = codexCatalog.providers.find(
            (p) => p.id === parsed.providerId || p.aliases.includes(parsed.providerId)
          );
          if (matchedProvider && matchedProvider.id !== parsed.providerId) {
            nextWorkerModel = `${EXTERNAL_PROVIDER_PREFIX}${matchedProvider.id}/${parsed.modelAlias}`;
          }
        }
      }

      next = {
        version: 1,
        reviewPolicies: {
          ...current.reviewPolicies,
          ...(validated.reviewPolicies || {})
        },
        swarm: {
          workerModel: nextWorkerModel,
          workerEffort: nextWorkerEffort
        },
        codexOverrides: {
          plan: {
            ...current.codexOverrides.plan,
            ...(validated.codexOverrides?.plan || {})
          },
          code: {
            ...current.codexOverrides.code,
            ...(validated.codexOverrides?.code || {})
          }
        },
        appearance: {
          ...current.appearance,
          ...(validated.appearance || {})
        },
        updatedAt: now
      };
    }

    if (
      next.swarm.workerModel.startsWith(EXTERNAL_PROVIDER_PREFIX) &&
      (validated.swarm?.workerModel !== undefined || validated.swarm?.workerEffort !== undefined)
    ) {
      const codingRoute = resolveEffectiveCodingRoute({
        workflowSettings: next,
        codexCatalog,
        ctx: lockedCtx
      });
      if (!codingRoute.ok) {
        const err = new Error(codingRoute.warning || `Invalid coding route (${codingRoute.errorCode}).`);
        err.code = codingRoute.errorCode;
        throw err;
      }
    }

    const tmpPath = path.join(dir, `${path.basename(lockedCtx.workflowSettingsPath)}.${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(serializeWorkflowSettingsForDisk(next), null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, lockedCtx.workflowSettingsPath);
    if (opts?.returnSnapshot === true) {
      return {
        settings: next,
        codexCatalog,
        swarmCatalog: readSwarmCatalog(lockedCtx, { codexCatalog })
      };
    }
    return next;
  });
}

export function projectPublicProvider(raw, opts = {}) {
  const normalized = normalizeProviderRecord(raw, opts);
  const models = normalized.models.map((m) => {
    const efforts = Array.isArray(m.efforts) ? m.efforts : [];
    const wireMap = buildEffortWireMap({
      engine: normalized.engine,
      baseUrl: normalized.baseUrl ?? null,
      auth: normalized.auth,
      model: m.id,
      efforts
    });
    const wireEffort =
      normalized.engine === "native_http_chat"
        ? resolveWireEffortForModel({
            engine: "native_http_chat",
            baseUrl: normalized.baseUrl ?? null,
            auth: normalized.auth,
            model: m.id,
            effort: m.effort,
            modelEfforts: efforts
          })
        : m.effort;
    return {
      alias: m.alias,
      id: m.id,
      efforts: [...efforts],
      effort: m.effort,
      supportedEfforts: [...efforts],
      wireEffort,
      wireMap
    };
  });
  return { ...normalized, models };
}

// Zero-secret: reads ONLY public provider registry and runtime settings via snapshot; never credentials.json.
export function readCodexCatalog(ctx, opts = {}) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const snapshot = opts.snapshot ?? readStateSnapshotSync(resolvedCtx);
  const registry = snapshot.providers;
  const runtime = snapshot.runtimeSettings;
  const defaultProvider = registry.defaultProvider || "chatgpt";
  const providers = registry.providers.map((p) =>
    projectPublicProvider(p, { allowLegacyV1: registry.version === 1 })
  );

  return {
    defaultProvider,
    reviewModel: runtime.reviewModel,
    taskModel: runtime.taskModel,
    defaultEffort: runtime.defaultEffort ?? "high",
    configuredDefaultEffort: runtime.defaultEffort ?? null,
    providerModels: runtime.providerModels || {},
    efforts: CODEX_EFFORTS.filter((e) => e !== "follow"),
    providers
  };
}

export function readSwarmCatalog(ctx, opts = {}) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const seen = new Set(["inherit", ...SWARM_PRESET_MODELS]);
  const models = [
    {
      id: "inherit",
      label: "跟随主模型 (inherit)",
      group: "默认",
      source: "preset",
      kind: "inherit",
      familyId: "inherit",
      familyLabel: "跟随主模型 (inherit)",
      effort: null,
      supportedEfforts: []
    },
    ...SWARM_NATIVE_FAMILIES.flatMap((f) => {
      if (f.fixedModels) {
        return f.fixedModels.map((id) => {
          const displayLabel = f.fixedModelLabels?.[id] ?? id;
          return {
            id,
            label: displayLabel,
            group: f.group,
            source: "preset",
            kind: "native_swarm",
            familyId: id,
            familyLabel: displayLabel,
            effort: null,
            supportedEfforts: []
          };
        });
      }
      return f.efforts.map((effort) => {
        const id = `${f.familyId}-${effort}`;
        return {
          id,
          label: id,
          group: f.group,
          source: "preset",
          kind: "native_swarm",
          familyId: f.familyId,
          familyLabel: f.familyLabel,
          effort,
          supportedEfforts: [...f.efforts]
        };
      });
    })
  ];

  const codexCatalog = opts.codexCatalog ?? readCodexCatalog(resolvedCtx, { snapshot: opts.snapshot });
  for (const provider of codexCatalog.providers || []) {
    const group = `外部线路 · ${provider.label || provider.id}`;
    for (const m of provider.models || []) {
      if (!isSelectableExternalModel(provider, m)) continue;
      const spec = `${EXTERNAL_PROVIDER_PREFIX}${provider.id}/${m.alias}`;
      if (seen.has(spec)) continue;
      seen.add(spec);
      const efforts = Array.isArray(m.efforts) ? [...m.efforts] : [];
      models.push({
        id: spec,
        label: m.alias,
        group,
        source: "external",
        kind: "external_provider",
        providerId: provider.id,
        providerLabel: provider.label,
        baseUrl: provider.baseUrl ?? null,
        wireApi: provider.wireApi ?? null,
        engine: provider.engine,
        modelId: m.id,
        modelAlias: m.alias,
        efforts,
        effort: m.effort,
        wireEffort: m.wireEffort ?? null,
        wireMap: m.wireMap ? { ...m.wireMap } : {},
        supportedEfforts: efforts
      });
    }
  }

  return { models };
}

export function resolveEffectiveCodingRoute({
  workflowSettings,
  codexCatalog = null,
  ctx = undefined
}) {
  const workerModel = workflowSettings.swarm.workerModel;
  const workerEffort = workflowSettings.swarm.workerEffort ?? "follow";
  if (workerModel === "inherit") {
    return {
      ok: true,
      kind: "inherit",
      engine: "native_swarm",
      workerModel: "inherit",
      swarmModelParam: null,
      providerId: null,
      providerLabel: "Antigravity 原生",
      baseUrl: null,
      wireApi: null,
      model: null,
      modelAlias: null,
      effort: null,
      wireEffort: null,
      runnerArgs: null,
      errorCode: null,
      warning: null
    };
  }
  if (!workerModel.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
    return {
      ok: true,
      kind: "native_swarm",
      engine: "native_swarm",
      workerModel,
      swarmModelParam: workerModel,
      providerId: null,
      providerLabel: "Antigravity 原生",
      baseUrl: null,
      wireApi: null,
      model: workerModel,
      modelAlias: null,
      effort: null,
      wireEffort: null,
      runnerArgs: null,
      errorCode: null,
      warning: null
    };
  }

  const parsed = parseExternalCodingSpec(workerModel);
  if (!parsed?.valid) {
    return {
      ok: false,
      kind: "external_provider",
      engine: null,
      workerModel,
      swarmModelParam: null,
      providerId: null,
      providerLabel: null,
      baseUrl: null,
      wireApi: null,
      model: null,
      modelAlias: null,
      effort: null,
      wireEffort: null,
      runnerArgs: null,
      errorCode: "INVALID_CODING_SPEC",
      warning: `外部写码线路格式无效："${workerModel}"，应为 provider:<providerId>/<modelAlias>。`
    };
  }

  const resolvedCtx = resolveRuntimeContext(ctx);
  const catalog = codexCatalog ?? readCodexCatalog(resolvedCtx);
  const provider = catalog.providers.find(
    (p) => p.id === parsed.providerId || p.aliases.includes(parsed.providerId)
  );
  if (!provider) {
    return {
      ok: false,
      kind: "external_provider",
      engine: null,
      workerModel,
      swarmModelParam: null,
      providerId: parsed.providerId,
      providerLabel: null,
      baseUrl: null,
      wireApi: null,
      model: parsed.modelAlias,
      modelAlias: parsed.modelAlias,
      effort: null,
      wireEffort: null,
      runnerArgs: null,
      errorCode: "INVALID_CODING_PROVIDER",
      warning: `外部写码线路 "${parsed.providerId}" 不存在或已被删除，请改选其他模型或恢复跟随主模型。`
    };
  }

  const spec = resolveProviderRouteSpec({
    provider,
    explicitModel: parsed.modelAlias,
    preferredModels: [],
    explicitEffort: workerEffort !== "follow" ? workerEffort : null,
    providerSettings: catalog.providerModels?.[provider.id] ?? null,
    globalDefaultEffort: catalog.configuredDefaultEffort,
    strictApiExplicitAlias: true,
    strictExactAlias: true
  });
  if (!spec.ok) {
    if (spec.errorCode === "INVALID_EFFORT_OVERRIDE") {
      return {
        ok: false,
        kind: "external_provider",
        engine: provider.engine,
        workerModel,
        swarmModelParam: null,
        providerId: provider.id,
        providerLabel: provider.label,
        baseUrl: provider.baseUrl ?? null,
        wireApi: provider.wireApi ?? null,
        model: spec.matchedModel.id,
        modelAlias: spec.matchedModel.alias,
        effort: null,
        wireEffort: null,
        runnerArgs: null,
        errorCode: "INVALID_CODING_EFFORT",
        warning: `模型 "${spec.matchedModel.id}" 未启用思考强度 "${workerEffort}"。`
      };
    }
    return {
      ok: false,
      kind: "external_provider",
      engine: provider.engine,
      workerModel,
      swarmModelParam: null,
      providerId: provider.id,
      providerLabel: provider.label,
      baseUrl: provider.baseUrl ?? null,
      wireApi: provider.wireApi ?? null,
      model: parsed.modelAlias,
      modelAlias: parsed.modelAlias,
      effort: null,
      wireEffort: null,
      runnerArgs: null,
      errorCode: "INVALID_CODING_MODEL",
      warning: `外部写码线路 "${provider.label || provider.id}" 不存在模型别名 "${parsed.modelAlias}"，请改选有效模型或恢复跟随主模型。`
    };
  }

  const wireEffort =
    provider.engine === "native_http_chat"
      ? resolveWireEffortForModel({
          engine: "native_http_chat",
          baseUrl: provider.baseUrl ?? null,
          model: spec.matchedModel.id,
          effort: spec.effort,
          modelEfforts: spec.matchedModel.efforts
        })
      : spec.effort;

  const runnerArgs = [
    "task",
    "--write",
    "--sandbox",
    "workspace-write",
    "--provider",
    provider.id,
    "--model",
    spec.matchedModel.alias,
    "--strict-model-alias"
  ];
  if (spec.effort !== null) {
    runnerArgs.push("--effort", spec.effort);
  }
  runnerArgs.push(
    "--expect-provider-id",
    provider.id,
    "--expect-model-id",
    spec.matchedModel.id,
    "--expect-base-url",
    provider.baseUrl ?? "none",
    "--expect-engine",
    provider.engine,
    "--expect-effort",
    spec.effort === null ? "none" : spec.effort
  );

  return {
    ok: true,
    kind: "external_provider",
    engine: provider.engine,
    workerModel,
    swarmModelParam: null,
    providerId: provider.id,
    providerLabel: provider.label,
    baseUrl: provider.baseUrl ?? null,
    wireApi: provider.wireApi ?? null,
    model: spec.matchedModel.id,
    modelAlias: spec.matchedModel.alias,
    effort: spec.effort,
    wireEffort,
    runnerArgs,
    errorCode: null,
    warning: null
  };
}

export function resolveEffectiveCodexRoute({
  mode,
  cliProvider = null,
  workflowSettings,
  ctx = undefined,
  codexCatalog = null
}) {
  if (mode !== "plan" && mode !== "code") {
    throw new Error(`Invalid Codex route mode "${mode}".`);
  }
  const resolvedCtx = resolveRuntimeContext(ctx);
  const catalog = codexCatalog ?? readCodexCatalog(resolvedCtx);
  const override = workflowSettings.codexOverrides[mode];

  const hasCliProvider = typeof cliProvider === "string" && cliProvider.trim().length > 0;
  const requestedProvider = hasCliProvider
    ? cliProvider.trim()
    : override.provider !== "follow"
      ? override.provider
      : catalog.defaultProvider || "chatgpt";
  const providerSource = hasCliProvider
    ? "cli"
    : override.provider !== "follow"
      ? "override"
      : "codex_default";

  const provider = catalog.providers.find(
    (p) => p.id === requestedProvider || p.aliases.includes(requestedProvider)
  );
  if (!provider) {
    return {
      ok: false,
      errorCode: "INVALID_PROVIDER_OVERRIDE",
      warning: `所选线路 "${requestedProvider}" 不存在或已被删除，请恢复跟随默认或先在「模型与线路」中添加。`,
      mode,
      providerId: requestedProvider,
      providerLabel: null,
      baseUrl: null,
      wireApi: null,
      engine: null,
      model: null,
      modelAlias: null,
      runnerModel: null,
      effort: null,
      providerSource,
      modelSource: override.model !== "follow" ? "override" : "codex_default",
      effortSource: override.effort !== "follow" ? "override" : "codex_default"
    };
  }

  const providerSettings = catalog.providerModels?.[provider.id] ?? null;
  const preferredModels =
    provider.auth === "chatgpt_oauth"
      ? [catalog.reviewModel, catalog.taskModel]
      : [providerSettings?.reviewModel];
  const spec = resolveProviderRouteSpec({
    provider,
    explicitModel: override.model !== "follow" ? override.model : null,
    preferredModels,
    explicitEffort: override.effort !== "follow" ? override.effort : null,
    providerSettings,
    globalDefaultEffort: catalog.configuredDefaultEffort,
    role: "review"
  });

  if (!spec.ok) {
    if (spec.errorCode === "INVALID_EFFORT_OVERRIDE") {
      return {
        ok: false,
        errorCode: "INVALID_EFFORT_OVERRIDE",
        warning: `线路 "${provider.label || provider.id}" 模型 "${spec.matchedModel.id}" 未启用思考强度 "${override.effort}"，请改选或恢复跟随默认。`,
        mode,
        providerId: provider.id,
        providerLabel: provider.label,
        baseUrl: provider.baseUrl ?? null,
        wireApi: provider.wireApi ?? null,
        engine: provider.engine,
        model: spec.matchedModel.id,
        modelAlias: spec.matchedModel.alias,
        runnerModel: null,
        effort: null,
        providerSource,
        modelSource: spec.modelSource,
        effortSource: "override"
      };
    }
    if (spec.errorCode === "NO_MODELS_AVAILABLE") {
      return {
        ok: false,
        errorCode: "NO_MODELS_AVAILABLE",
        warning: `线路 "${provider.label || provider.id}" 尚未配置可用模型，请先在「模型与线路」中添加模型。`,
        mode,
        providerId: provider.id,
        providerLabel: provider.label,
        baseUrl: provider.baseUrl ?? null,
        wireApi: provider.wireApi ?? null,
        engine: provider.engine,
        model: null,
        modelAlias: null,
        runnerModel: null,
        effort: null,
        providerSource,
        modelSource: spec.modelSource,
        effortSource: spec.effortSource
      };
    }
    return {
      ok: false,
      errorCode: "INVALID_MODEL_OVERRIDE",
      warning: `线路 "${provider.label || provider.id}" 不支持模型 "${override.model}"，请改选其他模型或恢复跟随默认。`,
      mode,
      providerId: provider.id,
      providerLabel: provider.label,
      baseUrl: provider.baseUrl ?? null,
      wireApi: provider.wireApi ?? null,
      engine: provider.engine,
      model: override.model,
      modelAlias: null,
      runnerModel: null,
      effort: null,
      providerSource,
      modelSource: "override",
      effortSource: spec.effortSource
    };
  }

  return {
    ok: true,
    errorCode: null,
    warning: null,
    mode,
    providerId: provider.id,
    providerLabel: provider.label,
    baseUrl: provider.baseUrl ?? null,
    wireApi: provider.wireApi ?? null,
    engine: provider.engine,
    model: spec.matchedModel.id,
    modelAlias: spec.matchedModel.alias,
    // Companion providers.mjs resolves alias before id; pass alias so ambiguous shared IDs match cleanly.
    runnerModel: spec.matchedModel.alias,
    effort: spec.effort,
    providerSource,
    modelSource: spec.modelSource,
    effortSource: spec.effortSource
  };
}

const BUILD_SETTINGS_PAYLOAD_KEYS = new Set([
  "ctx",
  "codexHome",
  "storeDir",
  "workflowSettingsPath",
  "brainRoot",
  "timeoutMs",
  "snapshot",
  "settings",
  "codexCatalog",
  "swarmCatalog"
]);
const FLAT_CONTEXT_KEYS = ["codexHome", "storeDir", "workflowSettingsPath", "brainRoot", "timeoutMs"];

export function buildSettingsPayload(opts = {}) {
  if (!isPlainObject(opts)) {
    throw new Error("buildSettingsPayload options must be a plain object.");
  }
  assertAllowedKeys(opts, BUILD_SETTINGS_PAYLOAD_KEYS, "buildSettingsPayload");
  const hasFlatContextKey = FLAT_CONTEXT_KEYS.some((key) => opts[key] !== undefined);
  const hasCtx = Object.prototype.hasOwnProperty.call(opts, "ctx") && opts.ctx !== undefined;
  if (hasCtx && hasFlatContextKey) {
    throw new Error("Pass either opts.ctx or flat RuntimeContext fields, not both.");
  }
  let ctx;
  if (hasCtx) {
    ctx = resolveRuntimeContext(opts.ctx);
  } else {
    const flatOverrides = {};
    for (const key of FLAT_CONTEXT_KEYS) {
      if (opts[key] !== undefined) flatOverrides[key] = opts[key];
    }
    ctx = resolveRuntimeContext(flatOverrides);
  }
  const snapshot = opts.snapshot ?? (opts.settings && opts.codexCatalog ? null : readStateSnapshotSync(ctx));
  const settings = opts.settings ?? snapshot.workflowSettings;
  const codexCatalog = opts.codexCatalog ?? readCodexCatalog(ctx, { snapshot });
  const swarmCatalog = opts.swarmCatalog ?? readSwarmCatalog(ctx, { codexCatalog });
  const resolvedPreview = {
    plan: resolveEffectiveCodexRoute({ mode: "plan", workflowSettings: settings, codexCatalog, ctx }),
    coding: resolveEffectiveCodingRoute({ workflowSettings: settings, codexCatalog, ctx }),
    code: resolveEffectiveCodexRoute({ mode: "code", workflowSettings: settings, codexCatalog, ctx })
  };
  return {
    settings,
    swarmCatalog,
    codexCatalog,
    resolvedPreview,
    providerPresets: PROVIDER_PRESETS
  };
}
