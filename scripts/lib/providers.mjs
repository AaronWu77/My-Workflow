// Provider registry, encrypted-at-rest 0600 credential store, crash-safe provider.tx.json journal,
// secret redaction, engine-specific connectivity probes, and OpenAI Admin billing.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { probeAppServer, providerEnv } from "./codex.mjs";
import { acquireLock, releaseDirLockIfOwned } from "./file-lock.mjs";
import {
  ALLOWED_EFFORTS,
  applyRuntimeSettingsPatch,
  hasPendingPluginUpdateTx,
  isProviderTxOverlayAllowed,
  loadSettings,
  normalizeRuntimeSettings,
  resolveEffort,
  resolveModel,
  resolvePendingPluginUpdateTxPath,
  resolveRuntimeContext,
  writeRuntimeSettingsAtomic
} from "./runtime-settings.mjs";
import {
  canonicalizeSwarmWorkerModel,
  normalizeWorkflowSettings,
  readWorkflowSettings,
  resolveEffectiveCodingRoute,
  resolveEffectiveCodexRoute,
  serializeWorkflowSettingsForDisk
} from "./settings.mjs";
import {
  CANONICAL_EFFORTS,
  DEFAULT_CHATGPT_MODELS,
  DEFAULT_MODELS,
  EXTERNAL_PROVIDER_PREFIX,
  MODEL_ALIAS_RE,
  PROVIDER_PRESETS,
  getKnownEndpointCapabilities,
  isSelectableExternalModel,
  normalizeModelEfforts,
  normalizeProviderRecord,
  parseExternalCodingSpec,
  resolveEndpointWireMapping,
  resolveLegacyHttpWireEffort,
  resolveProviderEngine,
  resolveWireEffortForModel,
  suggestModelEfforts
} from "./transport.mjs";

export { DEFAULT_MODELS, PROVIDER_PRESETS, normalizeProviderRecord, resolveProviderEngine };

const CHATGPT = Object.freeze({
  id: "chatgpt",
  label: "ChatGPT",
  aliases: ["pro"],
  auth: "chatgpt_oauth",
  baseUrl: null,
  wireApi: null,
  engine: "codex_cli",
  retryPolicy: "default",
  models: DEFAULT_CHATGPT_MODELS.map((m) => ({
    alias: m.alias,
    id: m.id,
    efforts: [...m.efforts],
    effort: m.effort
  }))
});

export const OPENAI_BASE = "https://api.openai.com/v1";
const SEED_REGISTRY = { version: 2, defaultProvider: CHATGPT.id, providers: [CHATGPT] };

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function storeFile(ctx, name) {
  return path.join(resolveRuntimeContext(ctx).storeDir, name);
}

function writeAtomicJson(filePath, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  if (process.platform !== "win32") {
    fs.chmodSync(tmp, mode);
  }
  fs.renameSync(tmp, filePath);
}

function normalizeRegistry(raw) {
  if (!isPlainObject(raw) || (raw.version !== 1 && raw.version !== 2)) {
    throw new Error("Unsupported providers.json version.");
  }
  if (!Array.isArray(raw.providers) || raw.providers.length === 0) {
    throw new Error("providers.json must contain a non-empty providers array.");
  }
  const allowLegacyV1 = raw.version === 1;
  const providers = raw.providers.map((p) => normalizeProviderRecord(p, { allowLegacyV1 }));
  const defaultProvider =
    typeof raw.defaultProvider === "string" && raw.defaultProvider.trim()
      ? raw.defaultProvider.trim()
      : CHATGPT.id;
  return { version: raw.version, defaultProvider, providers };
}

function readProvidersPure(ctx) {
  const file = storeFile(ctx, "providers.json");
  if (!fs.existsSync(file)) {
    return structuredClone(SEED_REGISTRY);
  }
  return normalizeRegistry(JSON.parse(fs.readFileSync(file, "utf8")));
}

function readCredentialsPure(ctx) {
  const file = storeFile(ctx, "credentials.json");
  if (!fs.existsSync(file)) {
    return {};
  }
  if (process.platform !== "win32") {
    const mode = fs.statSync(file).mode & 0o777;
    if (mode !== 0o600) fs.chmodSync(file, 0o600);
  }
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isPlainObject(raw)) {
    throw new Error("credentials.json must be a JSON object.");
  }
  return raw;
}

function applyProviderTxSteps(ctx, tx, opts = {}) {
  if (tx.nextSettings !== undefined) {
    writeAtomicJson(ctx.workflowSettingsPath, serializeWorkflowSettingsForDisk(tx.nextSettings), { mode: 0o600 });
    if (opts.__testAbortAfterStep === 1) {
      throw Object.assign(new Error("Simulated crash after step 1 (workflowSettingsPath)."), { code: "TEST_ABORT" });
    }
  }
  if (tx.nextProviders !== undefined) {
    writeAtomicJson(storeFile(ctx, "providers.json"), tx.nextProviders, { mode: 0o600 });
    if (opts.__testAbortAfterStep === 2) {
      throw Object.assign(new Error("Simulated crash after step 2 (providers.json)."), { code: "TEST_ABORT" });
    }
  }
  if (tx.nextCredentials !== undefined) {
    writeAtomicJson(storeFile(ctx, "credentials.json"), tx.nextCredentials, { mode: 0o600 });
    if (opts.__testAbortAfterStep === 3) {
      throw Object.assign(new Error("Simulated crash after step 3 (credentials.json)."), { code: "TEST_ABORT" });
    }
  }
  if (tx.nextRuntimeSettings !== undefined) {
    writeRuntimeSettingsAtomic(tx.nextRuntimeSettings, ctx);
    if (opts.__testAbortAfterStep === 4) {
      throw Object.assign(new Error("Simulated crash after step 4 (runtime settings.json)."), { code: "TEST_ABORT" });
    }
  }
  fs.rmSync(storeFile(ctx, "provider.tx.json"), { force: true });
}

function applyPendingProviderTxLocked(ctx, opts = {}) {
  const txPath = storeFile(ctx, "provider.tx.json");
  if (!fs.existsSync(txPath)) return false;
  const tx = JSON.parse(fs.readFileSync(txPath, "utf8"));
  if (!isPlainObject(tx) || tx.version !== 1 || tx.phase !== "applying") {
    throw new Error("Corrupt provider.tx.json journal.");
  }
  if (typeof tx.ownerTxId === "string" && tx.ownerTxId.trim().length > 0 && opts.allowOwnedUpdateTx !== true) {
    throw Object.assign(
      new Error(
        "Pending plugin update transaction owns provider.tx.json; run update recovery before replaying or mutating provider state."
      ),
      { code: "PENDING_UPDATE_TRANSACTION", ownerTxId: tx.ownerTxId }
    );
  }
  if (hasPendingPluginUpdateTx(ctx, opts) && opts.allowDuringUpdateTx !== true) {
    throw Object.assign(
      new Error(
        "An interrupted plugin update transaction is pending; run update recovery before replaying provider.tx.json."
      ),
      { code: "PENDING_UPDATE_TRANSACTION", txPath: resolvePendingPluginUpdateTxPath(ctx, opts) }
    );
  }
  applyProviderTxSteps(ctx, tx, opts);
  return true;
}

export async function withProviderLocks(
  ctx,
  { includeSettingsLock = false, skipPreRecover = false, allowDuringUpdateTx = false, configDir, timeoutMs } = {},
  fn
) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  fs.mkdirSync(resolvedCtx.storeDir, { recursive: true, mode: 0o700 });
  const providersLock = await acquireLock({ dir: resolvedCtx.storeDir, lockName: "providers.lock", timeoutMs });
  let dataGuardLock = null;
  let settingsLock = null;
  try {
    if (!allowDuringUpdateTx && hasPendingPluginUpdateTx(resolvedCtx, { configDir })) {
      throw Object.assign(
        new Error(
          "An interrupted plugin update transaction is pending; run update recovery before modifying provider or settings state."
        ),
        { code: "PENDING_UPDATE_TRANSACTION", txPath: resolvePendingPluginUpdateTxPath(resolvedCtx, { configDir }) }
      );
    }
    const needsSettingsLock = includeSettingsLock || (!skipPreRecover && fs.existsSync(storeFile(resolvedCtx, "provider.tx.json")));
    if (needsSettingsLock) {
      const settingsDir = path.dirname(resolvedCtx.workflowSettingsPath);
      const pluginDir = path.dirname(settingsDir);
      const pluginsParent = path.dirname(pluginDir);
      if (path.basename(settingsDir) === "data" && pluginsParent !== pluginDir && fs.existsSync(pluginsParent)) {
        dataGuardLock = await acquireLock({
          dir: pluginsParent,
          lockName: `.${path.basename(pluginDir)}-data.lock`,
          timeoutMs
        });
      }
      fs.mkdirSync(settingsDir, { recursive: true });
      settingsLock = await acquireLock({ dir: settingsDir, lockName: "settings.lock", timeoutMs });
      if (!skipPreRecover) {
        applyPendingProviderTxLocked(resolvedCtx, { configDir, allowDuringUpdateTx });
      }
    }
    return await fn(resolvedCtx);
  } finally {
    if (settingsLock) releaseDirLockIfOwned(settingsLock);
    if (dataGuardLock) releaseDirLockIfOwned(dataGuardLock);
    releaseDirLockIfOwned(providersLock);
  }
}

export async function recoverPendingProviderTx(ctx, opts = {}) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  if (!fs.existsSync(storeFile(resolvedCtx, "provider.tx.json"))) {
    return false;
  }
  return withProviderLocks(resolvedCtx, { includeSettingsLock: true, skipPreRecover: true }, (lockedCtx) => {
    return applyPendingProviderTxLocked(lockedCtx, opts);
  });
}

// Locked variant for callers (such as remote-sync-core) that already hold all 3 locks in canonical order.
export function recoverPendingProviderTxLocked(lockedCtx, opts = {}) {
  return applyPendingProviderTxLocked(resolveRuntimeContext(lockedCtx), opts);
}

// Locked runtime settings writer: recovers any pending provider.tx.json before reading/updating settings.json.
export async function saveSettings(patch, ctx) {
  return withProviderLocks(ctx, { includeSettingsLock: true }, (lockedCtx) => {
    const current = loadSettings(lockedCtx);
    const next = applyRuntimeSettingsPatch(current, patch);
    return writeRuntimeSettingsAtomic(next, lockedCtx);
  });
}

// Zero-secret synchronous snapshot (never reads credentials.json).
export function readStateSnapshotSync(ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  return {
    workflowSettings: readWorkflowSettings(resolvedCtx),
    providers: readProvidersSnapshotSync(resolvedCtx),
    runtimeSettings: loadSettings(resolvedCtx)
  };
}

// Zero-secret locked snapshot (acquires canonical locks, recovers pending tx, never reads credentials.json).
export async function capturePublicStateSnapshot(ctx) {
  return withProviderLocks(ctx, { includeSettingsLock: true }, (lockedCtx) => ({
    workflowSettings: readWorkflowSettings(lockedCtx),
    providers: readProvidersPure(lockedCtx),
    runtimeSettings: loadSettings(lockedCtx)
  }));
}

export async function loadProviders(ctx) {
  return withProviderLocks(ctx, {}, (lockedCtx) => readProvidersPure(lockedCtx));
}

/**
 * Pure synchronous read of providers (reads committed tx target in-memory if a tx is pending,
 * never mutating disk).
 */
export function readProvidersSnapshotSync(ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const txPath = storeFile(resolvedCtx, "provider.tx.json");
  if (fs.existsSync(txPath)) {
    const tx = JSON.parse(fs.readFileSync(txPath, "utf8"));
    if (
      tx?.version === 1 &&
      tx?.phase === "applying" &&
      tx?.nextProviders &&
      isProviderTxOverlayAllowed(resolvedCtx, tx)
    ) {
      return normalizeRegistry(tx.nextProviders);
    }
  }
  return readProvidersPure(resolvedCtx);
}

function readCredentialsSnapshotSync(ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const txPath = storeFile(resolvedCtx, "provider.tx.json");
  if (fs.existsSync(txPath)) {
    const tx = JSON.parse(fs.readFileSync(txPath, "utf8"));
    if (tx?.version === 1 && tx?.phase === "applying" && isPlainObject(tx?.nextCredentials)) {
      return tx.nextCredentials;
    }
  }
  return readCredentialsPure(resolvedCtx);
}

export function resolveProvider(id, registryOrCtx, ctx) {
  const hasRegistry = isPlainObject(registryOrCtx) && Array.isArray(registryOrCtx.providers);
  const registry = hasRegistry ? registryOrCtx : readProvidersSnapshotSync(ctx || registryOrCtx);
  const name = id ?? registry.defaultProvider;
  const provider = registry.providers.find((p) => p.id === name || p.aliases.includes(name));
  if (!provider) throw new Error("Unknown provider. Use provider list to see available destinations.");
  return normalizeProviderRecord(provider, { allowLegacyV1: registry.version === 1 });
}

export function maskKey(key) {
  return key.length > 11 ? key.slice(0, 7) + "••••" + key.slice(-4) : "••••••••";
}

export function activeSecrets(ctx) {
  return [
    ...Object.values(readCredentialsSnapshotSync(ctx)).flatMap((row) =>
      isPlainObject(row) ? Object.values(row) : []
    ),
    process.env.OPENAI_API_KEY,
    process.env.OPENAI_ADMIN_KEY,
    process.env.AG_CODEX_REQUEST_KEY,
    process.env.CODEX_API_KEY
  ].filter(Boolean);
}

export function redactSecrets(text, secrets = activeSecrets()) {
  const str = String(text ?? "");
  const keys = secrets.filter(Boolean).flatMap((key) => [key, JSON.stringify(key).slice(1, -1)]);
  let safe = str;
  for (const key of [...new Set(keys)].sort((a, b) => b.length - a.length)) {
    safe = safe.replaceAll(key, "[REDACTED]");
  }
  return safe.replace(/\bBearer[ \t]+(?:\[REDACTED\]|[^\s"',;\\}\]]+)/gi, "Bearer [REDACTED]");
}

export function safeJson(value, secrets = activeSecrets()) {
  return JSON.stringify(value, (_, v) => (typeof v === "string" ? redactSecrets(v, secrets) : v), 2);
}

export function publicProviders(registryOrCtx, ctx) {
  const hasRegistry = isPlainObject(registryOrCtx) && Array.isArray(registryOrCtx.providers);
  const resolvedCtx = resolveRuntimeContext(hasRegistry ? ctx : (ctx || registryOrCtx));
  const registry = hasRegistry ? registryOrCtx : readProvidersSnapshotSync(resolvedCtx);
  const keys = readCredentialsSnapshotSync(resolvedCtx);
  return registry.providers.map((raw) => {
    const p = normalizeProviderRecord(raw, { allowLegacyV1: registry.version === 1 });
    const { apiKey, adminKey } = keys[p.id] || {};
    return {
      ...p,
      keyConfigured: Boolean(apiKey),
      maskedKey: apiKey ? maskKey(apiKey) : null,
      adminKeyConfigured: Boolean(adminKey),
      maskedAdminKey: adminKey ? maskKey(adminKey) : null
    };
  });
}

function required(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(label + " is required.");
  return value.trim();
}

function routeId(value) {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]*$/.test(value) || value in Object.prototype) {
    throw new Error("Use a lowercase provider ID or alias containing letters, digits, hyphens or underscores.");
  }
  return value;
}

function oneOf(value, choices) {
  if (!choices.includes(value)) throw new Error("Expected one of " + choices.join(", ") + ".");
  return value;
}

function normalizeUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Base URL must be HTTP(S) with no credentials, query or fragment.");
  }
  return url.href.replace(/\/+$/, "");
}

export function buildCatalogFromSnapshot(providersRegistry, runtimeSettings) {
  return {
    defaultProvider: providersRegistry.defaultProvider || CHATGPT.id,
    reviewModel: runtimeSettings.reviewModel,
    taskModel: runtimeSettings.taskModel,
    defaultEffort: runtimeSettings.defaultEffort,
    configuredDefaultEffort: runtimeSettings.defaultEffort,
    providerModels: runtimeSettings.providerModels || {},
    efforts: [...CANONICAL_EFFORTS],
    providers: providersRegistry.providers
  };
}

function findProviderByIdOrAlias(providers, name) {
  if (!name) return null;
  return providers.find((p) => p.id === name || p.aliases.includes(name)) ?? null;
}

function matchModelForReconcile(provider, modelRef) {
  if (typeof modelRef !== "string" || !modelRef.trim()) return null;
  const target = modelRef.trim();
  const byAlias = provider.models.find((m) => m.alias === target);
  if (byAlias) return byAlias;
  if (provider.auth === "chatgpt_oauth") {
    const byId = provider.models.find((m) => m.id === target);
    if (byId) return byId;
    try {
      const canonicalId = resolveModel(target);
      return provider.models.find((m) => m.id === canonicalId) ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

function reconcileReferencesAfterMutation({
  nextProviders,
  currentWorkflowSettings,
  currentRuntimeSettings,
  renamedProviderNames = null
}) {
  const nextSettings = structuredClone(currentWorkflowSettings);
  const nextRuntime = {
    ...currentRuntimeSettings,
    providerModels: Object.fromEntries(
      Object.entries(currentRuntimeSettings.providerModels || {}).map(([k, v]) => [k, { ...v }])
    )
  };
  let settingsChanged = false;
  let runtimeChanged = false;

  // 1. Reconcile runtimeSettings.providerModels
  for (const [key, entry] of Object.entries(nextRuntime.providerModels)) {
    const mappedId = renamedProviderNames?.has(key) ? renamedProviderNames.get(key) : key;
    const provider = findProviderByIdOrAlias(nextProviders.providers, mappedId);
    if (!provider) {
      delete nextRuntime.providerModels[key];
      runtimeChanged = true;
      continue;
    }
    const targetKey = provider.id;
    const nextEntry = { ...entry };
    let entryChanged = false;

    if (nextEntry.taskModel !== undefined) {
      const matchedTask = matchModelForReconcile(provider, nextEntry.taskModel);
      if (!matchedTask) {
        delete nextEntry.taskModel;
        delete nextEntry.taskEffort;
        entryChanged = true;
      } else if (nextEntry.taskEffort && !matchedTask.efforts.includes(nextEntry.taskEffort)) {
        delete nextEntry.taskEffort;
        entryChanged = true;
      }
    } else if (nextEntry.taskEffort !== undefined) {
      const fallbackTask =
        provider.auth === "chatgpt_oauth"
          ? matchModelForReconcile(provider, nextRuntime.taskModel) ?? provider.models[0]
          : provider.models[0];
      if (!fallbackTask || !fallbackTask.efforts.includes(nextEntry.taskEffort)) {
        delete nextEntry.taskEffort;
        entryChanged = true;
      }
    }

    if (nextEntry.reviewModel !== undefined) {
      const matchedReview = matchModelForReconcile(provider, nextEntry.reviewModel);
      if (!matchedReview) {
        delete nextEntry.reviewModel;
        delete nextEntry.reviewEffort;
        entryChanged = true;
      } else if (nextEntry.reviewEffort && !matchedReview.efforts.includes(nextEntry.reviewEffort)) {
        delete nextEntry.reviewEffort;
        entryChanged = true;
      }
    } else if (nextEntry.reviewEffort !== undefined) {
      const fallbackReview =
        provider.auth === "chatgpt_oauth"
          ? matchModelForReconcile(provider, nextRuntime.reviewModel) ?? provider.models[0]
          : provider.models[0];
      if (!fallbackReview || !fallbackReview.efforts.includes(nextEntry.reviewEffort)) {
        delete nextEntry.reviewEffort;
        entryChanged = true;
      }
    }

    if (nextEntry.defaultEffort !== undefined) {
      const anySupports = provider.models.some((m) => m.efforts.includes(nextEntry.defaultEffort));
      if (!anySupports) {
        delete nextEntry.defaultEffort;
        entryChanged = true;
      }
    }

    if (key !== targetKey) {
      delete nextRuntime.providerModels[key];
      if (Object.keys(nextEntry).length > 0) {
        nextRuntime.providerModels[targetKey] = nextEntry;
      }
      runtimeChanged = true;
    } else if (entryChanged) {
      if (Object.keys(nextEntry).length > 0) {
        nextRuntime.providerModels[key] = nextEntry;
      } else {
        delete nextRuntime.providerModels[key];
      }
      runtimeChanged = true;
    }
  }

  // 2. Reconcile workflowSettings.swarm
  const parsedSwarm = parseExternalCodingSpec(nextSettings.swarm.workerModel);
  if (parsedSwarm?.valid) {
    const lookupName = renamedProviderNames?.has(parsedSwarm.providerId)
      ? renamedProviderNames.get(parsedSwarm.providerId)
      : parsedSwarm.providerId;
    const provider = findProviderByIdOrAlias(nextProviders.providers, lookupName);
    const matched = provider ? provider.models.find((m) => m.alias === parsedSwarm.modelAlias) : null;
    if (!provider || !matched) {
      nextSettings.swarm = { workerModel: "inherit", workerEffort: "follow" };
      settingsChanged = true;
    } else {
      const canonicalSpec = `${EXTERNAL_PROVIDER_PREFIX}${provider.id}/${matched.alias}`;
      if (nextSettings.swarm.workerModel !== canonicalSpec) {
        nextSettings.swarm.workerModel = canonicalSpec;
        settingsChanged = true;
      }
      if (nextSettings.swarm.workerEffort !== "follow") {
        if (!matched.efforts.includes(nextSettings.swarm.workerEffort)) {
          nextSettings.swarm.workerEffort = "follow";
          settingsChanged = true;
        }
      }
    }
  }

  // 3. Reconcile workflowSettings.codexOverrides.{plan,code} (both explicit provider and "follow")
  for (const mode of ["plan", "code"]) {
    const override = nextSettings.codexOverrides[mode];
    let effectiveProvider = null;
    if (override.provider !== "follow") {
      const lookupName = renamedProviderNames?.has(override.provider)
        ? renamedProviderNames.get(override.provider)
        : override.provider;
      effectiveProvider = findProviderByIdOrAlias(nextProviders.providers, lookupName);
      if (!effectiveProvider) {
        override.provider = "follow";
        override.model = "follow";
        settingsChanged = true;
        effectiveProvider = findProviderByIdOrAlias(nextProviders.providers, nextProviders.defaultProvider);
      } else if (override.provider !== effectiveProvider.id) {
        override.provider = effectiveProvider.id;
        settingsChanged = true;
      }
    } else {
      effectiveProvider = findProviderByIdOrAlias(nextProviders.providers, nextProviders.defaultProvider);
    }

    if (!effectiveProvider) {
      if (override.effort !== "follow") {
        override.effort = "follow";
        settingsChanged = true;
      }
      continue;
    }

    if (override.model !== "follow") {
      const matchedExplicit = matchModelForReconcile(effectiveProvider, override.model);
      if (!matchedExplicit) {
        override.model = "follow";
        settingsChanged = true;
      }
    }

    if (override.effort !== "follow") {
      const provSettings = nextRuntime.providerModels?.[effectiveProvider.id] ?? null;
      const preferredModels =
        effectiveProvider.auth === "chatgpt_oauth"
          ? [nextRuntime.reviewModel, nextRuntime.taskModel]
          : [provSettings?.reviewModel];
      const probeSpec = resolveProviderRouteSpec({
        provider: effectiveProvider,
        explicitModel: override.model !== "follow" ? override.model : null,
        preferredModels,
        explicitEffort: null,
        providerSettings: provSettings,
        globalDefaultEffort: nextRuntime.defaultEffort,
        role: "review"
      });
      if (!probeSpec.ok || !probeSpec.matchedModel.efforts.includes(override.effort)) {
        override.effort = "follow";
        settingsChanged = true;
      }
    }
  }

  return { nextSettings, nextRuntime, settingsChanged, runtimeChanged };
}

export async function saveProvider(input, ctx) {
  return withProviderLocks(ctx, { includeSettingsLock: true }, (lockedCtx) => {
    const registry = readProvidersPure(lockedCtx);
    const keys = readCredentialsPure(lockedCtx);

    const id = routeId(input.id);
    if (id === CHATGPT.id) throw new Error("ChatGPT uses Codex login.");
    const previous = registry.providers.find((p) => p.id === id);
    const others = registry.providers.filter((p) => p.id !== id);
    const aliases = (input.aliases ?? []).map(routeId);
    const names = [id, ...aliases, ...others.flatMap((p) => [p.id, ...p.aliases])];
    if (new Set(names).size !== names.length) throw new Error("Provider IDs and aliases must be unique.");

    const baseUrl = normalizeUrl(input.baseUrl);
    const wireApi = oneOf(input.wireApi ?? "responses", ["responses", "chat"]);
    const retryPolicy = oneOf(input.retryPolicy ?? "default", ["default", "none", "aggressive"]);

    const rawModels = input.models ?? DEFAULT_MODELS;
    if (!Array.isArray(rawModels) || rawModels.length === 0) {
      throw new Error("Add at least one model and give each model a unique alias.");
    }
    const models = rawModels.map((m) => {
      const alias = required(m.alias, "Model alias");
      if (alias === "follow" || !MODEL_ALIAS_RE.test(alias)) {
        throw new Error(
          `Invalid model alias "${alias}" on Codex provider "${id}". Cannot be "follow" and must match /^[a-zA-Z0-9._:/-]{1,128}$/.`
        );
      }
      const modelId = required(m.id, "Model ID");
      if (!Array.isArray(m.efforts)) {
        throw new Error(`Model "${modelId}" on provider "${id}" must specify an explicit efforts array.`);
      }
      return {
        alias,
        id: modelId,
        efforts: m.efforts,
        effort: m.effort
      };
    });

    const provider = normalizeProviderRecord(
      {
        id,
        label: required(input.label, "Display name"),
        aliases,
        auth: "api_key",
        baseUrl,
        wireApi,
        retryPolicy,
        models
      },
      { strictNew: true }
    );
    if (input.adminKey && baseUrl !== OPENAI_BASE) {
      throw new Error("Admin keys require the official OpenAI base URL.");
    }
    const saved = previous?.baseUrl === baseUrl ? { ...keys[id] } : {};
    for (const field of ["apiKey", "adminKey"]) {
      if (input[field] !== undefined) {
        if (input[field].trim()) saved[field] = input[field].trim();
        else delete saved[field];
      }
    }
    const secrets = [...activeSecrets(lockedCtx), ...Object.values(saved)];
    if (safeJson(provider, secrets) !== JSON.stringify(provider, null, 2)) {
      throw new Error("Provider configuration contains a credential.");
    }

    const nextProviders = {
      version: 2,
      defaultProvider: registry.defaultProvider,
      providers: previous
        ? registry.providers.map((p) => (p.id === id ? provider : p))
        : [...others, provider]
    };
    const nextCredentials = { ...keys, [id]: saved };

    const renamedProviderNames = new Map();
    for (const oldAlias of previous?.aliases || []) {
      renamedProviderNames.set(oldAlias, id);
    }
    const currentSettings = readWorkflowSettings(lockedCtx);
    const currentRuntime = loadSettings(lockedCtx);
    const { nextSettings, nextRuntime, settingsChanged, runtimeChanged } = reconcileReferencesAfterMutation({
      nextProviders,
      currentWorkflowSettings: currentSettings,
      currentRuntimeSettings: currentRuntime,
      renamedProviderNames
    });

    const tx = {
      version: 1,
      phase: "applying",
      targetId: id,
      nextProviders,
      nextCredentials
    };
    if (settingsChanged) {
      nextSettings.updatedAt = new Date().toISOString();
      tx.nextSettings = nextSettings;
    }
    if (runtimeChanged) {
      tx.nextRuntimeSettings = nextRuntime;
    }
    writeAtomicJson(storeFile(lockedCtx, "provider.tx.json"), tx, { mode: 0o600 });
    applyProviderTxSteps(lockedCtx, tx);
    return id;
  });
}

export async function setModelDefaultEffort({ id, alias, effort }, ctx) {
  return withProviderLocks(ctx, { includeSettingsLock: true }, (lockedCtx) => {
    const registry = readProvidersPure(lockedCtx);
    const targetId = routeId(id);
    if (targetId === CHATGPT.id) {
      throw new Error("ChatGPT uses Codex login.");
    }
    const targetAlias = required(alias, "Model alias");
    const nextEffort = required(effort, "Default effort");
    const providerIndex = registry.providers.findIndex((p) => p.id === targetId);
    if (providerIndex === -1) {
      throw new Error(`Unknown provider "${targetId}".`);
    }
    const provider = registry.providers[providerIndex];
    const modelIndex = provider.models.findIndex((m) => m.alias === targetAlias);
    if (modelIndex === -1) {
      throw new Error(`Unknown model alias "${targetAlias}" on provider "${targetId}".`);
    }
    const model = provider.models[modelIndex];
    if (!model.efforts.includes(nextEffort)) {
      throw new Error(
        `Effort "${nextEffort}" is not enabled for model "${targetAlias}" on provider "${targetId}".`
      );
    }

    const updatedProvider = normalizeProviderRecord(
      {
        ...provider,
        models: provider.models.map((m, idx) => (idx === modelIndex ? { ...m, effort: nextEffort } : m))
      },
      { strictNew: true }
    );
    const nextProviders = {
      version: 2,
      defaultProvider: registry.defaultProvider,
      providers: registry.providers.map((p, idx) => (idx === providerIndex ? updatedProvider : p))
    };

    const currentSettings = readWorkflowSettings(lockedCtx);
    const currentRuntime = loadSettings(lockedCtx);
    const { nextSettings, nextRuntime, settingsChanged, runtimeChanged } = reconcileReferencesAfterMutation({
      nextProviders,
      currentWorkflowSettings: currentSettings,
      currentRuntimeSettings: currentRuntime
    });

    const tx = {
      version: 1,
      phase: "applying",
      targetId,
      nextProviders
    };
    if (settingsChanged) {
      nextSettings.updatedAt = new Date().toISOString();
      tx.nextSettings = nextSettings;
    }
    if (runtimeChanged) {
      tx.nextRuntimeSettings = nextRuntime;
    }
    writeAtomicJson(storeFile(lockedCtx, "provider.tx.json"), tx, { mode: 0o600 });
    applyProviderTxSteps(lockedCtx, tx);
    return targetId;
  });
}

export async function setProviderKey(id, key, ctx) {
  return withProviderLocks(ctx, {}, (lockedCtx) => {
    const registry = readProvidersPure(lockedCtx);
    const keys = readCredentialsPure(lockedCtx);
    const p = resolveProvider(id, registry);
    if (p.auth !== "api_key") throw new Error("ChatGPT uses Codex login.");
    const apiKey = required(key, "API key");
    if (safeJson(registry, [apiKey]) !== JSON.stringify(registry, null, 2)) {
      throw new Error("Key appears in provider configuration.");
    }
    keys[p.id] = { ...keys[p.id], apiKey };
    writeAtomicJson(storeFile(lockedCtx, "credentials.json"), keys, { mode: 0o600 });
  });
}

export async function setDefaultProvider(id, ctx) {
  return withProviderLocks(ctx, { includeSettingsLock: true }, (lockedCtx) => {
    const registry = readProvidersPure(lockedCtx);
    const nextDefaultId = resolveProvider(required(id, "Provider ID"), registry).id;
    const nextProviders = {
      version: 2,
      defaultProvider: nextDefaultId,
      providers: registry.providers
    };
    const currentSettings = readWorkflowSettings(lockedCtx);
    const currentRuntime = loadSettings(lockedCtx);
    const { nextSettings, nextRuntime, settingsChanged, runtimeChanged } = reconcileReferencesAfterMutation({
      nextProviders,
      currentWorkflowSettings: currentSettings,
      currentRuntimeSettings: currentRuntime
    });
    const tx = {
      version: 1,
      phase: "applying",
      targetId: nextDefaultId,
      nextProviders
    };
    if (settingsChanged) {
      nextSettings.updatedAt = new Date().toISOString();
      tx.nextSettings = nextSettings;
    }
    if (runtimeChanged) {
      tx.nextRuntimeSettings = nextRuntime;
    }
    writeAtomicJson(storeFile(lockedCtx, "provider.tx.json"), tx, { mode: 0o600 });
    applyProviderTxSteps(lockedCtx, tx);
    return nextDefaultId;
  });
}

export async function deleteProvider(id, ctx, opts = {}) {
  return withProviderLocks(ctx, { includeSettingsLock: true }, (lockedCtx) => {
    const registry = readProvidersPure(lockedCtx);
    const keys = readCredentialsPure(lockedCtx);
    const target = resolveProvider(required(id, "Provider ID"), registry);
    if (target.id === CHATGPT.id) throw new Error("The built-in ChatGPT provider cannot be deleted.");

    const nextProviders = {
      version: 2,
      defaultProvider: registry.defaultProvider === target.id ? CHATGPT.id : registry.defaultProvider,
      providers: registry.providers.filter((item) => item.id !== target.id)
    };
    const nextCredentials = { ...keys };
    delete nextCredentials[target.id];

    const currentSettings = readWorkflowSettings(lockedCtx);
    const currentRuntime = loadSettings(lockedCtx);
    const { nextSettings, nextRuntime, settingsChanged, runtimeChanged } = reconcileReferencesAfterMutation({
      nextProviders,
      currentWorkflowSettings: currentSettings,
      currentRuntimeSettings: currentRuntime
    });
    if (settingsChanged || !fs.existsSync(lockedCtx.workflowSettingsPath)) {
      nextSettings.updatedAt = new Date().toISOString();
    }

    const tx = {
      version: 1,
      phase: "applying",
      targetId: target.id,
      nextSettings,
      nextProviders,
      nextCredentials
    };
    if (runtimeChanged) {
      tx.nextRuntimeSettings = nextRuntime;
    }
    writeAtomicJson(storeFile(lockedCtx, "provider.tx.json"), tx, { mode: 0o600 });
    applyProviderTxSteps(lockedCtx, tx, opts);
    return nextProviders.defaultProvider;
  });
}

export function resolveEffectiveEffort({
  provider,
  matchedModel,
  modelSource = "codex_default",
  explicitEffort = null,
  providerSettings = null,
  globalDefaultEffort = null,
  preferMatchedVariant = false,
  role = null
}) {
  const explicit = typeof explicitEffort === "string" ? explicitEffort.trim().toLowerCase() : "";
  const allowedEfforts = matchedModel.efforts;
  if (explicit && explicit !== "follow") {
    if (!allowedEfforts.length || !allowedEfforts.includes(explicit)) {
      throw Object.assign(
        new Error(`Reasoning effort "${explicit}" is not enabled on model "${matchedModel.id}".`),
        { code: "INVALID_EFFORT_OVERRIDE" }
      );
    }
    return {
      effort: explicit,
      effortSource: "override"
    };
  }
  if (allowedEfforts.length === 0) {
    return {
      effort: null,
      effortSource: "model_disabled"
    };
  }
  if (preferMatchedVariant && modelSource === "override") {
    return {
      effort: matchedModel.effort,
      effortSource: "model_variant"
    };
  }
  const roleEffortRaw =
    role === "task"
      ? providerSettings?.taskEffort
      : role === "review"
        ? providerSettings?.reviewEffort
        : null;
  const roleEff = typeof roleEffortRaw === "string" ? roleEffortRaw.trim().toLowerCase() : "";

  if (provider.auth === "chatgpt_oauth") {
    if (modelSource !== "override" && roleEff && roleEff !== "follow" && allowedEfforts.includes(roleEff)) {
      return {
        effort: roleEff,
        effortSource: "codex_default"
      };
    }
    const globalEff =
      typeof globalDefaultEffort === "string" && globalDefaultEffort.trim() && globalDefaultEffort.trim().toLowerCase() !== "follow"
        ? resolveEffort(globalDefaultEffort)
        : null;
    if (globalEff && allowedEfforts.includes(globalEff)) {
      return {
        effort: globalEff,
        effortSource: "codex_default"
      };
    }
    return {
      effort: matchedModel.effort,
      effortSource: "model_variant"
    };
  }
  if (modelSource === "override") {
    return {
      effort: matchedModel.effort,
      effortSource: "model_variant"
    };
  }
  if (roleEff && roleEff !== "follow" && allowedEfforts.includes(roleEff)) {
    return {
      effort: roleEff,
      effortSource: "codex_default"
    };
  }
  const providerEff = typeof providerSettings?.defaultEffort === "string" ? providerSettings.defaultEffort.trim().toLowerCase() : "";
  if (providerEff && providerEff !== "follow" && allowedEfforts.includes(providerEff)) {
    return {
      effort: resolveEffort(providerEff),
      effortSource: "codex_default"
    };
  }
  return {
    effort: matchedModel.effort,
    effortSource: "model_variant"
  };
}

export function resolveProviderRouteSpec({
  provider,
  explicitModel = null,
  preferredModels = [],
  explicitEffort = null,
  providerSettings = null,
  globalDefaultEffort = null,
  strictApiExplicitAlias = true,
  strictExactAlias = false,
  role = null
}) {
  if (!provider?.models?.length) {
    return {
      ok: false,
      errorCode: "NO_MODELS_AVAILABLE",
      matchedModel: null,
      modelSource: "codex_default",
      effort: null,
      effortSource:
        typeof explicitEffort === "string" && explicitEffort.trim()
          ? "override"
          : "codex_default"
    };
  }

  const targetExplicit = typeof explicitModel === "string" ? explicitModel.trim() : "";
  const hasExplicitModel = targetExplicit.length > 0;
  let matchedModel = null;
  let modelSource = "codex_default";

  if (hasExplicitModel) {
    modelSource = "override";
    if (strictExactAlias) {
      matchedModel = provider.models.find((m) => m.alias === targetExplicit) ?? null;
    } else if (provider.auth === "chatgpt_oauth") {
      matchedModel =
        provider.models.find((m) => m.alias === targetExplicit) ??
        provider.models.find((m) => m.id === targetExplicit) ??
        null;
      if (!matchedModel) {
        try {
          const canonicalId = resolveModel(targetExplicit);
          const efforts = suggestModelEfforts({ engine: "codex_cli", auth: "chatgpt_oauth", model: canonicalId });
          matchedModel =
            provider.models.find((m) => m.id === canonicalId) ?? {
              alias: canonicalId,
              id: canonicalId,
              efforts,
              effort: efforts.includes("high") ? "high" : (efforts[0] ?? null)
            };
        } catch {
          matchedModel = null;
        }
      }
    } else {
      matchedModel = provider.models.find((m) => m.alias === targetExplicit) ?? null;
      if (!matchedModel && !strictApiExplicitAlias) {
        matchedModel = provider.models.find((m) => m.id === targetExplicit) ?? null;
      }
    }
    if (!matchedModel) {
      return {
        ok: false,
        errorCode: "INVALID_MODEL_OVERRIDE",
        matchedModel: null,
        modelSource: "override",
        effort: null,
        effortSource:
          typeof explicitEffort === "string" && explicitEffort.trim()
            ? "override"
            : "codex_default"
      };
    }
  } else {
    for (const candidate of preferredModels) {
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      const target = candidate.trim();
      const hit =
        provider.models.find((m) => m.alias === target) ??
        (provider.auth === "chatgpt_oauth" ? provider.models.find((m) => m.id === target) : null) ??
        null;
      if (hit) {
        matchedModel = hit;
        break;
      }
    }
    if (!matchedModel && provider.auth === "chatgpt_oauth") {
      for (const candidate of preferredModels) {
        if (typeof candidate !== "string" || !candidate.trim()) continue;
        try {
          const canonicalId = resolveModel(candidate);
          matchedModel = provider.models.find((m) => m.id === canonicalId) ?? null;
          if (matchedModel) break;
        } catch {}
      }
    }
    if (!matchedModel) {
      matchedModel = provider.models[0];
    }
  }

  let resolvedEffort;
  try {
    resolvedEffort = resolveEffectiveEffort({
      provider,
      matchedModel,
      modelSource,
      explicitEffort,
      providerSettings,
      globalDefaultEffort,
      preferMatchedVariant: strictExactAlias,
      role
    });
  } catch (err) {
    if (err?.code === "INVALID_EFFORT_OVERRIDE") {
      return {
        ok: false,
        errorCode: "INVALID_EFFORT_OVERRIDE",
        matchedModel,
        modelSource,
        effort: null,
        effortSource: "override"
      };
    }
    throw err;
  }

  return {
    ok: true,
    errorCode: null,
    matchedModel,
    modelSource,
    effort: resolvedEffort.effort,
    effortSource: resolvedEffort.effortSource
  };
}

export function resolveRoute(provider, flags, fallbackModel, settings, role = "task") {
  const saved = settings.providerModels?.[provider.id];
  const preferredModels =
    provider.auth === "chatgpt_oauth"
      ? [fallbackModel]
      : [role === "review" ? saved?.reviewModel : saved?.taskModel];
  const strict = Boolean(flags["strict-model-alias"]);
  const spec = resolveProviderRouteSpec({
    provider,
    explicitModel: flags.model || null,
    preferredModels,
    explicitEffort: flags.effort || null,
    providerSettings: saved || null,
    globalDefaultEffort: settings.defaultEffort,
    strictApiExplicitAlias: strict,
    strictExactAlias: strict,
    role
  });
  if (!spec.ok) {
    if (spec.errorCode === "INVALID_EFFORT_OVERRIDE") {
      throw new Error(
        `Reasoning effort "${flags.effort}" is not enabled on model "${spec.matchedModel?.id}" for ${provider.label}.`
      );
    }
    if (provider.auth === "chatgpt_oauth") {
      resolveModel(flags.model, fallbackModel);
    }
    throw new Error(
      "Unknown model for " +
        provider.label +
        ". Available aliases: " +
        provider.models.map((m) => m.alias).join(", ")
    );
  }
  return { model: spec.matchedModel.id, effort: spec.effort, modelEfforts: spec.matchedModel.efforts };
}

function destinationKeys(provider, ctx) {
  const registry = readProvidersSnapshotSync(ctx);
  const keys = readCredentialsSnapshotSync(ctx);
  const current = resolveProvider(provider.id, registry);
  if (current.baseUrl !== provider.baseUrl) {
    throw new Error("Provider destination changed. Retry the operation.");
  }
  return keys[current.id] ?? {};
}

export function requestKey(provider, ctx) {
  const key = destinationKeys(provider, ctx).apiKey;
  if (!key) throw new Error("Configure an API key for " + provider.label + ".");
  return key;
}

export function executionEnv(provider, ctx) {
  return providerEnv(provider.auth === "api_key" ? requestKey(provider, ctx) : undefined, ctx);
}

async function fetchJson(url, { method = "GET", key, body = null, timeoutMs = 8000 } = {}) {
  let response;
  try {
    const headers = { Authorization: "Bearer " + key };
    if (body !== null) headers["Content-Type"] = "application/json";
    response = await fetch(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    throw new Error(
      err.name === "TimeoutError"
        ? "Provider request timed out."
        : "Provider request failed. Check the URL, response format and network."
    );
  }
  let parsed = null;
  let text = "";
  try {
    text = await response.text();
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (response.ok) {
    if (parsed === null) {
      throw new Error("Provider returned non-JSON response.");
    }
    return { status: response.status, data: parsed };
  }
  const detail = parsed?.error?.message || parsed?.message || "";
  throw Object.assign(
    new Error(`Provider returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : "."}`),
    { status: response.status }
  );
}

function probeDestination(id, draft, ctx) {
  if (!draft) {
    const provider = resolveProvider(id, readProvidersSnapshotSync(ctx));
    return { provider, key: provider.auth === "api_key" ? requestKey(provider, ctx) : null };
  }
  const baseUrl = normalizeUrl(draft.baseUrl);
  const wireApi = oneOf(draft.wireApi, ["responses", "chat"]);
  const retryPolicy = oneOf(draft.retryPolicy ?? "default", ["default", "none", "aggressive"]);
  const provider = normalizeProviderRecord(
    {
      id: routeId(id),
      label: draft.label || id,
      baseUrl,
      auth: "api_key",
      wireApi,
      retryPolicy,
      models: Array.isArray(draft.models) ? draft.models : []
    },
    { allowLegacyV1: true }
  );
  const registry = readProvidersSnapshotSync(ctx);
  const keys = readCredentialsSnapshotSync(ctx);
  const saved = registry.providers.find((p) => p.id === id && p.baseUrl === baseUrl);
  const key = draft.apiKey?.trim() || (saved ? keys[id]?.apiKey : undefined);
  if (!key) throw new Error("Enter an API key for this destination.");
  return { provider, key };
}

async function modelIds(provider, key, secrets) {
  if (provider.auth !== "api_key") throw new Error("Model discovery requires an API provider.");
  const { data } = await fetchJson(provider.baseUrl + "/models", { key });
  if (!Array.isArray(data?.data) || data.data.some((m) => typeof m?.id !== "string" || !m.id)) {
    throw new Error("Expected a model list with data[].id.");
  }
  return [...new Set(data.data.map((m) => redactSecrets(m.id, secrets)))].sort();
}

export async function fetchProviderModels(providerId, draft, ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const { provider, key } = probeDestination(providerId, draft, resolvedCtx);
  const secrets = [...activeSecrets(resolvedCtx), key];
  return modelIds(provider, key, secrets);
}

export async function testProviderConnection(providerId, draft, ctx) {
  const start = Date.now();
  const resolvedCtx = resolveRuntimeContext(ctx);
  const secrets = activeSecrets(resolvedCtx);
  let engine = "codex_cli";
  const capabilities = {
    modelsEndpoint: "skipped",
    chatCompletions: "n/a",
    toolCalling: "n/a",
    modelTested: null
  };
  try {
    const { provider, key } = probeDestination(providerId, draft, resolvedCtx);
    if (key) secrets.push(key);
    engine = resolveProviderEngine(provider);

    if (engine === "codex_cli") {
      if (key) {
        await modelIds(provider, key, secrets);
        capabilities.modelsEndpoint = "ok";
      }
      await probeAppServer(provider, providerEnv(key, resolvedCtx));
      return {
        ok: true,
        status: 200,
        latencyMs: Date.now() - start,
        engine,
        capabilities,
        error: null
      };
    }

    // native_http_chat: 1) GET /models (fail fast on 401/403/5xx), 2) POST /chat/completions
    let discoveredModels = [];
    try {
      discoveredModels = await modelIds(provider, key, secrets);
      capabilities.modelsEndpoint = "ok";
    } catch (err) {
      if (err.status === 401 || err.status === 403 || (err.status >= 500 && err.status < 600) || !err.status) {
        capabilities.modelsEndpoint = "error";
        throw err;
      }
      capabilities.modelsEndpoint = "unsupported";
    }

    const modelTested =
      (typeof draft?.probeModel === "string" && draft.probeModel.trim()) ||
      provider.models?.[0]?.id ||
      discoveredModels[0] ||
      null;
    capabilities.modelTested = modelTested;
    if (!modelTested) {
      throw new Error("Configure at least one model ID before testing chat completions.");
    }

    const chatUrl = provider.baseUrl + "/chat/completions";
    const baseBody = {
      model: modelTested,
      messages: [{ role: "user", content: "Reply with ok." }],
      max_tokens: 16
    };
    const toolBody = {
      ...baseBody,
      tools: [
        {
          type: "function",
          function: {
            name: "ping_tool",
            description: "Connectivity check tool",
            parameters: { type: "object", properties: {} }
          }
        }
      ],
      tool_choice: "auto"
    };

    try {
      const res = await fetchJson(chatUrl, { method: "POST", key, body: toolBody, timeoutMs: 15_000 });
      capabilities.chatCompletions = "ok";
      capabilities.toolCalling = "ok";
      return {
        ok: true,
        status: res.status,
        latencyMs: Date.now() - start,
        engine,
        capabilities,
        error: null
      };
    } catch (err) {
      if (err.status === 400 && /\b(?:tool|tools|tool_choice|function)\b/i.test(err.message)) {
        const retryRes = await fetchJson(chatUrl, { method: "POST", key, body: baseBody, timeoutMs: 15_000 });
        capabilities.chatCompletions = "ok";
        capabilities.toolCalling = "unsupported";
        return {
          ok: true,
          status: retryRes.status,
          latencyMs: Date.now() - start,
          engine,
          capabilities,
          error: null
        };
      }
      capabilities.chatCompletions = "error";
      capabilities.toolCalling = err.status === 400 ? "n/a" : "unknown";
      throw err;
    }
  } catch (err) {
    return {
      ok: false,
      status: err.status ?? null,
      latencyMs: Date.now() - start,
      engine,
      capabilities,
      error: redactSecrets(err.message, secrets)
    };
  }
}

export async function fetchOpenAiAdminBilling(providerId, ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const provider = resolveProvider(providerId, resolvedCtx);
  if (provider.baseUrl !== OPENAI_BASE) return null;
  const key = destinationKeys(provider, resolvedCtx).adminKey;
  if (!key) return null;
  const now = new Date();
  const startTime = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  const endTime = Math.floor(now.getTime() / 1000);
  async function collect(endpoint) {
    const url = new URL(OPENAI_BASE + "/organization/" + endpoint);
    url.search = new URLSearchParams({ start_time: startTime, end_time: endTime, bucket_width: "1d" });
    const results = [];
    const seen = new Set();
    for (;;) {
      const { data: body } = await fetchJson(url.href, { key });
      for (const bucket of body.data) results.push(...bucket.results);
      if (!body.next_page) return results;
      if (seen.has(body.next_page)) throw new Error("Repeated billing page.");
      seen.add(body.next_page);
      url.searchParams.set("page", body.next_page);
    }
  }
  try {
    const [costs, usage] = await Promise.all([collect("costs"), collect("usage/completions")]);
    return {
      startTime,
      endTime,
      currency: "USD",
      spend: costs.reduce((n, r) => n + Number(r.amount.value), 0),
      inputTokens: usage.reduce((n, r) => n + r.input_tokens, 0),
      outputTokens: usage.reduce((n, r) => n + r.output_tokens, 0)
    };
  } catch (err) {
    const errors = {
      401: "Invalid Admin key.",
      403: "Admin key lacks organization billing access.",
      429: "Billing rate limit reached."
    };
    return { status: err.status ?? null, error: errors[err.status] ?? "Organization billing unavailable." };
  }
}

// ---------------------------------------------------------------------------
// Idempotent transactional v1 -> v2 migration
// ---------------------------------------------------------------------------

const LEGACY_SWARM_MARKER_RE = /gemini-4-helium-(?:low|medium|high|xhigh)|Orchestrator \((?:Carbon|Neon)\)/;

function resolveLegacyV1Route({
  legacyProvider,
  explicitModel = null,
  preferredModels = [],
  explicitEffort = null,
  providerSettings = null,
  globalDefaultEffort = null,
  preferMatchedVariant = false
}) {
  if (!legacyProvider?.models?.length) {
    return { ok: false, errorCode: "NO_MODELS_AVAILABLE", matchedModel: null, modelSource: "codex_default", eff: null, origWire: null };
  }
  const targetExplicit = typeof explicitModel === "string" ? explicitModel.trim() : "";
  let matchedModel = null;
  let modelSource = "codex_default";

  if (targetExplicit) {
    modelSource = "override";
    if (preferMatchedVariant) {
      matchedModel = legacyProvider.models.find((m) => m.alias === targetExplicit) ?? null;
    } else if (legacyProvider.auth === "chatgpt_oauth") {
      matchedModel =
        legacyProvider.models.find((m) => m.alias === targetExplicit) ??
        legacyProvider.models.find((m) => m.id === targetExplicit) ??
        null;
      if (!matchedModel) {
        try {
          const canonicalId = resolveModel(targetExplicit);
          matchedModel = legacyProvider.models.find((m) => m.id === canonicalId) ?? {
            alias: canonicalId,
            id: canonicalId,
            effort: "high"
          };
        } catch {
          matchedModel = null;
        }
      }
    } else {
      matchedModel =
        legacyProvider.models.find((m) => m.alias === targetExplicit) ??
        legacyProvider.models.find((m) => m.id === targetExplicit) ??
        null;
    }
    if (!matchedModel) {
      return { ok: false, errorCode: "INVALID_MODEL_OVERRIDE", matchedModel: null, modelSource: "override", eff: null, origWire: null };
    }
  } else {
    for (const candidate of preferredModels) {
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      const t = candidate.trim();
      const hit =
        legacyProvider.models.find((m) => m.alias === t) ??
        (legacyProvider.auth === "chatgpt_oauth" ? legacyProvider.models.find((m) => m.id === t) : null) ??
        null;
      if (hit) {
        matchedModel = hit;
        break;
      }
    }
    if (!matchedModel && legacyProvider.auth === "chatgpt_oauth") {
      for (const candidate of preferredModels) {
        if (typeof candidate !== "string" || !candidate.trim()) continue;
        try {
          const canonicalId = resolveModel(candidate);
          matchedModel = legacyProvider.models.find((m) => m.id === canonicalId) ?? null;
          if (matchedModel) break;
        } catch {}
      }
    }
    if (!matchedModel) {
      matchedModel = legacyProvider.models[0];
    }
  }

  let eff;
  const explicit = typeof explicitEffort === "string" ? explicitEffort.trim().toLowerCase() : "";
  if (explicit && explicit !== "follow") {
    eff = explicit;
  } else if (preferMatchedVariant && modelSource === "override") {
    eff = matchedModel.effort || "high";
  } else if (legacyProvider.auth === "chatgpt_oauth") {
    const g =
      typeof globalDefaultEffort === "string" && globalDefaultEffort.trim() && globalDefaultEffort.trim().toLowerCase() !== "follow"
        ? globalDefaultEffort.trim().toLowerCase()
        : null;
    eff = g || matchedModel.effort || "high";
  } else if (modelSource === "override") {
    eff = matchedModel.effort || "high";
  } else {
    const pe =
      typeof providerSettings?.defaultEffort === "string" && providerSettings.defaultEffort.trim().toLowerCase() !== "follow"
        ? providerSettings.defaultEffort.trim().toLowerCase()
        : null;
    eff = pe || matchedModel.effort || "high";
  }

  const origWire =
    legacyProvider.engine === "native_http_chat"
      ? resolveLegacyHttpWireEffort(legacyProvider.baseUrl, matchedModel.id, eff)
      : (eff || "high");

  return { ok: true, matchedModel, modelSource, eff, origWire };
}

function wireEffortForResolvedRoute(provider, route) {
  if (!route.ok) return null;
  if (provider.engine === "native_http_chat") {
    const matched = provider.models.find((m) => m.alias === route.modelAlias) ?? provider.models.find((m) => m.id === route.model);
    return resolveWireEffortForModel({
      engine: "native_http_chat",
      baseUrl: provider.baseUrl,
      model: route.model,
      effort: route.effort,
      modelEfforts: matched ? matched.efforts : []
    });
  }
  return route.effort;
}

function resolveCanonicalLookup(aliasLookup, providerName, modelAlias) {
  const byProv = aliasLookup.get(providerName);
  if (!byProv) return null;
  return byProv.get(modelAlias) ?? null;
}

function convertLegacyRegistryToV2(legacyRegistry) {
  const migratedProviders = [];
  const aliasLookup = new Map();
  const legacyByName = new Map();
  const migratedByName = new Map();

  for (const p of legacyRegistry.providers) {
    legacyByName.set(p.id, p);
    for (const a of p.aliases || []) legacyByName.set(a, p);

    const groups = new Map();
    for (const m of p.models) {
      const caps = getKnownEndpointCapabilities({
        engine: p.engine,
        baseUrl: p.baseUrl,
        auth: p.auth,
        model: m.id
      });
      const legacyEff = typeof m.effort === "string" && m.effort.trim() ? m.effort.trim().toLowerCase() : "high";
      const origWire =
        p.engine === "native_http_chat"
          ? (caps.known
              ? resolveEndpointWireMapping({
                  engine: p.engine,
                  baseUrl: p.baseUrl,
                  auth: p.auth,
                  model: m.id,
                  effort: legacyEff
                })
              : null)
          : legacyEff;

      let rowInfo;
      if (origWire === null) {
        rowInfo = { alias: m.alias, id: m.id, wireDisabled: true, efforts: [], effort: null, origWire: null };
      } else if (caps.known) {
        const efforts = [...caps.supportedEfforts];
        const effort = efforts.includes(legacyEff)
          ? legacyEff
          : (efforts.includes(origWire) ? origWire : efforts[0]);
        rowInfo = { alias: m.alias, id: m.id, wireDisabled: false, efforts, effort, origWire };
      } else {
        rowInfo = { alias: m.alias, id: m.id, wireDisabled: false, efforts: [origWire], effort: origWire, origWire };
      }

      if (!groups.has(m.id)) groups.set(m.id, []);
      groups.get(m.id).push(rowInfo);
    }

    const canonicalModels = [];
    const provAliasMap = new Map();

    for (const [modelId, rows] of groups.entries()) {
      const hasDisabled = rows.some((r) => r.wireDisabled);
      const hasEnabled = rows.some((r) => !r.wireDisabled);
      if (hasDisabled && hasEnabled) {
        const conflictingAliases = rows.map((r) => r.alias).join(", ");
        throw new Error(
          `Cannot auto-migrate provider "${p.id}" model "${modelId}": incompatible legacy aliases mix disabled and enabled reasoning efforts (${conflictingAliases}). Resolve them explicitly before upgrading.`
        );
      }

      const firstAlias = rows[0].alias;
      let canonicalRow;
      if (hasDisabled) {
        canonicalRow = { alias: firstAlias, id: modelId, efforts: [], effort: null };
      } else {
        const efforts = normalizeModelEfforts(rows.flatMap((r) => r.efforts));
        const effort = efforts.includes(rows[0].effort)
          ? rows[0].effort
          : (efforts.includes("high") ? "high" : efforts[0]);
        canonicalRow = { alias: firstAlias, id: modelId, efforts, effort };
      }
      canonicalModels.push(canonicalRow);

      for (const r of rows) {
        provAliasMap.set(r.alias, {
          canonicalProviderId: p.id,
          canonicalAlias: firstAlias,
          canonicalRow,
          origRow: r
        });
      }
    }

    const migratedProvider = normalizeProviderRecord({
      id: p.id,
      label: p.label,
      aliases: p.aliases,
      auth: p.auth,
      baseUrl: p.baseUrl,
      wireApi: p.wireApi,
      retryPolicy: p.retryPolicy,
      models: canonicalModels
    });
    migratedProviders.push(migratedProvider);
    aliasLookup.set(p.id, provAliasMap);
    migratedByName.set(p.id, migratedProvider);
    for (const a of p.aliases || []) {
      aliasLookup.set(a, provAliasMap);
      migratedByName.set(a, migratedProvider);
    }
  }

  return {
    nextProviders: {
      version: 2,
      defaultProvider: legacyRegistry.defaultProvider,
      providers: migratedProviders
    },
    aliasLookup,
    legacyByName,
    migratedByName
  };
}

export function needsLegacyMigration(ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  if (fs.existsSync(storeFile(resolvedCtx, "provider.tx.json"))) return true;

  const providersPath = storeFile(resolvedCtx, "providers.json");
  if (fs.existsSync(providersPath)) {
    const raw = JSON.parse(fs.readFileSync(providersPath, "utf8"));
    if (isPlainObject(raw) && raw.version === 1) return true;
  }

  if (fs.existsSync(resolvedCtx.workflowSettingsPath)) {
    const text = fs.readFileSync(resolvedCtx.workflowSettingsPath, "utf8");
    if (LEGACY_SWARM_MARKER_RE.test(text)) return true;
  }

  return false;
}

export function migrateLegacyProvidersAndSettingsLocked(lockedCtx, opts = {}) {
  const resolvedCtx = resolveRuntimeContext(lockedCtx);
  const providersPath = storeFile(resolvedCtx, "providers.json");
  const hasProvidersFile = fs.existsSync(providersPath);
  const hasWorkflowFile = fs.existsSync(resolvedCtx.workflowSettingsPath);
  const runtimePath = storeFile(resolvedCtx, "settings.json");
  const hasRuntimeFile = fs.existsSync(runtimePath);

  const rawProviders = hasProvidersFile
    ? JSON.parse(fs.readFileSync(providersPath, "utf8"))
    : null;
  const legacyProvidersNeeded = Boolean(rawProviders && rawProviders.version === 1);

  const rawWorkflowText = hasWorkflowFile
    ? fs.readFileSync(resolvedCtx.workflowSettingsPath, "utf8")
    : "";
  const legacySwarmNeeded = Boolean(rawWorkflowText && LEGACY_SWARM_MARKER_RE.test(rawWorkflowText));

  if (!legacyProvidersNeeded && !legacySwarmNeeded) {
    return { migrated: false, providersMigrated: false, settingsChanged: false, runtimeChanged: false };
  }

  const currentRegistry = hasProvidersFile ? normalizeRegistry(rawProviders) : structuredClone(SEED_REGISTRY);
  const currentWorkflow = readWorkflowSettings(resolvedCtx);
  const currentRuntime = hasRuntimeFile ? loadSettings(resolvedCtx) : { taskModel: "gpt-6.3-astra", reviewModel: "gpt-6.2-sol", defaultEffort: "high", transportMode: "ws-first", antiDefensive: true, mergeRemote: false, remoteHost: "", providerModels: {} };

  const nextSettings = structuredClone(currentWorkflow);
  const nextRuntime = {
    ...currentRuntime,
    providerModels: Object.fromEntries(
      Object.entries(currentRuntime.providerModels || {}).map(([k, v]) => [k, { ...v }])
    )
  };
  let settingsChanged = false;
  let runtimeChanged = false;

  // Canonicalize legacy native Swarm model strings first — compare against RAW disk value so changes always persist!
  const rawWorkflowJson = hasWorkflowFile ? JSON.parse(rawWorkflowText) : null;
  const rawWorkerModel = rawWorkflowJson?.swarm?.workerModel;
  if (typeof rawWorkerModel === "string") {
    const canonRaw = canonicalizeSwarmWorkerModel(rawWorkerModel);
    if (canonRaw !== rawWorkerModel) {
      nextSettings.swarm.workerModel = canonRaw;
      settingsChanged = true;
    }
  }

  let nextProviders = currentRegistry;
  let aliasLookup = null;
  let legacyByName = null;
  let migratedByName = null;

  if (legacyProvidersNeeded) {
    const conv = convertLegacyRegistryToV2(currentRegistry);
    nextProviders = conv.nextProviders;
    aliasLookup = conv.aliasLookup;
    legacyByName = conv.legacyByName;
    migratedByName = conv.migratedByName;

    // Track pre-migration route wire efforts for pre-commit verification
    const preCommitChecks = [];

    // 1. Re-key runtimeSettings.providerModels aliases -> canonical provider IDs and translate task/review independently
    const rawProvModels = currentRuntime.providerModels || {};
    const nextProvModels = {};
    for (const [k, entry] of Object.entries(rawProvModels)) {
      const targetProv = legacyByName.get(k);
      if (!targetProv) {
        nextProvModels[k] = { ...entry };
        continue;
      }
      if (k !== targetProv.id) runtimeChanged = true;
      nextProvModels[targetProv.id] = { ...(nextProvModels[targetProv.id] || {}), ...entry };
    }

    for (const legacyProv of currentRegistry.providers) {
      const migratedProv = migratedByName.get(legacyProv.id);
      const isOauth = legacyProv.auth === "chatgpt_oauth";
      const legacyEntry = nextProvModels[legacyProv.id] ? { ...nextProvModels[legacyProv.id] } : null;
      const origTaskRef = isOauth ? currentRuntime.taskModel : legacyEntry?.taskModel;
      const origReviewRef = isOauth ? currentRuntime.reviewModel : legacyEntry?.reviewModel;

      // Only translate entries that actually have runtime config (or top-level chatgpt settings)
      if (!isOauth && !legacyEntry) continue;

      const origTask = resolveLegacyV1Route({
        legacyProvider: legacyProv,
        explicitModel: null,
        preferredModels: [origTaskRef],
        explicitEffort: null,
        providerSettings: legacyEntry,
        globalDefaultEffort: currentRuntime.defaultEffort
      });
      const origReview = resolveLegacyV1Route({
        legacyProvider: legacyProv,
        explicitModel: null,
        preferredModels: [origReviewRef],
        explicitEffort: null,
        providerSettings: legacyEntry,
        globalDefaultEffort: currentRuntime.defaultEffort
      });

      const entryOut = legacyEntry ? { ...legacyEntry } : {};
      let entryMutated = false;

      // Remap explicit taskModel / reviewModel aliases (BOTH API providers AND top-level OAuth!)
      if (isOauth) {
        if (nextRuntime.taskModel) {
          const hit = resolveCanonicalLookup(aliasLookup, legacyProv.id, nextRuntime.taskModel);
          if (hit && hit.canonicalAlias !== nextRuntime.taskModel) {
            nextRuntime.taskModel = hit.canonicalAlias;
            runtimeChanged = true;
          }
        }
        if (nextRuntime.reviewModel) {
          const hit = resolveCanonicalLookup(aliasLookup, legacyProv.id, nextRuntime.reviewModel);
          if (hit && hit.canonicalAlias !== nextRuntime.reviewModel) {
            nextRuntime.reviewModel = hit.canonicalAlias;
            runtimeChanged = true;
          }
        }
      } else {
        if (entryOut.taskModel) {
          const hit = resolveCanonicalLookup(aliasLookup, legacyProv.id, entryOut.taskModel);
          if (hit && hit.canonicalAlias !== entryOut.taskModel) {
            entryOut.taskModel = hit.canonicalAlias;
            entryMutated = true;
          }
        }
        if (entryOut.reviewModel) {
          const hit = resolveCanonicalLookup(aliasLookup, legacyProv.id, entryOut.reviewModel);
          if (hit && hit.canonicalAlias !== entryOut.reviewModel) {
            entryOut.reviewModel = hit.canonicalAlias;
            entryMutated = true;
          }
        }
      }

      // Translate legacy provider defaultEffort to its equivalent wire effort when mappable on the provider's models.
      if (!isOauth && entryOut.defaultEffort) {
        const mappedEfforts = new Set();
        for (const m of migratedProv.models) {
          if (m.efforts.includes(entryOut.defaultEffort)) {
            mappedEfforts.add(entryOut.defaultEffort);
          } else {
            const wire = resolveEndpointWireMapping({
              engine: migratedProv.engine,
              baseUrl: migratedProv.baseUrl,
              auth: migratedProv.auth,
              model: m.id,
              effort: entryOut.defaultEffort
            });
            if (wire && m.efforts.includes(wire)) {
              mappedEfforts.add(wire);
            }
          }
        }
        if (mappedEfforts.has(entryOut.defaultEffort)) {
          // Keep exact configured default.
        } else if (mappedEfforts.size === 1) {
          const [translated] = mappedEfforts;
          entryOut.defaultEffort = translated;
          entryMutated = true;
        } else {
          delete entryOut.defaultEffort;
          entryMutated = true;
        }
      }

      // Independently compute and preserve taskEffort / reviewEffort when post-migration default differs
      const pairs = [
        ["task", origTask, entryOut.taskModel, "taskEffort"],
        ["review", origReview, entryOut.reviewModel, "reviewEffort"]
      ];
      for (const [role, orig, mappedModelRef, effortKey] of pairs) {
        if (!orig.ok) continue;
        const hit = resolveCanonicalLookup(aliasLookup, legacyProv.id, orig.matchedModel.alias);
        const canonicalRow = hit ? hit.canonicalRow : migratedProv.models.find((m) => m.id === orig.matchedModel.id);
        if (!canonicalRow) continue;

        if (canonicalRow.efforts.length === 0) {
          if (orig.origWire !== null) {
            throw new Error(
              `Cannot migrate provider "${legacyProv.id}" ${role} route: pre-migration wire effort "${orig.origWire}" is unrepresentable on effort-disabled model "${canonicalRow.id}".`
            );
          }
          if (entryOut[effortKey] !== undefined) {
            delete entryOut[effortKey];
            entryMutated = true;
          }
          continue;
        }

        if (orig.origWire === null || !canonicalRow.efforts.includes(orig.origWire)) {
          throw new Error(
            `Cannot migrate provider "${legacyProv.id}" ${role} route: pre-migration wire effort "${String(orig.origWire)}" is not enabled on canonical model "${canonicalRow.id}" [${canonicalRow.efforts.join(", ")}].`
          );
        }

        const preferred = isOauth
          ? [role === "review" ? currentRuntime.reviewModel : currentRuntime.taskModel]
          : [mappedModelRef];
        const postDefault = resolveProviderRouteSpec({
          provider: migratedProv,
          preferredModels: preferred,
          providerSettings: entryOut,
          globalDefaultEffort: nextRuntime.defaultEffort,
          role
        });
        const postWire =
          migratedProv.engine === "native_http_chat"
            ? resolveWireEffortForModel({
                engine: "native_http_chat",
                baseUrl: migratedProv.baseUrl,
                model: postDefault.matchedModel.id,
                effort: postDefault.effort,
                modelEfforts: postDefault.matchedModel.efforts
              })
            : postDefault.effort;

        if (postWire !== orig.origWire) {
          entryOut[effortKey] = orig.origWire;
          entryMutated = true;
        } else if (entryOut[effortKey] !== undefined) {
          delete entryOut[effortKey];
          entryMutated = true;
        }
      }

      if (Object.keys(entryOut).length > 0) {
        nextProvModels[legacyProv.id] = entryOut;
      } else {
        delete nextProvModels[legacyProv.id];
      }
      if (entryMutated) runtimeChanged = true;
    }

    nextRuntime.providerModels = nextProvModels;

    // 2. Translate swarm.workerModel / swarm.workerEffort
    const parsedSwarm = parseExternalCodingSpec(nextSettings.swarm.workerModel);
    if (parsedSwarm?.valid) {
      const legacyProv = legacyByName.get(parsedSwarm.providerId);
      const migratedProv = migratedByName.get(parsedSwarm.providerId);
      const hit = legacyProv ? resolveCanonicalLookup(aliasLookup, legacyProv.id, parsedSwarm.modelAlias) : null;
      if (!legacyProv || !migratedProv || !hit) {
        throw new Error(
          `Cannot migrate swarm coding route "${nextSettings.swarm.workerModel}": referenced provider or model alias does not exist.`
        );
      }
      const origWorkerEffort = nextSettings.swarm.workerEffort ?? "follow";
      const orig = resolveLegacyV1Route({
        legacyProvider: legacyProv,
        explicitModel: parsedSwarm.modelAlias,
        explicitEffort: origWorkerEffort === "follow" ? null : origWorkerEffort,
        providerSettings: currentRuntime.providerModels?.[legacyProv.id] ?? null,
        globalDefaultEffort: currentRuntime.defaultEffort,
        preferMatchedVariant: true
      });
      const canonicalSpec = `${EXTERNAL_PROVIDER_PREFIX}${hit.canonicalProviderId}/${hit.canonicalAlias}`;
      if (nextSettings.swarm.workerModel !== canonicalSpec) {
        nextSettings.swarm.workerModel = canonicalSpec;
        settingsChanged = true;
      }
      const canonicalRow = hit.canonicalRow;
      if (canonicalRow.efforts.length === 0) {
        if (orig.origWire !== null) {
          throw new Error(
            `Cannot migrate swarm coding route "${canonicalSpec}": pre-migration wire effort "${orig.origWire}" is unrepresentable on effort-disabled model "${canonicalRow.id}".`
          );
        }
        if (nextSettings.swarm.workerEffort !== "follow") {
          nextSettings.swarm.workerEffort = "follow";
          settingsChanged = true;
        }
      } else {
        if (orig.origWire === null || !canonicalRow.efforts.includes(orig.origWire)) {
          throw new Error(
            `Cannot migrate swarm coding route "${canonicalSpec}": pre-migration wire effort "${String(orig.origWire)}" is not enabled on canonical model "${canonicalRow.id}" [${canonicalRow.efforts.join(", ")}].`
          );
        }
        const targetEffort =
          origWorkerEffort === "follow"
            ? (orig.origWire === canonicalRow.effort ? "follow" : orig.origWire)
            : orig.origWire;
        if (nextSettings.swarm.workerEffort !== targetEffort) {
          nextSettings.swarm.workerEffort = targetEffort;
          settingsChanged = true;
        }
      }
      preCommitChecks.push({ kind: "coding", expectedWire: orig.origWire });
    }

    // 3. Translate codexOverrides.{plan,code} (BOTH explicit provider AND provider === "follow", BOTH "follow" AND explicit effort)
    for (const mode of ["plan", "code"]) {
      const origOverride = currentWorkflow.codexOverrides[mode];
      const nextOverride = nextSettings.codexOverrides[mode];
      const targetProvName =
        origOverride.provider !== "follow" ? origOverride.provider : currentRegistry.defaultProvider;
      const legacyProv = legacyByName.get(targetProvName);
      const migratedProv = migratedByName.get(targetProvName);
      if (!legacyProv || !migratedProv) {
        throw new Error(
          `Cannot migrate codexOverrides.${mode}: referenced provider "${targetProvName}" does not exist.`
        );
      }

      const legacyProvSettings = currentRuntime.providerModels?.[legacyProv.id] ?? null;
      const preferredModels =
        legacyProv.auth === "chatgpt_oauth"
          ? [currentRuntime.reviewModel, currentRuntime.taskModel]
          : [legacyProvSettings?.reviewModel];
      const orig = resolveLegacyV1Route({
        legacyProvider: legacyProv,
        explicitModel: origOverride.model !== "follow" ? origOverride.model : null,
        preferredModels,
        explicitEffort: origOverride.effort !== "follow" ? origOverride.effort : null,
        providerSettings: legacyProvSettings,
        globalDefaultEffort: currentRuntime.defaultEffort
      });
      if (!orig.ok) {
        throw new Error(
          `Cannot migrate codexOverrides.${mode}: route on provider "${targetProvName}" could not be resolved (${orig.errorCode || "INVALID_ROUTE"}).`
        );
      }

      if (origOverride.model !== "follow") {
        const hit = resolveCanonicalLookup(aliasLookup, legacyProv.id, origOverride.model);
        if (hit && hit.canonicalAlias !== nextOverride.model) {
          nextOverride.model = hit.canonicalAlias;
          settingsChanged = true;
        }
      }

      const hit = resolveCanonicalLookup(aliasLookup, legacyProv.id, orig.matchedModel.alias);
      const canonicalRow = hit ? hit.canonicalRow : migratedProv.models.find((m) => m.id === orig.matchedModel.id);
      if (canonicalRow) {
        if (canonicalRow.efforts.length === 0) {
          if (orig.origWire !== null) {
            throw new Error(
              `Cannot migrate codexOverrides.${mode}: pre-migration wire effort "${orig.origWire}" is unrepresentable on effort-disabled model "${canonicalRow.id}".`
            );
          }
          if (nextOverride.effort !== "follow") {
            nextOverride.effort = "follow";
            settingsChanged = true;
          }
        } else {
          if (orig.origWire === null || !canonicalRow.efforts.includes(orig.origWire)) {
            throw new Error(
              `Cannot migrate codexOverrides.${mode}: pre-migration wire effort "${String(orig.origWire)}" is not enabled on canonical model "${canonicalRow.id}" [${canonicalRow.efforts.join(", ")}].`
            );
          }
          if (origOverride.effort !== "follow") {
            if (nextOverride.effort !== orig.origWire) {
              nextOverride.effort = orig.origWire;
              settingsChanged = true;
            }
          } else {
            const migratedProvSettings = nextRuntime.providerModels?.[migratedProv.id] ?? null;
            const migratedPreferred =
              migratedProv.auth === "chatgpt_oauth"
                ? [nextRuntime.reviewModel, nextRuntime.taskModel]
                : [migratedProvSettings?.reviewModel];
            const probe = resolveProviderRouteSpec({
              provider: migratedProv,
              explicitModel: nextOverride.model !== "follow" ? nextOverride.model : null,
              preferredModels: migratedPreferred,
              explicitEffort: null,
              providerSettings: migratedProvSettings,
              globalDefaultEffort: nextRuntime.defaultEffort,
              role: "review"
            });
            const postWire =
              migratedProv.engine === "native_http_chat"
                ? resolveWireEffortForModel({
                    engine: "native_http_chat",
                    baseUrl: migratedProv.baseUrl,
                    model: probe.matchedModel.id,
                    effort: probe.effort,
                    modelEfforts: probe.matchedModel.efforts
                  })
                : probe.effort;
            if (postWire !== orig.origWire) {
              nextOverride.effort = orig.origWire;
              settingsChanged = true;
            }
          }
        }
        preCommitChecks.push({ kind: mode, expectedModel: orig.matchedModel.id, expectedWire: orig.origWire });
      }
    }

    // 4. Pre-commit validation of full migrated state & wire-effort equivalence
    const validatedProviders = normalizeRegistry(nextProviders);
    const validatedSettings = normalizeWorkflowSettings(nextSettings);
    const validatedRuntime = normalizeRuntimeSettings(nextRuntime);
    const previewCatalog = buildCatalogFromSnapshot(validatedProviders, validatedRuntime);

    for (const check of preCommitChecks) {
      if (check.kind === "coding") {
        const codingRoute = resolveEffectiveCodingRoute({
          workflowSettings: validatedSettings,
          codexCatalog: previewCatalog,
          ctx: resolvedCtx
        });
        if (!codingRoute.ok) {
          throw new Error(`Migration pre-commit check failed for coding route: ${codingRoute.warning || codingRoute.errorCode}`);
        }
        if (codingRoute.wireEffort !== check.expectedWire) {
          throw new Error(
            `Migration pre-commit wire effort mismatch for coding route: expected ${String(check.expectedWire)}, got ${String(codingRoute.wireEffort)}.`
          );
        }
      } else {
        const codexRoute = resolveEffectiveCodexRoute({
          mode: check.kind,
          workflowSettings: validatedSettings,
          codexCatalog: previewCatalog,
          ctx: resolvedCtx
        });
        if (!codexRoute.ok) {
          throw new Error(`Migration pre-commit check failed for codexOverrides.${check.kind}: ${codexRoute.warning || codexRoute.errorCode}`);
        }
        const prov = findProviderByIdOrAlias(validatedProviders.providers, codexRoute.providerId);
        if (check.expectedModel && codexRoute.model !== check.expectedModel) {
          throw new Error(
            `Migration pre-commit model mismatch for codexOverrides.${check.kind}: expected ${String(check.expectedModel)}, got ${String(codexRoute.model)}.`
          );
        }
        const actualWire = wireEffortForResolvedRoute(prov, codexRoute);
        if (actualWire !== check.expectedWire) {
          throw new Error(
            `Migration pre-commit wire effort mismatch for codexOverrides.${check.kind}: expected ${String(check.expectedWire)}, got ${String(actualWire)}.`
          );
        }
      }
    }
  } else {
    const validatedSettings = normalizeWorkflowSettings(nextSettings);
    const previewCatalog = buildCatalogFromSnapshot(nextProviders, nextRuntime);
    const codingCheck = resolveEffectiveCodingRoute({
      workflowSettings: validatedSettings,
      codexCatalog: previewCatalog,
      ctx: resolvedCtx
    });
    if (!codingCheck.ok) {
      throw new Error(`Migration pre-commit check failed for coding route: ${codingCheck.warning || codingCheck.errorCode}`);
    }
    for (const mode of ["plan", "code"]) {
      const codexCheck = resolveEffectiveCodexRoute({
        mode,
        workflowSettings: validatedSettings,
        codexCatalog: previewCatalog,
        ctx: resolvedCtx
      });
      if (!codexCheck.ok) {
        throw new Error(`Migration pre-commit check failed for codexOverrides.${mode}: ${codexCheck.warning || codexCheck.errorCode}`);
      }
    }
  }

  // 5. Atomic commit via provider.tx.json (credentials.json intentionally EXCLUDED!)
  const tx = {
    version: 1,
    phase: "applying",
    targetId: "migration-v2"
  };
  if (typeof opts.ownerTxId === "string" && opts.ownerTxId) {
    tx.ownerTxId = opts.ownerTxId;
  }
  if (legacyProvidersNeeded) {
    tx.nextProviders = nextProviders;
  }
  if (settingsChanged) {
    nextSettings.updatedAt = typeof opts.now === "string" && opts.now ? opts.now : new Date().toISOString();
    tx.nextSettings = nextSettings;
  }
  if (runtimeChanged) {
    tx.nextRuntimeSettings = nextRuntime;
  }

  writeAtomicJson(storeFile(resolvedCtx, "provider.tx.json"), tx, { mode: 0o600 });
  applyProviderTxSteps(resolvedCtx, tx, opts);

  return {
    migrated: true,
    providersMigrated: legacyProvidersNeeded,
    settingsChanged,
    runtimeChanged
  };
}

export async function ensureMigrated(ctx, opts = {}) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  if (hasPendingPluginUpdateTx(resolvedCtx, opts) && opts.allowDuringUpdateTx !== true) {
    throw Object.assign(
      new Error(
        "An interrupted plugin update transaction is pending; run update recovery before migrating provider or workflow settings."
      ),
      { code: "PENDING_UPDATE_TRANSACTION", txPath: resolvePendingPluginUpdateTxPath(resolvedCtx, opts) }
    );
  }
  if (!needsLegacyMigration(resolvedCtx)) {
    return { migrated: false, providersMigrated: false, settingsChanged: false, runtimeChanged: false };
  }
  return withProviderLocks(
    resolvedCtx,
    {
      includeSettingsLock: true,
      configDir: opts.configDir,
      allowDuringUpdateTx: Boolean(opts.allowDuringUpdateTx)
    },
    (lockedCtx) => migrateLegacyProvidersAndSettingsLocked(lockedCtx, opts)
  );
}
