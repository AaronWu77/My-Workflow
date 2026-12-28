import { buildDotGlyph, buildPixelMosaicTail } from "../visual-primitives.js";
import { fmtBytes, fmtTimestampShort } from "./format.js";

function protectReasonLabel(job) {
  if (!job?.protected) {
    return job?.staleActive ? "陈旧可清理" : "";
  }
  if (job.protectReason === "active") return "运行中";
  if (job.protectReason === "live_workflow") return "当前流程引用";
  if (job.protectReason === "live_workflow_run") return "当前运行批次";
  return "受保护";
}

function summarizeScan(scan) {
  const jobs = Array.isArray(scan?.jobs) ? scan.jobs : [];
  const archives = Array.isArray(scan?.archives) ? scan.archives : [];
  const caches = Array.isArray(scan?.caches) ? scan.caches : [];
  const s = scan?.totals || scan?.summary || {};
  const jobsBytes = s.jobsBytes ?? jobs.reduce((acc, j) => acc + Number(j.bytes ?? j.sizeBytes ?? 0), 0);
  const archivesBytes = s.archivesBytes ?? archives.reduce((acc, a) => acc + Number(a.bytes ?? a.sizeBytes ?? 0), 0);
  const cachesBytes = s.cachesBytes ?? caches.reduce((acc, c) => acc + Number(c.bytes ?? c.sizeBytes ?? 0), 0);
  const totalBytes = s.totalBytes ?? scan?.totalBytes ?? (jobsBytes + archivesBytes + cachesBytes);
  return {
    jobs,
    archives,
    caches,
    jobsCount: s.jobsCount ?? jobs.length,
    archivesCount: s.archivesCount ?? archives.length,
    cachesCount: s.cachesCount ?? caches.length,
    jobsBytes,
    archivesBytes,
    cachesBytes,
    totalBytes
  };
}

/**
 * Storage Recycle Manager ("存储回收站") mounted inside Tab 3 (`额度与存储`).
 * Strict 2-step inline confirmation backed by `dryRun: true` previews.
 * Zero innerHTML: pure createElFactory DOM nodes + createElementNS pixel mosaic tails.
 */
export function createStorageRenderer({ el, doc, controller }) {
  return function renderStorageSection(st, meterManager, activeMeterKeys) {
    const scan = st.storageScan;
    const sum = summarizeScan(scan);
    const pending = st.storageConfirmPending;
    const selectedSpec = controller.buildSelectedStorageItemsSpec?.() || null;
    const busy = Boolean(st.storageLoading || st.storageCleaning);

    const head = el(
      "div",
      { className: "omt-tile omt-drawer-head-tile" },
      buildPixelMosaicTail(doc, "storage", { seed: 79, cols: 16, rows: 6 }),
      el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
      el(
        "div",
        { className: "omt-tile-content" },
        el(
          "div",
          { className: "omt-drawer-title-row" },
          buildDotGlyph(doc, "storage", "warn"),
          el("h2", { id: "cc-storage-heading", className: "section-title", textContent: "存储回收站" }),
          scan ? el("span", { className: "badge", textContent: fmtBytes(sum.totalBytes) }) : null
        ),
        el("div", {
          className: "omt-drawer-sub",
          textContent: "查看历史任务记录、旧归档和缓存占了多少空间，清理前会先预览可释放大小"
        })
      ),
      el(
        "div",
        { className: "omt-tile-aside" },
        el("button", {
          type: "button",
          className: "btn btn-sm hw-key",
          "data-focus-key": "storage:scan",
          disabled: busy,
          textContent: st.storageLoading ? "扫描中…" : "重新扫描",
          onclick: () => void controller.scanStorage()
        })
      )
    );

    const summaryGrid = scan
      ? el(
          "div",
          { className: "storage-metrics-grid" },
          el(
            "div",
            { className: "omt-tile omt-metric-tile" },
            buildPixelMosaicTail(doc, "neutral", { seed: 13, cols: 12, rows: 6 }),
            el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
            el("div", { className: "metric-label omt-tile-front", textContent: "任务日志" }),
            el("div", { className: "metric-value omt-tile-front", textContent: fmtBytes(sum.jobsBytes) }),
            el("div", { className: "metric-sub omt-tile-front", textContent: `${sum.jobsCount} 条 Job` }),
            meterManager.mount(
              "storage:total",
              {
                ratio: sum.totalBytes > 0 ? sum.jobsBytes / sum.totalBytes : 0,
                tone: "accent",
                size: "sm",
                ariaLabel: "任务日志占比",
                className: "storage-dm-meter omt-tile-front"
              },
              activeMeterKeys
            )
          ),
          el(
            "div",
            { className: "omt-tile omt-metric-tile" },
            buildPixelMosaicTail(doc, "storage", { seed: 29, cols: 12, rows: 6 }),
            el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
            el("div", { className: "metric-label omt-tile-front", textContent: "归档记录" }),
            el("div", { className: "metric-value omt-tile-front", textContent: fmtBytes(sum.archivesBytes) }),
            el("div", { className: "metric-sub omt-tile-front", textContent: `${sum.archivesCount} 份归档` }),
            meterManager.mount(
              "storage:reclaimable",
              {
                ratio: sum.totalBytes > 0 ? sum.archivesBytes / sum.totalBytes : 0,
                tone: "warn",
                size: "sm",
                ariaLabel: "归档记录占比",
                className: "storage-dm-meter omt-tile-front"
              },
              activeMeterKeys
            )
          ),
          el(
            "div",
            { className: "omt-tile omt-metric-tile" },
            buildPixelMosaicTail(doc, "updater", { seed: 47, cols: 12, rows: 6 }),
            el("div", { className: "omt-tile-glint", "aria-hidden": "true" }),
            el("div", { className: "metric-label omt-tile-front", textContent: "可丢弃缓存" }),
            el("div", { className: "metric-value omt-tile-front", textContent: fmtBytes(sum.cachesBytes) }),
            el("div", { className: "metric-sub omt-tile-front", textContent: `${sum.cachesCount} 个缓存文件` }),
            meterManager.mount(
              "storage:active",
              {
                ratio: sum.totalBytes > 0 ? sum.cachesBytes / sum.totalBytes : 0,
                tone: "info",
                size: "sm",
                ariaLabel: "可丢弃缓存占比",
                className: "storage-dm-meter omt-tile-front"
              },
              activeMeterKeys
            )
          )
        )
      : el("div", {
          className: "empty-hint",
          textContent: st.storageLoading ? "正在扫描本地存储占用…" : "点击「重新扫描」查看可清理空间"
        });

    const policyRow = el(
      "div",
      { className: "storage-policy-row" },
      el("button", {
        type: "button",
        className: "btn btn-sm hw-key",
        "data-focus-key": "storage:policy:7d",
        disabled: busy,
        textContent: "清理 7 天前任务",
        onclick: () => void controller.previewStorageClean({ policy: { jobsOlderThanDays: 7 } })
      }),
      el("button", {
        type: "button",
        className: "btn btn-sm hw-key",
        "data-focus-key": "storage:policy:keep50",
        disabled: busy,
        textContent: "保留最近 50 条任务",
        onclick: () => void controller.previewStorageClean({ policy: { keepLatestJobs: 50 } })
      }),
      el("button", {
        type: "button",
        className: "btn btn-sm hw-key",
        "data-focus-key": "storage:policy:archives",
        disabled: busy,
        textContent: "清空全部归档",
        onclick: () => void controller.previewStorageClean({ policy: { pruneAllArchives: true } })
      }),
      el("button", {
        type: "button",
        className: "btn btn-sm hw-key",
        "data-focus-key": "storage:policy:caches",
        disabled: busy,
        textContent: "清理缓存",
        onclick: () => void controller.previewStorageClean({ policy: { clearCaches: true } })
      })
    );

    const preview = pending?.preview || null;
    const pJobs = Array.isArray(preview?.plannedJobs) ? preview.plannedJobs.length : 0;
    const pArchives = Array.isArray(preview?.plannedArchives) ? preview.plannedArchives.length : 0;
    const pCaches = Array.isArray(preview?.plannedCaches) ? preview.plannedCaches.length : 0;
    const pSkipped = Array.isArray(preview?.skipped) ? preview.skipped.length : 0;

    const confirmBox = pending
      ? el(
          "div",
          { className: "inline-confirm-row storage-confirm-box", role: "group", "aria-label": "确认清理预览" },
          el(
            "div",
            { className: "inline-confirm-text" },
            el("strong", { textContent: `预计释放 ${fmtBytes(preview?.estimatedFreedBytes || 0)}` }),
            `（任务 ${pJobs} · 归档 ${pArchives} · 缓存 ${pCaches}${pSkipped > 0 ? ` · 跳过 ${pSkipped}` : ""}）`
          ),
          el(
            "div",
            { className: "inline-confirm-actions" },
            el("button", {
              type: "button",
              className: "btn danger hw-key",
              "data-focus-key": "storage:confirm",
              disabled: st.storageCleaning || (pJobs === 0 && pArchives === 0 && pCaches === 0),
              textContent: st.storageCleaning ? "清理中…" : "确认清理",
              onclick: () => void controller.executeStorageClean()
            }),
            el("button", {
              type: "button",
              className: "btn hw-key",
              "data-focus-key": "storage:cancel",
              disabled: st.storageCleaning,
              textContent: "取消",
              onclick: () => controller.cancelStorageClean()
            })
          )
        )
      : null;

    const itemsToggle = scan
      ? el(
          "div",
          { className: "storage-items-bar" },
          el("button", {
            type: "button",
            className: "expand-bar",
            "data-focus-key": "storage:toggle-items",
            textContent: st.storageExpanded
              ? "收起明细选择列表"
              : `展开明细选择（${sum.jobsCount} 任务 · ${sum.archivesCount} 归档 · ${sum.cachesCount} 缓存）`,
            onclick: () => controller.toggleStorageExpanded()
          }),
          selectedSpec
            ? el("button", {
                type: "button",
                className: "btn primary btn-sm hw-key",
                "data-focus-key": "storage:preview-selected",
                disabled: busy,
                textContent: "预览选中项",
                onclick: () => void controller.previewStorageClean(selectedSpec)
              })
            : null
        )
      : null;

    let itemList = null;
    if (scan && st.storageExpanded) {
      const jobRows = sum.jobs.map((j) => {
        const isProtected = Boolean(j.protected);
        const checked = !isProtected && Boolean(st.storageSelectedJobs[j.id]);
        const reason = protectReasonLabel(j);
        return el(
          "label",
          {
            className: `storage-item-row${isProtected ? " is-protected" : ""}`
          },
          el("input", {
            type: "checkbox",
            "data-focus-key": `storage:job:${j.id}`,
            checked,
            disabled: isProtected || busy,
            onchange: () => controller.toggleStorageJobSelection(j.id)
          }),
          el(
            "span",
            { className: "storage-item-main" },
            el("span", { className: "storage-item-id mono", textContent: j.id }),
            el("span", {
              className: "storage-item-meta",
              textContent: [j.status, fmtTimestampShort(j.finishedAt || j.updatedAt || j.createdAt)]
                .filter(Boolean)
                .join(" · ")
            })
          ),
          reason
            ? el("span", {
                className: `badge ${isProtected ? "warn" : "blue"}`,
                textContent: reason
              })
            : null,
          el("span", {
            className: "storage-item-size mono",
            textContent: fmtBytes(j.bytes ?? j.sizeBytes ?? 0)
          })
        );
      });

      const archiveRows = sum.archives.map((a) => {
        const key = `${a.conversationId}::${a.archiveId}`;
        const checked = Boolean(st.storageSelectedArchives[key]);
        return el(
          "label",
          { className: "storage-item-row" },
          el("input", {
            type: "checkbox",
            "data-focus-key": `storage:archive:${a.conversationId}:${a.archiveId}`,
            checked,
            disabled: busy,
            onchange: () => controller.toggleStorageArchiveSelection(a.conversationId, a.archiveId)
          }),
          el(
            "span",
            { className: "storage-item-main" },
            el("span", { className: "storage-item-id mono", textContent: `${a.archiveId}` }),
            el("span", {
              className: "storage-item-meta",
              textContent: [`会话 ${String(a.conversationId || "").slice(0, 8)}`, fmtTimestampShort(a.archivedAt)]
                .filter(Boolean)
                .join(" · ")
            })
          ),
          el("span", {
            className: "storage-item-size mono",
            textContent: fmtBytes(a.bytes ?? a.sizeBytes ?? 0)
          })
        );
      });

      const cacheRow =
        sum.caches.length > 0
          ? el(
              "label",
              { className: "storage-item-row" },
              el("input", {
                type: "checkbox",
                "data-focus-key": "storage:caches",
                checked: Boolean(st.storageSelectedCaches),
                disabled: busy,
                onchange: (ev) => controller.toggleStorageCachesSelection(ev.target.checked)
              }),
              el(
                "span",
                { className: "storage-item-main" },
                el("span", { className: "storage-item-id", textContent: "可丢弃缓存文件" }),
                el("span", {
                  className: "storage-item-meta",
                  textContent: sum.caches.map((c) => c.name || c.file || c.id).filter(Boolean).join(", ")
                })
              ),
              el("span", {
                className: "storage-item-size mono",
                textContent: fmtBytes(sum.cachesBytes)
              })
            )
          : null;

      itemList = el(
        "div",
        { className: "storage-item-list" },
        jobRows.length > 0
          ? el(
              "div",
              { className: "storage-subgroup" },
              el("div", { className: "field-label", textContent: `任务目录 (${jobRows.length})` }),
              jobRows
            )
          : null,
        archiveRows.length > 0
          ? el(
              "div",
              { className: "storage-subgroup" },
              el("div", { className: "field-label", textContent: `归档记录 (${archiveRows.length})` }),
              archiveRows
            )
          : null,
        cacheRow
          ? el(
              "div",
              { className: "storage-subgroup" },
              el("div", { className: "field-label", textContent: `缓存 (${sum.caches.length})` }),
              cacheRow
            )
          : null
      );
    }

    return el(
      "section",
      {
        className: "omt-group storage-section",
        "aria-labelledby": "cc-storage-heading"
      },
      head,
      el("div", { className: "hw-px-rule", "aria-hidden": "true" }),
      st.storageError
        ? el(
            "div",
            { className: "error-banner", role: "alert" },
            el("div", { className: "error-banner-title", textContent: "存储操作失败" }),
            el("div", { className: "error-banner-msg", textContent: st.storageError })
          )
        : null,
      st.storageNotice
        ? el("div", { className: "policy-note storage-notice", role: "status", textContent: st.storageNotice })
        : null,
      summaryGrid,
      policyRow,
      confirmBox,
      itemsToggle,
      itemList
    );
  };
}
