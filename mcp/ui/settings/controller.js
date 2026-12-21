import {
  applyDocumentTheme,
  applyHostStyleVariables
} from "@modelcontextprotocol/ext-apps";
import {
  DEFAULT_PROVIDER_PRESETS,
  DEFAULT_SETTINGS,
  EXTERNAL_PROVIDER_PREFIX,
  USAGE_POLL_ACTIVE_MS,
  USAGE_POLL_IDLE_MS
} from "./constants.js";
import {
  assertSettingsPayload,
  assertUsageSnapshot,
  findProvider,
  isPlainObject,
  isSelectableExternalModel,
  isTerminalJobStatus,
  isValidTab,
  matchProviderModel,
  parseExternalCodingSpec,
  providerSupportsModel
} from "./validation.js";

function settingsEqual(a, b) {
  return (
    a.reviewPolicies.plan === b.reviewPolicies.plan &&
    a.reviewPolicies.code === b.reviewPolicies.code &&
    a.swarm.workerModel === b.swarm.workerModel &&
    (a.swarm.workerEffort ?? "follow") === (b.swarm.workerEffort ?? "follow") &&
    a.codexOverrides.plan.provider === b.codexOverrides.plan.provider &&
    a.codexOverrides.plan.model === b.codexOverrides.plan.model &&
    a.codexOverrides.plan.effort === b.codexOverrides.plan.effort &&
    a.codexOverrides.code.provider === b.codexOverrides.code.provider &&
    a.codexOverrides.code.model === b.codexOverrides.code.model &&
    a.codexOverrides.code.effort === b.codexOverrides.code.effort
  );
}

function mergePatch(base, incoming) {
  if (!base) return incoming ? structuredClone(incoming) : null;
  if (!incoming) return structuredClone(base);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(incoming)) {
    if (k === "swarm" && isPlainObject(v)) {
      out.swarm = isPlainObject(out.swarm)
        ? { ...out.swarm, ...structuredClone(v) }
        : structuredClone(v);
    } else if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = mergePatch(out[k], v);
    } else {
      out[k] = isPlainObject(v) ? structuredClone(v) : v;
    }
  }
  return out;
}

function diffSettings(saved, draft) {
  const patch = {};
  if (draft.reviewPolicies.plan !== saved.reviewPolicies.plan || draft.reviewPolicies.code !== saved.reviewPolicies.code) {
    patch.reviewPolicies = {};
    if (draft.reviewPolicies.plan !== saved.reviewPolicies.plan) patch.reviewPolicies.plan = draft.reviewPolicies.plan;
    if (draft.reviewPolicies.code !== saved.reviewPolicies.code) patch.reviewPolicies.code = draft.reviewPolicies.code;
  }
  const draftWorkerEffort = draft.swarm.workerEffort ?? "follow";
  const savedWorkerEffort = saved.swarm.workerEffort ?? "follow";
  if (draft.swarm.workerModel !== saved.swarm.workerModel || draftWorkerEffort !== savedWorkerEffort) {
    patch.swarm = { workerModel: draft.swarm.workerModel, workerEffort: draftWorkerEffort };
  }
  for (const mode of ["plan", "code"]) {
    const d = draft.codexOverrides[mode];
    const s = saved.codexOverrides[mode];
    const modePatch = {};
    if (d.provider !== s.provider) modePatch.provider = d.provider;
    if (d.model !== s.model) modePatch.model = d.model;
    if (d.effort !== s.effort) modePatch.effort = d.effort;
    if (Object.keys(modePatch).length > 0) {
      if (!patch.codexOverrides) patch.codexOverrides = {};
      patch.codexOverrides[mode] = modePatch;
    }
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

function normalizeSwarmSettings(swarm) {
  return {
    workerModel: swarm.workerModel,
    workerEffort: swarm.workerEffort ?? "follow"
  };
}

/**
 * Rebase a Step 4 coding selection (1-row-per-model) against refreshed catalogs.
 * Resets removed or unsupported efforts to "follow" (and omits effort when efforts is empty).
 */
export function buildRebasedSwarm(swarm, codexCatalog) {
  const { workerModel, workerEffort: rawEffort } = swarm;
  const workerEffort = rawEffort ?? "follow";
  const parsed = parseExternalCodingSpec(workerModel);
  if (!parsed) {
    return { workerModel, workerEffort: "follow" };
  }
  if (!parsed.valid) {
    return { workerModel: "inherit", workerEffort: "follow" };
  }
  const providers = codexCatalog?.providers || [];
  const provider = findProvider(providers, parsed.providerId);
  if (!provider) {
    return { workerModel: "inherit", workerEffort: "follow" };
  }
  const matched = (provider.models || []).find(
    (m) => m.alias === parsed.modelAlias && isSelectableExternalModel(provider, m)
  );
  if (!matched) {
    return { workerModel: "inherit", workerEffort: "follow" };
  }
  const canonicalSpec = `${EXTERNAL_PROVIDER_PREFIX}${provider.id}/${matched.alias}`;
  if (workerEffort === "follow") {
    return { workerModel: canonicalSpec, workerEffort: "follow" };
  }
  const efforts = matched.efforts;
  if (efforts.length === 0 || !efforts.includes(workerEffort)) {
    return { workerModel: canonicalSpec, workerEffort: "follow" };
  }
  return { workerModel: canonicalSpec, workerEffort };
}

/**
 * Rebase draft settings or a queued/failed patch (including effort-only patches)
 * against refreshed codexCatalog and swarmCatalog.
 */
export function rebaseTargetSettings(target, codexCatalog, swarmCatalog, { isPatch = false, baseSettings = null } = {}) {
  if (!target) return target;
  const out = structuredClone(target);
  const providers = codexCatalog?.providers || [];
  if (out.swarm && (out.swarm.workerModel !== undefined || out.swarm.workerEffort !== undefined)) {
    if (out.swarm.workerModel !== undefined) {
      out.swarm = buildRebasedSwarm(out.swarm, codexCatalog, swarmCatalog);
    } else {
      const effectiveModel = baseSettings?.swarm?.workerModel ?? "inherit";
      const rebased = buildRebasedSwarm(
        { workerModel: effectiveModel, workerEffort: out.swarm.workerEffort },
        codexCatalog,
        swarmCatalog
      );
      out.swarm = { workerEffort: rebased.workerEffort };
    }
  }
  if (out.codexOverrides) {
    for (const mode of ["plan", "code"]) {
      const ov = out.codexOverrides[mode];
      if (!ov) continue;
      let providerId = ov.provider;
      let providerWasReset = false;
      let modelWasReset = false;
      if (providerId && providerId !== "follow") {
        const prov = findProvider(providers, providerId);
        if (!prov) {
          ov.provider = "follow";
          if (!isPatch || ov.model !== undefined) ov.model = "follow";
          if (!isPatch || ov.effort !== undefined) ov.effort = "follow";
          providerId = "follow";
          providerWasReset = true;
        } else {
          ov.provider = prov.id;
          providerId = prov.id;
        }
      }
      const hasExplicitProvider = ov.provider !== undefined;
      const inheritedProvider =
        isPatch && !hasExplicitProvider ? baseSettings?.codexOverrides?.[mode]?.provider : undefined;
      const resolvedProviderId =
        providerId && providerId !== "follow"
          ? providerId
          : hasExplicitProvider
            ? codexCatalog?.defaultProvider
            : inheritedProvider && inheritedProvider !== "follow"
              ? inheritedProvider
              : codexCatalog?.defaultProvider;
      const effectiveProv = findProvider(providers, resolvedProviderId);

      if (ov.model && ov.model !== "follow") {
        if (!providerSupportsModel(effectiveProv, ov.model)) {
          ov.model = "follow";
          modelWasReset = true;
        }
      }

      if (ov.effort !== undefined && ov.effort !== "follow") {
        if (providerWasReset || modelWasReset) {
          ov.effort = "follow";
        } else {
          const effectiveModelAlias =
            ov.model !== undefined
              ? ov.model
              : isPatch
                ? baseSettings?.codexOverrides?.[mode]?.model ?? "follow"
                : "follow";
          let matchedModel = null;
          if (effectiveModelAlias && effectiveModelAlias !== "follow") {
            matchedModel = matchProviderModel(
              effectiveProv?.models || [],
              effectiveModelAlias,
              effectiveProv?.auth || "api_key"
            );
          } else if (effectiveProv) {
            const defaultAlias =
              effectiveProv.auth === "chatgpt_oauth"
                ? codexCatalog?.reviewModel
                : codexCatalog?.providerModels?.[effectiveProv.id]?.reviewModel;
            matchedModel =
              (defaultAlias
                ? matchProviderModel(effectiveProv.models || [], defaultAlias, effectiveProv.auth)
                : null) ||
              effectiveProv.models?.[0] ||
              null;
          }
          if (!matchedModel) {
            ov.effort = "follow";
          } else if (matchedModel.efforts.length === 0 || !matchedModel.efforts.includes(ov.effort)) {
            ov.effort = "follow";
          }
        }
      }
    }
  }
  return out;
}

/**
 * Resolve the target reasoning effort when selecting or previewing a native
 * Swarm model family so inline popover previews always match click behavior.
 */
export function resolveTargetNativeFamilyEffort(
  familyEntries,
  currentWorkerModel,
  currentWorkerEffort,
  swarmCatalogModels
) {
  const curEntry = swarmCatalogModels.find((m) => m.id === currentWorkerModel);
  const curEffort =
    curEntry?.kind === "external_provider"
      ? currentWorkerEffort && currentWorkerEffort !== "follow"
        ? currentWorkerEffort
        : curEntry.effort
      : curEntry?.effort;
  const supported = familyEntries.map((m) => m.effort);
  return curEffort && supported.includes(curEffort)
    ? curEffort
    : supported.includes("high")
      ? "high"
      : supported[0];
}

/**
 * Pure controller for My Workflow 3-Tab All-in-One Control Center.
 * Uses one unified FIFO work queue draining exclusive provider mutations and
 * coalesced settings saves with full draft/patch rebasing, plus completion-driven
 * single-flight Tab 3 polling and non-exclusive inline job details.
 */
export function createSettingsController({
  app,
  onRender = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  isHidden = () => Boolean(typeof document !== "undefined" && document.hidden)
}) {
  const state = {
    activeTab: "orchestration",
    loading: true,
    saving: false,
    syncing: false,
    loadError: null,
    saveError: null,
    savedSettings: null,
    draftSettings: null,
    swarmCatalog: null,
    codexCatalog: null,
    resolvedPreview: null,
    providerPresets: DEFAULT_PROVIDER_PRESETS,
    customSwarmMode: false,
    customSwarmInput: "",
    focusedStage: null,
    usageSnapshot: null,
    usageLoading: false,
    usageError: null,
    usageViewedProvider: null,
    usageEtag: null,
    usageRequestSeq: 0,
    usageShowAllRequests: false,
    expandedUsageJobs: {},
    usageJobDetails: {},
    usageNotice: "",
    runtimeSaveSeq: 0,
    runtimeSaving: false,
    runtimeSaveError: null,
    providerBusy: false,
    providerError: null,
    providerNotice: "",
    providerTestResults: {},
    disposed: false
  };

  let failedPatch = null;
  let failedReset = false;
  const workQueue = [];
  let queueDrainPromise = null;
  let loadSeq = 0;
  let catalogFreshnessEpoch = 0;
  let mutationEpoch = 0;
  let usageInFlight = false;
  let usagePollTimer = null;
  let usageNoticeTimer = null;
  let usagePollingSuspended = 0;
  let usageDetailEpoch = 0;
  let usageDetailSeq = 0;
  const usageJobDetailInFlight = new Map();
  const usageJobDetailPendingFinal = new Set();
  const usageJobDetailStatusAtFetch = new Map();
  const usageJobDetailLastFetchedStatus = new Map();
  const usageJobDetailAttemptedActive = new Set();

  function isDirty() {
    if (!state.savedSettings || !state.draftSettings) return false;
    return Boolean(failedPatch || failedReset || !settingsEqual(state.draftSettings, state.savedSettings));
  }

  function getSaveStatus() {
    if (state.saving || state.runtimeSaving) return { key: "saving", label: "保存中…" };
    if (state.saveError || isDirty()) return { key: "unsaved", label: "未落盘" };
    return { key: "saved", label: "已保存" };
  }

  function clearUsagePollTimer() {
    if (usagePollTimer !== null) {
      clearTimer(usagePollTimer);
      usagePollTimer = null;
    }
  }

  function hasActiveUsageJobs() {
    return Boolean(
      state.usageSnapshot?.recentRequests?.some((r) => r.status === "running" || r.status === "starting")
    );
  }

  function isUsagePollingAllowed() {
    return state.activeTab === "usage" && !isHidden() && !state.disposed && usagePollingSuspended === 0;
  }

  function scheduleUsagePoll() {
    clearUsagePollTimer();
    if (!isUsagePollingAllowed()) return;
    const delayMs = hasActiveUsageJobs() ? USAGE_POLL_ACTIVE_MS : USAGE_POLL_IDLE_MS;
    const handle = setTimer(() => {
      usagePollTimer = null;
      if (!isUsagePollingAllowed()) return;
      if (usageInFlight) return;
      void refreshUsage({
        provider: state.usageViewedProvider,
        forceRefresh: false,
        silent: true
      });
    }, delayMs);
    handle?.unref?.();
    usagePollTimer = handle;
  }

  function syncUsagePollingState({ catchUp = false } = {}) {
    if (!isUsagePollingAllowed()) {
      clearUsagePollTimer();
      return;
    }
    if (catchUp && !usageInFlight) {
      clearUsagePollTimer();
      void refreshUsage({
        provider: state.usageViewedProvider,
        forceRefresh: false,
        silent: Boolean(state.usageSnapshot)
      });
      return;
    }
    scheduleUsagePoll();
  }

  function showUsageNotice(msg, durationMs = 4000) {
    if (usageNoticeTimer !== null) {
      clearTimer(usageNoticeTimer);
      usageNoticeTimer = null;
    }
    state.usageNotice = msg;
    onRender(state);
    if (msg && durationMs > 0) {
      const handle = setTimer(() => {
        usageNoticeTimer = null;
        if (state.usageNotice === msg) {
          state.usageNotice = "";
          onRender(state);
        }
      }, durationMs);
      handle?.unref?.();
      usageNoticeTimer = handle;
    }
  }

  function hasQueuedSettings() {
    return workQueue.some((item) => item.kind === "settings");
  }

  function resetUsageJobDetails() {
    usageDetailEpoch++;
    usageJobDetailInFlight.clear();
    usageJobDetailPendingFinal.clear();
    usageJobDetailStatusAtFetch.clear();
    usageJobDetailLastFetchedStatus.clear();
    usageJobDetailAttemptedActive.clear();
    state.usageJobDetails = {};
  }

  function pruneUsageJobDetails(recentRequests) {
    const aliveIds = new Set((recentRequests || []).map((r) => r.id));
    for (const id of new Set([
      ...Object.keys(state.usageJobDetails),
      ...Object.keys(state.expandedUsageJobs)
    ])) {
      if (!aliveIds.has(id)) {
        delete state.usageJobDetails[id];
        delete state.expandedUsageJobs[id];
        usageJobDetailInFlight.delete(id);
        usageJobDetailPendingFinal.delete(id);
        usageJobDetailStatusAtFetch.delete(id);
        usageJobDetailLastFetchedStatus.delete(id);
        usageJobDetailAttemptedActive.delete(id);
      }
    }
  }

  function syncCustomSwarmFromDraft() {
    const model = state.draftSettings.swarm.workerModel;
    if (model === "inherit" || model.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
      state.customSwarmMode = false;
      return;
    }
    const inCatalog = state.swarmCatalog.models.some((m) => m.id === model);
    if (inCatalog) {
      state.customSwarmMode = false;
    } else {
      state.customSwarmMode = true;
      state.customSwarmInput = model;
    }
  }

  function applyPayload(sc, { preserveDraft = false } = {}) {
    catalogFreshnessEpoch++;
    const normalizedSettings = structuredClone(sc.settings);
    normalizedSettings.swarm = normalizeSwarmSettings(normalizedSettings.swarm);
    const prevWorkerModel = state.draftSettings?.swarm.workerModel;
    const keepCustomEditing =
      state.customSwarmMode &&
      Boolean(prevWorkerModel) &&
      normalizedSettings.swarm.workerModel === prevWorkerModel;
    state.swarmCatalog = sc.swarmCatalog;
    state.codexCatalog = sc.codexCatalog;
    state.resolvedPreview = sc.resolvedPreview;
    if (Array.isArray(sc.providerPresets) && sc.providerPresets.length > 0) {
      state.providerPresets = sc.providerPresets;
    }
    state.savedSettings = structuredClone(normalizedSettings);
    if (!preserveDraft) {
      state.draftSettings = structuredClone(normalizedSettings);
      if (!keepCustomEditing) {
        syncCustomSwarmFromDraft();
      }
    }
  }

  function rebasePendingAgainstCatalog(codexCatalog, swarmCatalog, savedBase) {
    let effectiveBase = structuredClone(savedBase);
    if (state.draftSettings) {
      state.draftSettings = rebaseTargetSettings(state.draftSettings, codexCatalog, swarmCatalog, {
        isPatch: false
      });
      syncCustomSwarmFromDraft();
    }
    for (const item of workQueue) {
      if (item.kind !== "settings") continue;
      if (item.isReset) {
        effectiveBase = structuredClone(DEFAULT_SETTINGS);
        continue;
      }
      item.patch = rebaseTargetSettings(item.patch, codexCatalog, swarmCatalog, {
        isPatch: true,
        baseSettings: effectiveBase
      });
      effectiveBase = mergePatch(effectiveBase, item.patch);
    }
    if (failedPatch) {
      failedPatch = rebaseTargetSettings(failedPatch, codexCatalog, swarmCatalog, {
        isPatch: true,
        baseSettings: savedBase
      });
    }
  }

  function applyProviderMutationPayload(settingsPayload) {
    const sc = assertSettingsPayload(settingsPayload);
    const hasPendingEdits = hasQueuedSettings() || Boolean(failedPatch || failedReset);
    applyPayload(sc, { preserveDraft: hasPendingEdits });
    if (hasPendingEdits) {
      rebasePendingAgainstCatalog(sc.codexCatalog, sc.swarmCatalog, sc.settings);
    }
  }

  function handleSaveFailure(item, payload, message) {
    if (item.isReset) {
      failedReset = true;
      failedPatch = null;
    } else {
      failedPatch = mergePatch(failedPatch, payload);
    }
    const foldedWaiters = [];
    while (workQueue.length > 0 && workQueue[0].kind === "settings") {
      const next = workQueue.shift();
      if (next.isReset) {
        failedReset = true;
        failedPatch = null;
      } else if (next.patch) {
        failedPatch = mergePatch(failedPatch, next.patch);
      }
      foldedWaiters.push(...next.waiters);
    }
    state.saving = false;
    state.saveError = message;
    onRender(state);
    for (const resolve of item.waiters) resolve(false);
    for (const resolve of foldedWaiters) resolve(false);
  }

  async function runSettingsBatch(item) {
    state.saving = true;
    state.saveError = null;
    onRender(state);

    const payload = item.isReset ? { resetToDefaults: true } : item.patch;
    let res;
    try {
      res = await app.callServerTool({
        name: "workflow_app_save_settings",
        arguments: payload
      });
    } catch (err) {
      handleSaveFailure(item, payload, err?.message || "保存失败");
      return;
    }

    if (res?.isError) {
      handleSaveFailure(item, payload, res?.content?.[0]?.text || "保存失败");
      return;
    }

    let sc;
    try {
      sc = assertSettingsPayload(res?.structuredContent);
    } catch (err) {
      handleSaveFailure(item, payload, err.message);
      return;
    }

    mutationEpoch++;
    if (item.includesFailed) {
      failedPatch = null;
      failedReset = false;
    }
    const hasUnresolvedFailure = Boolean(failedPatch || failedReset);
    const hasMore = hasQueuedSettings() || hasUnresolvedFailure;
    applyPayload(sc, { preserveDraft: hasMore });
    state.saving = false;
    if (!hasUnresolvedFailure) {
      state.saveError = null;
    }
    onRender(state);
    for (const resolve of item.waiters) resolve(true);
  }

  function startDrainQueue() {
    if (!queueDrainPromise) {
      queueDrainPromise = (async () => {
        while (workQueue.length > 0 && !state.disposed) {
          const item = workQueue.shift();
          if (item.kind === "settings") {
            await runSettingsBatch(item);
            continue;
          }
          try {
            const result = await item.run();
            item.resolve(result);
          } catch (err) {
            item.reject(err);
          }
        }
      })().finally(() => {
        queueDrainPromise = null;
        if (workQueue.length > 0 && !state.disposed) {
          void startDrainQueue();
        }
      });
    }
    return queueDrainPromise;
  }

  function enqueueSettingsBatch({ isReset = false, patch = null, includesFailed = false }) {
    return new Promise((resolve) => {
      const tail = workQueue[workQueue.length - 1];
      if (!isReset && tail && tail.kind === "settings" && !tail.isReset) {
        tail.patch = mergePatch(tail.patch, patch);
        tail.includesFailed = tail.includesFailed || includesFailed;
        tail.waiters.push(resolve);
      } else {
        workQueue.push({
          kind: "settings",
          isReset,
          includesFailed,
          patch: isReset ? null : structuredClone(patch),
          waiters: [resolve]
        });
      }
      void startDrainQueue();
    });
  }

  function enqueueExclusiveTask(run) {
    return new Promise((resolve, reject) => {
      workQueue.push({ kind: "exclusive", run, resolve, reject });
      void startDrainQueue();
    });
  }

  function enqueuePatch(patch) {
    mutationEpoch++;
    if (failedReset) {
      failedReset = false;
      const prevFailedPatch = failedPatch;
      failedPatch = null;
      onRender(state);
      void enqueueSettingsBatch({ isReset: true, patch: null, includesFailed: true });
      return enqueueSettingsBatch({
        isReset: false,
        includesFailed: true,
        patch: prevFailedPatch ? mergePatch(prevFailedPatch, patch) : patch
      });
    }
    let combined = patch;
    let includesFailed = false;
    if (failedPatch) {
      combined = mergePatch(failedPatch, patch);
      failedPatch = null;
      includesFailed = true;
    }
    onRender(state);
    return enqueueSettingsBatch({ isReset: false, patch: combined, includesFailed });
  }

  async function loadSettings({ silent = false } = {}) {
    if (state.disposed) return false;
    const seq = ++loadSeq;
    const epochAtStart = mutationEpoch;
    if (!state.savedSettings && !silent) {
      state.loading = true;
    } else if (!silent) {
      state.syncing = true;
    }
    state.loadError = null;
    if (!silent) onRender(state);

    let res;
    try {
      res = await app.callServerTool({
        name: "workflow_app_get_settings",
        arguments: {}
      });
    } catch (err) {
      if (seq === loadSeq) {
        state.loading = false;
        state.syncing = false;
      }
      if (state.disposed || seq !== loadSeq || mutationEpoch !== epochAtStart) {
        if (seq === loadSeq) onRender(state);
        return false;
      }
      state.loadError = err?.message || "加载设置失败";
      onRender(state);
      return false;
    }

    if (seq === loadSeq) {
      state.loading = false;
      state.syncing = false;
    }
    if (state.disposed || seq !== loadSeq || mutationEpoch !== epochAtStart) {
      if (seq === loadSeq) onRender(state);
      return false;
    }

    if (res?.isError) {
      state.loadError = res?.content?.[0]?.text || "加载设置失败";
      onRender(state);
      return false;
    }

    let sc;
    try {
      sc = assertSettingsPayload(res?.structuredContent);
    } catch (err) {
      state.loadError = err.message;
      onRender(state);
      return false;
    }

    const preserveDraft = isDirty() || state.saving || hasQueuedSettings();
    applyPayload(sc, { preserveDraft });
    state.loadError = null;
    onRender(state);
    return true;
  }

  async function fetchJobDetail(jobId) {
    const res = await app.callServerTool({
      name: "workflow_app_job_detail",
      arguments: { jobId }
    });
    if (res?.isError) {
      throw new Error(res?.content?.[0]?.text || "读取任务详情失败");
    }
    return res?.structuredContent;
  }

  async function refreshExpandedJobDetail(jobId, reqStatus) {
    if (state.disposed || !state.expandedUsageJobs[jobId]) return;
    if (usageJobDetailInFlight.has(jobId)) {
      const startedStatus = usageJobDetailStatusAtFetch.get(jobId);
      if (!isTerminalJobStatus(startedStatus) && isTerminalJobStatus(reqStatus)) {
        usageJobDetailPendingFinal.add(jobId);
      }
      return;
    }

    const epoch = usageDetailEpoch;
    const seq = ++usageDetailSeq;
    usageJobDetailInFlight.set(jobId, seq);
    usageJobDetailStatusAtFetch.set(jobId, reqStatus);
    if (!isTerminalJobStatus(reqStatus)) {
      usageJobDetailAttemptedActive.add(jobId);
    }

    const existing = state.usageJobDetails[jobId];
    if (!existing) {
      state.usageJobDetails[jobId] = { loading: true, error: null, data: null };
      onRender(state);
    }

    let data = null;
    let error = null;
    try {
      data = await fetchJobDetail(jobId);
    } catch (err) {
      error = err?.message || "读取任务详情失败";
    }

    const isStale = epoch !== usageDetailEpoch || usageJobDetailInFlight.get(jobId) !== seq;
    if (isStale) return;

    usageJobDetailInFlight.delete(jobId);
    usageJobDetailStatusAtFetch.delete(jobId);

    const shouldFetchFinal = usageJobDetailPendingFinal.delete(jobId);
    if (!state.disposed && state.expandedUsageJobs[jobId]) {
      if (error) {
        state.usageJobDetails[jobId] = {
          loading: false,
          error,
          data: existing?.data ?? null
        };
      } else {
        state.usageJobDetails[jobId] = {
          loading: false,
          error: null,
          data
        };
        usageJobDetailLastFetchedStatus.set(jobId, reqStatus);
        if (isTerminalJobStatus(reqStatus) && data?.isRunning !== true) {
          usageJobDetailAttemptedActive.delete(jobId);
        }
      }
      onRender(state);
      if (shouldFetchFinal) {
        const latestReq = state.usageSnapshot?.recentRequests?.find((r) => r.id === jobId);
        void refreshExpandedJobDetail(jobId, latestReq?.status || "completed");
      }
    }
  }

  function refreshExpandedLocalDetails() {
    const reqs = state.usageSnapshot?.recentRequests || [];
    for (const r of reqs) {
      if (r.source !== "plugin" || !state.expandedUsageJobs[r.id]) continue;
      const entry = state.usageJobDetails[r.id];
      const active = r.status === "running" || r.status === "starting";
      const missing = !entry || (!entry.data && !entry.error && !entry.loading);
      const lastFetchedStatus = usageJobDetailLastFetchedStatus.get(r.id);
      const needsFinal =
        !active &&
        isTerminalJobStatus(r.status) &&
        (entry?.data?.isRunning === true ||
          usageJobDetailAttemptedActive.has(r.id) ||
          (lastFetchedStatus !== undefined && !isTerminalJobStatus(lastFetchedStatus)) ||
          (usageJobDetailInFlight.has(r.id) && !isTerminalJobStatus(usageJobDetailStatusAtFetch.get(r.id))));
      if (active || missing || needsFinal) {
        void refreshExpandedJobDetail(r.id, r.status);
      }
    }
  }

  function setUsageShowAllRequests(showAll) {
    state.usageShowAllRequests = Boolean(showAll);
    onRender(state);
  }

  function toggleUsageJobExpanded(req, isOpen) {
    const id = req?.id;
    if (!id) return;
    if (isOpen) {
      state.expandedUsageJobs[id] = true;
      if (req.source === "plugin") {
        void refreshExpandedJobDetail(id, req.status);
      }
    } else {
      delete state.expandedUsageJobs[id];
      usageJobDetailPendingFinal.delete(id);
    }
  }

  async function openAuxFileUri(uri) {
    if (typeof uri !== "string" || !uri.startsWith("file://")) {
      showUsageNotice("无效的文件链接");
      return false;
    }
    try {
      const result = await app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri }
        },
        {
          "~standard": {
            version: 1,
            vendor: "my-workflow",
            validate(value) {
              return { value: value && typeof value === "object" ? value : {} };
            }
          }
        }
      );
      if (result?.isError) {
        showUsageNotice(`侧边栏暂不支持打开: ${uri}`);
        return false;
      }
      return true;
    } catch {
      showUsageNotice(`侧边栏暂不支持打开: ${uri}`);
      return false;
    }
  }

  async function refreshUsage({
    provider = state.usageViewedProvider,
    forceRefresh = true,
    silent = false
  } = {}) {
    if (state.disposed) return false;
    const prevViewed = state.usageSnapshot?.viewedProvider;
    const seq = ++state.usageRequestSeq;
    const startedCatalogEpoch = catalogFreshnessEpoch;
    usageInFlight = true;
    const targetProvider = provider ?? prevViewed ?? state.codexCatalog?.defaultProvider;
    const sameProvider = !targetProvider || targetProvider === prevViewed;
    const etag = !forceRefresh && sameProvider && state.usageEtag ? state.usageEtag : undefined;
    if (provider !== undefined && provider !== null) {
      if (prevViewed && provider !== prevViewed) {
        resetUsageJobDetails();
        state.expandedUsageJobs = {};
      }
      state.usageViewedProvider = provider;
    }

    if (!silent) {
      state.usageLoading = true;
      state.usageError = null;
      onRender(state);
    }

    const args = { forceRefresh: Boolean(forceRefresh) };
    if (targetProvider) args.provider = targetProvider;
    if (etag) args.etag = etag;

    let res;
    try {
      res = await app.callServerTool({
        name: "workflow_app_usage_refresh",
        arguments: args
      });
    } catch (err) {
      if (state.disposed || seq !== state.usageRequestSeq) return false;
      usageInFlight = false;
      state.usageLoading = false;
      state.usageError = err?.message || "刷新额度失败";
      onRender(state);
      scheduleUsagePoll();
      return false;
    }

    if (state.disposed || seq !== state.usageRequestSeq) return false;

    usageInFlight = false;
    state.usageLoading = false;
    if (res?.isError) {
      state.usageError = res?.content?.[0]?.text || "刷新额度失败";
      onRender(state);
      scheduleUsagePoll();
      return false;
    }

    const sc = res?.structuredContent;
    if (sc?.unchanged) {
      if (!state.usageSnapshot) {
        state.usageError = "未获取到有效额度快照";
        onRender(state);
        scheduleUsagePoll();
        return false;
      }
      if (typeof sc.etag === "string") state.usageEtag = sc.etag;
      const hadError = Boolean(state.usageError);
      state.usageError = null;
      if (!silent || hadError) onRender(state);
      refreshExpandedLocalDetails();
      scheduleUsagePoll();
      return true;
    }

    let validated;
    try {
      validated = assertUsageSnapshot(sc);
    } catch (err) {
      state.usageError = err.message;
      onRender(state);
      scheduleUsagePoll();
      return false;
    }

    if (prevViewed && validated.viewedProvider && validated.viewedProvider !== prevViewed) {
      resetUsageJobDetails();
      state.expandedUsageJobs = {};
    }
    state.usageSnapshot = validated;
    state.usageEtag = typeof validated.etag === "string" ? validated.etag : null;
    state.usageViewedProvider = validated.viewedProvider || state.usageViewedProvider;
    state.usageError = null;
    let shouldSyncPreview = false;
    if (
      startedCatalogEpoch === catalogFreshnessEpoch &&
      state.codexCatalog &&
      validated.defaultProvider === "chatgpt" &&
      typeof validated.settings?.defaultEffort === "string" &&
      validated.settings.defaultEffort &&
      validated.settings.defaultEffort !== "follow"
    ) {
      const prevEffort = state.codexCatalog.configuredDefaultEffort ?? state.codexCatalog.defaultEffort;
      if (prevEffort !== validated.settings.defaultEffort) {
        catalogFreshnessEpoch++;
        state.codexCatalog = {
          ...state.codexCatalog,
          defaultEffort: validated.settings.defaultEffort,
          configuredDefaultEffort: validated.settings.defaultEffort
        };
        shouldSyncPreview = true;
      }
    }
    pruneUsageJobDetails(validated.recentRequests);
    onRender(state);
    if (shouldSyncPreview) {
      void loadSettings({ silent: true });
    }
    refreshExpandedLocalDetails();
    scheduleUsagePoll();
    return true;
  }

  function ensureUsageLoaded({ silent = false } = {}) {
    if (state.disposed || state.usageSnapshot || usageInFlight) {
      return Promise.resolve(false);
    }
    return refreshUsage({ forceRefresh: false, silent });
  }

  async function saveRuntimeSettings(patch) {
    if (state.disposed) return false;
    usagePollingSuspended += 1;
    clearUsagePollTimer();
    const seq = ++state.runtimeSaveSeq;
    state.runtimeSaving = true;
    state.runtimeSaveError = null;
    onRender(state);

    const provider = patch.provider ?? state.usageSnapshot?.defaultProvider ?? state.codexCatalog?.defaultProvider;
    try {
      let res;
      try {
        res = await app.callServerTool({
          name: "workflow_app_save_runtime_settings",
          arguments: { ...patch, ...(provider ? { provider } : {}) }
        });
      } catch (err) {
        if (state.disposed || seq !== state.runtimeSaveSeq) return false;
        state.runtimeSaving = false;
        state.runtimeSaveError = err?.message || "保存运行时默认设置失败";
        onRender(state);
        return false;
      }

      if (state.disposed || seq !== state.runtimeSaveSeq) return false;

      state.runtimeSaving = false;
      if (res?.isError) {
        state.runtimeSaveError = res?.content?.[0]?.text || "保存运行时默认设置失败";
        onRender(state);
        return false;
      }

      const sc = res?.structuredContent;
      if (!sc || typeof sc !== "object" || sc.unchanged) {
        state.runtimeSaveError = "未获取到有效的运行时设置响应";
        onRender(state);
        return false;
      }

      let validated;
      try {
        validated = assertUsageSnapshot(sc);
      } catch (err) {
        state.runtimeSaveError = err.message;
        onRender(state);
        return false;
      }

      state.usageRequestSeq++;
      usageInFlight = false;
      state.usageLoading = false;
      state.usageSnapshot = validated;
      state.usageEtag = typeof validated.etag === "string" ? validated.etag : null;
      state.usageViewedProvider = validated.viewedProvider || state.usageViewedProvider;
      state.runtimeSaveError = null;
      if (state.codexCatalog) {
        const syncedEffort =
          provider === "chatgpt" && typeof patch.defaultEffort === "string" && patch.defaultEffort !== "follow"
            ? patch.defaultEffort
            : validated.defaultProvider === "chatgpt" &&
                typeof validated.settings?.defaultEffort === "string" &&
                validated.settings.defaultEffort &&
                validated.settings.defaultEffort !== "follow"
              ? validated.settings.defaultEffort
              : null;
        if (syncedEffort) {
          catalogFreshnessEpoch++;
          state.codexCatalog = {
            ...state.codexCatalog,
            defaultEffort: syncedEffort,
            configuredDefaultEffort: syncedEffort
          };
        }
      }
      onRender(state);
      await loadSettings({ silent: true });
      return true;
    } finally {
      usagePollingSuspended = Math.max(0, usagePollingSuspended - 1);
      syncUsagePollingState();
    }
  }

  function saveProvider(data) {
    return enqueueExclusiveTask(async () => {
      usagePollingSuspended += 1;
      clearUsagePollTimer();
      mutationEpoch++;
      state.providerBusy = true;
      state.providerError = null;
      state.providerNotice = "";
      onRender(state);
      try {
        const res = await app.callServerTool({
          name: "workflow_app_save_provider",
          arguments: data
        });
        if (res?.isError) {
          throw new Error(res?.content?.[0]?.text || "保存线路失败");
        }
        const sc = res?.structuredContent;
        mutationEpoch++;
        applyProviderMutationPayload(sc?.settingsPayload);
        state.usageEtag = null;
        state.providerNotice = `已保存线路 ${sc?.id || data.id}`;
        onRender(state);
        if (state.usageSnapshot) {
          void refreshUsage({ provider: sc?.id || data.id, forceRefresh: false, silent: true });
        }
        return sc;
      } finally {
        state.providerBusy = false;
        usagePollingSuspended = Math.max(0, usagePollingSuspended - 1);
        onRender(state);
        syncUsagePollingState();
      }
    });
  }

  function deleteProvider(id) {
    return enqueueExclusiveTask(async () => {
      usagePollingSuspended += 1;
      clearUsagePollTimer();
      mutationEpoch++;
      state.providerBusy = true;
      state.providerError = null;
      state.providerNotice = "";
      onRender(state);
      try {
        const res = await app.callServerTool({
          name: "workflow_app_delete_provider",
          arguments: { id }
        });
        if (res?.isError) {
          throw new Error(res?.content?.[0]?.text || "删除线路失败");
        }
        const sc = res?.structuredContent;
        mutationEpoch++;
        applyProviderMutationPayload(sc?.settingsPayload);
        delete state.providerTestResults[id];
        state.usageEtag = null;
        if (state.usageViewedProvider === id) {
          resetUsageJobDetails();
          state.expandedUsageJobs = {};
          state.usageViewedProvider = sc?.defaultProvider || "chatgpt";
        }
        state.providerNotice = `已删除线路 ${id}`;
        onRender(state);
        if (state.usageSnapshot) {
          void refreshUsage({ provider: state.usageViewedProvider, forceRefresh: false, silent: true });
        }
        return sc;
      } finally {
        state.providerBusy = false;
        usagePollingSuspended = Math.max(0, usagePollingSuspended - 1);
        onRender(state);
        syncUsagePollingState();
      }
    });
  }

  function setDefaultProvider(id) {
    return enqueueExclusiveTask(async () => {
      usagePollingSuspended += 1;
      clearUsagePollTimer();
      mutationEpoch++;
      state.providerBusy = true;
      state.providerError = null;
      state.providerNotice = "";
      onRender(state);
      try {
        const res = await app.callServerTool({
          name: "workflow_app_set_default_provider",
          arguments: { id }
        });
        if (res?.isError) {
          throw new Error(res?.content?.[0]?.text || "设置默认线路失败");
        }
        const sc = res?.structuredContent;
        if (!isPlainObject(sc)) {
          throw new Error("Invalid response from set_default_provider.");
        }
        mutationEpoch++;
        applyProviderMutationPayload(sc.settingsPayload);
        const nextDefault = sc.defaultProvider || state.codexCatalog?.defaultProvider || id;
        state.usageRequestSeq++;
        usageInFlight = false;
        state.usageLoading = false;
        state.usageSnapshot = null;
        state.usageEtag = null;
        state.usageError = null;
        resetUsageJobDetails();
        state.expandedUsageJobs = {};
        state.usageViewedProvider = nextDefault;
        state.providerError = null;
        state.providerNotice = `默认线路已切换为 ${nextDefault}`;
        onRender(state);
        if (state.activeTab === "providers" || state.activeTab === "usage") {
          void ensureUsageLoaded({ silent: true });
        }
        return sc;
      } catch (err) {
        state.providerError = err?.message || "设置默认线路失败";
        onRender(state);
        return null;
      } finally {
        state.providerBusy = false;
        usagePollingSuspended = Math.max(0, usagePollingSuspended - 1);
        onRender(state);
        syncUsagePollingState();
      }
    });
  }

  async function fetchProviderModels(id, draft) {
    const res = await app.callServerTool({
      name: "workflow_app_fetch_models",
      arguments: draft ? { id, draft } : { id }
    });
    if (res?.isError) {
      throw new Error(res?.content?.[0]?.text || "获取模型列表失败");
    }
    return res?.structuredContent?.models || [];
  }

  async function testProviderConnection(id, draft) {
    const res = await app.callServerTool({
      name: "workflow_app_test_provider",
      arguments: draft ? { id, draft } : { id }
    });
    if (res?.isError) {
      throw new Error(res?.content?.[0]?.text || "测试连通性失败");
    }
    const result = res?.structuredContent;
    if (result && !draft) {
      state.providerTestResults[id] = result;
      onRender(state);
    }
    return result;
  }

  function setActiveTab(tab, { skipAutoUsage = false } = {}) {
    if (!isValidTab(tab)) return;
    if (state.activeTab === tab) return;
    state.activeTab = tab;
    onRender(state);
    if ((state.activeTab === "usage" || state.activeTab === "providers") && !skipAutoUsage) {
      void ensureUsageLoaded();
    }
    syncUsagePollingState({ catchUp: state.activeTab === "usage" && !skipAutoUsage && Boolean(state.usageSnapshot) });
  }

  function handleVisibilityChange() {
    syncUsagePollingState({ catchUp: state.activeTab === "usage" && !isHidden() });
  }

  function updateReviewPolicy(mode, policy) {
    if (!state.draftSettings) return Promise.resolve(false);
    state.draftSettings.reviewPolicies[mode] = policy;
    return enqueuePatch({ reviewPolicies: { [mode]: policy } });
  }

  function updateSwarmCodingSelection(workerModel, workerEffort = "follow") {
    if (!state.draftSettings) return Promise.resolve(false);
    const normalizedEffort = workerEffort || "follow";
    state.draftSettings.swarm = { workerModel, workerEffort: normalizedEffort };
    syncCustomSwarmFromDraft();
    return enqueuePatch({ swarm: { workerModel, workerEffort: normalizedEffort } });
  }

  function updateSwarmWorkerModel(workerModel) {
    return updateSwarmCodingSelection(workerModel, "follow");
  }

  function selectSwarmPreset(value) {
    if (!state.draftSettings) return Promise.resolve(false);
    if (value === "__custom__") {
      state.customSwarmMode = true;
      const cur = state.draftSettings.swarm.workerModel;
      const inCatalog = state.swarmCatalog.models.some((m) => m.id === cur);
      state.customSwarmInput = inCatalog ? "" : cur;
      onRender(state);
      return Promise.resolve(true);
    }
    state.customSwarmMode = false;
    if (value.startsWith("ext:")) {
      const rest = value.slice("ext:".length);
      const slash = rest.indexOf("/");
      const providerId = rest.slice(0, slash);
      const modelId = rest.slice(slash + 1);
      const providers = state.codexCatalog?.providers || [];
      const provider = findProvider(providers, providerId);
      const matched = (provider?.models || []).find(
        (m) => m.id === modelId && isSelectableExternalModel(provider, m)
      );
      if (matched) {
        const curEffort = state.draftSettings.swarm.workerEffort ?? "follow";
        const nextEffort =
          curEffort !== "follow" && Array.isArray(matched.efforts) && matched.efforts.includes(curEffort)
            ? curEffort
            : "follow";
        return updateSwarmCodingSelection(`${EXTERNAL_PROVIDER_PREFIX}${provider.id}/${matched.alias}`, nextEffort);
      }
      return Promise.resolve(false);
    }
    if (value.startsWith("family:")) {
      const familyId = value.slice("family:".length);
      const familyEntries = (state.swarmCatalog?.models || []).filter(
        (m) => m.kind === "native_swarm" && m.familyId === familyId && m.effort
      );
      if (familyEntries.length > 0) {
        const nextEffort = resolveTargetNativeFamilyEffort(
          familyEntries,
          state.draftSettings.swarm.workerModel,
          state.draftSettings.swarm.workerEffort,
          state.swarmCatalog?.models
        );
        return updateSwarmCodingSelection(`${familyId}-${nextEffort}`, "follow");
      }
    }
    return updateSwarmCodingSelection(value, "follow");
  }

  function selectSwarmEffort(value) {
    if (!state.draftSettings) return Promise.resolve(false);
    const curModel = state.draftSettings.swarm.workerModel;
    if (value === "follow") {
      return updateSwarmCodingSelection(curModel, "follow");
    }
    if (value.startsWith("effort:")) {
      const eff = value.slice("effort:".length);
      return updateSwarmCodingSelection(curModel, eff);
    }
    const curEntry = (state.swarmCatalog?.models || []).find((m) => m.id === curModel);
    if (curEntry?.kind === "native_swarm" && curEntry.familyId) {
      return updateSwarmCodingSelection(`${curEntry.familyId}-${value}`, "follow");
    }
    return updateSwarmCodingSelection(curModel, value);
  }

  function setCustomSwarmInput(value) {
    state.customSwarmInput = value;
  }

  function applyCustomSwarmModel(rawValue = state.customSwarmInput) {
    const trimmed = String(rawValue ?? "").trim();
    if (!trimmed) {
      state.saveError = "请输入自定义模型 ID";
      onRender(state);
      return Promise.resolve(false);
    }
    state.customSwarmMode = true;
    state.customSwarmInput = trimmed;
    return updateSwarmCodingSelection(trimmed, "follow");
  }

  function updateCodexOverride(mode, field, value) {
    if (!state.draftSettings) return Promise.resolve(false);
    const current = state.draftSettings.codexOverrides[mode];
    const providers = state.codexCatalog?.providers || [];
    if (field === "provider") {
      const targetId = value === "follow" ? state.codexCatalog?.defaultProvider : value;
      const targetProvider = findProvider(providers, targetId);
      const patch = { provider: value };
      current.provider = value;
      if (current.model !== "follow" && !providerSupportsModel(targetProvider, current.model)) {
        current.model = "follow";
        patch.model = "follow";
      }
      if (current.effort !== "follow" && targetProvider) {
        const effAlias =
          current.model !== "follow"
            ? current.model
            : targetProvider.auth === "chatgpt_oauth"
              ? state.codexCatalog?.reviewModel
              : state.codexCatalog?.providerModels?.[targetProvider.id]?.reviewModel;
        const effModel =
          (effAlias ? matchProviderModel(targetProvider.models, effAlias, targetProvider.auth) : null) ||
          targetProvider.models[0] ||
          null;
        if (!effModel || effModel.efforts.length === 0 || !effModel.efforts.includes(current.effort)) {
          current.effort = "follow";
          patch.effort = "follow";
        }
      }
      return enqueuePatch({ codexOverrides: { [mode]: patch } });
    }
    if (field === "model") {
      const patch = { model: value };
      current.model = value;
      if (current.effort !== "follow") {
        const provId = current.provider === "follow" ? state.codexCatalog?.defaultProvider : current.provider;
        const prov = findProvider(providers, provId);
        if (prov) {
          const effAlias =
            value !== "follow"
              ? value
              : prov.auth === "chatgpt_oauth"
                ? state.codexCatalog?.reviewModel
                : state.codexCatalog?.providerModels?.[prov.id]?.reviewModel;
          const matched =
            (effAlias ? matchProviderModel(prov.models, effAlias, prov.auth) : null) ||
            prov.models[0] ||
            null;
          if (!matched || matched.efforts.length === 0 || !matched.efforts.includes(current.effort)) {
            current.effort = "follow";
            patch.effort = "follow";
          }
        }
      }
      return enqueuePatch({ codexOverrides: { [mode]: patch } });
    }
    current[field] = value;
    return enqueuePatch({ codexOverrides: { [mode]: { [field]: value } } });
  }

  function updateCodexStageSelection(mode, { provider, model, effort } = {}) {
    if (mode !== "plan" && mode !== "code") {
      throw new Error(`Invalid stage mode "${mode}".`);
    }
    if (!state.draftSettings) return Promise.resolve(false);
    if (provider === "follow" && model === "follow" && effort === "follow") {
      const follow = { provider: "follow", model: "follow", effort: "follow" };
      state.draftSettings.codexOverrides[mode] = { ...follow };
      return enqueuePatch({ codexOverrides: { [mode]: follow } });
    }
    const current = state.draftSettings.codexOverrides[mode];
    const providers = state.codexCatalog?.providers || [];
    const nextProvider = provider !== undefined ? provider : current.provider;
    let nextModel = model !== undefined ? model : current.model;
    const targetId = nextProvider === "follow" ? state.codexCatalog?.defaultProvider : nextProvider;
    const targetProvider = findProvider(providers, targetId);
    if (nextModel !== "follow" && !providerSupportsModel(targetProvider, nextModel)) {
      nextModel = "follow";
    }
    let nextEffort = effort !== undefined ? effort : current.effort;
    if (nextEffort !== "follow" && targetProvider) {
      const effAlias =
        nextModel !== "follow"
          ? nextModel
          : targetProvider.auth === "chatgpt_oauth"
            ? state.codexCatalog?.reviewModel
            : state.codexCatalog?.providerModels?.[targetProvider.id]?.reviewModel;
      const effModel =
        (effAlias ? matchProviderModel(targetProvider.models, effAlias, targetProvider.auth) : null) ||
        targetProvider.models[0] ||
        null;
      if (!effModel || effModel.efforts.length === 0 || !effModel.efforts.includes(nextEffort)) {
        nextEffort = "follow";
      }
    }
    const nextOverride = { provider: nextProvider, model: nextModel, effort: nextEffort };
    state.draftSettings.codexOverrides[mode] = nextOverride;
    return enqueuePatch({ codexOverrides: { [mode]: nextOverride } });
  }

  function setProviderModelDefaultEffort(providerId, modelAlias, nextEffort) {
    state.providerError = null;
    if (providerId === "chatgpt") {
      return saveRuntimeSettings({ provider: "chatgpt", defaultEffort: nextEffort });
    }
    return enqueueExclusiveTask(async () => {
      usagePollingSuspended += 1;
      clearUsagePollTimer();
      mutationEpoch++;
      state.providerBusy = true;
      state.providerError = null;
      state.providerNotice = "";
      onRender(state);
      try {
        const res = await app.callServerTool({
          name: "workflow_app_save_provider",
          arguments: {
            id: providerId,
            setModelEffort: { alias: modelAlias, effort: nextEffort }
          }
        });
        if (res?.isError) {
          throw new Error(res?.content?.[0]?.text || "设置默认思考强度失败");
        }
        const sc = res?.structuredContent;
        mutationEpoch++;
        applyProviderMutationPayload(sc?.settingsPayload);
        state.usageEtag = null;
        state.providerNotice = `已将 ${modelAlias} 默认强度设为 ${nextEffort}`;
        onRender(state);
        if (state.usageSnapshot) {
          void refreshUsage({
            provider: state.usageViewedProvider || providerId,
            forceRefresh: false,
            silent: true
          });
        }
        return sc;
      } catch (err) {
        state.providerError = err?.message || "设置默认思考强度失败";
        onRender(state);
        return null;
      } finally {
        state.providerBusy = false;
        usagePollingSuspended = Math.max(0, usagePollingSuspended - 1);
        onRender(state);
        syncUsagePollingState();
      }
    });
  }

  function setFocusedStage(stage) {
    if (stage !== null && stage !== "plan" && stage !== "coding" && stage !== "code") {
      throw new Error(`Invalid focused stage "${stage}".`);
    }
    state.focusedStage = stage;
    onRender(state);
  }

  function resetCodexStageOverride(mode) {
    if (mode !== "plan" && mode !== "code") {
      throw new Error(`Invalid stage mode "${mode}".`);
    }
    if (!state.draftSettings) {
      throw new Error("Settings must be loaded before resetting overrides.");
    }
    const follow = { provider: "follow", model: "follow", effort: "follow" };
    state.draftSettings.codexOverrides[mode] = { ...follow };
    return enqueuePatch({ codexOverrides: { [mode]: follow } });
  }

  function resetToDefaults() {
    mutationEpoch++;
    failedPatch = null;
    failedReset = false;
    state.saveError = null;
    if (state.swarmCatalog && state.codexCatalog) {
      state.draftSettings = structuredClone(DEFAULT_SETTINGS);
      state.customSwarmMode = false;
      state.customSwarmInput = "";
    }
    const lastExclIdx = workQueue.reduce((idx, item, i) => (item.kind === "exclusive" ? i : idx), -1);
    const preservedWaiters = [];
    for (let i = workQueue.length - 1; i > lastExclIdx; i--) {
      if (workQueue[i].kind === "settings") {
        preservedWaiters.push(...workQueue[i].waiters);
        workQueue.splice(i, 1);
      }
    }
    onRender(state);
    const p = enqueueSettingsBatch({ isReset: true, patch: null });
    const tail = workQueue[workQueue.length - 1];
    if (tail?.kind === "settings" && preservedWaiters.length > 0) {
      tail.waiters.push(...preservedWaiters);
    }
    return p;
  }

  function retrySave() {
    if (failedReset) {
      mutationEpoch++;
      failedReset = false;
      const prevFailedPatch = failedPatch;
      failedPatch = null;
      const pReset = enqueueSettingsBatch({ isReset: true, patch: null, includesFailed: true });
      if (prevFailedPatch) {
        return enqueueSettingsBatch({ isReset: false, patch: prevFailedPatch, includesFailed: true });
      }
      return pReset;
    }
    if (failedPatch) {
      mutationEpoch++;
      const patch = failedPatch;
      failedPatch = null;
      return enqueueSettingsBatch({ isReset: false, patch, includesFailed: true });
    }
    if (isDirty()) {
      const patch = diffSettings(state.savedSettings, state.draftSettings);
      if (!patch) return Promise.resolve(true);
      mutationEpoch++;
      return enqueueSettingsBatch({ isReset: false, patch });
    }
    return Promise.resolve(true);
  }

  function discardUnsaved() {
    if (!state.savedSettings) return;
    mutationEpoch++;
    for (let i = workQueue.length - 1; i >= 0; i--) {
      if (workQueue[i].kind === "settings") {
        const [removed] = workQueue.splice(i, 1);
        for (const resolve of removed.waiters) resolve(false);
      }
    }
    failedPatch = null;
    failedReset = false;
    state.saveError = null;
    state.draftSettings = structuredClone(state.savedSettings);
    syncCustomSwarmFromDraft();
    onRender(state);
  }

  function handleToolInput(input) {
    const requestedTab = input?.arguments?.tab ?? input?.tab;
    if (isValidTab(requestedTab)) {
      state.activeTab = requestedTab;
    }
    if (!state.savedSettings) {
      state.loading = true;
      onRender(state);
    } else if (isValidTab(requestedTab)) {
      onRender(state);
    }
    syncUsagePollingState();
  }

  async function handleToolResult(result) {
    const initialTab = result?.structuredContent?.initialTab;
    if (isValidTab(initialTab)) {
      state.activeTab = initialTab;
      onRender(state);
    }
    if (!isDirty() && !state.saving) {
      await loadSettings({ silent: Boolean(state.savedSettings) });
    }
    if (state.activeTab === "usage" || state.activeTab === "providers") {
      await ensureUsageLoaded();
    }
    syncUsagePollingState({ catchUp: state.activeTab === "usage" && Boolean(state.usageSnapshot) });
  }

  function dispose() {
    state.disposed = true;
    clearUsagePollTimer();
    if (usageNoticeTimer !== null) {
      clearTimer(usageNoticeTimer);
      usageNoticeTimer = null;
    }
    usageDetailEpoch++;
    usageJobDetailInFlight.clear();
    usageJobDetailPendingFinal.clear();
    usageJobDetailStatusAtFetch.clear();
  }

  return {
    state,
    isDirty,
    getSaveStatus,
    loadSettings,
    refreshUsage,
    ensureUsageLoaded,
    saveRuntimeSettings,
    saveProvider,
    deleteProvider,
    setDefaultProvider,
    setProviderModelDefaultEffort,
    fetchProviderModels,
    testProviderConnection,
    fetchJobDetail,
    setUsageShowAllRequests,
    toggleUsageJobExpanded,
    openAuxFileUri,
    showUsageNotice,
    setActiveTab,
    handleVisibilityChange,
    updateReviewPolicy,
    selectSwarmPreset,
    selectSwarmEffort,
    setCustomSwarmInput,
    applyCustomSwarmModel,
    updateSwarmCodingSelection,
    updateSwarmWorkerModel,
    updateCodexOverride,
    updateCodexStageSelection,
    setFocusedStage,
    resetCodexStageOverride,
    resetToDefaults,
    retrySave,
    discardUnsaved,
    handleToolInput,
    handleToolResult,
    dispose
  };
}

/**
 * Register host event handlers BEFORE app.connect(), apply host theme/variables,
 * and immediately load settings via workflow_app_get_settings.
 */
export async function connectSettingsApp({
  app,
  controller,
  applyTheme = applyDocumentTheme,
  applyVariables = applyHostStyleVariables
}) {
  app.ontoolinput = (input) => controller.handleToolInput(input);
  app.ontoolresult = (result) => void controller.handleToolResult(result);
  app.onhostcontextchanged = (ctx) => {
    if (ctx?.theme) applyTheme(ctx.theme);
    if (ctx?.styles?.variables) applyVariables(ctx.styles.variables);
  };

  await app.connect();
  const ctx = app.getHostContext?.();
  if (ctx?.theme) applyTheme(ctx.theme);
  if (ctx?.styles?.variables) applyVariables(ctx.styles.variables);
  await controller.loadSettings();
}
