// Read-only storage scanner, shared deterministic selector, and lock-ordered
// cleanup manager ("存储回收站") for Codex jobs, committed archives, and caches.
import fs from "node:fs";
import path from "node:path";

import { acquireLock, LOCK_TIMEOUT_MS, releaseDirLockIfOwned } from "./file-lock.mjs";
import {
  JOB_ID_RE,
  inspectJobLivenessReadOnly,
  isActiveStatus,
  jobsRoot,
  readMetaUncached,
  reconcileLocked,
  withJobLockSync
} from "./jobs.mjs";
import { resolveRuntimeContext } from "./runtime-settings.mjs";
import {
  collectLiveWorkflowProtection,
  collectLiveWorkflowProtectionLocked,
  isCommittedArchiveDirName,
  listCommittedArchiveEntries,
  recoverPendingReset,
  resolveCommittedArchiveEntry
} from "./workflow-state.mjs";

export const DISPOSABLE_CACHE_FILES = Object.freeze([
  "remote_usage_cache.json",
  "rate_limits_cache.json",
  "update_cache.json"
]);

const CONV_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86400_000;

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
}

function isWithinRoot(base, target) {
  const rel = path.relative(base, target);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function dirSizeStats(rootDir) {
  let bytes = 0;
  let fileCount = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
      throw err;
    }
    for (const name of entries) {
      const abs = path.join(dir, name);
      const st = lstatOrNull(abs);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        stack.push(abs);
      } else if (st.isFile()) {
        bytes += st.size;
        fileCount += 1;
      }
    }
  }
  return { bytes, fileCount };
}

function listSafeConversationWorkflows(brainRoot) {
  const rootStat = lstatOrNull(brainRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  const realBrainRoot = fs.realpathSync(brainRoot);
  const out = [];
  for (const entry of fs.readdirSync(brainRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !CONV_UUID_RE.test(entry.name)) continue;
    const wfDir = path.join(brainRoot, entry.name, "workflow");
    const wfStat = lstatOrNull(wfDir);
    if (!wfStat || wfStat.isSymbolicLink() || !wfStat.isDirectory()) continue;
    if (!isWithinRoot(realBrainRoot, fs.realpathSync(wfDir))) continue;
    out.push({ conversationId: entry.name, wfDir });
  }
  out.sort((a, b) => a.conversationId.localeCompare(b.conversationId));
  return out;
}

function isProtectedByRunStartedAt(meta, liveRunStartedAts) {
  if (!meta) return false;
  if (typeof meta.runStartedAt === "string" && meta.runStartedAt && liveRunStartedAts.has(meta.runStartedAt)) {
    return true;
  }
  const receiptRun = meta.integrationReceipt?.runStartedAt;
  return typeof receiptRun === "string" && Boolean(receiptRun) && liveRunStartedAts.has(receiptRun);
}

// Strictly read-only storage scanner (zero disk writes, zero locks, never calls reconcile).
export function scanStorage({ ctx, brainRoot, jobsRoot: overrideJobsRoot, aliveOpts = {} } = {}) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const effectiveBrainRoot = brainRoot ? path.resolve(brainRoot) : resolvedCtx.brainRoot;
  const effectiveJobsRoot = overrideJobsRoot ? path.resolve(overrideJobsRoot) : jobsRoot(resolvedCtx);
  const protection = collectLiveWorkflowProtection(effectiveBrainRoot);

  const jobs = [];
  let jobsDirEntries = [];
  const jobsRootStat = lstatOrNull(effectiveJobsRoot);
  if (jobsRootStat && !jobsRootStat.isSymbolicLink() && jobsRootStat.isDirectory()) {
    jobsDirEntries = fs.readdirSync(effectiveJobsRoot).sort();
  }
  const realJobsRoot = jobsDirEntries.length > 0 ? fs.realpathSync(effectiveJobsRoot) : effectiveJobsRoot;
  for (const jobId of jobsDirEntries) {
    if (!JOB_ID_RE.test(jobId)) continue;
    const dir = path.join(effectiveJobsRoot, jobId);
    const st = lstatOrNull(dir);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    if (!isWithinRoot(realJobsRoot, fs.realpathSync(dir))) continue;
    let meta = null;
    let invalidMetaReason = null;
    try {
      meta = readMetaUncached(jobId, resolvedCtx, effectiveJobsRoot);
    } catch (err) {
      if (err?.code === "INVALID_JOB_META" || err instanceof SyntaxError) {
        invalidMetaReason = "invalid_meta";
      } else {
        throw err;
      }
    }
    const liveness = inspectJobLivenessReadOnly(meta, aliveOpts);
    let isProtected = false;
    let protectReason = null;
    if (invalidMetaReason) {
      isProtected = true;
      protectReason = invalidMetaReason;
    } else if (liveness.activeStatus && liveness.processAlive) {
      isProtected = true;
      protectReason = "active";
    } else if (protection.referencedJobIds.has(jobId)) {
      isProtected = true;
      protectReason = "live_workflow";
    } else if (isProtectedByRunStartedAt(meta, protection.liveRunStartedAts)) {
      isProtected = true;
      protectReason = "live_workflow_run";
    }
    const staleActive = Boolean(liveness.activeStatus && !liveness.processAlive && !isProtected);
    const { bytes, fileCount } = dirSizeStats(dir);
    jobs.push({
      id: jobId,
      status: meta?.status ?? "missing",
      kind: meta?.kind ?? null,
      createdAt: meta?.createdAt ?? null,
      updatedAt: meta?.updatedAt ?? null,
      finishedAt: meta?.finishedAt ?? null,
      bytes,
      fileCount,
      protected: isProtected,
      protectReason,
      staleActive
    });
  }

  const archives = [];
  for (const { conversationId, wfDir } of listSafeConversationWorkflows(effectiveBrainRoot)) {
    for (const entry of listCommittedArchiveEntries(wfDir)) {
      const { bytes, fileCount } = dirSizeStats(entry.dir);
      archives.push({
        conversationId,
        archiveId: entry.archiveId,
        title: entry.title,
        archivedAt: entry.archivedAt,
        updatedAt: entry.updatedAt,
        bytes,
        fileCount
      });
    }
  }

  const caches = [];
  for (const name of DISPOSABLE_CACHE_FILES) {
    const filePath = path.join(resolvedCtx.storeDir, name);
    const st = lstatOrNull(filePath);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    caches.push({
      name,
      bytes: st.size,
      mtimeMs: st.mtimeMs
    });
  }

  const jobsBytes = jobs.reduce((sum, j) => sum + j.bytes, 0);
  const archivesBytes = archives.reduce((sum, a) => sum + a.bytes, 0);
  const cachesBytes = caches.reduce((sum, c) => sum + c.bytes, 0);

  return {
    scannedAt: new Date().toISOString(),
    storeDir: resolvedCtx.storeDir,
    brainRoot: effectiveBrainRoot,
    jobsRoot: effectiveJobsRoot,
    jobs,
    archives,
    caches,
    totals: {
      jobsBytes,
      jobsCount: jobs.length,
      protectedJobsCount: jobs.filter((j) => j.protected).length,
      staleActiveJobsCount: jobs.filter((j) => j.staleActive).length,
      archivesBytes,
      archivesCount: archives.length,
      cachesBytes,
      cachesCount: caches.length,
      totalBytes: jobsBytes + archivesBytes + cachesBytes
    }
  };
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function jobTimestampMs(job) {
  return Date.parse(job.finishedAt || job.updatedAt || job.createdAt || "") || 0;
}

export function selectStorageCleanupTargets(scanResult, { policy, items, nowMs = Date.now() } = {}) {
  const hasPolicy = policy !== undefined && policy !== null;
  const hasItems = items !== undefined && items !== null;
  if (hasPolicy === hasItems) {
    throw makeError("INVALID_CLEANUP_SELECTOR", 'Specify exactly one of "policy" or "items".');
  }

  const selectedJobs = [];
  const selectedArchives = [];
  let selectedCaches = [];
  const skipped = [];

  if (hasPolicy) {
    if (!isPlainObject(policy)) {
      throw makeError("INVALID_CLEANUP_SELECTOR", '"policy" must be a plain object.');
    }
    const {
      keepLatestJobs,
      jobsOlderThanDays,
      pruneAllArchives,
      archivesOlderThanDays,
      clearCaches
    } = policy;
    if (keepLatestJobs !== undefined && (!Number.isInteger(keepLatestJobs) || keepLatestJobs < 0)) {
      throw makeError("INVALID_CLEANUP_SELECTOR", "policy.keepLatestJobs must be a non-negative integer.");
    }
    if (
      jobsOlderThanDays !== undefined &&
      (typeof jobsOlderThanDays !== "number" || !Number.isFinite(jobsOlderThanDays) || jobsOlderThanDays < 0)
    ) {
      throw makeError("INVALID_CLEANUP_SELECTOR", "policy.jobsOlderThanDays must be a non-negative number.");
    }
    if (
      archivesOlderThanDays !== undefined &&
      (typeof archivesOlderThanDays !== "number" || !Number.isFinite(archivesOlderThanDays) || archivesOlderThanDays < 0)
    ) {
      throw makeError("INVALID_CLEANUP_SELECTOR", "policy.archivesOlderThanDays must be a non-negative number.");
    }

    const hasJobSelector = keepLatestJobs !== undefined || jobsOlderThanDays !== undefined;
    if (hasJobSelector) {
      const deletableJobs = scanResult.jobs
        .filter((j) => !j.protected)
        .sort((a, b) => {
          const diff = jobTimestampMs(b) - jobTimestampMs(a);
          return diff !== 0 ? diff : b.id.localeCompare(a.id);
        });
      for (let i = 0; i < deletableJobs.length; i += 1) {
        const job = deletableJobs[i];
        const keepMatch = keepLatestJobs === undefined ? true : i >= keepLatestJobs;
        const ageMatch =
          jobsOlderThanDays === undefined
            ? true
            : jobsOlderThanDays === 0
              ? true
              : nowMs - jobTimestampMs(job) >= jobsOlderThanDays * DAY_MS;
        if (keepMatch && ageMatch) {
          selectedJobs.push(job);
        }
      }
    }

    if (pruneAllArchives === true) {
      selectedArchives.push(...scanResult.archives);
    } else if (archivesOlderThanDays !== undefined) {
      for (const archive of scanResult.archives) {
        const archMs = Date.parse(archive.archivedAt || "") || 0;
        if (archivesOlderThanDays === 0 || nowMs - archMs >= archivesOlderThanDays * DAY_MS) {
          selectedArchives.push(archive);
        }
      }
    }

    if (clearCaches === true) {
      selectedCaches = [...scanResult.caches];
    }
  } else {
    if (!isPlainObject(items)) {
      throw makeError("INVALID_CLEANUP_SELECTOR", '"items" must be a plain object.');
    }
    const jobsById = new Map(scanResult.jobs.map((j) => [j.id, j]));
    const seenJobIds = new Set();
    for (const jobId of items.jobIds || []) {
      if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId)) {
        throw makeError("INVALID_CLEANUP_SELECTOR", `Invalid jobId "${String(jobId)}".`);
      }
      if (seenJobIds.has(jobId)) continue;
      seenJobIds.add(jobId);
      const job = jobsById.get(jobId);
      if (!job) {
        skipped.push({ kind: "job", id: jobId, reason: "not_found" });
      } else if (job.protected) {
        skipped.push({ kind: "job", id: jobId, reason: job.protectReason || "protected" });
      } else {
        selectedJobs.push(job);
      }
    }

    const archivesByKey = new Map(scanResult.archives.map((a) => [`${a.conversationId}/${a.archiveId}`, a]));
    const seenArchiveKeys = new Set();
    for (const ref of items.archives || []) {
      if (
        !isPlainObject(ref) ||
        typeof ref.conversationId !== "string" ||
        !CONV_UUID_RE.test(ref.conversationId) ||
        typeof ref.archiveId !== "string" ||
        !isCommittedArchiveDirName(ref.archiveId)
      ) {
        throw makeError("INVALID_CLEANUP_SELECTOR", "Invalid archive reference in items.archives.");
      }
      const key = `${ref.conversationId}/${ref.archiveId}`;
      if (seenArchiveKeys.has(key)) continue;
      seenArchiveKeys.add(key);
      const archive = archivesByKey.get(key);
      if (!archive) {
        skipped.push({ kind: "archive", id: key, reason: "not_found" });
      } else {
        selectedArchives.push(archive);
      }
    }

    if (items.clearCaches === true) {
      selectedCaches = [...scanResult.caches];
    }
  }

  const estimatedFreedBytes =
    selectedJobs.reduce((sum, j) => sum + j.bytes, 0) +
    selectedArchives.reduce((sum, a) => sum + a.bytes, 0) +
    selectedCaches.reduce((sum, c) => sum + c.bytes, 0);

  return { selectedJobs, selectedArchives, selectedCaches, skipped, estimatedFreedBytes };
}

function isRetryableFsError(err) {
  return err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES";
}

function removeJobPayloadFirst(p, jobId, rmSyncImpl = fs.rmSync) {
  let children;
  try {
    children = fs.readdirSync(p.dir);
  } catch (err) {
    if (err?.code === "ENOENT") return { deleted: false, reason: "not_found", bytes: 0 };
    throw err;
  }
  const sizeBefore = dirSizeStats(p.dir).bytes;
  for (const name of children) {
    if (name === "meta.json" || name === "job.lock") continue;
    const childPath = path.join(p.dir, name);
    try {
      rmSyncImpl(childPath, { recursive: true, force: true });
    } catch (err) {
      if (isRetryableFsError(err)) {
        const sizeAfter = dirSizeStats(p.dir).bytes;
        return {
          deleted: false,
          reason: "delete_failed",
          error: err.message,
          retryable: true,
          bytes: Math.max(0, sizeBefore - sizeAfter)
        };
      }
      throw err;
    }
  }
  if (fs.existsSync(p.meta)) {
    try {
      rmSyncImpl(p.meta, { force: true });
    } catch (err) {
      if (isRetryableFsError(err)) {
        const sizeAfter = dirSizeStats(p.dir).bytes;
        return {
          deleted: false,
          reason: "delete_failed",
          error: err.message,
          retryable: true,
          bytes: Math.max(0, sizeBefore - sizeAfter)
        };
      }
      throw err;
    }
  }
  return { deleted: true, bytes: sizeBefore, id: jobId };
}

export async function cleanStorage({
  ctx,
  brainRoot,
  jobsRoot: overrideJobsRoot,
  policy,
  items,
  dryRun = true,
  nowMs = Date.now(),
  aliveOpts = {},
  timeoutMs = LOCK_TIMEOUT_MS,
  rmSyncImpl = fs.rmSync
} = {}) {
  const scanBefore = scanStorage({ ctx, brainRoot, jobsRoot: overrideJobsRoot, aliveOpts });
  const selection = selectStorageCleanupTargets(scanBefore, { policy, items, nowMs });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      plannedJobs: selection.selectedJobs,
      plannedArchives: selection.selectedArchives,
      plannedCaches: selection.selectedCaches,
      estimatedFreedBytes: selection.estimatedFreedBytes,
      skipped: selection.skipped
    };
  }

  const resolvedCtx = resolveRuntimeContext(ctx);
  const effectiveBrainRoot = scanBefore.brainRoot;
  const effectiveJobsRoot = scanBefore.jobsRoot;
  const deletedJobs = [];
  const deletedArchives = [];
  const deletedCaches = [];
  const skipped = [...selection.skipped];
  let freedBytes = 0;

  // Phase A: Delete jobs under jobs-retention.lock (level 6) -> state.lock (level 7, sequential) -> job.lock (level 8).
  if (selection.selectedJobs.length > 0) {
    fs.mkdirSync(resolvedCtx.storeDir, { recursive: true, mode: 0o700 });
    const retentionLock = await acquireLock({
      dir: resolvedCtx.storeDir,
      lockName: "jobs-retention.lock",
      timeoutMs
    });
    try {
      const liveProtection = await collectLiveWorkflowProtectionLocked(effectiveBrainRoot, { timeoutMs });
      const realJobsRoot = fs.existsSync(effectiveJobsRoot)
        ? fs.realpathSync(effectiveJobsRoot)
        : effectiveJobsRoot;
      for (const job of selection.selectedJobs) {
        if (!JOB_ID_RE.test(job.id)) {
          skipped.push({ kind: "job", id: job.id, reason: "invalid_id" });
          continue;
        }
        const jobDirPath = path.join(effectiveJobsRoot, job.id);
        const preStat = lstatOrNull(jobDirPath);
        if (!preStat) {
          skipped.push({ kind: "job", id: job.id, reason: "not_found" });
          continue;
        }
        if (preStat.isSymbolicLink() || !preStat.isDirectory() || !isWithinRoot(realJobsRoot, fs.realpathSync(jobDirPath))) {
          skipped.push({ kind: "job", id: job.id, reason: "symlink_skipped" });
          continue;
        }

        const outcome = withJobLockSync(
          job.id,
          resolvedCtx,
          (p) => {
            const st = lstatOrNull(p.dir);
            if (!st) return { deleted: false, reason: "not_found" };
            if (st.isSymbolicLink() || !st.isDirectory()) return { deleted: false, reason: "symlink_skipped" };
            let meta;
            try {
              meta = readMetaUncached(job.id, resolvedCtx, effectiveJobsRoot);
            } catch (err) {
              if (err?.code === "INVALID_JOB_META" || err instanceof SyntaxError) {
                return { deleted: false, reason: "invalid_meta", error: err.message, bytes: 0 };
              }
              throw err;
            }
            if (meta && isActiveStatus(meta.status)) {
              meta = reconcileLocked(meta, p, resolvedCtx, { ...aliveOpts, jobsRoot: effectiveJobsRoot });
            }
            if (meta && isActiveStatus(meta.status)) {
              return { deleted: false, reason: "active", bytes: 0 };
            }
            if (liveProtection.referencedJobIds.has(job.id)) {
              return { deleted: false, reason: "live_workflow", bytes: 0 };
            }
            if (isProtectedByRunStartedAt(meta, liveProtection.liveRunStartedAts)) {
              return { deleted: false, reason: "live_workflow_run", bytes: 0 };
            }
            return removeJobPayloadFirst(p, job.id, rmSyncImpl);
          },
          { jobsRoot: effectiveJobsRoot, timeoutMs }
        );

        if (outcome.deleted) {
          try {
            fs.rmdirSync(jobDirPath);
          } catch (err) {
            if (err?.code !== "ENOENT" && err?.code !== "ENOTEMPTY" && !isRetryableFsError(err)) {
              throw err;
            }
          }
          deletedJobs.push({ id: job.id, bytes: outcome.bytes });
          freedBytes += outcome.bytes;
        } else {
          if (outcome.bytes > 0) {
            freedBytes += outcome.bytes;
          }
          skipped.push({
            kind: "job",
            id: job.id,
            reason: outcome.reason,
            ...(outcome.bytes > 0 ? { partialFreedBytes: outcome.bytes } : {}),
            ...(outcome.error ? { error: outcome.error } : {}),
            ...(outcome.retryable ? { retryable: true } : {})
          });
        }
      }
    } finally {
      releaseDirLockIfOwned(retentionLock);
    }
  }

  // Phase B: Delete committed archives under per-conversation state.lock (level 7).
  const archivesByConv = new Map();
  for (const arch of selection.selectedArchives) {
    if (!archivesByConv.has(arch.conversationId)) archivesByConv.set(arch.conversationId, []);
    archivesByConv.get(arch.conversationId).push(arch);
  }
  const realBrainRoot = fs.existsSync(effectiveBrainRoot) ? fs.realpathSync(effectiveBrainRoot) : effectiveBrainRoot;
  for (const [convId, archList] of archivesByConv.entries()) {
    if (!CONV_UUID_RE.test(convId)) {
      for (const a of archList) skipped.push({ kind: "archive", id: `${convId}/${a.archiveId}`, reason: "invalid_id" });
      continue;
    }
    const wfDir = path.join(effectiveBrainRoot, convId, "workflow");
    const wfStat = lstatOrNull(wfDir);
    if (!wfStat || wfStat.isSymbolicLink() || !wfStat.isDirectory() || !isWithinRoot(realBrainRoot, fs.realpathSync(wfDir))) {
      for (const a of archList) skipped.push({ kind: "archive", id: `${convId}/${a.archiveId}`, reason: "not_found" });
      continue;
    }
    const stateLock = await acquireLock({ dir: wfDir, lockName: "state.lock", timeoutMs });
    try {
      recoverPendingReset(wfDir);
      for (const arch of archList) {
        const key = `${convId}/${arch.archiveId}`;
        const entry = resolveCommittedArchiveEntry(wfDir, arch.archiveId);
        if (!entry) {
          skipped.push({ kind: "archive", id: key, reason: "not_found" });
          continue;
        }
        const bytes = dirSizeStats(entry.dir).bytes;
        try {
          fs.rmSync(entry.dir, { recursive: true, force: true });
        } catch (err) {
          if (isRetryableFsError(err)) {
            skipped.push({ kind: "archive", id: key, reason: "delete_failed", error: err.message, retryable: true });
            continue;
          }
          throw err;
        }
        deletedArchives.push({ conversationId: convId, archiveId: arch.archiveId, bytes });
        freedBytes += bytes;
      }
    } finally {
      releaseDirLockIfOwned(stateLock);
    }
  }

  // Phase C: Unlink strictly allowlisted non-symlink cache files in storeDir.
  for (const cache of selection.selectedCaches) {
    if (!DISPOSABLE_CACHE_FILES.includes(cache.name)) continue;
    const filePath = path.join(resolvedCtx.storeDir, cache.name);
    const st = lstatOrNull(filePath);
    if (!st) {
      skipped.push({ kind: "cache", id: cache.name, reason: "not_found" });
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      skipped.push({ kind: "cache", id: cache.name, reason: "symlink_skipped" });
      continue;
    }
    try {
      fs.unlinkSync(filePath);
    } catch (err) {
      if (isRetryableFsError(err)) {
        skipped.push({ kind: "cache", id: cache.name, reason: "delete_failed", error: err.message, retryable: true });
        continue;
      }
      throw err;
    }
    deletedCaches.push({ name: cache.name, bytes: st.size });
    freedBytes += st.size;
  }

  const summaryAfter = scanStorage({ ctx: resolvedCtx, brainRoot: effectiveBrainRoot, jobsRoot: effectiveJobsRoot, aliveOpts });
  return {
    ok: true,
    dryRun: false,
    deletedJobs,
    deletedArchives,
    deletedCaches,
    freedBytes,
    skipped,
    summaryAfter
  };
}
