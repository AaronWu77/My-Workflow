import { EXTERNAL_PROVIDER_PREFIX, POLICY_OPTIONS } from "./constants.js";
import { resolveTargetNativeFamilyEffort } from "./controller.js";
import {
  buildCornerReticles,
  buildDotGlyph,
  buildPixelMosaicTail,
  resolvePixelToneForVendor
} from "../visual-primitives.js";
import {
  codingEngineLabel,
  escapeCss,
  formatModelOptionLabel,
  getModelDisplayName,
  vendorThemeClass
} from "./format.js";
import { resolveVendorIconKey } from "./icons.js";
import { renderModelPickerPopover } from "./picker.js";
import {
  findProvider,
  isSelectableExternalModel,
  isSelectableStageAlias,
  matchProviderModel,
  parseExternalCodingSpec
} from "./validation.js";

const LEGACY_MORE_IDS = new Set(["pro", "flash", "flash_lite"]);
const NATIVE_FLAT_GROUP_LABEL = "Antigravity 原生";

const POLICY_CAP_LABELS = Object.freeze({
  converge_5: "最多 5 轮",
  converge_3: "最多 3 轮",
  pass_early: "最多 2 轮",
  strict_2: "最多 2 轮",
  quick_1: "1 轮快速"
});

const EFFORT_SHORT_LABELS = Object.freeze({
  follow: "默认",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max"
});

const EFFORT_DISPLAY_LABELS = Object.freeze({
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max"
});

function shortEffortLabel(ef) {
  return EFFORT_SHORT_LABELS[ef] || ef;
}

function resolveInheritedReviewEffort(activeProvider, effectiveDefaultModel, modelSource, codexCatalog) {
  if (!activeProvider || !effectiveDefaultModel || effectiveDefaultModel.efforts.length === 0) {
    return null;
  }
  const allowed = effectiveDefaultModel.efforts;
  const provSettings = codexCatalog?.providerModels?.[activeProvider.id] || null;
  const roleEff = typeof provSettings?.reviewEffort === "string" ? provSettings.reviewEffort.trim().toLowerCase() : "";

  if (activeProvider.auth === "chatgpt_oauth") {
    if (modelSource !== "override" && roleEff && roleEff !== "follow" && allowed.includes(roleEff)) {
      return roleEff;
    }
    const rawGlobal = codexCatalog?.configuredDefaultEffort ?? codexCatalog?.defaultEffort;
    const globalEff = typeof rawGlobal === "string" ? rawGlobal.trim().toLowerCase() : "";
    if (globalEff && globalEff !== "follow" && allowed.includes(globalEff)) {
      return globalEff;
    }
    return effectiveDefaultModel.effort ?? null;
  }
  if (modelSource === "override") {
    return effectiveDefaultModel.effort ?? null;
  }
  if (roleEff && roleEff !== "follow" && allowed.includes(roleEff)) {
    return roleEff;
  }
  const provEff = typeof provSettings?.defaultEffort === "string" ? provSettings.defaultEffort.trim().toLowerCase() : "";
  if (provEff && provEff !== "follow" && allowed.includes(provEff)) {
    return provEff;
  }
  return effectiveDefaultModel.effort ?? null;
}

function formatEffortStepLabel(ef, wireMap) {
  if (wireMap && Object.prototype.hasOwnProperty.call(wireMap, ef)) {
    const mapped = wireMap[ef];
    if (typeof mapped === "string" && mapped !== ef) {
      return `${ef} · 实际 ${mapped}`;
    }
  }
  return ef;
}

function formatDisplayEffort(ef) {
  if (!ef || ef === "follow") return null;
  return EFFORT_DISPLAY_LABELS[ef] || ef;
}

function providerVendorClass(provider) {
  if (!provider) return "vendor-custom";
  const probe = `${provider.id || ""} ${provider.label || ""} ${provider.baseUrl || ""}`.toLowerCase();
  if (probe.includes("openai") || probe.includes("chatgpt")) return "vendor-openai";
  if (probe.includes("deepseek")) return "vendor-deepseek";
  return "vendor-custom";
}

function isUnknownCustomSwarmModel(workerModel, swarmCatalog) {
  if (!workerModel || workerModel === "inherit" || workerModel.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
    return false;
  }
  return !(swarmCatalog?.models || []).some((m) => m.id === workerModel);
}

function resolveEffectiveModelForProvider(provider, modelAlias, codexCatalog) {
  if (!provider) return null;
  const models = provider.models || [];
  if (modelAlias && modelAlias !== "follow") {
    return matchProviderModel(models, modelAlias, provider.auth);
  }
  const defaultAlias =
    provider.auth === "chatgpt_oauth"
      ? codexCatalog?.reviewModel
      : codexCatalog?.providerModels?.[provider.id]?.reviewModel;
  return (
    (defaultAlias ? matchProviderModel(models, defaultAlias, provider.auth) : null) ||
    models[0] ||
    null
  );
}

/**
 * Build the Step 4 unified coding picker model from backend-emitted
 * swarmCatalog and codexCatalog metadata (flat native group + secondary `moreOptions`).
 */
export function buildCodingPickerModel(draft, swarmCatalog, codexCatalog, customSwarmMode = false) {
  const swarmModels = swarmCatalog?.models || [];
  const providers = codexCatalog?.providers || [];
  const workerModel = draft?.swarm?.workerModel ?? "inherit";
  const workerEffort = draft?.swarm?.workerEffort ?? "follow";

  const level1Groups = [];
  const nativeOptions = [];
  const moreOptions = [];
  const seenFamilies = new Set();

  // Group 1: default inherit
  const inheritItem = swarmModels.find((m) => m.id === "inherit");
  level1Groups.push({
    label: inheritItem?.group || "默认",
    options: [
      {
        value: "inherit",
        label: inheritItem?.label || "跟随主模型"
      }
    ]
  });

  // Group 2: Antigravity native models flattened into ONE group (pro/flash/flash_lite tucked into moreOptions)
  for (const m of swarmModels) {
    if (m.id === "inherit" || m.kind === "external_provider" || m.source === "external") continue;
    const isNative = m.kind === "native_swarm" || !m.id.startsWith(EXTERNAL_PROVIDER_PREFIX);
    if (!isNative) continue;
    if (LEGACY_MORE_IDS.has(m.id)) {
      moreOptions.push({
        value: m.id,
        label: getModelDisplayName(m.id, m.label || m.id)
      });
      continue;
    }
    if (m.familyId) {
      if (seenFamilies.has(m.familyId)) continue;
      seenFamilies.add(m.familyId);
      const isTiered = Boolean(m.effort) && Array.isArray(m.supportedEfforts) && m.supportedEfforts.length > 0;
      nativeOptions.push({
        value: isTiered ? `family:${m.familyId}` : m.id,
        label: getModelDisplayName(m.id, m.familyLabel || m.label || m.id),
        isTiered
      });
    } else {
      nativeOptions.push({
        value: m.id,
        label: getModelDisplayName(m.id, m.label || m.id),
        isTiered: false
      });
    }
  }
  if (nativeOptions.length > 0) {
    level1Groups.push({ label: NATIVE_FLAT_GROUP_LABEL, options: nativeOptions });
  }

  // Group 3+: External providers (1 row per upstream model)
  const externalModelIndex = new Map();
  for (const provider of providers) {
    const groupLabel = `外部线路 · ${provider.label || provider.id}`;
    const seenModelIds = new Set();
    const options = [];
    for (const m of provider.models || []) {
      if (!isSelectableExternalModel(provider, m)) continue;
      if (seenModelIds.has(m.id)) continue;
      seenModelIds.add(m.id);

      const spec = `${EXTERNAL_PROVIDER_PREFIX}${provider.id}/${m.alias}`;
      const catEntry = swarmModels.find((x) => x.id === spec);
      const efforts = Array.isArray(m.efforts)
        ? m.efforts
        : Array.isArray(catEntry?.efforts)
          ? catEntry.efforts
          : Array.isArray(catEntry?.supportedEfforts)
            ? catEntry.supportedEfforts
            : [];
      const defaultEffort = m.effort !== undefined ? m.effort : (catEntry?.effort ?? null);
      const wireMap = m.wireMap ?? catEntry?.wireMap ?? {};
      const entry = {
        alias: m.alias,
        id: m.id,
        efforts,
        effort: defaultEffort,
        wireEffort: catEntry?.wireEffort ?? m.wireEffort,
        wireMap,
        engine: provider.engine,
        providerId: provider.id,
        providerLabel: provider.label || provider.id
      };
      externalModelIndex.set(`${provider.id}\0${m.id}`, entry);
      options.push({
        value: `ext:${provider.id}/${m.id}`,
        label: m.id,
        alias: m.alias,
        efforts,
        effort: defaultEffort,
        engine: provider.engine,
        providerId: provider.id,
        providerLabel: provider.label || provider.id
      });
    }
    if (options.length > 0) level1Groups.push({ label: groupLabel, options });
  }

  let selectedLevel1 = "__custom__";
  let level2Visible = false;
  let level2Label = "思考强度";
  let level2Options = [];
  let level2Note = null;
  let selectedLevel2 = "";
  let unavailableOption = null;

  if (customSwarmMode) {
    selectedLevel1 = "__custom__";
  } else if (workerModel === "inherit") {
    selectedLevel1 = "inherit";
  } else if (workerModel.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
    const parsed = parseExternalCodingSpec(workerModel);
    const provider = parsed?.valid ? findProvider(providers, parsed.providerId) : null;
    const matched =
      provider && parsed?.valid
        ? (provider.models || []).find((m) => m.alias === parsed.modelAlias && isSelectableExternalModel(provider, m))
        : null;
    if (provider && matched) {
      selectedLevel1 = `ext:${provider.id}/${matched.id}`;
      const info = externalModelIndex.get(`${provider.id}\0${matched.id}`);
      const efforts = info?.efforts || [];
      if (efforts.length === 0) {
        level2Visible = false;
        level2Note = "该模型未启用推理等级参数";
      } else {
        level2Visible = true;
        level2Label = "推理等级";
        const wireMap = info.wireMap || {};
        const defaultEffort = info.effort ?? efforts[0];
        level2Options = [
          { value: "follow", shortLabel: "默认", label: `跟随默认 (${defaultEffort})` },
          ...efforts.map((ef) => ({
            value: `effort:${ef}`,
            shortLabel: shortEffortLabel(ef),
            label: formatEffortStepLabel(ef, wireMap)
          }))
        ];
        selectedLevel2 =
          workerEffort !== "follow" && efforts.includes(workerEffort)
            ? `effort:${workerEffort}`
            : "follow";
      }
    } else {
      selectedLevel1 = workerModel;
      unavailableOption = {
        value: workerModel,
        label: `${workerModel}（不可用）`
      };
    }
  } else {
    const exactNative = swarmModels.find((m) => m.id === workerModel);
    if (exactNative) {
      const isTiered =
        exactNative.familyId &&
        Boolean(exactNative.effort) &&
        Array.isArray(exactNative.supportedEfforts) &&
        exactNative.supportedEfforts.length > 0;
      if (isTiered) {
        selectedLevel1 = `family:${exactNative.familyId}`;
        level2Visible = true;
        level2Label = "推理等级";
        level2Options = exactNative.supportedEfforts.map((ef) => ({
          value: ef,
          shortLabel: shortEffortLabel(ef),
          label: EFFORT_DISPLAY_LABELS[ef] || ef
        }));
        selectedLevel2 = exactNative.effort;
      } else {
        selectedLevel1 = exactNative.id;
      }
    } else {
      selectedLevel1 = "__custom__";
    }
  }

  return {
    level1Groups,
    moreOptions,
    selectedLevel1,
    unavailableOption,
    level2Visible,
    level2Label,
    level2Options,
    level2Note,
    selectedLevel2
  };
}

/**
 * Compute stable model-family + resolved-provider slider binding key shared by
 * render-orchestration.js and settings.js live validation.
 * Effort-only changes on the same family preserve the key; model, resolved
 * active provider (including global default switches), or effort-list changes
 * invalidate it.
 */
export function computeLiveSliderBindingKey(st, popoverId) {
  const draft = st?.draftSettings;
  if (!draft || !popoverId) return null;

  if (popoverId === "cc-picker-coding") {
    const picker = buildCodingPickerModel(
      draft,
      st.swarmCatalog,
      st.codexCatalog,
      st.customSwarmMode
    );
    if (!picker.level2Visible || picker.level2Options.length === 0) return null;
    const stepsCsv = picker.level2Options.map((o) => o.value).join(",");
    if (picker.selectedLevel1.startsWith("family:") || picker.selectedLevel1.startsWith("ext:")) {
      return `cc-picker-coding|${picker.selectedLevel1}|${stepsCsv}`;
    }
    return null;
  }

  if (popoverId === "cc-picker-plan" || popoverId === "cc-picker-code") {
    const mode = popoverId === "cc-picker-plan" ? "plan" : "code";
    const override = draft.codexOverrides?.[mode];
    if (!override) return null;
    const providers = st.codexCatalog?.providers || [];
    const defaultProviderId = st.codexCatalog?.defaultProvider;
    const selectedProviderId = override.provider === "follow" ? defaultProviderId : override.provider;
    const activeProvider = findProvider(providers, selectedProviderId);
    const providerModels = activeProvider ? activeProvider.models : [];
    const overrideModels = providerModels.filter((m) => isSelectableStageAlias(m.alias));
    const selectedModel =
      override.model !== "follow" && isSelectableStageAlias(override.model)
        ? matchProviderModel(overrideModels, override.model, activeProvider?.auth || "api_key")
        : null;
    const effectiveDefaultModel = resolveEffectiveModelForProvider(
      activeProvider,
      selectedModel ? selectedModel.alias : "follow",
      st.codexCatalog
    );
    if (effectiveDefaultModel && effectiveDefaultModel.efforts.length === 0) return null;
    const modelEfforts = effectiveDefaultModel
      ? effectiveDefaultModel.efforts
      : st.codexCatalog?.efforts || [];
    const stepsCsv = ["follow", ...modelEfforts].join(",");
    return `cc-picker-${mode}|rev:${override.provider}:${activeProvider?.id || ""}:${override.model}:${effectiveDefaultModel?.id || ""}|${stepsCsv}`;
  }

  return null;
}

export function createOrchestrationRenderer({
  el,
  doc = document,
  rootEl,
  controller,
  getRenderToken,
  onPopoverToggle = () => {},
  onPopoverEscape = () => {},
  closePopover = () => {},
  onSliderDragState = () => {},
  getPickerMoreOpen = () => false,
  setPickerMoreOpen = () => {},
  sliderRuntimeState = null
}) {
  function focusStageCard(stage) {
    controller.setFocusedStage(stage);
    const card = rootEl.querySelector?.(`#stage-card-${stage}`);
    const prefersReduced =
      typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    card?.scrollIntoView?.({
      behavior: prefersReduced ? "auto" : "smooth",
      block: "nearest"
    });
    const target =
      stage === "coding"
        ? rootEl.querySelector?.(`[data-focus-key="swarm:select"]`)
        : rootEl.querySelector?.(`#cc-policy-${stage}`)?.querySelector?.('[aria-checked="true"]');
    target?.focus?.({ preventScroll: true });
  }

  function renderTopologyRail(st) {
    const stages = [
      {
        stage: "plan",
        title: "Step 3 · 审计划",
        preview: st.resolvedPreview.plan
      },
      {
        stage: "coding",
        title: "Step 4 · 并行写码",
        preview: st.resolvedPreview.coding
      },
      {
        stage: "code",
        title: "Step 5 · 审代码",
        preview: st.resolvedPreview.code
      }
    ];

    const anchorItem = el(
      "li",
      { className: "topo-item" },
      el(
        "div",
        { className: "topo-node topo-anchor vendor-gemini omt-tile" },
        buildPixelMosaicTail(doc, "gemini", { seed: 7, cols: 10, rows: 6 }),
        el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
        el(
          "div",
          { className: "topo-node-head omt-tile-front" },
          el("span", { className: "topo-stage", textContent: "Step 1–2 / 6" }),
          el("span", { className: "topo-dot", "aria-hidden": "true" })
        ),
        el("span", { className: "topo-provider omt-tile-front", textContent: "Gemini 主控" }),
        el("span", { className: "topo-model omt-tile-front", textContent: "澄清 · 定稿 · 终审" })
      )
    );

    const stageItems = stages.map(({ stage, title, preview }) => {
      const themeCls = vendorThemeClass(preview);
      const isFocused = st.focusedStage === stage;
      const isCoding = stage === "coding";
      const hasWarn = Boolean(preview.warning || preview.ok === false);
      const providerText = hasWarn
        ? "配置告警"
        : preview.providerLabel || preview.providerId || (isCoding ? "Antigravity 原生" : "默认线路");
      const modelText = hasWarn
        ? preview.errorCode || preview.warning || "需修复配置"
        : isCoding && preview.kind === "inherit"
          ? "跟随主模型"
          : preview.model
            ? formatModelOptionLabel({
                id: preview.model,
                alias: preview.modelAlias,
                effort: preview.effort
              })
            : "跟随默认";
      const reviewPolicy = !isCoding ? st.draftSettings.reviewPolicies[stage] : null;
      const roundCapLabel = reviewPolicy ? POLICY_CAP_LABELS[reviewPolicy] : null;
      const baseEngineLabel = isCoding
        ? codingEngineLabel(preview.engine)
        : preview.engine === "native_http_chat"
          ? "HTTP Chat"
          : preview.engine === "codex_cli"
            ? "Codex CLI"
            : null;
      const engineBadgeText = [roundCapLabel, baseEngineLabel].filter(Boolean).join(" · ") || null;

      const nodeTone = hasWarn
        ? "neutral"
        : resolvePixelToneForVendor(preview.providerId || preview.providerLabel || preview.model || (isCoding ? "gemini" : "openai"));
      const nodeSeed = stage === "plan" ? 11 : stage === "coding" ? 23 : 37;

      return el(
        "li",
        { className: "topo-item" },
        el(
          "button",
          {
            type: "button",
            className: `topo-node ${themeCls} omt-tile`,
            "data-topo-stage": stage,
            "data-focus-key": `topo:${stage}`,
            "aria-current": isFocused ? "step" : false,
            onclick: () => focusStageCard(stage)
          },
          buildPixelMosaicTail(doc, nodeTone, { seed: nodeSeed, cols: 10, rows: 6 }),
          el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
          el(
            "div",
            { className: "topo-node-head omt-tile-front" },
            el("span", { className: "topo-stage", textContent: title }),
            el("span", { className: "topo-dot", "aria-hidden": "true" })
          ),
          el("span", { className: "topo-provider omt-tile-front", textContent: providerText }),
          el("span", { className: "topo-model omt-tile-front", textContent: modelText }),
          engineBadgeText
            ? el("span", { className: "topo-engine-badge omt-tile-front", textContent: engineBadgeText })
            : null
        )
      );
    });

    return el(
      "nav",
      { className: "topology-card omt-group", "aria-label": "当前分工" },
      el(
        "div",
        { className: "topology-head" },
        el(
          "span",
          { className: "topology-title omt-title-with-glyph" },
          buildDotGlyph(doc, "flow", "accent"),
          el("span", { textContent: "当前分工" })
        ),
        st.saving ? el("span", { className: "topology-saving-chip", textContent: "保存中…" }) : null
      ),
      el("ol", { className: "topology-track" }, anchorItem, stageItems)
    );
  }

  function renderReviewStageCard(st, mode, stepBadge, title, registerSliderHandle) {
    const draft = st.draftSettings;
    const override = draft.codexOverrides[mode];
    const preview = st.resolvedPreview[mode];
    const providers = st.codexCatalog.providers;
    const defaultProviderId = st.codexCatalog.defaultProvider;
    const defaultProvider = findProvider(providers, defaultProviderId);
    const defaultProviderLabel = defaultProvider?.label || defaultProviderId;
    const defaultProviderEffModel = resolveEffectiveModelForProvider(defaultProvider, "follow", st.codexCatalog);

    const selectedProviderId = override.provider === "follow" ? defaultProviderId : override.provider;
    const activeProvider = findProvider(providers, selectedProviderId);
    const providerModels = activeProvider ? activeProvider.models : [];
    const overrideModels = providerModels.filter((m) => isSelectableStageAlias(m.alias));
    const allEfforts = st.codexCatalog.efforts;

    const providerMissing = override.provider !== "follow" && !findProvider(providers, override.provider);
    const selectedModel =
      override.model !== "follow"
        ? isSelectableStageAlias(override.model)
          ? matchProviderModel(overrideModels, override.model, activeProvider?.auth || "api_key")
          : null
        : null;
    const modelMissing = override.model !== "follow" && !selectedModel;

    const effectiveDefaultModel = resolveEffectiveModelForProvider(
      activeProvider,
      selectedModel ? selectedModel.alias : "follow",
      st.codexCatalog
    );
    const modelEfforts = effectiveDefaultModel ? effectiveDefaultModel.efforts : allEfforts;
    const effortDisabled = Boolean(effectiveDefaultModel && effectiveDefaultModel.efforts.length === 0);

    const hasOverride =
      override.provider !== "follow" || override.model !== "follow" || override.effort !== "follow";
    const hasWarning = Boolean(preview.warning || preview.ok === false || providerMissing || modelMissing);

    const statusBadge = hasWarning
      ? el("span", { className: "badge err", textContent: "配置告警" })
      : hasOverride
        ? el("span", { className: "badge blue", textContent: "已定制线路" })
        : el("span", { className: "badge", textContent: "跟随默认" });

    const resetBtn =
      hasOverride || hasWarning
        ? el("button", {
            type: "button",
            className: "btn hw-key",
            "data-focus-key": `codex:${mode}:reset`,
            textContent: "恢复跟随默认",
            onclick: () => void controller.resetCodexStageOverride(mode)
          })
        : null;

    const warningText =
      preview.warning ||
      preview.errorCode ||
      (providerMissing ? `未找到线路 ${override.provider}` : null) ||
      (modelMissing ? `当前线路不支持模型 ${override.model}` : null) ||
      "当前线路或模型不可用";

    const routeBar = hasWarning
      ? el(
          "div",
          {
            className: "stage-route-bar has-warning",
            role: "alert",
            "data-stage-preview": mode
          },
          el(
            "div",
            { className: "stage-route-row" },
            el("span", { className: "stage-route-label", textContent: "配置告警" }),
            el(
              "div",
              { className: "preview-badges" },
              preview.providerLabel || preview.providerId
                ? el("span", {
                    className: "badge accent",
                    textContent: preview.providerLabel || preview.providerId
                  })
                : null,
              preview.model
                ? el("span", {
                    className: "badge blue",
                    textContent: formatModelOptionLabel({ id: preview.model, alias: preview.modelAlias })
                  })
                : null,
              preview.effort ? el("span", { className: "badge", textContent: preview.effort }) : null,
              preview.engine
                ? el("span", {
                    className: preview.engine === "native_http_chat" ? "badge teal" : "badge",
                    textContent: preview.engine === "native_http_chat" ? "HTTP Chat" : "Codex CLI"
                  })
                : null
            )
          ),
          preview.baseUrl ? el("div", { className: "preview-meta", textContent: `端点: ${preview.baseUrl}` }) : null,
          el("div", { className: "stage-warning-box", textContent: warningText })
        )
      : null;

    const policySelectId = `cc-policy-${mode}`;
    const pickerId = `cc-picker-${mode}`;
    const triggerFocusKey = `codex:${mode}:picker`;
    const selectedPolicy = draft.reviewPolicies[mode] === "strict_2" ? "pass_early" : draft.reviewPolicies[mode];
    const tokenForNode = getRenderToken();

    const inheritedEffort = resolveInheritedReviewEffort(
      activeProvider,
      effectiveDefaultModel,
      override.model !== "follow" ? "override" : "codex_default",
      st.codexCatalog
    );
    const effectiveFollowEffort =
      override.effort === "follow" && !hasWarning && preview.effort
        ? preview.effort
        : inheritedEffort;

    // Build unified groups: first group follows global default provider (preserving provider: "follow"!),
    // subsequent groups pin a specific provider.
    const groups = [];
    if (providerMissing || modelMissing) {
      groups.push({
        label: "当前配置（不可用）",
        items: [
          {
            value: `unavailable:${override.provider}/${override.model}`,
            focusKey: `codex:${mode}:unavailable`,
            label: providerMissing ? override.provider : override.model,
            hint: "不可用",
            vendorClass: "vendor-warn",
            iconKey: "warn",
            selected: true,
            unavailable: true,
            disabled: true,
            keepOpen: true
          }
        ]
      });
    }

    const resolveRowEffortText = (prov, model, modelSource, isRowSelected) => {
      if (!model || model.efforts.length === 0) return null;
      const inherited = resolveInheritedReviewEffort(prov, model, modelSource, st.codexCatalog);
      const effective =
        override.effort !== "follow" && model.efforts.includes(override.effort)
          ? override.effort
          : isRowSelected && !hasWarning && preview.effort
            ? preview.effort
            : inherited;
      return formatDisplayEffort(effective);
    };

    const defaultVendorCls = providerVendorClass(defaultProvider);
    const defaultFollowModels = (defaultProvider?.models || []).filter((m) => isSelectableStageAlias(m.alias));
    const isFollowGlobalSelected = override.provider === "follow" && override.model === "follow";
    const defaultGroupItems = [
      {
        value: "follow:follow",
        focusKey: `codex:${mode}:opt:follow:follow`,
        label: "跟随全局默认",
        effortText: defaultProviderEffModel
          ? formatDisplayEffort(
              isFollowGlobalSelected
                ? override.effort !== "follow"
                  ? override.effort
                  : effectiveFollowEffort
                : resolveInheritedReviewEffort(defaultProvider, defaultProviderEffModel, "codex_default", st.codexCatalog)
            )
          : null,
        hint: defaultProviderEffModel && defaultProviderEffModel.efforts.length === 0 ? "未传参数" : undefined,
        vendorClass: defaultVendorCls,
        iconKey: "follow",
        selected: isFollowGlobalSelected,
        target: { provider: "follow", model: "follow", effort: "follow" },
        keepOpen: Boolean(!defaultProviderEffModel || defaultProviderEffModel.efforts.length > 0)
      },
      ...defaultFollowModels.map((m) => {
        const isSel = override.provider === "follow" && selectedModel === m;
        return {
          value: `follow:${m.alias}`,
          focusKey: `codex:${mode}:opt:follow:${m.alias}`,
          label: getModelDisplayName(m.id, m.id),
          effortText: resolveRowEffortText(defaultProvider, m, "override", isSel),
          hint: m.efforts.length === 0 ? "未传参数" : undefined,
          vendorClass: defaultVendorCls,
          iconKey: resolveVendorIconKey({
            id: m.id,
            providerId: defaultProvider?.id,
            providerLabel: defaultProvider?.label,
            baseUrl: defaultProvider?.baseUrl
          }),
          selected: isSel,
          target: { provider: "follow", model: m.alias },
          keepOpen: m.efforts.length > 0
        };
      })
    ];
    groups.push({
      label: `跟随全局默认线路 (${defaultProviderLabel})`,
      items: defaultGroupItems
    });

    for (const prov of providers) {
      const provVendorCls = providerVendorClass(prov);
      const provModels = (prov.models || []).filter((m) => isSelectableStageAlias(m.alias));
      const provEffModel = resolveEffectiveModelForProvider(prov, "follow", st.codexCatalog);
      const isProvMatch = override.provider === prov.id || prov.aliases?.includes(override.provider);
      const isProvFollowSel = isProvMatch && override.model === "follow";
      groups.push({
        label: `固定线路 · ${prov.label || prov.id}`,
        items: [
          {
            value: `pin:${prov.id}:follow`,
            focusKey: `codex:${mode}:opt:${prov.id}:follow`,
            label: "跟随该线路默认",
            effortText: resolveRowEffortText(prov, provEffModel, "codex_default", isProvFollowSel),
            hint: provEffModel && provEffModel.efforts.length === 0 ? "未传参数" : undefined,
            vendorClass: provVendorCls,
            iconKey: resolveVendorIconKey({
              providerId: prov.id,
              providerLabel: prov.label,
              baseUrl: prov.baseUrl
            }),
            selected: isProvFollowSel,
            target: { provider: prov.id, model: "follow" },
            keepOpen: Boolean(!provEffModel || provEffModel.efforts.length > 0)
          },
          ...provModels.map((m) => {
            const isSel = isProvMatch && selectedModel === m;
            return {
              value: `pin:${prov.id}:${m.alias}`,
              focusKey: `codex:${mode}:opt:${prov.id}:${m.alias}`,
              label: getModelDisplayName(m.id, m.id),
              effortText: resolveRowEffortText(prov, m, "override", isSel),
              hint: m.efforts.length === 0 ? "未传参数" : undefined,
              vendorClass: provVendorCls,
              iconKey: resolveVendorIconKey({
                id: m.id,
                providerId: prov.id,
                providerLabel: prov.label,
                baseUrl: prov.baseUrl
              }),
              selected: isSel,
              target: { provider: prov.id, model: m.alias },
              keepOpen: m.efforts.length > 0
            };
          })
        ]
      });
    }

    const followLabel =
      override.provider === "follow" && override.model === "follow"
        ? effectiveFollowEffort
          ? `跟随默认 (${effectiveFollowEffort})`
          : "跟随默认"
        : override.model === "follow"
          ? effectiveFollowEffort
            ? `跟随线路默认 (${effectiveFollowEffort})`
            : "跟随线路默认"
          : effectiveFollowEffort
            ? `跟随模型默认 (${effectiveFollowEffort})`
            : "跟随模型默认";

    const sliderIconKey = resolveVendorIconKey({
      id: selectedModel?.id || effectiveDefaultModel?.id || preview.model,
      providerId: activeProvider?.id || preview.providerId,
      providerLabel: activeProvider?.label || preview.providerLabel,
      baseUrl: activeProvider?.baseUrl
    });

    const sliderSpec = effortDisabled
      ? { steps: [], disabledNote: "该模型未启用推理等级参数" }
      : {
          steps: [
            { value: "follow", shortLabel: "默认", label: followLabel },
            ...modelEfforts.map((ef) => ({
              value: ef,
              shortLabel: shortEffortLabel(ef),
              label: formatEffortStepLabel(ef, effectiveDefaultModel?.wireMap)
            }))
          ],
          activeValue:
            override.effort !== "follow" && modelEfforts.includes(override.effort)
              ? override.effort
              : "follow",
          bindingKey: computeLiveSliderBindingKey(st, pickerId),
          iconKey: sliderIconKey
        };

    const effText = effortDisabled
      ? "未传参数"
      : override.effort !== "follow"
        ? formatDisplayEffort(override.effort)
        : preview.effort
          ? formatDisplayEffort(preview.effort)
          : "跟随默认";

    const resolvedIconKey = hasWarning
      ? "warn"
      : isFollowGlobalSelected
        ? "follow"
        : resolveVendorIconKey({
            id: selectedModel?.id || preview.model || effectiveDefaultModel?.id,
            providerId: activeProvider?.id || preview.providerId,
            providerLabel: activeProvider?.label || preview.providerLabel,
            baseUrl: activeProvider?.baseUrl
          });

    const selectedSummary = hasWarning
      ? {
          vendorClass: "vendor-warn",
          iconKey: "warn",
          hasWarning: true,
          title: providerMissing ? `${override.provider}（未找到）` : modelMissing ? `${override.model}（不支持）` : "配置告警",
          subtitle: warningText,
          effortLabel: null
        }
      : isFollowGlobalSelected
        ? {
            vendorClass: vendorThemeClass(preview),
            iconKey: resolvedIconKey,
            title: "跟随全局默认",
            subtitle: preview.model
              ? `${defaultProviderLabel} · ${formatModelOptionLabel({ id: preview.model, alias: preview.modelAlias })}`
              : defaultProviderLabel,
            effortLabel: effText,
            effortMuted: effortDisabled
          }
        : override.provider === "follow"
          ? {
              vendorClass: vendorThemeClass(preview),
              iconKey: resolvedIconKey,
              title: formatModelOptionLabel({ id: selectedModel.id, alias: selectedModel.alias }),
              subtitle: `跟随默认线路 · ${defaultProviderLabel}`,
              effortLabel: effText,
              effortMuted: effortDisabled
            }
          : override.model === "follow"
            ? {
                vendorClass: vendorThemeClass(preview),
                iconKey: resolvedIconKey,
                title: "跟随该线路默认",
                subtitle: `${activeProvider.label || activeProvider.id}${effectiveDefaultModel ? ` · ${effectiveDefaultModel.id}` : ""}`,
                effortLabel: effText,
                effortMuted: effortDisabled
              }
            : {
                vendorClass: vendorThemeClass(preview),
                iconKey: resolvedIconKey,
                title: formatModelOptionLabel({ id: selectedModel.id, alias: selectedModel.alias }),
                subtitle: activeProvider.label || activeProvider.id,
                effortLabel: effText,
                effortMuted: effortDisabled
              };

    const pickerNode = renderModelPickerPopover({
      el,
      doc,
      id: pickerId,
      triggerFocusKey,
      ariaLabel: `${title}模型与推理等级`,
      selectedSummary,
      groups,
      sliderSpec,
      disabled: st.saving,
      refreshing: Boolean(st.syncing),
      renderToken: tokenForNode,
      onToggle: onPopoverToggle,
      onEscape: onPopoverEscape,
      onRefresh: () => void controller.loadSettings(),
      onSelectItem: (item) => {
        if (!item.target) return;
        if (!item.keepOpen) {
          closePopover(pickerId, triggerFocusKey);
        }
        void controller.updateCodexStageSelection(mode, item.target);
      },
      onSelectEffort: (nextEffort) => {
        void controller.updateCodexOverride(mode, "effort", nextEffort);
      },
      onSliderDragState,
      runtimeState: sliderRuntimeState,
      registerSliderHandle
    });

    const stageTone = hasWarning
      ? "neutral"
      : resolvePixelToneForVendor(activeProvider?.id || preview.providerId || preview.model || "openai");
    const isFocused = st.focusedStage === mode;

    const selectPolicyOption = (targetOpt) => {
      const focusKey = `policy:${mode}:${targetOpt.value}`;
      rootEl.querySelector?.(`[data-focus-key="${escapeCss(focusKey)}"]`)?.focus?.({ preventScroll: true });
      if (selectedPolicy !== targetOpt.value) {
        void controller.updateReviewPolicy(mode, targetOpt.value);
      }
    };

    const policyRadios = POLICY_OPTIONS.map((opt, idx) => {
      const isActive = selectedPolicy === opt.value;
      return el("button", {
        type: "button",
        role: "radio",
        className: `hw-seg-opt${isActive ? " is-active" : ""}`,
        "data-focus-key": `policy:${mode}:${opt.value}`,
        "data-policy-value": opt.value,
        tabindex: isActive ? 0 : -1,
        "aria-checked": isActive ? "true" : "false",
        textContent: opt.label,
        onclick: () => {
          if (selectedPolicy !== opt.value) {
            void controller.updateReviewPolicy(mode, opt.value);
          }
        },
        onkeydown: (ev) => {
          let nextIdx = -1;
          if (ev.key === "ArrowRight" || ev.key === "ArrowDown") {
            nextIdx = (idx + 1) % POLICY_OPTIONS.length;
          } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
            nextIdx = (idx - 1 + POLICY_OPTIONS.length) % POLICY_OPTIONS.length;
          } else if (ev.key === "Home") {
            nextIdx = 0;
          } else if (ev.key === "End") {
            nextIdx = POLICY_OPTIONS.length - 1;
          } else if (ev.key === " " || ev.key === "Spacebar" || ev.key === "Enter") {
            ev.preventDefault?.();
            if (selectedPolicy !== opt.value) {
              void controller.updateReviewPolicy(mode, opt.value);
            }
            return;
          }
          if (nextIdx >= 0) {
            ev.preventDefault?.();
            selectPolicyOption(POLICY_OPTIONS[nextIdx]);
          }
        }
      });
    });

    return el(
      "div",
      {
        id: `stage-card-${mode}`,
        className: `section-card stage-card stage-${mode} omt-group${isFocused ? " is-focused hw-reticle-host" : ""}`
      },
      isFocused ? buildCornerReticles(doc, { tone: hasWarning ? "danger" : "accent" }) : null,
      el(
        "div",
        { className: "stage-card-head omt-tile omt-stage-head-tile" },
        buildPixelMosaicTail(doc, stageTone, { seed: mode === "plan" ? 19 : 37, cols: 14, rows: 6 }),
        el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
        el(
          "div",
          { className: "stage-title-group omt-tile-front" },
          el("span", { className: "badge accent", textContent: stepBadge }),
          el("span", { className: "section-title", textContent: title }),
          statusBadge,
          !hasWarning && preview.model
            ? el("span", {
                className: "badge blue",
                textContent: formatModelOptionLabel({
                  id: preview.model,
                  alias: preview.modelAlias,
                  effort: preview.effort
                })
              })
            : null
        ),
        resetBtn ? el("div", { className: "omt-tile-front" }, resetBtn) : null
      ),
      el(
        "div",
        { className: "field-group" },
        el("span", { className: "field-label", textContent: "审核轮次策略" }),
        el(
          "div",
          {
            id: policySelectId,
            className: "hw-seg-group policy-seg-group",
            role: "radiogroup",
            "aria-label": `${title}审核轮次策略`
          },
          policyRadios
        )
      ),
      el(
        "div",
        { className: "field-group" },
        el("span", { className: "field-label", textContent: "审查模型与推理等级" }),
        pickerNode
      ),
      routeBar
    );
  }

  return function renderOrchestrationPanel(st, registerSliderHandle = null) {
    const draft = st.draftSettings;
    const picker = buildCodingPickerModel(draft, st.swarmCatalog, st.codexCatalog, st.customSwarmMode);
    const selectSwarmVal = picker.selectedLevel1;
    const isSwarmInherit = !st.customSwarmMode && draft.swarm.workerModel === "inherit";
    const codingPreview = st.resolvedPreview.coding;
    const isExternalCoding = codingPreview.kind === "external_provider";
    const hasCodingWarning = Boolean(codingPreview.warning || codingPreview.ok === false);
    const showCodingRouteBar = hasCodingWarning;

    const topologyRail = renderTopologyRail(st);

    const step3Card = renderReviewStageCard(
      st,
      "plan",
      "Step 3",
      "计划审核",
      registerSliderHandle
    );

    const codingStatusBadge = hasCodingWarning
      ? el("span", { className: "badge err", textContent: "配置告警" })
      : isExternalCoding
        ? el("span", { className: "badge blue", textContent: codingEngineLabel(codingPreview.engine) })
        : isSwarmInherit
          ? el("span", { className: "badge", textContent: "跟随主模型" })
          : el("span", { className: "badge teal", textContent: "指定子模型" });

    const codingResetBtn =
      isExternalCoding || hasCodingWarning || !isSwarmInherit
        ? el("button", {
            type: "button",
            className: "btn hw-key",
            "data-focus-key": "swarm:reset",
            textContent: "恢复跟随主模型",
            onclick: () => void controller.updateSwarmCodingSelection("inherit", "follow")
          })
        : null;

    const codingWarningText =
      codingPreview.warning || codingPreview.errorCode || "当前编码线路或模型不可用";

    const codingWireBadge =
      codingPreview.engine === "native_http_chat" && codingPreview.wireEffort === null
        ? el("span", { className: "badge", textContent: "未传推理参数" })
        : typeof codingPreview.wireEffort === "string" && codingPreview.wireEffort !== codingPreview.effort
          ? el("span", { className: "badge", textContent: `实际传输 ${codingPreview.wireEffort}` })
          : null;

    const codingRouteBar = showCodingRouteBar
      ? el(
          "div",
          {
            className: "stage-route-bar has-warning",
            role: "alert",
            "data-stage-preview": "coding"
          },
          el(
            "div",
            { className: "stage-route-row" },
            el("span", { className: "stage-route-label", textContent: "配置告警" }),
            el(
              "div",
              { className: "preview-badges" },
              codingPreview.providerLabel || codingPreview.providerId
                ? el("span", {
                    className: "badge accent",
                    textContent: codingPreview.providerLabel || codingPreview.providerId
                  })
                : null,
              codingPreview.model
                ? el("span", {
                    className: "badge blue",
                    textContent: formatModelOptionLabel({
                      id: codingPreview.model,
                      alias: codingPreview.modelAlias
                    })
                  })
                : null,
              codingPreview.effort ? el("span", { className: "badge", textContent: codingPreview.effort }) : null,
              codingWireBadge,
              el("span", {
                className: codingPreview.engine === "native_http_chat" ? "badge teal" : "badge",
                textContent: codingEngineLabel(codingPreview.engine)
              })
            )
          ),
          codingPreview.baseUrl
            ? el("div", { className: "preview-meta", textContent: `端点: ${codingPreview.baseUrl}` })
            : null,
          hasCodingWarning ? el("div", { className: "stage-warning-box", textContent: codingWarningText }) : null
        )
      : null;

    const swarmModels = st.swarmCatalog?.models || [];
    const providers = st.codexCatalog?.providers || [];
    const workerModel = draft.swarm.workerModel;
    const workerEffort = draft.swarm.workerEffort ?? "follow";
    const isUnknownCustom = isUnknownCustomSwarmModel(workerModel, st.swarmCatalog);
    const pickerId = "cc-picker-coding";
    const triggerFocusKey = "swarm:select";
    const tokenForNode = getRenderToken();

    const codingGroups = [];
    if (picker.unavailableOption) {
      codingGroups.push({
        label: "当前配置（不可用）",
        items: [
          {
            value: picker.unavailableOption.value,
            focusKey: "swarm:opt:unavailable",
            label: workerModel,
            hint: "不可用",
            vendorClass: "vendor-warn",
            iconKey: "warn",
            selected: true,
            unavailable: true,
            disabled: true,
            keepOpen: true
          }
        ]
      });
    }

    for (const group of picker.level1Groups) {
      const isExternalGroup = group.label.startsWith("外部线路 · ");
      const items = group.options.map((opt) => {
        if (isExternalGroup) {
          const prov = findProvider(providers, opt.providerId);
          const hasEfforts = Array.isArray(opt.efforts) && opt.efforts.length > 0;
          const isSel = selectSwarmVal === opt.value;
          const effKey =
            workerEffort !== "follow" && opt.efforts.includes(workerEffort)
              ? workerEffort
              : opt.effort ?? opt.efforts[0] ?? null;
          return {
            value: opt.value,
            focusKey: `swarm:opt:${opt.value}`,
            label: opt.label,
            effortText: hasEfforts ? formatDisplayEffort(effKey) : null,
            hint: hasEfforts ? undefined : "未传参数",
            vendorClass: providerVendorClass(prov),
            iconKey: resolveVendorIconKey({
              id: opt.label,
              providerId: opt.providerId,
              providerLabel: opt.providerLabel,
              baseUrl: prov?.baseUrl
            }),
            selected: isSel,
            keepOpen: hasEfforts
          };
        }
        const isFamily = opt.value.startsWith("family:");
        const familyId = isFamily ? opt.value.slice("family:".length) : "";
        let effortText = null;
        if (isFamily) {
          const familyEntries = swarmModels.filter(
            (m) => m.kind === "native_swarm" && m.familyId === familyId && m.effort
          );
          const targetEffort = resolveTargetNativeFamilyEffort(
            familyEntries,
            workerModel,
            workerEffort,
            swarmModels
          );
          effortText = formatDisplayEffort(targetEffort);
        }
        return {
          value: opt.value,
          focusKey: `swarm:opt:${opt.value}`,
          label: opt.label,
          effortText,
          vendorClass: "vendor-antigravity",
          iconKey: resolveVendorIconKey({
            id: isFamily ? familyId : opt.value,
            familyId,
            kind: opt.value === "inherit" ? "inherit" : "native_swarm"
          }),
          selected: selectSwarmVal === opt.value,
          keepOpen: Boolean(opt.isTiered)
        };
      });
      codingGroups.push({ label: group.label, items });
    }

    const morePresets = picker.moreOptions.map((opt) => ({
      value: opt.value,
      focusKey: `swarm:opt:${opt.value}`,
      label: opt.label,
      vendorClass: "vendor-antigravity",
      iconKey: resolveVendorIconKey({ id: opt.value, kind: "native_swarm" }),
      selected: selectSwarmVal === opt.value,
      keepOpen: false
    }));

    const moreSection = {
      label: "更多选项 / 自定义模型 ID",
      open: Boolean(isUnknownCustom || st.customSwarmMode || getPickerMoreOpen()),
      presets: morePresets,
      inputId: "cc-swarm-custom-input",
      inputFocusKey: "swarm:custom-input",
      applyFocusKey: "swarm:custom-apply",
      placeholder: "输入模型 ID，如 gemini-helium-high",
      customInput: st.customSwarmInput,
      onToggle: (nextOpen, ev) => {
        const target = ev?.currentTarget;
        if (target && target._renderToken !== getRenderToken()) return;
        setPickerMoreOpen(nextOpen);
      },
      onInput: (val) => controller.setCustomSwarmInput(val),
      onApply: (rawVal) => {
        const trimmed = String(rawVal ?? controller.state.customSwarmInput ?? "").trim();
        if (trimmed) {
          closePopover(pickerId, triggerFocusKey);
        }
        void controller.applyCustomSwarmModel(rawVal);
      }
    };

    let codingSliderSpec = null;
    if (picker.level2Visible && picker.level2Options.length > 0) {
      codingSliderSpec = {
        steps: picker.level2Options,
        activeValue: picker.selectedLevel2,
        bindingKey: computeLiveSliderBindingKey(st, pickerId)
      };
    } else if (!picker.level2Visible && picker.level2Note) {
      codingSliderSpec = {
        steps: [],
        disabledNote: picker.level2Note
      };
    }

    let codingSummary;
    let codingSliderIconKey = "custom";
    if (isUnknownCustom) {
      codingSliderIconKey = "custom";
      codingSummary = {
        vendorClass: "vendor-custom",
        iconKey: "custom",
        title: `自定义: ${workerModel}`,
        subtitle: "自定义模型",
        effortLabel: null
      };
    } else if (workerModel === "inherit") {
      codingSliderIconKey = "follow";
      codingSummary = {
        vendorClass: "vendor-antigravity",
        iconKey: "follow",
        title: "跟随主模型",
        subtitle: "Antigravity 原生",
        effortLabel: null
      };
    } else if (workerModel.startsWith(EXTERNAL_PROVIDER_PREFIX)) {
      const parsed = parseExternalCodingSpec(workerModel);
      const prov = parsed?.valid ? findProvider(providers, parsed.providerId) : null;
      const matched =
        prov && parsed?.valid
          ? (prov.models || []).find((m) => m.alias === parsed.modelAlias && isSelectableExternalModel(prov, m))
          : null;
      if (prov && matched) {
        const resolvedModelIconKey = resolveVendorIconKey({
          id: matched.id,
          providerId: prov.id,
          providerLabel: prov.label,
          baseUrl: prov.baseUrl
        });
        codingSliderIconKey = resolvedModelIconKey;
        const effList = Array.isArray(matched.efforts) ? matched.efforts : [];
        const effLabel =
          effList.length === 0
            ? "未传参数"
            : workerEffort !== "follow" && effList.includes(workerEffort)
              ? formatDisplayEffort(workerEffort)
              : formatDisplayEffort(matched.effort ?? effList[0]);
        codingSummary = {
          vendorClass: hasCodingWarning ? "vendor-warn" : providerVendorClass(prov),
          iconKey: hasCodingWarning ? "warn" : resolvedModelIconKey,
          hasWarning: hasCodingWarning,
          title: matched.id,
          subtitle: prov.label || prov.id,
          effortLabel: effLabel,
          effortMuted: effList.length === 0
        };
      } else {
        codingSliderIconKey = "warn";
        codingSummary = {
          vendorClass: "vendor-warn",
          iconKey: "warn",
          hasWarning: true,
          title: workerModel,
          subtitle: "不可用",
          effortLabel: null
        };
      }
    } else {
      const exactNative = swarmModels.find((m) => m.id === workerModel);
      const isTiered = Boolean(
        exactNative?.familyId &&
          exactNative?.effort &&
          Array.isArray(exactNative?.supportedEfforts) &&
          exactNative.supportedEfforts.length > 0
      );
      codingSliderIconKey = resolveVendorIconKey({
        id: workerModel,
        familyId: exactNative?.familyId,
        kind: "native_swarm"
      });
      codingSummary = {
        vendorClass: "vendor-antigravity",
        iconKey: codingSliderIconKey,
        title: getModelDisplayName(
          workerModel,
          isTiered ? exactNative.familyLabel || exactNative.label : exactNative?.label || workerModel
        ),
        subtitle: "Antigravity 原生",
        effortLabel: isTiered ? formatDisplayEffort(exactNative.effort) : null
      };
    }

    if (codingSliderSpec && Array.isArray(codingSliderSpec.steps) && codingSliderSpec.steps.length > 0) {
      codingSliderSpec.iconKey = codingSliderIconKey;
    }

    const codingPickerNode = renderModelPickerPopover({
      el,
      doc,
      id: pickerId,
      triggerFocusKey,
      ariaLabel: "写代码子模型与推理等级",
      selectedSummary: codingSummary,
      groups: codingGroups,
      moreSection,
      sliderSpec: codingSliderSpec,
      disabled: st.saving,
      refreshing: Boolean(st.syncing),
      renderToken: tokenForNode,
      onToggle: onPopoverToggle,
      onEscape: onPopoverEscape,
      onRefresh: () => void controller.loadSettings(),
      onSelectItem: (item) => {
        if (item.unavailable) return;
        if (!item.keepOpen) {
          closePopover(pickerId, triggerFocusKey);
        }
        void controller.selectSwarmPreset(item.value);
      },
      onSelectEffort: (nextVal) => {
        void controller.selectSwarmEffort(nextVal);
      },
      onSliderDragState,
      runtimeState: sliderRuntimeState,
      registerSliderHandle
    });

    const codingTone = hasCodingWarning
      ? "neutral"
      : resolvePixelToneForVendor(codingPreview.providerId || codingPreview.model || "gemini");
    const isCodingFocused = st.focusedStage === "coding";

    const step4Card = el(
      "div",
      {
        id: "stage-card-coding",
        className: `section-card stage-card stage-coding omt-group${isCodingFocused ? " is-focused hw-reticle-host" : ""}`
      },
      isCodingFocused ? buildCornerReticles(doc, { tone: hasCodingWarning ? "danger" : "accent" }) : null,
      el(
        "div",
        { className: "stage-card-head omt-tile omt-stage-head-tile" },
        buildPixelMosaicTail(doc, codingTone, { seed: 23, cols: 14, rows: 6 }),
        el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
        el(
          "div",
          { className: "stage-title-group omt-tile-front" },
          el("span", { className: "badge teal", textContent: "Step 4" }),
          el("span", { className: "section-title", textContent: "Swarm 并行编码" }),
          codingStatusBadge,
          !hasCodingWarning && isExternalCoding && codingPreview.model
            ? el("span", {
                className: "badge blue",
                textContent: formatModelOptionLabel({
                  id: codingPreview.model,
                  alias: codingPreview.modelAlias,
                  effort: codingPreview.effort
                })
              })
            : null
        ),
        codingResetBtn ? el("div", { className: "omt-tile-front" }, codingResetBtn) : null
      ),
      el(
        "div",
        { className: "field-group" },
        el("span", { className: "field-label", textContent: "写代码子模型与推理等级" }),
        codingPickerNode
      ),
      codingRouteBar
    );

    const step5Card = renderReviewStageCard(
      st,
      "code",
      "Step 5",
      "代码审核",
      registerSliderHandle
    );

    const policyNote = el(
      "div",
      { className: "policy-note" },
      "修改后即刻对",
      el("strong", { textContent: "尚未执行的下一步" }),
      "生效，已完成的轮次不回退。"
    );

    return el(
      "div",
      { className: "cc-panel-body" },
      topologyRail,
      step3Card,
      step4Card,
      step5Card,
      policyNote
    );
  };
}
