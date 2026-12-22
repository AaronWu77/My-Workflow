// Pure Node ESM HTTP handler core for the My Workflow sidecar panel.
// Zero sidecar_sdk dependency so handlers can be unit-tested directly.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  isManagedTargetAlive,
  terminatePidTreeAndWait
} from "../../scripts/lib/codex.mjs";
import { cancelJobById } from "../../scripts/lib/jobs.mjs";
import { readWorkflowSettings, resolveRuntimeContext } from "../../scripts/lib/settings.mjs";
import {
  buildAgentDetail,
  buildConversationWorkflowSnapshot,
  isSafeAgentId,
  isSafeArchiveId,
  isSafeConversationId,
  resolveConversationWorkflowDir
} from "../../scripts/lib/telemetry.mjs";
import {
  abortCancelAudit,
  beginCancelAudit,
  completeCancelAudit
} from "../../scripts/lib/workflow-state.mjs";

export const PANEL_VERSION = "3.1.0";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HTML_PATH = path.join(__dirname, "dist", "panel.html");
const AUDIT_KEY_RE = /^(plan|code):[1-5]$/;
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const AUDIT_SELF_EXIT_WAIT_MS = 600;
const AUDIT_SELF_EXIT_POLL_MS = 50;

function baseHeaders(extra = {}) {
  return {
    "Cache-Control": "no-store",
    "X-My-Workflow-Version": PANEL_VERSION,
    ...extra
  };
}

function normalizeEtagParam(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unquoted = trimmed.replace(/^W\//i, "").replace(/^"(.*)"$/, "$1").trim();
  return unquoted || null;
}

function pathModuleFor(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.includes("\\") ? path.win32 : path.posix;
}

export function resolveSidecarAppDataDir(env = process.env) {
  const explicitSidecar =
    typeof env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR === "string"
      ? env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR.trim()
      : "";
  if (explicitSidecar) return explicitSidecar;

  const execDataDir =
    typeof env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR === "string"
      ? env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim()
      : "";
  if (execDataDir) {
    const p = pathModuleFor(execDataDir);
    let cursor = p.normalize(execDataDir);
    while (true) {
      if (p.basename(cursor) === "sidecar_data") {
        const parent = p.dirname(cursor);
        if (parent && parent !== cursor) return parent;
        break;
      }
      const parent = p.dirname(cursor);
      if (!parent || parent === cursor) break;
      cursor = parent;
    }
  }

  const appDataDir =
    typeof env?.ANTIGRAVITY_APP_DATA_DIR === "string"
      ? env.ANTIGRAVITY_APP_DATA_DIR.trim()
      : "";
  return appDataDir || null;
}

export function createSidecarHandlers({
  appDataDir = null,
  brainRoot = null,
  jobsRoot = null,
  workflowSettingsPath = null,
  htmlPath = DEFAULT_HTML_PATH,
  ctx = null,
  buildSnapshotImpl = buildConversationWorkflowSnapshot,
  buildAgentDetailImpl = buildAgentDetail,
  beginCancelAuditImpl = beginCancelAudit,
  abortCancelAuditImpl = abortCancelAudit,
  completeCancelAuditImpl = completeCancelAudit,
  cancelJobImpl = cancelJobById,
  terminateImpl = terminatePidTreeAndWait,
  aliveImpl = isManagedTargetAlive,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
} = {}) {
  const resolvedBrainRoot = brainRoot
    ? path.resolve(brainRoot)
    : ctx?.brainRoot
      ? path.resolve(ctx.brainRoot)
      : appDataDir
        ? path.join(appDataDir, "brain")
        : null;
  const resolvedCtx = resolveRuntimeContext({
    ...(ctx || {}),
    ...(resolvedBrainRoot ? { brainRoot: resolvedBrainRoot } : {}),
    ...(workflowSettingsPath ? { workflowSettingsPath } : {})
  });
  const resolvedJobsRoot = jobsRoot ? path.resolve(jobsRoot) : path.join(resolvedCtx.storeDir, "jobs");

  function getPageHtml() {
    if (!fs.existsSync(htmlPath)) {
      throw new Error(`Missing built panel HTML at ${htmlPath}. Run "npm run build:ui" first.`);
    }
    return fs.readFileSync(htmlPath, "utf8");
  }

  function handleSnapshot(query = {}) {
    const rawConv = query?.conversationId;
    if (
      rawConv === undefined ||
      rawConv === null ||
      (typeof rawConv === "string" && rawConv.trim() === "")
    ) {
      const workflowSettings = readWorkflowSettings(resolvedCtx);
      return {
        status: 200,
        body: {
          conversationId: null,
          hasWorkflow: false,
          reason: "no_conversation",
          appearance: { ...workflowSettings.appearance },
          serverVersion: PANEL_VERSION
        },
        headers: baseHeaders()
      };
    }
    if (typeof rawConv !== "string" || !isSafeConversationId(rawConv.trim())) {
      return {
        status: 400,
        body: { error: "Invalid conversationId: expected UUID." },
        headers: baseHeaders()
      };
    }
    const conversationId = rawConv.trim();
    const etag = normalizeEtagParam(query?.etag);
    const notModified = query?.notModified === "1" || query?.notModified === "true";

    let archiveId = null;
    if (query?.archiveId !== undefined && query?.archiveId !== null && query?.archiveId !== "") {
      if (typeof query.archiveId !== "string") {
        return {
          status: 400,
          body: { error: "Invalid archiveId." },
          headers: baseHeaders()
        };
      }
      const trimmedArchive = query.archiveId.trim();
      if (trimmedArchive) {
        if (!isSafeArchiveId(trimmedArchive)) {
          return {
            status: 400,
            body: { error: "Invalid archiveId." },
            headers: baseHeaders()
          };
        }
        archiveId = trimmedArchive;
      }
    }

    try {
      const body = buildSnapshotImpl({
        brainRoot: resolvedCtx.brainRoot,
        jobsRoot: resolvedJobsRoot,
        conversationId,
        etag,
        archiveId: archiveId || null,
        versionTag: PANEL_VERSION,
        workflowSettingsPath: resolvedCtx.workflowSettingsPath,
        ctx: resolvedCtx
      });
      const etagHeader = body?.etag ? { ETag: `"${body.etag}"` } : {};
      if (body?.unchanged === true && etag && notModified) {
        return {
          status: 304,
          body: null,
          headers: baseHeaders(etagHeader)
        };
      }
      return {
        status: 200,
        body: { ...body, serverVersion: PANEL_VERSION },
        headers: baseHeaders(etagHeader)
      };
    } catch (err) {
      const status =
        err?.code === "INVALID_ARCHIVE_ID"
          ? 400
          : err?.code === "ARCHIVE_NOT_FOUND"
            ? 404
            : 500;
      return {
        status,
        body: { error: err?.message || String(err) },
        headers: baseHeaders()
      };
    }
  }

  function handleAgentDetail(query = {}) {
    const conversationId = typeof query?.conversationId === "string" ? query.conversationId.trim() : "";
    const agentId = typeof query?.agentId === "string" ? query.agentId.trim() : "";
    if (!isSafeConversationId(conversationId)) {
      return {
        status: 400,
        body: { error: "Invalid conversationId: expected UUID." },
        headers: baseHeaders()
      };
    }
    if (!isSafeAgentId(agentId)) {
      return {
        status: 400,
        body: { error: "Invalid agentId." },
        headers: baseHeaders()
      };
    }
    try {
      const body = buildAgentDetailImpl({
        brainRoot: resolvedCtx.brainRoot,
        jobsRoot: resolvedJobsRoot,
        conversationId,
        agentId,
        ctx: resolvedCtx
      });
      return {
        status: 200,
        body,
        headers: baseHeaders()
      };
    } catch (err) {
      const msg = err?.message || String(err);
      const isNotFound = err?.code === "CONVERSATION_NOT_FOUND" || err?.code === "AGENT_NOT_FOUND";
      return {
        status: isNotFound ? 404 : 500,
        body: { error: msg },
        headers: baseHeaders()
      };
    }
  }

  async function handleCancelAudit(body = {}) {
    const input = body && typeof body === "object" ? body : {};
    const conversationId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
    const auditKey = typeof input.auditKey === "string" ? input.auditKey.trim() : "";
    const runId = typeof input.runId === "string" ? input.runId.trim() : "";
    if (!isSafeConversationId(conversationId)) {
      return {
        status: 400,
        body: { ok: false, error: "Invalid conversationId: expected UUID." },
        headers: baseHeaders()
      };
    }
    if (!AUDIT_KEY_RE.test(auditKey)) {
      return {
        status: 400,
        body: { ok: false, error: "Invalid auditKey: expected plan:<1-5> or code:<1-5>." },
        headers: baseHeaders()
      };
    }
    if (!RUN_ID_RE.test(runId)) {
      return {
        status: 400,
        body: { ok: false, error: "Invalid runId." },
        headers: baseHeaders()
      };
    }

    let stateDir;
    try {
      stateDir = resolveConversationWorkflowDir(resolvedCtx.brainRoot, conversationId);
    } catch (err) {
      return {
        status: err?.code === "PATH_CONTAINMENT" ? 400 : 500,
        body: { ok: false, error: err?.message || String(err) },
        headers: baseHeaders()
      };
    }
    if (!fs.existsSync(path.join(stateDir, "state.json"))) {
      return {
        status: 404,
        body: { ok: false, error: "Workflow state not found for conversation." },
        headers: baseHeaders()
      };
    }

    try {
      const began = await beginCancelAuditImpl(stateDir, {
        key: auditKey,
        runId,
        jobsRoot: resolvedJobsRoot
      });
      if (!began?.ok) {
        if (began?.reason === "NOT_FOUND") {
          return {
            status: 404,
            body: { ok: false, reason: began.reason, error: "Audit run not found." },
            headers: baseHeaders()
          };
        }
        return {
          status: 409,
          body: {
            ok: false,
            reason: began?.reason || "ALREADY_FINISHED",
            status: began?.status ?? null,
            error: "Audit run has already finished."
          },
          headers: baseHeaders()
        };
      }

      const audit = began.audit || {};
      if (began.alreadyCancelled) {
        return {
          status: 200,
          body: {
            ok: true,
            cancelled: true,
            alreadyCancelled: true,
            auditKey,
            runId,
            mode: audit.mode,
            round: audit.round,
            jobId: audit.jobId ?? null
          },
          headers: baseHeaders()
        };
      }

      if (audit.jobId) {
        let jobRes;
        try {
          jobRes = await cancelJobImpl(audit.jobId, resolvedCtx, {
            writeTombstoneOnMissing: true,
            jobsRoot: resolvedJobsRoot
          });
        } catch (err) {
          if (err?.code === "JOB_INTEGRATING") {
            await abortCancelAuditImpl(stateDir, {
              key: auditKey,
              runId,
              jobsRoot: resolvedJobsRoot
            });
            return {
              status: 409,
              body: {
                ok: false,
                code: "JOB_INTEGRATING",
                error: err.message || "Audit job is already integrating staged changes."
              },
              headers: baseHeaders()
            };
          }
          throw err;
        }
        if (!jobRes?.exited) {
          return {
            status: 504,
            body: {
              ok: false,
              code: "CANCEL_TIMEOUT",
              retryable: true,
              error: `Timed out stopping audit job ${audit.jobId}.`
            },
            headers: baseHeaders()
          };
        }
      }

      if (audit.runnerWinJobName || audit.runnerPgid || audit.runnerPid) {
        const runnerTarget = {
          pid: audit.runnerPid ?? null,
          pgid: audit.runnerPgid ?? null,
          winJobName: audit.runnerWinJobName ?? null
        };
        if (aliveImpl(runnerTarget)) {
          const term = await terminateImpl(audit.runnerPid || audit.runnerPgid, {
            processGroup: Boolean(audit.runnerPgid),
            winJobName: audit.runnerWinJobName || null
          });
          if (!term?.exited) {
            return {
              status: 504,
              body: {
                ok: false,
                code: "CANCEL_TIMEOUT",
                retryable: true,
                error: "Timed out terminating audit runner process."
              },
              headers: baseHeaders()
            };
          }
        }
      }

      if (audit.auditPid && audit.auditPid !== process.pid && aliveImpl({ pid: audit.auditPid })) {
        let waited = 0;
        while (waited < AUDIT_SELF_EXIT_WAIT_MS && aliveImpl({ pid: audit.auditPid })) {
          const step = Math.min(AUDIT_SELF_EXIT_POLL_MS, AUDIT_SELF_EXIT_WAIT_MS - waited);
          await sleepImpl(step);
          waited += step;
        }
        if (aliveImpl({ pid: audit.auditPid })) {
          const term = await terminateImpl(audit.auditPid, { processGroup: false });
          if (!term?.exited) {
            return {
              status: 504,
              body: {
                ok: false,
                code: "CANCEL_TIMEOUT",
                retryable: true,
                error: `Timed out terminating audit driver process ${audit.auditPid}.`
              },
              headers: baseHeaders()
            };
          }
        }
      }

      const completed = await completeCancelAuditImpl(stateDir, {
        key: auditKey,
        runId,
        jobsRoot: resolvedJobsRoot
      });
      if (!completed?.ok && completed?.reason === "STILL_ALIVE") {
        return {
          status: 504,
          body: {
            ok: false,
            code: "CANCEL_TIMEOUT",
            retryable: true,
            error: "Managed audit processes are still alive; retry cancellation."
          },
          headers: baseHeaders()
        };
      }
      if (!completed?.ok) {
        return {
          status: 409,
          body: {
            ok: false,
            reason: completed?.reason || "ALREADY_FINISHED",
            status: completed?.status ?? null,
            error: "Audit run could not be finalized as cancelled."
          },
          headers: baseHeaders()
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          cancelled: true,
          alreadyCancelled: Boolean(completed.alreadyCancelled),
          auditKey,
          runId,
          mode: audit.mode,
          round: audit.round,
          jobId: audit.jobId ?? null
        },
        headers: baseHeaders()
      };
    } catch (err) {
      return {
        status: 500,
        body: { ok: false, error: err?.message || String(err) },
        headers: baseHeaders()
      };
    }
  }

  return {
    getPageHtml,
    handleSnapshot,
    handleAgentDetail,
    handleCancelAudit
  };
}
