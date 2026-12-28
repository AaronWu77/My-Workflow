import {
  CANONICAL_EFFORTS,
  getKnownEndpointCapabilities,
  normalizeModelEfforts,
  resolveEndpointWireMapping,
  suggestModelEfforts,
  validateSelectableEfforts
} from "../../../scripts/lib/model-capabilities.mjs";
import { buildPxIcon } from "../visual-primitives.js";
import { probeCapabilitySummary } from "./format.js";

function suggestUniqueModelAlias(existingAliases, modelId) {
  const used = new Set(
    [...existingAliases].map((a) => String(a || "").trim()).filter(Boolean)
  );
  const rawId = String(modelId || "").trim();
  if (!rawId) return "";
  let base = rawId.replace(/[^a-zA-Z0-9._:/-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!base || base === "follow") base = "model";
  const primary = base.slice(0, 128);
  if (!used.has(primary)) return primary;
  let idx = 2;
  while (true) {
    const suffix = `-${idx}`;
    const stem = base.slice(0, Math.max(1, 128 - suffix.length));
    const cand = `${stem}${suffix}`;
    if (!used.has(cand)) return cand;
    idx += 1;
  }
}

function resolveInitialRowEfforts(m) {
  if (Array.isArray(m?.efforts)) {
    return normalizeModelEfforts(m.efforts);
  }
  if (typeof m?.effort === "string" && CANONICAL_EFFORTS.includes(m.effort)) {
    return [m.effort];
  }
  return [];
}

/**
 * Create dialog openers (Delete Provider + DSH 1-row-per-model Provider Editor)
 * bound to a renderer's DOM factory, document, and controller.
 */
export function createDialogs({ el, doc, rootEl, controller, onAfterError = () => {} }) {
  let activeDialog = null;
  let dialogSeq = 0;

  function closeActiveDialog() {
    if (activeDialog) {
      if (activeDialog.open && typeof activeDialog.close === "function") {
        activeDialog.close();
      }
      activeDialog.remove?.();
      activeDialog = null;
    }
  }

  function showModalDialog(dialogNode) {
    closeActiveDialog();
    activeDialog = dialogNode;
    const mountTarget = doc.body || rootEl;
    mountTarget.append(dialogNode);
    dialogNode.showModal();
  }

  function openDeleteProviderDialog(provider) {
    const titleId = `del-title-${provider.id}`;
    let dialog;
    const cancelBtn = el("button", {
      type: "submit",
      value: "cancel",
      className: "btn hw-key",
      autofocus: true,
      textContent: "取消"
    });
    const confirmBtn = el("button", {
      type: "submit",
      value: "confirm",
      className: "btn danger hw-key",
      textContent: "确认删除"
    });
    const form = el(
      "form",
      { method: "dialog", className: "dialog-form" },
      el("div", {
        className: "policy-note",
        textContent: `将永久删除线路「${provider.label} (${provider.id})」及其 0600 本地密钥，并把引用该线路的流程覆盖自动回退为跟随默认。`
      }),
      el("div", { className: "dialog-foot" }, cancelBtn, confirmBtn)
    );
    dialog = el(
      "dialog",
      {
        className: "cc-dialog",
        "aria-labelledby": titleId
      },
      el(
        "div",
        { className: "dialog-head" },
        el("h1", { id: titleId, className: "dialog-title", textContent: `删除线路 · ${provider.label}` })
      ),
      form
    );
    const onClose = () => {
      const action = dialog.returnValue;
      dialog.returnValue = "";
      dialog.remove?.();
      if (activeDialog === dialog) activeDialog = null;
      if (action === "confirm") {
        void controller.deleteProvider(provider.id).catch((err) => {
          controller.state.providerNotice = err?.message || "删除线路失败";
          onAfterError();
        });
      }
    };
    if (typeof dialog.addEventListener === "function") {
      dialog.addEventListener("close", onClose);
    } else {
      dialog.onclose = onClose;
    }
    showModalDialog(dialog);
  }

  function openProviderEditorDialog(saved, preset = null) {
    const initial = saved || preset || null;
    const isEdit = Boolean(saved);
    const st = controller.state;
    const dlgUid = `provider-dlg-${++dialogSeq}`;
    const titleId = `${dlgUid}-title-${initial?.id || "new"}`;
    const chatgptModels =
      st.codexCatalog?.providers?.find((p) => p.id === "chatgpt")?.models || [
        { alias: "sol", id: "gpt-6.2-sol", efforts: [...CANONICAL_EFFORTS], effort: "high" },
        { alias: "astra", id: "gpt-6.3-astra", efforts: [...CANONICAL_EFFORTS], effort: "high" }
      ];
    let rowSeq = 0;

    const labelId = `${dlgUid}-label`;
    const idFieldId = `${dlgUid}-id`;
    const aliasesId = `${dlgUid}-aliases`;
    const baseUrlId = `${dlgUid}-baseUrl`;
    const apiKeyId = `${dlgUid}-apiKey`;
    const adminKeyId = `${dlgUid}-adminKey`;
    const wireApiId = `${dlgUid}-wireApi`;
    const retryPolicyId = `${dlgUid}-retryPolicy`;

    const labelInput = el("input", {
      id: labelId,
      type: "text",
      name: "label",
      className: "text-input",
      required: true,
      autofocus: true,
      value: initial?.label || ""
    });
    const idInput = el("input", {
      id: idFieldId,
      type: "text",
      name: "id",
      className: "text-input",
      required: true,
      readOnly: isEdit,
      pattern: "[a-z][a-z0-9_-]*",
      autocorrect: "off",
      autocapitalize: "none",
      spellcheck: "false",
      value: initial?.id || ""
    });
    const aliasesInput = el("input", {
      id: aliasesId,
      type: "text",
      name: "aliases",
      className: "text-input",
      autocorrect: "off",
      autocapitalize: "none",
      spellcheck: "false",
      value: Array.isArray(saved?.aliases) ? saved.aliases.join(", ") : ""
    });
    const baseUrlInput = el("input", {
      id: baseUrlId,
      type: "url",
      name: "baseUrl",
      className: "text-input",
      required: true,
      placeholder: "https://api.deepseek.com/v1",
      autocorrect: "off",
      autocapitalize: "none",
      spellcheck: "false",
      value: initial?.baseUrl || ""
    });
    const apiKeyInput = el("input", {
      id: apiKeyId,
      type: "password",
      name: "apiKey",
      className: "text-input",
      autocomplete: "new-password",
      autocorrect: "off",
      autocapitalize: "none",
      spellcheck: "false"
    });
    const apiKeyHint = el("small", { className: "preview-meta", textContent: "" });
    const adminKeyInput = el("input", {
      id: adminKeyId,
      type: "password",
      name: "adminKey",
      className: "text-input",
      autocomplete: "new-password",
      autocorrect: "off",
      autocapitalize: "none",
      spellcheck: "false"
    });
    const adminKeyHint = el("small", { className: "preview-meta", textContent: "" });
    const adminWrap = el(
      "div",
      { className: "field-group wide" },
      el("label", { for: adminKeyId, className: "field-label", textContent: "Admin Key（可选，仅官方 OpenAI 账单）" }),
      adminKeyInput,
      adminKeyHint
    );
    const wireSelect = el(
      "select",
      { id: wireApiId, name: "wireApi", className: "select-input" },
      el("option", { value: "chat", textContent: "OpenAI Chat Completions (原生 HTTP)", selected: (initial?.wireApi || "chat") === "chat" }),
      el("option", { value: "responses", textContent: "OpenAI Responses (Codex CLI)", selected: initial?.wireApi === "responses" })
    );
    const retrySelect = el(
      "select",
      { id: retryPolicyId, name: "retryPolicy", className: "select-input" },
      el("option", { value: "default", textContent: "默认重试", selected: (initial?.retryPolicy || "default") === "default" }),
      el("option", { value: "none", textContent: "不重试", selected: initial?.retryPolicy === "none" }),
      el("option", { value: "aggressive", textContent: "积极重试", selected: initial?.retryPolicy === "aggressive" })
    );

    const modelListEl = el("div", { className: "provider-list" });
    const pickerEl = el("div", { className: "model-picker", hidden: true });
    const outputEl = el("output", { className: "dialog-output", "aria-live": "polite", textContent: "" });

    function getCurrentEngine() {
      return wireSelect.value === "chat" ? "native_http_chat" : "codex_cli";
    }

    function getRowCapabilityArgs(modelId) {
      return {
        engine: getCurrentEngine(),
        baseUrl: baseUrlInput.value.trim(),
        model: String(modelId || "").trim()
      };
    }

    function syncAllRowsCapabilities() {
      for (const row of [...modelListEl.children]) {
        row._fields?.syncEffortsUi?.();
      }
    }

    function syncKeyHints() {
      const normalizedUrl = baseUrlInput.value.trim().replace(/\/+$/, "");
      const sameUrl = saved && normalizedUrl === (saved.baseUrl || "");
      apiKeyInput.placeholder = sameUrl && saved.keyConfigured ? saved.maskedKey || "已配置" : "sk-••••";
      apiKeyHint.textContent = sameUrl && saved.keyConfigured ? "留空则保留已保存的 0600 密钥" : "";
      adminWrap.hidden = normalizedUrl !== "https://api.openai.com/v1";
      adminKeyInput.placeholder = sameUrl && saved.adminKeyConfigured ? saved.maskedAdminKey || "已配置" : "sk-admin-••••";
      adminKeyHint.textContent = sameUrl && saved.adminKeyConfigured ? "留空则保留已保存的 Admin Key" : "";
      syncAllRowsCapabilities();
    }
    baseUrlInput.oninput = syncKeyHints;
    wireSelect.onchange = syncAllRowsCapabilities;
    syncKeyHints();

    function appendModelRow(m) {
      const idx = ++rowSeq;
      const aliasId = `${dlgUid}-m-${idx}-alias`;
      const upstreamId = `${dlgUid}-m-${idx}-upstream`;
      const effortId = `${dlgUid}-m-${idx}-effort`;
      const hintId = `${dlgUid}-m-${idx}-hint`;

      const aliasField = el("input", {
        id: aliasId,
        type: "text",
        name: "alias",
        className: "text-input",
        required: true,
        autocorrect: "off",
        autocapitalize: "none",
        spellcheck: "false",
        value: m.alias || ""
      });
      const idField = el("input", {
        id: upstreamId,
        type: "text",
        name: "upstream",
        className: "text-input",
        required: true,
        autocorrect: "off",
        autocapitalize: "none",
        spellcheck: "false",
        value: m.id || ""
      });
      const effField = el("select", {
        id: effortId,
        name: "effort",
        className: "select-input",
        "aria-describedby": hintId
      });
      const hintEl = el("small", {
        id: hintId,
        className: "effort-hint",
        textContent: ""
      });

      const initialEfforts = new Set(resolveInitialRowEfforts(m));
      let preferredDefault = typeof m?.effort === "string" ? m.effort : null;

      const effortChecks = CANONICAL_EFFORTS.map((ef) => {
        const cb = el("input", {
          type: "checkbox",
          name: "efforts",
          value: ef,
          checked: initialEfforts.has(ef),
          onchange: () => {
            if (cb.checked && !preferredDefault) {
              preferredDefault = ef;
            }
            syncEffortsUi();
          }
        });
        const pillLabel = el(
          "label",
          { className: "effort-pill" },
          cb,
          el("span", { textContent: ef })
        );
        return { ef, cb, pillLabel };
      });

      const getCheckedEfforts = () =>
        effortChecks.filter((item) => item.cb.checked).map((item) => item.ef);

      const syncEffortsUi = () => {
        const capArgs = getRowCapabilityArgs(idField.value);
        const caps = getKnownEndpointCapabilities(capArgs);
        const unsupported = [];
        const mappedNotes = [];

        for (const item of effortChecks) {
          const mapped = caps.known
            ? resolveEndpointWireMapping({ ...capArgs, effort: item.ef })
            : item.ef;
          const isUnsupported = caps.known && mapped === null;
          item.cb.disabled = isUnsupported;
          if (isUnsupported) {
            item.pillLabel.className = "effort-pill is-disabled";
            item.pillLabel.setAttribute("title", `当前端点不支持 ${item.ef}`);
            unsupported.push(item.ef);
          } else {
            item.pillLabel.className = item.cb.checked ? "effort-pill is-checked" : "effort-pill";
            if (caps.known && mapped !== item.ef) {
              item.pillLabel.setAttribute("title", `实际传输为 ${mapped}`);
              if (item.cb.checked) mappedNotes.push(`${item.ef}→${mapped}`);
            } else {
              item.pillLabel.removeAttribute?.("title");
            }
          }
        }

        const checked = getCheckedEfforts();
        const currentSel = effField.value || preferredDefault;
        if (checked.length === 0) {
          effField.disabled = true;
          effField.replaceChildren(
            el("option", { value: "", textContent: "未传推理参数", selected: true })
          );
          effField.value = "";
        } else {
          effField.disabled = false;
          const nextDefault = checked.includes(currentSel)
            ? currentSel
            : checked.includes("high")
              ? "high"
              : checked[0];
          preferredDefault = nextDefault;
          effField.replaceChildren(
            ...checked.map((ef) =>
              el("option", { value: ef, textContent: ef, selected: ef === nextDefault })
            )
          );
          effField.value = nextDefault;
        }

        const parts = [];
        if (checked.length === 0) {
          parts.push("未传推理参数");
        }
        if (mappedNotes.length > 0) {
          parts.push(`映射: ${mappedNotes.join(", ")}`);
        }
        if (unsupported.length > 0) {
          parts.push(`当前端点不支持: ${unsupported.join(", ")}`);
        }
        hintEl.textContent = parts.join(" · ");
      };

      effField.onchange = () => {
        if (effField.value) preferredDefault = effField.value;
      };

      const suggestBtn = el("button", {
        type: "button",
        className: "btn btn-sm hw-key",
        textContent: "自动推荐",
        onclick: () => {
          const capArgs = getRowCapabilityArgs(idField.value);
          const suggested = suggestModelEfforts(capArgs);
          const suggestedSet = new Set(suggested);
          for (const item of effortChecks) {
            item.cb.checked = suggestedSet.has(item.ef);
          }
          preferredDefault = suggested.length === 0
            ? null
            : suggested.includes("high")
              ? "high"
              : suggested[0];
          syncEffortsUi();
          outputEl.textContent = suggested.length > 0
            ? `已为 ${capArgs.model || "模型"} 推荐思考强度: ${suggested.join(", ")}`
            : `未识别 ${capArgs.model || "该模型"} 的端点能力，已清空推理参数（可手动勾选）`;
        }
      });

      let row;
      const removeBtn = el(
        "button",
        {
          type: "button",
          className: "btn hw-key sq sm danger",
          onclick: () => row.remove()
        },
        buildPxIcon(doc, "close", { size: 10 })
      );

      const syncRowAriaLabels = () => {
        const name = aliasField.value.trim() || idField.value.trim() || "未命名";
        suggestBtn.setAttribute("aria-label", `为模型 ${name} 自动推荐思考强度`);
        removeBtn.setAttribute("aria-label", `移除模型 ${name}`);
      };
      aliasField.oninput = syncRowAriaLabels;
      idField.oninput = () => {
        syncRowAriaLabels();
        syncEffortsUi();
      };

      const effortFieldset = el(
        "fieldset",
        { className: "effort-pills" },
        el("legend", { className: "effort-legend", textContent: "支持的思考强度" }),
        el(
          "div",
          { className: "effort-pills-row" },
          effortChecks.map((item) => item.pillLabel),
          suggestBtn
        ),
        hintEl
      );

      row = el(
        "div",
        { className: "model-row" },
        el(
          "div",
          { className: "model-row-main" },
          el("div", { className: "field-group" }, el("label", { for: aliasId, className: "field-label", textContent: "别名" }), aliasField),
          el("div", { className: "field-group" }, el("label", { for: upstreamId, className: "field-label", textContent: "上游模型 ID" }), idField),
          el("div", { className: "field-group" }, el("label", { for: effortId, className: "field-label", textContent: "默认强度" }), effField),
          el("div", { className: "model-row-actions" }, removeBtn)
        ),
        effortFieldset
      );

      row._fields = {
        aliasField,
        idField,
        effField,
        effortChecks,
        effortFieldset,
        hintEl,
        suggestBtn,
        removeBtn,
        getCheckedEfforts,
        syncEffortsUi
      };
      syncRowAriaLabels();
      syncEffortsUi();
      modelListEl.append(row);
      return row;
    }

    const seedModels = initial?.models?.length ? initial.models : chatgptModels;
    seedModels.forEach((m) => appendModelRow(m));

    function readDraftPayload() {
      const firstModel = modelListEl.children[0]?._fields?.idField?.value?.trim();
      return {
        id: idInput.value.trim() || "draft",
        draft: {
          baseUrl: baseUrlInput.value.trim(),
          wireApi: wireSelect.value,
          retryPolicy: retrySelect.value,
          ...(apiKeyInput.value.trim() ? { apiKey: apiKeyInput.value.trim() } : {}),
          ...(firstModel ? { probeModel: firstModel } : {})
        }
      };
    }

    let dialog;
    const actionButtons = [];
    async function runModalAction(fn) {
      actionButtons.forEach((b) => {
        b.disabled = true;
      });
      outputEl.textContent = "处理中…";
      try {
        await fn();
      } catch (err) {
        outputEl.textContent = err?.message || "操作失败";
      } finally {
        actionButtons.forEach((b) => {
          b.disabled = false;
        });
      }
    }

    const closeBtn = el(
      "button",
      {
        type: "button",
        className: "btn hw-key sq",
        "aria-label": "关闭",
        title: "关闭",
        onclick: () => dialog.close("cancel")
      },
      buildPxIcon(doc, "close", { size: 12 })
    );
    const fetchBtn = el("button", {
      type: "button",
      className: "btn hw-key",
      textContent: "获取可用模型",
      onclick: () =>
        void runModalAction(async () => {
          const { id, draft } = readDraftPayload();
          const models = await controller.fetchProviderModels(id, draft);
          const existingIds = new Set(
            [...modelListEl.children]
              .map((r) => r._fields.idField.value.trim())
              .filter(Boolean)
          );

          const checkboxes = models.map((modelId, idx) => {
            const cbId = `${dlgUid}-pick-${idx}`;
            const alreadyAdded = existingIds.has(modelId);
            const cb = el("input", {
              id: cbId,
              type: "checkbox",
              value: modelId,
              checked: false,
              disabled: alreadyAdded
            });
            const itemText = alreadyAdded ? `${modelId}（已添加）` : modelId;
            return {
              cb,
              itemNode: el(
                "div",
                { className: "model-picker-item" },
                cb,
                el("label", { for: cbId, textContent: itemText })
              )
            };
          });
          const addSelectedBtn = el("button", {
            type: "button",
            className: "btn primary hw-key",
            textContent: "添加选中模型",
            onclick: () => {
              const currentRows = [...modelListEl.children];
              const liveIds = new Set(
                currentRows.map((r) => r._fields.idField.value.trim()).filter(Boolean)
              );
              const existingAliases = new Set(
                currentRows.map((r) => r._fields.aliasField.value.trim()).filter(Boolean)
              );
              const engine = getCurrentEngine();
              const baseUrl = baseUrlInput.value.trim();
              for (const item of checkboxes) {
                if (!item.cb.checked) continue;
                const modelId = item.cb.value;
                if (liveIds.has(modelId)) continue;
                const suggested = suggestModelEfforts({ engine, baseUrl, model: modelId });
                const defaultEffort = suggested.length === 0
                  ? null
                  : suggested.includes("high")
                    ? "high"
                    : suggested[0];
                const alias = suggestUniqueModelAlias(existingAliases, modelId);
                liveIds.add(modelId);
                existingAliases.add(alias);
                appendModelRow({ alias, id: modelId, efforts: suggested, effort: defaultEffort });
              }
              pickerEl.hidden = true;
            }
          });
          pickerEl.hidden = false;
          pickerEl.replaceChildren(...checkboxes.map((c) => c.itemNode), addSelectedBtn);
          outputEl.textContent = `获取到 ${models.length} 个模型`;
        })
    });
    const resetModelsBtn = el("button", {
      type: "button",
      className: "btn hw-key",
      textContent: "恢复默认模型",
      onclick: () => {
        modelListEl.replaceChildren();
        (preset?.models || chatgptModels).forEach((m) => appendModelRow(m));
      }
    });
    const addModelBtn = el(
      "button",
      {
        type: "button",
        className: "btn hw-key",
        onclick: () => appendModelRow({ alias: "", id: "", efforts: [], effort: null })
      },
      buildPxIcon(doc, "plus", { size: 10 }),
      "添加模型"
    );
    const testBtn = el("button", {
      type: "button",
      className: "btn hw-key",
      textContent: "测试连通性",
      onclick: () =>
        void runModalAction(async () => {
          const { id, draft } = readDraftPayload();
          const res = await controller.testProviderConnection(id, draft);
          outputEl.textContent = probeCapabilitySummary(res);
        })
    });
    const saveBtn = el("button", {
      type: "submit",
      className: "btn primary hw-key",
      textContent: "保存线路"
    });
    actionButtons.push(fetchBtn, resetModelsBtn, addModelBtn, testBtn, saveBtn);

    function collectAndValidateModels() {
      const engine = getCurrentEngine();
      const baseUrl = baseUrlInput.value.trim();
      const seenIds = new Set();
      const seenAliases = new Set();
      const out = [];

      for (const row of [...modelListEl.children]) {
        const alias = row._fields.aliasField.value.trim();
        const modelId = row._fields.idField.value.trim();
        if (!alias || !modelId) {
          throw new Error("请填写每个模型的别名和上游模型 ID。");
        }
        if (seenIds.has(modelId)) {
          throw new Error(`上游模型 ID 重复：${modelId}（每个模型只需保留一行，可在行内多选思考强度）`);
        }
        if (seenAliases.has(alias)) {
          throw new Error(`模型别名重复：${alias}`);
        }
        seenIds.add(modelId);
        seenAliases.add(alias);

        const rawEfforts = row._fields.getCheckedEfforts();
        const efforts = validateSelectableEfforts({
          engine,
          baseUrl,
          model: modelId,
          efforts: rawEfforts
        });
        const chosenEffort = row._fields.effField.value;
        const effort = efforts.length === 0
          ? null
          : efforts.includes(chosenEffort)
            ? chosenEffort
            : efforts.includes("high")
              ? "high"
              : efforts[0];
        out.push({ alias, id: modelId, efforts, effort });
      }
      return out;
    }

    const form = el(
      "form",
      {
        className: "dialog-form",
        onsubmit: (ev) => {
          ev.preventDefault();
          void runModalAction(async () => {
            const models = collectAndValidateModels();
            const payload = {
              id: idInput.value.trim(),
              label: labelInput.value.trim(),
              aliases: aliasesInput.value
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
              baseUrl: baseUrlInput.value.trim(),
              wireApi: wireSelect.value,
              retryPolicy: retrySelect.value,
              models
            };
            if (apiKeyInput.value.trim()) payload.apiKey = apiKeyInput.value.trim();
            if (!adminWrap.hidden && adminKeyInput.value.trim()) payload.adminKey = adminKeyInput.value.trim();
            await controller.saveProvider(payload);
            apiKeyInput.value = "";
            adminKeyInput.value = "";
            dialog.close("saved");
          });
        }
      },
      el(
        "div",
        { className: "dialog-grid" },
        el("div", { className: "field-group" }, el("label", { for: labelId, className: "field-label", textContent: "显示名称" }), labelInput),
        el("div", { className: "field-group" }, el("label", { for: idFieldId, className: "field-label", textContent: "线路 ID" }), idInput),
        el("div", { className: "field-group wide" }, el("label", { for: aliasesId, className: "field-label", textContent: "线路别名（逗号分隔）" }), aliasesInput),
        el("div", { className: "field-group wide" }, el("label", { for: baseUrlId, className: "field-label", textContent: "Base URL" }), baseUrlInput),
        el("div", { className: "field-group wide" }, el("label", { for: apiKeyId, className: "field-label", textContent: "API Key" }), apiKeyInput, apiKeyHint),
        adminWrap,
        el("div", { className: "field-group" }, el("label", { for: wireApiId, className: "field-label", textContent: "API 协议" }), wireSelect),
        el("div", { className: "field-group" }, el("label", { for: retryPolicyId, className: "field-label", textContent: "重试策略" }), retrySelect)
      ),
      el("div", { className: "hw-px-rule", "aria-hidden": "true" }),
      el(
        "div",
        { className: "field-group" },
        el("div", { className: "field-label", textContent: "模型目录（每个模型一行，勾选支持的思考强度）" }),
        el("div", { className: "header-actions" }, fetchBtn, resetModelsBtn, addModelBtn),
        pickerEl,
        modelListEl
      ),
      outputEl,
      el("div", { className: "dialog-foot" }, testBtn, saveBtn)
    );

    dialog = el(
      "dialog",
      {
        className: "cc-dialog",
        "aria-labelledby": titleId
      },
      el(
        "div",
        { className: "dialog-head" },
        el("h1", { id: titleId, className: "dialog-title", textContent: isEdit ? `编辑线路 · ${saved.label}` : "新增 / 导入线路" }),
        closeBtn
      ),
      form
    );
    const onClose = () => {
      dialog.returnValue = "";
      dialog.remove?.();
      if (activeDialog === dialog) activeDialog = null;
    };
    if (typeof dialog.addEventListener === "function") {
      dialog.addEventListener("close", onClose);
    } else {
      dialog.onclose = onClose;
    }
    showModalDialog(dialog);
  }

  return {
    openDeleteProviderDialog,
    openProviderEditorDialog
  };
}
