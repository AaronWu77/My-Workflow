import { buildCornerReticles, buildDotGlyph, buildPixelMosaicTail } from "../visual-primitives.js";

function installModeLabel(mode) {
  if (mode === "git") return "Git 直接更新";
  if (mode === "tarball") return "安装包校验更新";
  if (mode === "uninstalled") return "未检测到安装";
  return mode || "未知模式";
}

/**
 * Collapsible GitHub Release Updater panel with strict 2-step inline confirmation.
 * Zero innerHTML: pure createElFactory DOM nodes + createElementNS pixel mosaic tail.
 */
export function createUpdaterRenderer({ el, doc, controller }) {
  return function renderUpdaterDrawer(st) {
    if (!st.updateDrawerOpen) return null;
    const info = st.updateInfo || null;
    const remote = info?.cachedRemote || info || {};
    const currentVersion = info?.currentVersion || "—";
    const latestVersion = info?.latestVersion ?? remote?.latestVersion ?? "—";
    const tagName = info?.tagName ?? remote?.tagName ?? "";
    const publishedAt = info?.publishedAt ?? remote?.publishedAt ?? "";
    const notesSummary = info?.notesSummary ?? remote?.notesSummary ?? "";
    const activeJobIds = Array.isArray(info?.activeJobIds) ? info.activeJobIds : [];
    const canApply = Boolean(info?.canApply);
    const canRecover = Boolean(info?.canRecover || (info?.pendingTransaction && activeJobIds.length === 0));
    const updateAvailable = Boolean(info?.updateAvailable);
    const checkFailed = info?.ok === false;

    const statusBadge = st.updateApplying
      ? el("span", { className: "badge blue", textContent: canRecover && !canApply ? "正在修复更新…" : "正在更新…" })
      : st.updateResult?.ok
        ? el("span", { className: "badge ok", textContent: "已完成更新" })
        : canRecover
          ? el("span", { className: "badge warn", textContent: "上次更新中断" })
          : updateAvailable
            ? el("span", { className: "badge accent", textContent: `发现 v${latestVersion}` })
            : checkFailed
              ? el("span", {
                  className: "badge warn",
                  textContent: info?.offline ? "离线 / 暂不可达" : "检查失败"
                })
              : info
                ? el("span", { className: "badge ok", textContent: "已是最新" })
                : null;

    const blockers = [];
    if (info?.pendingTransaction) {
      blockers.push("上次更新中途断开了，请先修复再继续更新。");
    }
    if (activeJobIds.length > 0) {
      blockers.push(`存在 ${activeJobIds.length} 个进行中任务（${activeJobIds.slice(0, 3).join(", ")}），完成后才可执行更新。`);
    }
    if (info?.blockMessage && !canApply && !(canRecover && info?.blockCode === "PENDING_TRANSACTION")) {
      blockers.push(info.blockMessage);
    } else if (info?.blockCode && !canApply && !canRecover && blockers.length === 0) {
      blockers.push(`阻止原因: ${info.blockCode}`);
    }

    const actionArea = canRecover
      ? st.updateConfirmArmed
        ? el(
            "div",
            { className: "inline-confirm-row", role: "group", "aria-label": "确认修复上次中断的更新" },
            el("span", {
              className: "inline-confirm-text",
              textContent: "会安全还原上次中断的更新，你后来改过的本地文件会被保留"
            }),
            el(
              "div",
              { className: "inline-confirm-actions" },
              el("button", {
                type: "button",
                className: "btn primary hw-key",
                "data-focus-key": "updater:confirm",
                disabled: st.updateApplying,
                textContent: st.updateApplying ? "修复中…" : "确认修复更新",
                onclick: () => void controller.recoverUpdate()
              }),
              el("button", {
                type: "button",
                className: "btn hw-key",
                "data-focus-key": "updater:cancel",
                disabled: st.updateApplying,
                textContent: "取消",
                onclick: () => controller.setUpdateConfirmArmed(false)
              })
            )
          )
        : el(
            "div",
            { className: "updater-action-row" },
            el("button", {
              type: "button",
              className: "btn primary hw-key",
              "data-focus-key": "updater:arm",
              disabled: st.updateApplying || st.updateLoading,
              textContent: "修复上次中断的更新",
              onclick: () => controller.setUpdateConfirmArmed(true)
            })
          )
      : canApply
        ? st.updateConfirmArmed
          ? el(
              "div",
              { className: "inline-confirm-row", role: "group", "aria-label": "确认开始更新" },
              el("span", {
                className: "inline-confirm-text",
                textContent: `将通过 ${installModeLabel(info?.installMode)} 安全升级至 v${latestVersion}（自动校验，出错自动回滚）`
              }),
              el(
                "div",
                { className: "inline-confirm-actions" },
                el("button", {
                  type: "button",
                  className: "btn primary hw-key",
                  "data-focus-key": "updater:confirm",
                  disabled: st.updateApplying,
                  textContent: st.updateApplying ? "更新中…" : "确认开始更新",
                  onclick: () => void controller.applyUpdate()
                }),
                el("button", {
                  type: "button",
                  className: "btn hw-key",
                  "data-focus-key": "updater:cancel",
                  disabled: st.updateApplying,
                  textContent: "取消",
                  onclick: () => controller.setUpdateConfirmArmed(false)
                })
              )
            )
          : el(
              "div",
              { className: "updater-action-row" },
              el("button", {
                type: "button",
                className: "btn primary hw-key",
                "data-focus-key": "updater:arm",
                disabled: st.updateApplying || st.updateLoading,
                textContent: `一键更新至 v${latestVersion}`,
                onclick: () => controller.setUpdateConfirmArmed(true)
              })
            )
        : null;

    const reticleTone = st.updateError
      ? "danger"
      : checkFailed || canRecover
        ? "warn"
        : st.updateResult?.ok
          ? "ok"
          : "accent";

    return el(
      "section",
      {
        className: "omt-group omt-drawer updater-drawer hw-reticle-host",
        "aria-label": "GitHub Release 安全更新"
      },
      buildCornerReticles(doc, { tone: reticleTone }),
      el(
        "div",
        { className: "omt-tile omt-drawer-head-tile" },
        buildPixelMosaicTail(doc, "updater", { seed: 89, cols: 16, rows: 6 }),
        el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
        el(
          "div",
          { className: "omt-tile-content" },
          el(
            "div",
            { className: "omt-drawer-title-row" },
            buildDotGlyph(doc, "updater", "ok"),
            el("span", { className: "omt-drawer-title", textContent: "检查更新" }),
            statusBadge
          ),
          el("div", {
            className: "omt-drawer-sub",
            textContent: `安装模式: ${installModeLabel(info?.installMode)}`
          })
        ),
        el(
          "div",
          { className: "omt-tile-aside" },
          el("button", {
            type: "button",
            className: "btn btn-sm hw-key",
            "data-focus-key": "updater:check",
            disabled: st.updateLoading || st.updateApplying,
            textContent: st.updateLoading ? "检查中…" : "重新检查",
            onclick: () => void controller.checkUpdate({ force: true })
          }),
          el("button", {
            type: "button",
            className: "btn btn-sm hw-key",
            "data-focus-key": "updater:close",
            textContent: "收起",
            onclick: () => controller.toggleUpdateDrawer(false)
          })
        )
      ),
      el("div", { className: "hw-px-rule", "aria-hidden": "true" }),
      el(
        "div",
        { className: "metrics-grid updater-metrics" },
        el(
          "div",
          { className: "omt-tile omt-metric-tile" },
          el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
          el("div", { className: "metric-label", textContent: "当前版本" }),
          el("div", { className: "metric-value", textContent: currentVersion === "—" ? "—" : `v${currentVersion}` }),
          el("div", { className: "metric-sub", textContent: info?.installed === false ? "未在插件目录检测到版本" : "本地安装目录" })
        ),
        el(
          "div",
          { className: "omt-tile omt-metric-tile" },
          el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
          el("div", { className: "metric-label", textContent: "最新发布" }),
          el("div", { className: "metric-value", textContent: latestVersion === "—" ? "—" : `v${latestVersion}` }),
          el("div", {
            className: "metric-sub",
            textContent: [tagName, publishedAt ? publishedAt.slice(0, 10) : ""].filter(Boolean).join(" · ") || (st.updateLoading ? "正在查询 GitHub Release…" : "尚未获取远端版本")
          })
        )
      ),
      st.updateResult?.ok
        ? el(
            "div",
            { className: "policy-note updater-success-note", role: "status" },
            el("strong", {
              textContent: `已安全更新至 v${st.updateResult.version || st.updateResult.updatedVersion || latestVersion}。`
            }),
            " 请重启或重载 Antigravity 插件窗口以加载新版本。"
          )
        : null,
      st.updateError
        ? el(
            "div",
            { className: "error-banner", role: "alert" },
            el("div", { className: "error-banner-title", textContent: "更新检查或执行失败" }),
            el("div", { className: "error-banner-msg", textContent: st.updateError })
          )
        : null,
      checkFailed && info?.error
        ? el("div", {
            className: "stage-warning-box",
            role: "alert",
            textContent: info?.offline
              ? `无法连接 GitHub Releases：${info.error}`
              : `GitHub Release 检查失败：${info.error}`
          })
        : null,
      notesSummary
        ? el("div", { className: "policy-note updater-notes", textContent: notesSummary })
        : null,
      blockers.length > 0
        ? el(
            "div",
            { className: "updater-blockers" },
            blockers.map((msg) => el("div", { className: "updater-blocker-item", textContent: msg }))
          )
        : null,
      actionArea
    );
  };
}
