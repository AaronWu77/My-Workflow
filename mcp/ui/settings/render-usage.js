import {
  fmtBytes,
  fmtReqTimestamp,
  fmtResetCountdown,
  fmtTimestampShort,
  fmtTokenCell,
  fmtTokens
} from "./format.js";
import { buildPixelMosaicTail, buildPxIcon, resolvePixelToneForVendor } from "../visual-primitives.js";

const QUOTA_METER_TIERS = Object.freeze([
  Object.freeze({ tone: "ok", label: "充裕", range: ">60%" }),
  Object.freeze({ tone: "info", label: "中等", range: "36–60%" }),
  Object.freeze({ tone: "warn", label: "偏低", range: "16–35%" }),
  Object.freeze({ tone: "danger", label: "告急", range: "≤15%" })
]);

const QUOTA_TAIL_TONE = Object.freeze({
  ok: "openai",
  info: "deepseek",
  warn: "claude",
  danger: "storage"
});

export function resolveQuotaMeterTone(remainingPercent) {
  if (remainingPercent > 60) return QUOTA_METER_TIERS[0];
  if (remainingPercent > 35) return QUOTA_METER_TIERS[1];
  if (remainingPercent > 15) return QUOTA_METER_TIERS[2];
  return QUOTA_METER_TIERS[3];
}

export function createUsageRenderer({
  el,
  doc = document,
  controller,
  getRenderToken,
  getIsSyncingDom,
  renderStorageSection = () => null
}) {
  return function renderUsagePanel(st, meterManager, activeMeterKeys) {
    const snap = st.usageSnapshot;
    const providers = snap?.providers || st.codexCatalog?.providers || [];
    const selectedId = st.usageViewedProvider || snap?.viewedProvider || st.codexCatalog?.defaultProvider || "chatgpt";
    const route = providers.find((p) => p.id === selectedId) || providers[0];
    const oauth = route?.auth === "chatgpt_oauth";

    const toolbar = el(
      "div",
      { className: "usage-toolbar" },
      el(
        "select",
        {
          className: "select-input",
          "aria-label": "选择查看额度与记录的线路",
          "data-focus-key": "usage:provider",
          disabled: st.usageLoading,
          onchange: (e) => void controller.refreshUsage({ provider: e.target.value, forceRefresh: false })
        },
        providers.map((p) =>
          el("option", {
            value: p.id,
            textContent: `${p.label || p.id}${p.id === (snap?.defaultProvider || st.codexCatalog?.defaultProvider) ? " · 默认" : ""}`,
            selected: p.id === selectedId
          })
        )
      ),
      el(
        "button",
        {
          type: "button",
          className: `btn primary hw-key${st.usageLoading ? " is-spinning" : ""}`,
          "data-focus-key": "usage:refresh",
          disabled: st.usageLoading,
          onclick: () => void controller.refreshUsage({ provider: selectedId, forceRefresh: true })
        },
        buildPxIcon(doc, "refresh", { size: 11 }),
        st.usageLoading ? "刷新中…" : "立即刷新"
      )
    );

    if (st.usageError && !snap) {
      return el(
        "div",
        { className: "cc-panel-body" },
        toolbar,
        el(
          "div",
          { className: "error-banner" },
          el("div", { className: "error-banner-title", textContent: "读取额度与记录失败" }),
          el("div", { className: "error-banner-msg", textContent: st.usageError })
        ),
        renderStorageSection(st, meterManager, activeMeterKeys)
      );
    }

    if (!snap) {
      return el(
        "div",
        { className: "cc-panel-body" },
        toolbar,
        el("div", {
          className: "empty-hint",
          textContent: st.usageLoading ? "正在读取额度与调用记录…" : "点击「立即刷新」获取额度与记录"
        }),
        renderStorageSection(st, meterManager, activeMeterKeys)
      );
    }

    const ts = snap.tokenStats || {};
    const windows = snap.rateLimits?.windows || [];
    const blocks = [toolbar];

    if (st.usageError) {
      blocks.push(el("div", { className: "preview-warning", textContent: st.usageError }));
    }

    const routeTone = resolvePixelToneForVendor(`${route?.id || ""} ${route?.label || ""} ${route?.baseUrl || ""}`);
    if (oauth) {
      const accountCard = el(
        "div",
        { className: "metrics-grid" },
        el(
          "div",
          { className: "metric-card omt-tile" },
          buildPixelMosaicTail(doc, routeTone, { seed: 41, cols: 12, rows: 6 }),
          el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
          el("div", { className: "metric-label omt-tile-front", textContent: "ChatGPT 套餐" }),
          el("div", { className: "metric-value omt-tile-front", textContent: snap.account?.planDisplay || "ChatGPT" }),
          el("div", {
            className: "metric-sub omt-tile-front",
            textContent: [
              snap.account?.label || "本地账号",
              snap.rateLimits?.resetVouchers ? `重置券 ${snap.rateLimits.resetVouchers} 张` : ""
            ]
              .filter(Boolean)
              .join(" · ")
          })
        ),
        el(
          "div",
          { className: "metric-card omt-tile" },
          buildPixelMosaicTail(doc, "gemini", { seed: 53, cols: 12, rows: 6 }),
          el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
          el("div", { className: "metric-label omt-tile-front", textContent: "今日 / 累计 Tokens" }),
          el("div", { className: "metric-value omt-tile-front", textContent: fmtTokens(ts.todayTokens) }),
          el("div", {
            className: "metric-sub omt-tile-front",
            textContent: `累计 ${fmtTokens(ts.totalTokens)} · 近7日 ${fmtTokens(ts.weekTokens)}`
          })
        )
      );
      blocks.push(accountCard);

      if (windows.length > 0) {
        const routeId = route?.id || selectedId;
        windows.forEach((w, idx) => {
          const rem = w.remainingPercent;
          const quotaTone = resolveQuotaMeterTone(rem);
          const resetTxt = fmtResetCountdown(w.resetsAt);
          const quotaKey = `quota:${encodeURIComponent(routeId)}:${idx}:${encodeURIComponent(w.slot ?? "")}:${encodeURIComponent(w.windowMins ?? "")}:${encodeURIComponent(w.label ?? "")}`;
          blocks.push(
            el(
              "div",
              { className: "quota-card omt-tile" },
              buildPixelMosaicTail(doc, QUOTA_TAIL_TONE[quotaTone.tone], { seed: 61 + idx * 7, cols: 14, rows: 6 }),
              el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
              el(
                "div",
                { className: "quota-head omt-tile-front" },
                el("span", { className: "quota-title", textContent: `${w.label} 配额余量` }),
                el("span", { className: "quota-pct", textContent: `${rem}%` })
              ),
              meterManager.mount(
                quotaKey,
                {
                  ratio: rem / 100,
                  tone: quotaTone.tone,
                  size: "md",
                  detents: 4,
                  ariaLabel: `${w.label} 配额余量`,
                  className: "quota-dm-meter omt-tile-front"
                },
                activeMeterKeys
              ),
              el("div", {
                className: "quota-meta omt-tile-front",
                textContent: [`已用 ${w.usedPercent ?? 100 - rem}%`, resetTxt].filter(Boolean).join(" · ")
              })
            )
          );
        });
        blocks.push(
          el(
            "div",
            { className: "hw-meter-legend", "aria-label": "配额余量色阶说明" },
            QUOTA_METER_TIERS.map((tier) =>
              el(
                "span",
                { className: `hw-meter-legend-item hw-meter-tone-${tier.tone}` },
                el("span", { className: "hw-meter-legend-swatch", "aria-hidden": "true" }),
                el("span", { className: "hw-meter-legend-label", textContent: `${tier.label} ${tier.range}` })
              )
            )
          )
        );
      } else {
        blocks.push(
          el("div", { className: "policy-note", textContent: "暂无激活的 5h/7d 限流窗口数据。" })
        );
      }
    } else {
      const metricsLabel =
        snap.metricsStatus === "local_only" ? "本地插件调用统计 (local_only)" : snap.metricsStatus || "本地统计";
      blocks.push(
        el(
          "div",
          { className: "metrics-grid" },
          el(
            "div",
            { className: "metric-card omt-tile" },
            buildPixelMosaicTail(doc, routeTone, { seed: 41, cols: 12, rows: 6 }),
            el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
            el("div", { className: "metric-label omt-tile-front", textContent: "今日用量" }),
            el("div", { className: "metric-value omt-tile-front", textContent: fmtTokens(ts.todayTokens) }),
            el("div", { className: "metric-sub omt-tile-front", textContent: `今日会话 ${ts.todaySessions ?? 0}` })
          ),
          el(
            "div",
            { className: "metric-card omt-tile" },
            buildPixelMosaicTail(doc, "gemini", { seed: 53, cols: 12, rows: 6 }),
            el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
            el("div", { className: "metric-label omt-tile-front", textContent: "累计用量" }),
            el("div", { className: "metric-value omt-tile-front", textContent: fmtTokens(ts.totalTokens) }),
            el("div", { className: "metric-sub omt-tile-front", textContent: `总会话 ${ts.totalSessions ?? 0} · ${metricsLabel}` })
          )
        )
      );
      if (snap.billing) {
        const spendText =
          snap.billing.error ??
          (snap.billing.spend != null ? `USD ${Number(snap.billing.spend).toFixed(2)}` : "未配置");
        blocks.push(
          el(
            "div",
            { className: "quota-card omt-tile" },
            buildPixelMosaicTail(doc, routeTone, { seed: 67, cols: 14, rows: 6 }),
            el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
            el(
              "div",
              { className: "quota-head omt-tile-front" },
              el("span", { className: "quota-title", textContent: "OpenAI 组织本月支出 (UTC)" }),
              el("span", { className: "quota-pct", textContent: spendText })
            )
          )
        );
      }
    }

    const reqs = snap.recentRequests || [];
    const showAll = Boolean(st.usageShowAllRequests);
    const visibleReqs = showAll ? reqs : reqs.slice(0, 5);
    const hasMore = reqs.length > 5;

    function buildTransportBadge(r) {
      if (r.fallbackObserved) {
        return el("span", {
          className: "pill-fallback",
          title: r.fallbackReason || "WS 回退到 Stream",
          textContent: "WS→Stream 回退"
        });
      }
      if (r.transportPolicy === "ws-enabled") {
        return el("span", { className: "pill-transport", textContent: "WS" });
      }
      if (r.transportPolicy === "stream-only") {
        return el("span", { className: "pill-transport", textContent: "Stream" });
      }
      if (r.transportPolicy === "cli-default") {
        return el("span", { className: "pill-transport", textContent: "CLI 默认" });
      }
      return null;
    }

    function buildReqDetailBody(r) {
      const detailEntry = r.source === "plugin" ? st.usageJobDetails[r.id] : null;
      const detailData = detailEntry?.data || null;
      const meta = detailData?.meta || null;
      const isRemote = r.source === "remote-plugin" || r.source === "remote-cli";
      const rows = [];

      const sessionVal = meta?.sessionId || r.sessionId;
      if (sessionVal) rows.push(["Session", sessionVal]);
      const cwdVal = meta?.cwd || r.cwd;
      if (cwdVal) rows.push(["目录", cwdVal]);
      const engVal = meta?.engine || r.engine;
      if (engVal) rows.push(["引擎", engVal]);
      const effortVal = meta?.effort || r.effort;
      const wireVal = meta && Object.prototype.hasOwnProperty.call(meta, "wireEffort") ? meta.wireEffort : r.wireEffort;
      if (effortVal) {
        let effLabel = effortVal;
        if (wireVal === null && engVal === "native_http_chat") {
          effLabel += "（未传推理参数）";
        } else if (typeof wireVal === "string" && wireVal !== effortVal) {
          effLabel += `（实际传输 ${wireVal}）`;
        }
        rows.push(["思考强度", effLabel]);
      }
      if (r.fallbackObserved && (meta?.fallbackReason || r.fallbackReason)) {
        rows.push(["回退原因", meta?.fallbackReason || r.fallbackReason]);
      }

      const fileUris = Array.isArray(detailData?.fileUris) ? detailData.fileUris : [];
      const activity = detailData?.activity;

      let logNode = null;
      if (r.source === "plugin") {
        if (detailEntry?.loading && !detailData) {
          logNode = el("div", { className: "detail-muted", textContent: "正在加载任务日志…" });
        } else if (detailEntry?.error && !detailData) {
          logNode = el("div", { className: "detail-error", textContent: detailEntry.error });
        } else if (detailData) {
          logNode = el(
            "pre",
            {
              className: "detail-log-pre",
              "data-job-log-id": r.id
            },
            el("code", { textContent: detailData.output || "(暂无输出)" })
          );
        }
      } else if (r.preview) {
        logNode = el(
          "pre",
          {
            className: "detail-log-pre",
            "data-job-log-id": r.id
          },
          el("code", { textContent: r.preview })
        );
      } else if (isRemote) {
        logNode = el("div", { className: "detail-muted", textContent: "远端任务暂不支持展开完整日志正文。" });
      } else {
        logNode = el("div", { className: "detail-muted", textContent: "该记录为 CLI 历史会话，无插件输出日志。" });
      }

      return el(
        "div",
        { className: "detail-body" },
        rows.length > 0
          ? el(
              "dl",
              { className: "detail-meta-grid" },
              rows.flatMap(([k, v]) => [
                el("dt", { className: "detail-meta-key", textContent: k }),
                el("dd", { className: "detail-meta-val", textContent: v })
              ])
            )
          : null,
        activity ? el("div", { className: "detail-activity", textContent: `当前活动: ${activity}` }) : null,
        detailEntry?.error && detailData
          ? el("div", { className: "detail-error", textContent: `刷新失败: ${detailEntry.error}` })
          : null,
        fileUris.length > 0
          ? el(
              "div",
              { className: "detail-files" },
              fileUris.map((f) =>
                el(
                  "button",
                  {
                    type: "button",
                    className: "file-chip hw-key sm",
                    title: f.path || f.uri,
                    "aria-label": `打开文件 ${f.path || f.label || f.uri}`,
                    onclick: (ev) => {
                      ev.stopPropagation();
                      void controller.openAuxFileUri(f.uri);
                    }
                  },
                  buildPxIcon(doc, "openExternal", { size: 10 }),
                  el("span", { className: "file-chip-label", textContent: f.label || f.path || f.uri })
                )
              )
            )
          : null,
        logNode,
        detailData?.truncated
          ? el("div", { className: "detail-muted", textContent: "输出已截断，仅显示最近片段。" })
          : null
      );
    }

    function buildReqCard(r) {
      const isRemote = r.hostBadge === "远端" || r.source === "remote-plugin" || r.source === "remote-cli";
      const isActive = r.status === "running" || r.status === "starting";
      const isFailed = r.status === "failed" || r.status === "error" || r.status === "cancelled";
      const isOpen = Boolean(st.expandedUsageJobs[r.id]);
      const tokenForCard = getRenderToken();

      const effortNote =
        r.wireEffort === null && r.engine === "native_http_chat"
          ? " (未传推理参数)"
          : typeof r.wireEffort === "string" && r.wireEffort !== r.effort
            ? ` (实际 ${r.wireEffort})`
            : "";

      const rightTokens =
        r.tokensBreakdownKnown === true
          ? el(
              "div",
              { className: "tok-grid" },
              el("div", { className: "tok-cell" }, el("span", { className: "tok-lbl", textContent: "Input" }), el("b", { className: "tok-val", textContent: fmtTokenCell(r.inputTokens) })),
              el("div", { className: "tok-cell" }, el("span", { className: "tok-lbl", textContent: "Output" }), el("b", { className: "tok-val", textContent: fmtTokenCell(r.outputTokens) })),
              el("div", { className: "tok-cell" }, el("span", { className: "tok-lbl", textContent: "Cache W" }), el("b", { className: "tok-val", textContent: fmtTokenCell(r.cacheWriteTokens) })),
              el("div", { className: "tok-cell" }, el("span", { className: "tok-lbl", textContent: "Cache R" }), el("b", { className: "tok-val", textContent: fmtTokenCell(r.cacheReadTokens) }))
            )
          : el(
              "div",
              { className: "tok-single" },
              r.tokensKnown === false || r.tokens === null || r.tokens === undefined
                ? el("span", null, "Tokens ", el("b", { textContent: "—" }))
                : el("span", null, "总计 ", el("b", { textContent: fmtTokens(r.tokens) }))
            );

      const detailsNode = el(
        "details",
        {
          className: `req-card${isActive ? " is-live" : ""}${isFailed ? " is-err" : ""}`,
          "data-job-id": r.id,
          open: isOpen,
          ontoggle: (ev) => {
            if (getIsSyncingDom()) return;
            const target = ev.currentTarget;
            if (target._renderToken !== getRenderToken()) return;
            const nextOpen = Boolean(target.open);
            if (target._renderedOpen === nextOpen) return;
            target._renderedOpen = nextOpen;
            controller.toggleUsageJobExpanded(r, nextOpen);
          }
        },
        el(
          "summary",
          { className: "req-summary" },
          el(
            "div",
            { className: "req-grid" },
            el(
              "div",
              { className: "req-left" },
              el(
                "div",
                { className: "req-row-top" },
                el("b", { className: "req-model", textContent: r.model || "—" }),
                r.elapsed ? el("span", { className: "req-elapsed mono", textContent: r.elapsed }) : null,
                isActive
                  ? el(
                      "span",
                      { className: "pill-live" },
                      el("span", { className: "live-dot", "aria-hidden": "true" }),
                      el("span", { textContent: r.status === "starting" ? "启动中" : "运行中" })
                    )
                  : isFailed
                    ? el("span", { className: "badge err", textContent: r.status === "cancelled" ? "已取消" : "失败" })
                    : r.status === "completed" || r.status === "done" || r.status === "ok"
                      ? el("span", { className: "badge ok", textContent: "完成" })
                      : null,
                r.categoryText ? el("span", { className: "req-cat", textContent: r.categoryText }) : null
              ),
              el(
                "div",
                { className: "req-row-mid" },
                r.providerLabel ? el("span", { className: "provider-pill", textContent: r.providerLabel }) : null,
                el("span", { className: "req-summary-text", textContent: r.summary || r.categoryText || r.id })
              ),
              el(
                "div",
                { className: "req-row-meta" },
                el("span", { className: `pill-host${isRemote ? " remote" : ""}`, textContent: r.hostBadge || "本地" }),
                r.modeBadge ? el("span", { className: "pill-mode", textContent: r.modeBadge }) : null,
                buildTransportBadge(r),
                r.engine === "native_http_chat" ? el("span", { className: "pill-engine", textContent: "HTTP Chat" }) : null,
                el("span", null, "思考 ", el("b", { textContent: r.effort || "—" }), effortNote),
                el("span", null, "日志大小 ", el("b", { textContent: fmtBytes(r.sizeBytes) }))
              )
            ),
            el(
              "div",
              { className: "req-right" },
              el("span", { className: "req-time", textContent: fmtReqTimestamp(r.timestamp) }),
              rightTokens
            )
          )
        ),
        buildReqDetailBody(r)
      );
      detailsNode._renderToken = tokenForCard;
      detailsNode._renderedOpen = isOpen;
      return detailsNode;
    }

    const expandToggleBar = (pos) =>
      hasMore
        ? el(
            "button",
            {
              type: "button",
              className: "expand-bar",
              "data-focus-key": `usage:expand:${pos}`,
              textContent: showAll ? "收起（仅显示最近 5 条）" : `展开全部记录（共 ${reqs.length} 条）`,
              onclick: () => controller.setUsageShowAllRequests(!showAll)
            }
          )
        : null;

    if (st.usageNotice) {
      blocks.push(el("div", { className: "policy-note", role: "status", textContent: st.usageNotice }));
    }

    blocks.push(
      el(
        "section",
        { className: "section-card req-section omt-group", "aria-labelledby": "cc-recent-reqs-heading" },
        el(
          "div",
          { className: "section-head-row" },
          el("h2", { id: "cc-recent-reqs-heading", className: "section-title", textContent: "最近调用记录" }),
          snap.fetchedAt
            ? el("span", { className: "preview-meta", textContent: `共 ${reqs.length} 条 · 更新于 ${fmtTimestampShort(snap.fetchedAt)}` })
            : el("span", { className: "preview-meta", textContent: `共 ${reqs.length} 条` })
        ),
        expandToggleBar("top"),
        visibleReqs.length > 0
          ? el("div", { className: "req-list" }, visibleReqs.map(buildReqCard))
          : el("div", { className: "empty-hint", textContent: "该线路暂无近期调用记录" }),
        expandToggleBar("bottom"),
        el("div", {
          className: "req-footnote",
          textContent: "日志大小取自插件日志或 rollout 文件；缺少组件统计时显示 —，实测为 0 时显示 0。"
        })
      )
    );

    const storageNode = renderStorageSection(st, meterManager, activeMeterKeys);
    if (storageNode) {
      blocks.push(storageNode);
    }

    return el("div", { className: "cc-panel-body" }, blocks);
  };
}
