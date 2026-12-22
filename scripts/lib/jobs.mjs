// Background-job and durable session store for Codex & Native HTTP Chat runs.
//
// Each job is stored under `<storeDir>/jobs/<job-id>/`:
//   meta.json     job metadata + live/terminal status (0o600)
//   codex.log     streamed JSONL events + diagnostics (0o600)
//   output.txt    final captured message or review prose (0o600)
//   session.json  clean Round-2 continuation snapshot for HTTP jobs (0o600)
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createLru, statKey, statOf } from "./cache.mjs";
import { isManagedTargetAlive, killPidTree, terminatePidTreeAndWait } from "./codex.mjs";
import { acquireLock, acquireLockSync, pidAlive as lockPidAlive, releaseDirLockIfOwned } from "./file-lock.mjs";
import { activeSecrets, safeJson } from "./providers.mjs";
import { resolveRuntimeContext } from "./runtime-settings.mjs";
import { isWindowsJobAlive } from "./win-job.mjs";

export const JOB_ID_RE = /^[a-zA-Z0-9_-]+$/;
const metaCache = createLru(1024);

export function isActiveStatus(status) {
  return status === "queued" || status === "starting" || status === "running" || status === "cancelling";
}

function writePrivateJson(filePath, data, ctx) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, safeJson(data, activeSecrets(ctx)), { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

export function jobsRoot(ctx, overrideJobsRoot = null) {
  if (typeof overrideJobsRoot === "string" && overrideJobsRoot.trim()) {
    return path.resolve(overrideJobsRoot);
  }
  return path.join(resolveRuntimeContext(ctx).storeDir, "jobs");
}

function jobDir(id, ctx, overrideJobsRoot = null) {
  if (typeof id !== "string" || !JOB_ID_RE.test(id)) {
    throw new Error("Invalid job ID.");
  }
  return path.join(jobsRoot(ctx, overrideJobsRoot), id);
}

export function newJobId(kind) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = crypto.randomBytes(3).toString("hex");
  return `${kind}-${stamp}-${rand}`;
}

export function withJobLockSync(id, ctx, fn, { timeoutMs = 5000, staleMs = 30000, jobsRoot: overrideJobsRoot = null } = {}) {
  const dir = jobDir(id, ctx, overrideJobsRoot);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = acquireLockSync({ dir, lockName: "job.lock", timeoutMs, staleMs });
  try {
    return fn(paths(id, ctx, overrideJobsRoot));
  } finally {
    releaseDirLockIfOwned(lock);
  }
}

export async function mutateJobMeta(id, ctx, fn, { timeoutMs = 5000, jobsRoot: overrideJobsRoot = null } = {}) {
  const dir = jobDir(id, ctx, overrideJobsRoot);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = await acquireLock({ dir, lockName: "job.lock", timeoutMs });
  try {
    return await fn(paths(id, ctx, overrideJobsRoot));
  } finally {
    releaseDirLockIfOwned(lock);
  }
}

export function readMetaUncached(id, ctx, overrideJobsRoot = null) {
  const metaPath = paths(id, ctx, overrideJobsRoot).meta;
  let st;
  try {
    st = fs.lstatSync(metaPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    const err = new Error(`Refusing to read symlinked or non-file job metadata at ${metaPath}.`);
    err.code = "INVALID_JOB_META";
    throw err;
  }
  let raw;
  try {
    raw = fs.readFileSync(metaPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error(`Invalid job metadata object for "${id}".`);
    err.code = "INVALID_JOB_META";
    throw err;
  }
  if (parsed.id !== undefined && parsed.id !== id) {
    const err = new Error(`Job metadata id mismatch: expected "${id}", got "${String(parsed.id)}".`);
    err.code = "INVALID_JOB_META";
    throw err;
  }
  return parsed;
}

function writeMetaUnlocked(id, meta, ctx, overrideJobsRoot = null) {
  const p = paths(id, ctx, overrideJobsRoot).meta;
  meta.updatedAt = new Date().toISOString();
  writePrivateJson(p, meta, ctx);
  metaCache.delete(p);
}

export function createJob(meta, ctx) {
  const timeoutMs = ctx?.timeoutMs ?? 10000;
  const resolvedCtx = resolveRuntimeContext(ctx);
  fs.mkdirSync(resolvedCtx.storeDir, { recursive: true, mode: 0o700 });
  const admissionLock = acquireLockSync({
    dir: resolvedCtx.storeDir,
    lockName: "update-admission.lock",
    timeoutMs
  });
  try {
    return withJobLockSync(meta.id, resolvedCtx, () => {
      const existing = readMetaUncached(meta.id, resolvedCtx);
      if (existing && (existing.status === "cancelling" || existing.status === "cancelled")) {
        return existing;
      }
      const now = new Date().toISOString();
      const record = {
        status: "starting",
        phase: "queued",
        createdAt: now,
        updatedAt: now,
        ownerPid: process.pid,
        pid: null,
        pgid: null,
        winJobName: null,
        childPid: null,
        childPgid: null,
        childWinJobName: null,
        exitCode: null,
        ...meta
      };
      writeMetaUnlocked(meta.id, record, resolvedCtx);
      return record;
    });
  } finally {
    releaseDirLockIfOwned(admissionLock);
  }
}

export function discardQueuedJob(id, ctx) {
  const p = paths(id, ctx);
  if (!fs.existsSync(p.dir)) return false;
  const removed = withJobLockSync(id, ctx, () => {
    const meta = readMetaUncached(id, ctx);
    if (!meta || meta.status !== "queued" || meta.ownerPid !== process.pid) {
      return false;
    }
    fs.rmSync(p.meta, { force: true });
    metaCache.delete(p.meta);
    return true;
  });
  if (removed && fs.existsSync(p.dir) && fs.readdirSync(p.dir).length === 0) {
    fs.rmdirSync(p.dir);
  }
  return removed;
}

export function adoptPreallocatedJob(id, patch = {}, ctx) {
  return withJobLockSync(id, ctx, () => {
    const meta = readMetaUncached(id, ctx);
    if (!meta) {
      return { adopted: false, status: "missing", meta: null };
    }
    if (meta.status !== "queued") {
      return { adopted: false, status: meta.status, meta };
    }
    const next = {
      ...meta,
      ...patch,
      status: patch.status || "running"
    };
    writeMetaUnlocked(id, next, ctx);
    return { adopted: true, status: next.status, meta: next };
  });
}

export function paths(id, ctx, overrideJobsRoot = null) {
  const dir = jobDir(id, ctx, overrideJobsRoot);
  return {
    dir,
    meta: path.join(dir, "meta.json"),
    log: path.join(dir, "codex.log"),
    output: path.join(dir, "output.txt"),
    session: path.join(dir, "session.json")
  };
}

export function readMeta(id, ctx) {
  const metaPath = paths(id, ctx).meta;
  const s = statOf(metaPath);
  if (s.size < 0) {
    metaCache.delete(metaPath);
    return null;
  }
  const key = statKey(s);
  const hit = metaCache.get(metaPath);
  if (hit && hit.key === key) {
    return structuredClone(hit.meta);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    metaCache.set(metaPath, { key, meta: parsed });
    return structuredClone(parsed);
  } catch {
    metaCache.delete(metaPath);
    return null;
  }
}

export function writeMeta(id, meta, ctx) {
  withJobLockSync(id, ctx, () => {
    writeMetaUnlocked(id, meta, ctx);
  });
}

export function updateMeta(id, patch, ctx) {
  return withJobLockSync(id, ctx, () => {
    const meta = readMetaUncached(id, ctx);
    if (!meta) return null;
    const safePatch = { ...patch };
    if (meta.status === "cancelling" || meta.status === "cancelled") {
      delete safePatch.status;
      delete safePatch.phase;
      delete safePatch.exitCode;
      delete safePatch.finishedAt;
    }
    Object.assign(meta, safePatch);
    writeMetaUnlocked(id, meta, ctx);
    return meta;
  });
}

export function spawnUnderJobLockSync(
  id,
  ctx,
  spawnFn,
  { fieldPrefix = "child", persistImpl = null, killOnAbort = null } = {}
) {
  const fields =
    fieldPrefix === "root"
      ? { pid: "pid", pgid: "pgid", winJobName: "winJobName" }
      : { pid: "childPid", pgid: "childPgid", winJobName: "childWinJobName" };
  return withJobLockSync(id, ctx, () => {
    const meta = readMetaUncached(id, ctx);
    if (!meta || meta.status === "cancelling" || meta.status === "cancelled") {
      return {
        spawned: false,
        status: meta?.status ?? "missing",
        child: null,
        pid: null,
        pgid: null,
        winJobName: null
      };
    }
    const spawned = spawnFn();
    const {
      child = null,
      pid = null,
      pgid = null,
      winJobName = null,
      releaseCommitBarrier = null,
      abortCommitBarrier = null
    } = spawned;
    const next = {
      ...meta,
      [fields.pid]: pid ?? null,
      [fields.pgid]: pgid ?? null,
      [fields.winJobName]: winJobName ?? null,
      updatedAt: new Date().toISOString()
    };
    try {
      if (typeof persistImpl === "function") {
        persistImpl(id, next, ctx);
      } else {
        writeMetaUnlocked(id, next, ctx);
      }
    } catch (err) {
      try {
        abortCommitBarrier?.();
      } catch {}
      try {
        if (typeof killOnAbort === "function") {
          killOnAbort(spawned);
        } else {
          killPidTree(pid ?? null, {
            signal: "SIGKILL",
            processGroup: process.platform !== "win32" && Boolean(pgid),
            winJobName: winJobName || null
          });
        }
      } catch {}
      throw err;
    }
    releaseCommitBarrier?.();
    return {
      spawned: true,
      child,
      pid: pid ?? null,
      pgid: pgid ?? null,
      winJobName: winJobName ?? null,
      meta: next
    };
  });
}

export async function transitionJobToIntegrating(id, patch = {}, ctx) {
  return mutateJobMeta(id, ctx, () => {
    const meta = readMetaUncached(id, ctx);
    if (!meta || meta.status === "cancelling" || meta.status === "cancelled") {
      return { allowed: false, status: meta?.status ?? "missing", meta };
    }
    const next = {
      ...meta,
      ...patch,
      status: "running",
      phase: "integrating staged changes"
    };
    delete next.exitCode;
    writeMetaUnlocked(id, next, ctx);
    return { allowed: true, status: next.status, meta: next };
  });
}

export async function commitJobTerminalMeta(id, patch = {}, ctx) {
  return mutateJobMeta(id, ctx, () => {
    const meta = readMetaUncached(id, ctx);
    if (!meta || meta.status === "cancelling" || meta.status === "cancelled") {
      return { committed: false, status: meta?.status ?? "missing", meta };
    }
    const next = { ...meta, ...patch };
    writeMetaUnlocked(id, next, ctx);
    return { committed: true, status: next.status, meta: next };
  });
}

export function isJobProcessesAlive(meta, opts = {}) {
  if (!meta) return false;
  const platform = opts.platform || process.platform;
  const checkPid = opts.pidAliveImpl || lockPidAlive;
  if (
    (meta.status === "queued" || meta.status === "starting") &&
    Number.isInteger(meta.ownerPid) &&
    meta.ownerPid > 0
  ) {
    if (checkPid(meta.ownerPid)) return true;
  }
  const isWindowsStarting =
    platform === "win32" &&
    (meta.status === "starting" ||
      (meta.status === "cancelling" && meta.cancelFromStatus === "starting"));
  if (
    isWindowsStarting &&
    meta.winJobName &&
    Number.isInteger(meta.pid) &&
    meta.pid > 0 &&
    checkPid(meta.pid)
  ) {
    return true;
  }
  if (meta.pid || meta.pgid || meta.winJobName) {
    if (
      isManagedTargetAlive(
        { pid: meta.pid ?? null, pgid: meta.pgid ?? null, winJobName: meta.winJobName ?? null },
        opts
      )
    ) {
      return true;
    }
  }
  if (meta.childPid || meta.childPgid || meta.childWinJobName) {
    if (
      isManagedTargetAlive(
        {
          pid: meta.childPid ?? null,
          pgid: meta.childPgid ?? null,
          winJobName: meta.childWinJobName ?? null
        },
        opts
      )
    ) {
      return true;
    }
  }
  return false;
}

export function readSession(id, ctx) {
  const sessionPath = paths(id, ctx).session;
  if (!fs.existsSync(sessionPath)) return null;
  return JSON.parse(fs.readFileSync(sessionPath, "utf8"));
}

export function writeSession(id, sessionData, ctx) {
  writePrivateJson(paths(id, ctx).session, sessionData, ctx);
}

export function listJobs({ cwd, all = false, ctx } = {}) {
  const root = jobsRoot(ctx);
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch {
    return [];
  }
  const resolvedCwd = cwd ? path.resolve(cwd) : null;
  const jobs = [];
  for (const id of entries) {
    if (!JOB_ID_RE.test(id)) continue;
    const meta = readMeta(id, ctx);
    if (!meta) continue;
    if (isActiveStatus(meta.status)) {
      reconcile(meta, ctx);
    }
    if (all || (resolvedCwd && path.resolve(meta.cwd || "") === resolvedCwd)) {
      jobs.push(meta);
    }
  }
  jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return jobs;
}

function commitCancelledJobLocked(id, meta, p, ctx, { finishedAt = null, jobsRoot: overrideJobsRoot = null } = {}) {
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(p.output)) {
    const tmpOut = `${p.output}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmpOut, "Cancelled by user.\n", { mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(tmpOut, 0o600);
    fs.renameSync(tmpOut, p.output);
  }
  const cancelEventLine = JSON.stringify({
    type: "turn.failed",
    error: { message: "cancelled by user" }
  });
  const existingLog = fs.existsSync(p.log) ? fs.readFileSync(p.log, "utf8") : "";
  if (!existingLog.includes(cancelEventLine)) {
    const logFd = fs.openSync(p.log, "a", 0o600);
    try {
      if (process.platform !== "win32") fs.chmodSync(p.log, 0o600);
      fs.writeSync(logFd, cancelEventLine + "\n");
    } finally {
      fs.closeSync(logFd);
    }
  }
  meta.status = "cancelled";
  meta.phase = "cancelled by user";
  meta.exitCode = 130;
  if (!meta.finishedAt) {
    meta.finishedAt = finishedAt || new Date().toISOString();
  }
  writeMetaUnlocked(id, meta, ctx, overrideJobsRoot);
  return meta;
}

export function inspectJobLivenessReadOnly(meta, opts = {}) {
  if (!meta || typeof meta !== "object") {
    return { activeStatus: false, processAlive: false, staleActive: false };
  }
  const activeStatus = isActiveStatus(meta.status);
  if (!activeStatus) {
    return { activeStatus: false, processAlive: false, staleActive: false };
  }
  const processAlive = isJobProcessesAlive(meta, opts);
  return { activeStatus: true, processAlive, staleActive: !processAlive };
}

export function listActiveJobIdsReadOnly(ctx, opts = {}) {
  const overrideJobsRoot = opts.jobsRoot ?? null;
  const root = jobsRoot(ctx, overrideJobsRoot);
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return [];
    throw err;
  }
  const activeIds = [];
  for (const id of entries.sort()) {
    if (!JOB_ID_RE.test(id)) continue;
    let st;
    try {
      st = fs.lstatSync(path.join(root, id));
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const meta = readMetaUncached(id, ctx, overrideJobsRoot);
    if (!meta) continue;
    const liveness = inspectJobLivenessReadOnly(meta, opts);
    if (liveness.activeStatus && liveness.processAlive) {
      activeIds.push(id);
    }
  }
  return activeIds;
}

/** Reconcile a stale active job. Caller MUST already hold job.lock (level 8). */
export function reconcileLocked(meta, p, ctx, opts = {}) {
  if (!isActiveStatus(meta.status)) return meta;
  const lockedJobId = path.basename(p.dir);
  if (meta.id !== undefined && meta.id !== lockedJobId) {
    const err = new Error(`Job metadata id mismatch under lock: expected "${lockedJobId}", got "${String(meta.id)}".`);
    err.code = "INVALID_JOB_META";
    throw err;
  }
  const overrideJobsRoot = opts.jobsRoot ?? null;
  const latest = readMetaUncached(lockedJobId, ctx, overrideJobsRoot);
  if (!latest) return null;
  if (!isActiveStatus(latest.status)) {
    Object.assign(meta, latest);
    return latest;
  }
  if (isJobProcessesAlive(latest, opts)) {
    Object.assign(meta, latest);
    return latest;
  }
  const logStat = statOf(p.log);
  const updMs = Date.parse(latest.updatedAt || "") || 0;
  const bestMs = Math.max(updMs, logStat.size > 0 ? logStat.mtime : 0);
  const inferredFinishedAt = bestMs > 0 ? new Date(bestMs).toISOString() : new Date().toISOString();
  if (latest.status === "cancelling") {
    commitCancelledJobLocked(lockedJobId, latest, p, ctx, {
      finishedAt: inferredFinishedAt,
      jobsRoot: overrideJobsRoot
    });
  } else {
    latest.status = "failed";
    latest.phase = "process exited without reporting completion";
    if (!latest.finishedAt) {
      latest.finishedAt = inferredFinishedAt;
    }
    writeMetaUnlocked(lockedJobId, latest, ctx, overrideJobsRoot);
  }
  Object.assign(meta, latest);
  return latest;
}

/** If a job claims to be active but all managed processes are gone, reconcile it under job.lock. */
export function reconcile(meta, ctx, opts = {}) {
  if (!isActiveStatus(meta.status)) return meta;
  return withJobLockSync(meta.id, ctx, (p) => reconcileLocked(meta, p, ctx, opts), {
    jobsRoot: opts.jobsRoot ?? null
  });
}

export async function cancelJobById(
  jobId,
  ctx,
  {
    graceMs = 1500,
    forceMs = 1000,
    pollMs = 50,
    jobsRoot: overrideJobsRoot = null,
    writeTombstoneOnMissing = false,
    terminateImpl = terminatePidTreeAndWait,
    aliveImpl = isJobProcessesAlive,
    aliveOpts = {},
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  } = {}
) {
  // Phase 1: lock, mark cancelling (or write persistent tombstone if missing)
  const phase1 = await mutateJobMeta(
    jobId,
    ctx,
    () => {
      const meta = readMetaUncached(jobId, ctx, overrideJobsRoot);
      if (!meta) {
        if (writeTombstoneOnMissing) {
          const now = new Date().toISOString();
          const tombstone = {
            id: jobId,
            status: "cancelled",
            phase: "cancelled by user",
            exitCode: 130,
            createdAt: now,
            updatedAt: now,
            finishedAt: now,
            ownerPid: null,
            pid: null,
            pgid: null,
            winJobName: null,
            childPid: null,
            childPgid: null,
            childWinJobName: null
          };
          writeMetaUnlocked(jobId, tombstone, ctx, overrideJobsRoot);
          return { done: true, result: { ok: true, alreadyFinished: false, exited: true, status: "cancelled", jobId } };
        }
        return { done: true, result: { ok: true, alreadyFinished: true, exited: true, status: "missing", jobId } };
      }
      if (!isActiveStatus(meta.status)) {
        return { done: true, result: { ok: true, alreadyFinished: true, exited: true, status: meta.status, jobId } };
      }
      if (meta.phase === "integrating staged changes") {
        const err = new Error(`Job "${jobId}" is currently committing staged integration; wait for completion.`);
        err.code = "JOB_INTEGRATING";
        throw err;
      }
      if (meta.status !== "cancelling") {
        if (meta.status === "starting") {
          meta.cancelFromStatus = "starting";
        }
        meta.status = "cancelling";
        meta.phase = "cancelling by user";
        writeMetaUnlocked(jobId, meta, ctx, overrideJobsRoot);
      }
      return {
        done: false,
        snapshot: {
          fromStarting: meta.cancelFromStatus === "starting",
          pid: meta.pid ?? null,
          pgid: meta.pgid ?? null,
          winJobName: meta.winJobName ?? null,
          childPid: meta.childPid ?? null,
          childPgid: meta.childPgid ?? null,
          childWinJobName: meta.childWinJobName ?? null
        }
      };
    },
    { jobsRoot: overrideJobsRoot }
  );
  if (phase1.done) return phase1.result;

  const snap = phase1.snapshot;
  const termPlatform = aliveOpts.platform || process.platform;
  // Phase 2: terminate outside job.lock — child first, then root
  if (snap.childWinJobName || snap.childPgid || snap.childPid) {
    const childRes = await terminateImpl(snap.childPid ?? snap.childPgid ?? null, {
      ...aliveOpts,
      processGroup: Boolean(snap.childPgid),
      winJobName: snap.childWinJobName || null,
      graceMs,
      forceMs
    });
    if (!childRes?.exited) {
      return {
        ok: false,
        exited: false,
        code: "CANCEL_TIMEOUT",
        status: "cancelling",
        jobId,
        error: childRes?.error || "Child process did not exit."
      };
    }
  }
  if (snap.winJobName || snap.pgid || snap.pid) {
    const rootRes = await terminateImpl(snap.pid ?? snap.pgid ?? null, {
      ...aliveOpts,
      processGroup: Boolean(snap.pgid),
      winJobName: snap.winJobName || null,
      graceMs,
      forceMs
    });
    if (!rootRes?.exited) {
      return {
        ok: false,
        exited: false,
        code: "CANCEL_TIMEOUT",
        status: "cancelling",
        jobId,
        error: rootRes?.error || "Runner process did not exit."
      };
    }
    // Windows starting job before CreateJobObjectW: wait for named Job Object activation (to terminate by job name)
    // or wrapper self-exit after __run-job observes cancelling — never fall back to PID-only taskkill.
    if (
      termPlatform === "win32" &&
      snap.fromStarting &&
      snap.winJobName &&
      Number.isInteger(snap.pid) &&
      snap.pid > 0
    ) {
      const checkPid = aliveOpts.pidAliveImpl || lockPidAlive;
      const checkWinJob = aliveOpts.winJobAliveImpl || isWindowsJobAlive;
      const startupDeadline = Date.now() + Math.max(0, graceMs);
      while (checkPid(snap.pid)) {
        if (checkWinJob(snap.winJobName)) {
          const lateJobRes = await terminateImpl(snap.pid, {
            ...aliveOpts,
            processGroup: false,
            winJobName: snap.winJobName,
            graceMs: Math.max(0, startupDeadline - Date.now()),
            forceMs
          });
          if (!lateJobRes?.exited) {
            return {
              ok: false,
              exited: false,
              code: "CANCEL_TIMEOUT",
              status: "cancelling",
              jobId,
              error: lateJobRes?.error || "Windows startup job did not exit."
            };
          }
          if (!checkPid(snap.pid)) break;
        }
        const remaining = startupDeadline - Date.now();
        if (remaining <= 0) {
          return {
            ok: false,
            exited: false,
            code: "CANCEL_TIMEOUT",
            status: "cancelling",
            jobId,
            error: "Windows startup wrapper did not exit before timeout."
          };
        }
        await sleepImpl(Math.min(pollMs, remaining));
      }
    }
  }

  // Phase 3: re-verify under job.lock and commit terminal cancelled state
  return mutateJobMeta(
    jobId,
    ctx,
    (p) => {
      const latest = readMetaUncached(jobId, ctx, overrideJobsRoot);
      if (!latest) {
        return { ok: true, alreadyFinished: true, exited: true, status: "missing", jobId };
      }
      if (latest.status === "cancelled") {
        return { ok: true, alreadyFinished: true, exited: true, status: "cancelled", jobId };
      }
      if (!isActiveStatus(latest.status)) {
        return { ok: true, alreadyFinished: true, exited: true, status: latest.status, jobId };
      }
      if (aliveImpl(latest, aliveOpts)) {
        return { ok: false, exited: false, code: "CANCEL_TIMEOUT", status: "cancelling", jobId };
      }
      commitCancelledJobLocked(jobId, latest, p, ctx, { jobsRoot: overrideJobsRoot });
      return { ok: true, alreadyFinished: false, exited: true, status: "cancelled", jobId };
    },
    { jobsRoot: overrideJobsRoot }
  );
}

export function pidAlive(pid) {
  return lockPidAlive(pid);
}

export function elapsed(meta) {
  const start = Date.parse(meta.createdAt);
  if (!Number.isFinite(start)) return "";
  const isActive = isActiveStatus(meta.status);
  const endRaw = meta.finishedAt || (isActive ? null : meta.updatedAt);
  const end = endRaw ? Date.parse(endRaw) : (isActive ? Date.now() : start);
  if (!Number.isFinite(end) || end < start) return "";
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  return `${mins}m${String(secs % 60).padStart(2, "0")}s`;
}

function isCompatibleJobKind(a, b) {
  if (a === b) return true;
  const reviews = new Set(["review", "adversarial-review"]);
  return reviews.has(a) && reviews.has(b);
}

/**
 * Strictly resolve a parent session for continuation (`--parent-job`, `--resume`, or `--resume-last`).
 * Only matches `status === "completed"` parent jobs and verifies exact destination, cwd, model, kind, and reviewScope.
 */
export function resumeSession(flags, provider, cwd, { model = null, kind = "task", reviewScope = null, ctx } = {}) {
  const parentJobFlag = flags["parent-job"];
  const hasResume = flags.resume !== undefined;
  const hasResumeLast = Boolean(flags["resume-last"]);

  if (parentJobFlag === undefined && !hasResume && !hasResumeLast) {
    return null;
  }
  if (hasResume && (!flags.resume || hasResumeLast)) {
    throw new Error("Choose --resume <session-id> or --resume-last.");
  }

  let job = null;
  if (parentJobFlag !== undefined) {
    if (typeof parentJobFlag !== "string" || !JOB_ID_RE.test(parentJobFlag)) {
      throw new Error("Invalid --parent-job ID.");
    }
    job = readMeta(parentJobFlag, ctx);
    if (!job) {
      throw new Error(`Parent job "${parentJobFlag}" not found.`);
    }
    if (job.status !== "completed") {
      throw new Error(`Parent job "${job.id}" is not completed (status=${job.status}).`);
    }
    if (hasResume && job.sessionId !== flags.resume) {
      throw new Error(`Parent job "${job.id}" sessionId (${job.sessionId}) does not match --resume ${flags.resume}.`);
    }
  } else {
    const jobs = listJobs({ cwd, all: hasResume, ctx });
    job = jobs.find((j) => {
      if (j.status !== "completed" || !j.sessionId) return false;
      if (hasResume) return j.sessionId === flags.resume;
      return isCompatibleJobKind(j.kind, kind);
    });
    if (!job) {
      throw new Error("No completed recorded session with a known destination to resume.");
    }
  }

  if (!job.sessionId) {
    throw new Error(`Parent job "${job.id}" has no recorded sessionId.`);
  }
  if (!job.providerId) {
    throw new Error("This session predates recorded provider destinations. Start a new task.");
  }
  if (job.providerId !== provider.id || (job.baseUrl ?? null) !== (provider.baseUrl ?? null)) {
    throw new Error("Resume destination differs from the recorded session.");
  }
  if (path.resolve(job.cwd || "") !== path.resolve(cwd)) {
    throw new Error("Resume working directory differs from the recorded session.");
  }
  if (model && job.model !== model) {
    throw new Error(`Resume model (${model}) differs from the recorded session (${job.model}).`);
  }
  if (!isCompatibleJobKind(job.kind, kind)) {
    throw new Error(`Resume job kind (${kind}) is incompatible with parent kind (${job.kind}).`);
  }
  if ((job.reviewScope ?? null) !== (reviewScope ?? null)) {
    throw new Error(
      `Resume reviewScope (${reviewScope ?? "none"}) differs from the recorded session (${job.reviewScope ?? "none"}).`
    );
  }

  return {
    sessionId: job.sessionId,
    parentJobId: job.id,
    parentMeta: job
  };
}
