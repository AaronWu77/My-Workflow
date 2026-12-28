import { DEFAULT_PROVIDER_PRESETS } from "./constants.js";
import { engineBadgeMeta, formatModelOptionLabel, probeCapabilitySummary } from "./format.js";
import { buildPixelMosaicTail, buildPxIcon, resolvePixelToneForVendor } from "../visual-primitives.js";

export function createProvidersRenderer({
  el,
  doc = document,
  controller,
  openProviderEditorDialog,
  openDeleteProviderDialog,
  onAfterError = () => {}
}) {
  function renderStandaloneRuntimeCard(st) {
    const snap = st.usageSnapshot;
    const cat = st.codexCatalog;

    if (!snap) {
      const catDefault = cat.defaultProvider;
      const catRoute = cat.providers.find((p) => p.id === catDefault);
      return el(
        "div",
        { className: "section-card omt-group" },
        el(
          "div",
          { className: "section-head-row" },
          el("div", { className: "section-title", textContent: "全局默认模型与运行参数" }),
          el(
            "button",
            {
              type: "button",
              className: `btn hw-key${st.usageLoading ? " is-spinning" : ""}`,
              "data-focus-key": "runtime:refresh",
              disabled: st.usageLoading,
              onclick: () => void controller.refreshUsage({ forceRefresh: false })
            },
            buildPxIcon(doc, "refresh", { size: 11 }),
            st.usageLoading ? "读取中…" : "读取运行时"
          )
        ),
        el("div", {
          className: "stage-subtitle",
          textContent: `作用于当前全局默认线路「${catRoute?.label || catDefault}」及独立 /codex-* 命令`
        }),
        st.runtimeSaveError
          ? el("div", { className: "preview-warning", textContent: st.runtimeSaveError })
          : null,
        st.usageError
          ? el("div", { className: "preview-warning", textContent: st.usageError })
          : el("div", {
              className: "empty-hint",
              textContent: st.usageLoading ? "正在读取全局默认模型与运行参数…" : "尚未读取到全局运行参数，请点击右上角读取"
            })
      );
    }

    const defaultId = snap.defaultProvider;
    const defaultRoute =
      snap.providers.find((p) => p.id === defaultId) || cat.providers.find((p) => p.id === defaultId);
    if (!defaultRoute) {
      throw new Error(`Default provider "${defaultId}" not found in catalog.`);
    }
    const oauth = defaultRoute.auth === "chatgpt_oauth";
    const modelOpts = oauth
      ? [
          { val: "gpt-6.3-astra", label: formatModelOptionLabel({ id: "gpt-6.3-astra", alias: "astra" }) },
          { val: "gpt-6.2-sol", label: formatModelOptionLabel({ id: "gpt-6.2-sol", alias: "sol" }) }
        ]
      : defaultRoute.models.map((m) => ({
          val: m.alias,
          label: formatModelOptionLabel(m)
        }));

    const runtimeSettings = snap.settings;
    const savedPm = oauth ? null : runtimeSettings.providerModels?.[defaultRoute.id];
    const pickActive = (pref) => {
      if (oauth) return pref;
      const hit = modelOpts.find((o) => o.val === pref);
      return hit ? hit.val : modelOpts[0]?.val || "";
    };
    const activeTask = pickActive(oauth ? runtimeSettings.taskModel : savedPm?.taskModel);
    const activeReview = pickActive(oauth ? runtimeSettings.reviewModel : savedPm?.reviewModel);
    const activeEffort = oauth
      ? runtimeSettings.defaultEffort
      : savedPm?.defaultEffort && savedPm.defaultEffort !== "follow"
        ? savedPm.defaultEffort
        : "follow";
    const effortOpts = oauth
      ? cat.efforts.map((ef) => ({ val: ef, label: ef }))
      : [
          { val: "follow", label: "跟随所选模型默认强度（默认）" },
          ...cat.efforts.map((ef) => ({ val: ef, label: ef }))
        ];
    const streamOnly = runtimeSettings.transportMode === "stream-only";

    return el(
      "div",
      { className: "section-card omt-group" },
      el(
        "div",
        { className: "section-head-row" },
        el("div", { className: "section-title", textContent: "全局默认模型与运行参数" }),
        el(
          "button",
          {
            type: "button",
            className: `btn hw-key${st.usageLoading ? " is-spinning" : ""}`,
            "data-focus-key": "runtime:refresh",
            disabled: st.usageLoading,
            onclick: () => void controller.refreshUsage({ forceRefresh: false })
          },
          buildPxIcon(doc, "refresh", { size: 11 }),
          st.usageLoading ? "读取中…" : "读取运行时"
        )
      ),
      el("div", {
        className: "stage-subtitle",
        textContent: `作用于当前全局默认线路「${defaultRoute?.label || defaultId}」及独立 /codex-* 命令`
      }),
      st.runtimeSaveError ? el("div", { className: "preview-warning", textContent: st.runtimeSaveError }) : null,
      st.usageError ? el("div", { className: "preview-warning", textContent: st.usageError }) : null,
      el(
        "div",
        { className: "field-group" },
        el("label", { for: "cc-runtime-task-model", className: "field-label", textContent: `Task 默认模型 (${defaultRoute?.label || defaultId})` }),
        el(
          "select",
          {
            id: "cc-runtime-task-model",
            className: "select-input",
            "data-focus-key": "runtime:taskModel",
            disabled: st.runtimeSaving || modelOpts.length === 0,
            onchange: (e) => void controller.saveRuntimeSettings({ provider: defaultRoute?.id, taskModel: e.target.value })
          },
          modelOpts.map((o) => el("option", { value: o.val, textContent: o.label, selected: activeTask === o.val }))
        )
      ),
      el(
        "div",
        { className: "field-group" },
        el("label", { for: "cc-runtime-review-model", className: "field-label", textContent: `Review 默认模型 (${defaultRoute?.label || defaultId})` }),
        el(
          "select",
          {
            id: "cc-runtime-review-model",
            className: "select-input",
            "data-focus-key": "runtime:reviewModel",
            disabled: st.runtimeSaving || modelOpts.length === 0,
            onchange: (e) => void controller.saveRuntimeSettings({ provider: defaultRoute?.id, reviewModel: e.target.value })
          },
          modelOpts.map((o) => el("option", { value: o.val, textContent: o.label, selected: activeReview === o.val }))
        )
      ),
      el(
        "div",
        { className: "field-group" },
        el("label", { for: "cc-runtime-effort", className: "field-label", textContent: "默认思考强度 (Effort)" }),
        el(
          "select",
          {
            id: "cc-runtime-effort",
            className: "select-input",
            "data-focus-key": "runtime:effort",
            disabled: st.runtimeSaving,
            onchange: (e) => void controller.saveRuntimeSettings({ provider: defaultRoute.id, defaultEffort: e.target.value })
          },
          effortOpts.map((o) =>
            el("option", { value: o.val, textContent: o.label, selected: activeEffort === o.val })
          )
        )
      ),
      el(
        "div",
        { className: "runtime-toggle-row" },
        el("button", {
          type: "button",
          className: `toggle-pill ${streamOnly ? "" : "on"}`,
          "data-focus-key": "runtime:transport",
          disabled: st.runtimeSaving,
          textContent: streamOnly ? "传输: 仅 Stream" : "传输: WS 优先 (失败回退 Stream)",
          onclick: () =>
            void controller.saveRuntimeSettings({
              provider: defaultRoute?.id,
              transportMode: streamOnly ? "ws-first" : "stream-only"
            })
        }),
        el("button", {
          type: "button",
          className: `toggle-pill ${runtimeSettings.antiDefensive ? "on" : ""}`,
          "data-focus-key": "runtime:antidef",
          disabled: st.runtimeSaving,
          textContent: `反防御 ${runtimeSettings.antiDefensive ? "ON" : "OFF"}`,
          onclick: () =>
            void controller.saveRuntimeSettings({
              provider: defaultRoute?.id,
              antiDefensive: !Boolean(runtimeSettings.antiDefensive)
            })
        }),
        el("button", {
          type: "button",
          className: `toggle-pill ${runtimeSettings.mergeRemote ? "teal-on" : ""}`,
          "data-focus-key": "runtime:remote",
          disabled: st.runtimeSaving || !runtimeSettings.remoteHost,
          title: runtimeSettings.remoteHost || "未配置 remoteHost",
          textContent: `远端合并 ${runtimeSettings.mergeRemote ? "ON" : "OFF"}`,
          onclick: () =>
            void controller.saveRuntimeSettings({
              provider: defaultRoute?.id,
              mergeRemote: !Boolean(runtimeSettings.mergeRemote)
            })
        })
      )
    );
  }

  function renderCompactModelLines(merged, st) {
    const models = merged.models;
    if (!Array.isArray(models) || models.length === 0) {
      return el("div", { className: "provider-model-empty", textContent: "模型: 无" });
    }
    const isOAuth = merged.auth === "chatgpt_oauth";
    const oauthDefaultEffort =
      st.codexCatalog?.configuredDefaultEffort ?? st.codexCatalog?.defaultEffort ?? null;
    const isDisabled = isOAuth ? Boolean(st.runtimeSaving) : Boolean(st.providerBusy);
    return el(
      "div",
      { className: "provider-models-list" },
      models.map((m) => {
        const efforts = Array.isArray(m.efforts)
          ? m.efforts
          : typeof m.effort === "string"
            ? [m.effort]
            : [];
        const activeEffort = isOAuth ? (oauthDefaultEffort ?? m.effort) : m.effort;
        const defaultLabel = efforts.length === 0 || !activeEffort ? "未传" : `默认 ${activeEffort}`;
        const showAlias = Boolean(m.alias && m.alias !== m.id);
        return el(
          "div",
          { className: "provider-model-line" },
          el(
            "div",
            { className: "provider-model-ident" },
            el("span", { className: "provider-model-id", textContent: m.id }),
            showAlias ? el("span", { className: "provider-model-alias", textContent: m.alias }) : null
          ),
          el(
            "div",
            { className: "provider-model-efforts" },
            efforts.length > 0
              ? efforts.map((ef) => {
                  const isActive = activeEffort === ef;
                  return el("button", {
                    type: "button",
                    className: `effort-chip${isActive ? " is-default" : ""}`,
                    "data-focus-key": `provider:effort:${merged.id}:${m.alias}:${ef}`,
                    "aria-pressed": isActive ? "true" : "false",
                    title: "点击设为默认强度",
                    disabled: isDisabled,
                    textContent: ef,
                    onclick: () => {
                      if (isActive) return;
                      void controller.setProviderModelDefaultEffort(merged.id, m.alias, ef);
                    }
                  });
                })
              : null,
            el("span", {
              className: `provider-model-default${efforts.length === 0 ? " is-none" : ""}`,
              textContent: defaultLabel
            })
          )
        );
      })
    );
  }

  return function renderProvidersPanel(st) {
    const providers = st.codexCatalog?.providers || [];
    const defaultId = st.codexCatalog?.defaultProvider;
    const presets = st.providerPresets || DEFAULT_PROVIDER_PRESETS;
    const snapshotProviders = st.usageSnapshot?.providers || [];

    const privacyNotice = el("p", {
      className: "privacy-notice",
      textContent: "第三方 API 线路仅发送只读代码片段/Diff，密钥仅存本地 0600 凭据库。"
    });

    const presetCard = el(
      "div",
      { className: "section-card omt-group omt-group-alt" },
      el(
        "div",
        { className: "section-head-row" },
        el("div", { className: "section-title", textContent: "一键接入预设线路" }),
        el(
          "button",
          {
            type: "button",
            className: "btn primary hw-key",
            "data-focus-key": "provider:new",
            onclick: () => openProviderEditorDialog(null)
          },
          buildPxIcon(doc, "plus", { size: 10 }),
          "新增自定义线路"
        )
      ),
      el(
        "div",
        { className: "preset-grid" },
        presets.map((preset) =>
          el("button", {
            type: "button",
            className: "btn hw-key",
            "data-focus-key": `preset:${preset.id}`,
            textContent: preset.label,
            onclick: () => {
              const existing = providers.find((p) => p.id === preset.id);
              const snapMatch = snapshotProviders.find((p) => p.id === preset.id);
              openProviderEditorDialog(
                existing
                  ? {
                      ...snapMatch,
                      ...existing,
                      ...(snapMatch
                        ? {
                            keyConfigured: snapMatch.keyConfigured,
                            maskedKey: snapMatch.maskedKey,
                            adminKeyConfigured: snapMatch.adminKeyConfigured,
                            maskedAdminKey: snapMatch.maskedAdminKey
                          }
                        : {})
                    }
                  : null,
                preset
              );
            }
          })
        )
      ),
      st.providerNotice
        ? el("div", { className: "policy-note", role: "status", textContent: st.providerNotice })
        : null
    );

    const providerErrorBanner = st.providerError
      ? el(
          "div",
          { className: "error-banner", role: "alert" },
          el("div", { className: "error-banner-title", textContent: "线路操作失败" }),
          el("div", { className: "error-banner-msg", textContent: st.providerError })
        )
      : null;

    const providerList = el(
      "div",
      { className: "provider-list" },
      providers.map((p) => {
        const snapP = snapshotProviders.find((sp) => sp.id === p.id);
        const merged = snapP
          ? {
              ...snapP,
              ...p,
              keyConfigured: snapP.keyConfigured,
              maskedKey: snapP.maskedKey,
              adminKeyConfigured: snapP.adminKeyConfigured,
              maskedAdminKey: snapP.maskedAdminKey
            }
          : p;
        const isDefault = merged.id === defaultId;
        const isOAuth = merged.auth === "chatgpt_oauth";
        const eng = engineBadgeMeta(merged);
        const testRes = st.providerTestResults[merged.id];
        const keyText = isOAuth
          ? "OAuth 登录"
          : merged.keyConfigured
            ? `Key ${merged.maskedKey || "••••"}`
            : "未暴露 Key（点击编辑配置）";
        const metaLine = [merged.baseUrl, keyText].filter(Boolean).join(" · ");

        const tone = resolvePixelToneForVendor(`${merged.id || ""} ${merged.label || ""} ${merged.baseUrl || ""}`);
        const cardSeed = Array.from(String(merged.id || "p")).reduce((acc, ch) => acc + ch.charCodeAt(0), 11);

        return el(
          "article",
          { className: "provider-card omt-tile", "data-provider-id": merged.id },
          buildPixelMosaicTail(doc, tone, { seed: cardSeed, cols: 16, rows: 7 }),
          el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
          el(
            "div",
            { className: "provider-card-head omt-tile-front" },
            el(
              "div",
              { className: "provider-card-title" },
              el("span", {
                className: `hw-status-led${isDefault ? " is-ok" : merged.keyConfigured || isOAuth ? " is-active" : ""}`,
                "aria-hidden": "true"
              }),
              el("span", { textContent: merged.label || merged.id }),
              el("span", { className: "badge", textContent: merged.id }),
              isDefault ? el("span", { className: "badge accent", textContent: "默认" }) : null,
              el("span", { className: eng.cls, textContent: eng.text })
            )
          ),
          el(
            "div",
            { className: "provider-card-meta omt-tile-front" },
            el("div", { className: "provider-card-subline", title: metaLine, textContent: metaLine }),
            el("div", { textContent: `模型 (${merged.models?.length || 0})` }),
            renderCompactModelLines(merged, st)
          ),
          testRes
            ? el("div", {
                className: `probe-result omt-tile-front ${testRes.ok ? "ok" : "err"}`,
                textContent: probeCapabilitySummary(testRes)
              })
            : null,
          el(
            "div",
            { className: "provider-card-actions omt-tile-front" },
            el("button", {
              type: "button",
              className: "btn hw-key",
              "data-focus-key": `provider:default:${merged.id}`,
              disabled: isDefault || st.providerBusy,
              textContent: isDefault ? "当前默认" : "设为默认",
              onclick: () => void controller.setDefaultProvider(merged.id)
            }),
            el("button", {
              type: "button",
              className: "btn hw-key",
              "data-focus-key": `provider:test:${merged.id}`,
              disabled: st.providerBusy,
              textContent: "测试连通性",
              onclick: () =>
                void controller.testProviderConnection(merged.id).catch((err) => {
                  controller.state.providerError = err?.message || "测试连通性失败";
                  onAfterError();
                })
            }),
            !isOAuth
              ? el("button", {
                  type: "button",
                  className: "btn hw-key",
                  "data-focus-key": `provider:edit:${merged.id}`,
                  disabled: st.providerBusy,
                  textContent: "编辑 / 配 Key",
                  onclick: () => openProviderEditorDialog(merged)
                })
              : null,
            !isOAuth && merged.id !== "chatgpt"
              ? el("button", {
                  type: "button",
                  className: "btn danger hw-key",
                  "data-focus-key": `provider:delete:${merged.id}`,
                  disabled: st.providerBusy,
                  textContent: "删除",
                  onclick: () => openDeleteProviderDialog(merged)
                })
              : null
          )
        );
      })
    );

    return el(
      "div",
      { className: "cc-panel-body" },
      providerErrorBanner,
      renderStandaloneRuntimeCard(st),
      presetCard,
      providerList,
      privacyNotice
    );
  };
}
