// Authoritative workflow state, 26-stage <-> 6-step mapping, policy evaluator,
// legacy migration, transactional review publication, and crash-safe reset for My Workflow.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isManagedTargetAlive, killPidTree } from "./codex.mjs";
import { acquireLock, LOCK_TIMEOUT_MS, pidAlive, releaseDirLockIfOwned } from "./file-lock.mjs";
import { JOB_ID_RE, isJobProcessesAlive, readMeta } from "./jobs.mjs";
import { DEFAULT_WORKFLOW_SETTINGS, POLICY_SPECS, readWorkflowSettings, resolveRuntimeContext } from "./settings.mjs";

export { pidAlive };

export const MAX_REVIEW_ROUNDS = 5;
export const ACTIVE_AUDIT_STATUSES = new Set(["running", "cancelling"]);
export const ARCHIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const PIPELINE_STEPS = Object.freeze([
  { number: 1, title: "1. 需求接收", shortTitle: "需求接收" },
  { number: 2, title: "2. 澄清与初版计划", shortTitle: "澄清与计划" },
  { number: 3, title: "3. 计划审核", shortTitle: "计划审核" },
  { number: 4, title: "4. Swarm 编码", shortTitle: "Swarm 编码" },
  { number: 5, title: "5. 代码审核与精修", shortTitle: "代码审核" },
  { number: 6, title: "6. 完成汇报", shortTitle: "完成汇报" }
]);

export const STAGES = Object.freeze([
  { id: "intake", stepNumber: 1, label: "接收需求" },
  { id: "clarify", stepNumber: 2, label: "澄清需求" },
  { id: "plan_v1", stepNumber: 2, label: "初版计划" },
  { id: "plan_codex_r1", stepNumber: 3, label: "计划 Codex R1" },
  { id: "plan_v2", stepNumber: 3, label: "计划修订 v2" },
  { id: "plan_codex_r2", stepNumber: 3, label: "计划 Codex R2" },
  { id: "plan_v3", stepNumber: 3, label: "计划修订 v3" },
  { id: "plan_codex_r3", stepNumber: 3, label: "计划 Codex R3" },
  { id: "plan_v4", stepNumber: 3, label: "计划修订 v4" },
  { id: "plan_codex_r4", stepNumber: 3, label: "计划 Codex R4" },
  { id: "plan_v5", stepNumber: 3, label: "计划修订 v5" },
  { id: "plan_codex_r5", stepNumber: 3, label: "计划 Codex R5" },
  { id: "plan_final", stepNumber: 3, label: "计划定稿" },
  { id: "swarm_coding", stepNumber: 4, label: "Swarm 并行编码" },
  { id: "code_gemini_init", stepNumber: 5, label: "Gemini 初审" },
  { id: "code_codex_r1", stepNumber: 5, label: "代码 Codex R1" },
  { id: "code_gemini_fix1", stepNumber: 5, label: "Gemini 修复 #1" },
  { id: "code_codex_r2", stepNumber: 5, label: "代码 Codex R2" },
  { id: "code_gemini_fix2", stepNumber: 5, label: "Gemini 修复 #2" },
  { id: "code_codex_r3", stepNumber: 5, label: "代码 Codex R3" },
  { id: "code_gemini_fix3", stepNumber: 5, label: "Gemini 修复 #3" },
  { id: "code_codex_r4", stepNumber: 5, label: "代码 Codex R4" },
  { id: "code_gemini_fix4", stepNumber: 5, label: "Gemini 修复 #4" },
  { id: "code_codex_r5", stepNumber: 5, label: "代码 Codex R5" },
  { id: "code_gemini_final", stepNumber: 5, label: "Gemini 终修与自审" },
  { id: "done", stepNumber: 6, label: "完成汇报" }
]);

const STAGE_MAP = new Map(STAGES.map((s) => [s.id, s]));
const HISTORY_LIMIT = 100;

export function isValidStage(stage) {
  return typeof stage === "string" && STAGE_MAP.has(stage);
}

export function stageMeta(stage) {
  const meta = STAGE_MAP.get(stage);
  if (!meta) {
    throw new Error(`Invalid stage "${stage}".`);
  }
  return meta;
}

function clampRound(value) {
  return Number.isInteger(value) ? Math.min(MAX_REVIEW_ROUNDS, Math.max(0, value)) : 0;
}

function deriveActiveStage(planRound, codeRound) {
  if (codeRound >= 1) return `code_codex_r${clampRound(codeRound)}`;
  if (planRound >= 2) return "plan_final";
  if (planRound === 1) return "plan_codex_r1";
  return "intake";
}

function normalizeFinalizedEntry(entry, fallbackRound) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const round = clampRound(entry.round ?? fallbackRound);
  const maxDisplay = Math.max(round, Number.isInteger(entry.maxDisplay) ? entry.maxDisplay : round || 1);
  const out = {
    round,
    maxDisplay,
    policy: typeof entry.policy === "string" ? entry.policy : null,
    finalizedAt: typeof entry.finalizedAt === "string" ? entry.finalizedAt : null
  };
  if (entry.escalatedConfirmed === true) {
    out.escalatedConfirmed = true;
  }
  return out;
}

export function isNativeSwarmCodingKind(kind) {
  return kind === "inherit" || kind === "native_swarm";
}

function emptyCodingPhase() {
  return {
    kind: null,
    runStartedAt: null,
    codingRunId: null,
    startedAt: null,
    swarmBoundary: null,
    routeIdentity: null,
    slices: {},
    updatedAt: null
  };
}

function normalizeSwarmBoundary(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const memberConvIdByName = {};
  if (raw.memberConvIdByName && typeof raw.memberConvIdByName === "object" && !Array.isArray(raw.memberConvIdByName)) {
    for (const [name, convId] of Object.entries(raw.memberConvIdByName)) {
      if (typeof convId === "string" && convId) {
        memberConvIdByName[name] = convId;
      }
    }
  }
  return {
    boardSeq: Number.isInteger(raw.boardSeq) && raw.boardSeq >= 0 ? raw.boardSeq : 0,
    memberConvIds: Array.isArray(raw.memberConvIds)
      ? raw.memberConvIds.filter((x) => typeof x === "string" && x)
      : [],
    memberConvIdByName
  };
}

function normalizeCodingPhase(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyCodingPhase();
  }
  const kind =
    raw.kind === "inherit" || raw.kind === "native_swarm" || raw.kind === "external_provider"
      ? raw.kind
      : null;
  const routeIdentity =
    raw.routeIdentity && typeof raw.routeIdentity === "object" && !Array.isArray(raw.routeIdentity)
      ? structuredClone(raw.routeIdentity)
      : null;
  const slices = {};
  if (raw.slices && typeof raw.slices === "object" && !Array.isArray(raw.slices)) {
    for (const [id, entry] of Object.entries(raw.slices)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const status =
        entry.status === "passed" || entry.status === "failed" || entry.status === "pending"
          ? entry.status
          : "pending";
      const out = {
        status,
        jobId: typeof entry.jobId === "string" && entry.jobId ? entry.jobId : null,
        updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : null
      };
      if (entry.integrationReceipt && typeof entry.integrationReceipt === "object" && !Array.isArray(entry.integrationReceipt)) {
        out.integrationReceipt = structuredClone(entry.integrationReceipt);
      }
      slices[id] = out;
    }
  }
  return {
    kind,
    runStartedAt: typeof raw.runStartedAt === "string" && raw.runStartedAt ? raw.runStartedAt : null,
    codingRunId: typeof raw.codingRunId === "string" && raw.codingRunId ? raw.codingRunId : null,
    startedAt: typeof raw.startedAt === "string" && raw.startedAt ? raw.startedAt : null,
    swarmBoundary: normalizeSwarmBoundary(raw.swarmBoundary),
    routeIdentity,
    slices,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null
  };
}

const SHA1_HEX_RE = /^[0-9a-f]{40}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function normalizePlanSnapshotFile(value) {
  if (typeof value !== "string" || !value.startsWith("reviews/") || value.includes("\0") || value.includes("\\")) {
    return null;
  }
  const parts = value.split("/");
  if (parts.length < 2 || parts.some((seg) => !seg || seg === "." || seg === "..")) {
    return null;
  }
  return value;
}

function normalizeReviewRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const out = structuredClone(raw);
  out.reviewTreeSha =
    typeof raw.reviewTreeSha === "string" && SHA1_HEX_RE.test(raw.reviewTreeSha)
      ? raw.reviewTreeSha.toLowerCase()
      : null;
  out.planSnapshotFile = normalizePlanSnapshotFile(raw.planSnapshotFile);
  out.planSha256 =
    typeof raw.planSha256 === "string" && SHA256_HEX_RE.test(raw.planSha256)
      ? raw.planSha256.toLowerCase()
      : null;
  out.planContextComplete = raw.planContextComplete === true;
  return out;
}

export function normalizeState(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const planRound = clampRound(src.planRound);
  const codeRound = clampRound(src.codeRound);
  const activeStage = isValidStage(src.activeStage)
    ? src.activeStage
    : deriveActiveStage(planRound, codeRound);
  const activeAudits =
    src.activeAudits && typeof src.activeAudits === "object" && !Array.isArray(src.activeAudits)
      ? structuredClone(src.activeAudits)
      : {};
  const reviews = Array.isArray(src.reviews) ? src.reviews.map(normalizeReviewRecord) : [];
  const history = Array.isArray(src.history) ? structuredClone(src.history) : [];
  const updatedAt = typeof src.updatedAt === "string" ? src.updatedAt : null;

  const activePolicies = {};
  if (src.activePolicies && typeof src.activePolicies === "object" && !Array.isArray(src.activePolicies)) {
    if (typeof src.activePolicies.plan === "string" && Object.hasOwn(POLICY_SPECS, src.activePolicies.plan)) {
      activePolicies.plan = src.activePolicies.plan;
    }
    if (typeof src.activePolicies.code === "string" && Object.hasOwn(POLICY_SPECS, src.activePolicies.code)) {
      activePolicies.code = src.activePolicies.code;
    }
  }
  for (const mode of ["plan", "code"]) {
    if (activePolicies[mode]) continue;
    const revPolicy = reviews.find((r) => r && r.mode === mode && typeof r.policy === "string" && Object.hasOwn(POLICY_SPECS, r.policy))?.policy;
    if (revPolicy) {
      activePolicies[mode] = revPolicy;
      continue;
    }
    const auditPolicy = Object.values(activeAudits).find(
      (a) => a && a.mode === mode && a.status === "completed" && typeof a.policy === "string" && Object.hasOwn(POLICY_SPECS, a.policy)
    )?.policy;
    if (auditPolicy) {
      activePolicies[mode] = auditPolicy;
    }
  }

  const isLegacyV02 = src.finalizedPhases === undefined;
  const finalizedPhases = {};
  if (src.finalizedPhases && typeof src.finalizedPhases === "object" && !Array.isArray(src.finalizedPhases)) {
    const planEntry = normalizeFinalizedEntry(src.finalizedPhases.plan, planRound);
    const codeEntry = normalizeFinalizedEntry(src.finalizedPhases.code, codeRound);
    if (planEntry) finalizedPhases.plan = planEntry;
    if (codeEntry) finalizedPhases.code = codeEntry;
  }

  // Legacy v0.2.0 migration ONLY for legacy files that actually completed reviews before finalizedPhases existed.
  const meta = stageMeta(activeStage);
  if (isLegacyV02 && planRound > 0 && meta.stepNumber >= 4) {
    finalizedPhases.plan = {
      round: planRound,
      maxDisplay: Math.max(planRound, 2),
      policy: null,
      finalizedAt: updatedAt
    };
  }
  if (isLegacyV02 && codeRound > 0 && activeStage === "done") {
    finalizedPhases.code = {
      round: codeRound,
      maxDisplay: Math.max(codeRound, 2),
      policy: null,
      finalizedAt: updatedAt
    };
  }

  let resetBoundary = null;
  if (src.resetBoundary && typeof src.resetBoundary === "object" && !Array.isArray(src.resetBoundary)) {
    const rb = src.resetBoundary;
    resetBoundary = {
      boardSeq: Number.isInteger(rb.boardSeq) && rb.boardSeq >= 0 ? rb.boardSeq : 0,
      memberConvIds: Array.isArray(rb.memberConvIds)
        ? rb.memberConvIds.filter((x) => typeof x === "string" && x)
        : [],
      subagentConvIds: Array.isArray(rb.subagentConvIds)
        ? rb.subagentConvIds.filter((x) => typeof x === "string" && x)
        : []
    };
  }

  const out = {
    baselineSha: typeof src.baselineSha === "string" && src.baselineSha ? src.baselineSha : null,
    planRound,
    codeRound,
    planSessionId: typeof src.planSessionId === "string" && src.planSessionId ? src.planSessionId : null,
    codeSessionId: typeof src.codeSessionId === "string" && src.codeSessionId ? src.codeSessionId : null,
    planParentJobId: typeof src.planParentJobId === "string" && src.planParentJobId ? src.planParentJobId : null,
    codeParentJobId: typeof src.codeParentJobId === "string" && src.codeParentJobId ? src.codeParentJobId : null,
    activeStage,
    stageNote: typeof src.stageNote === "string" ? src.stageNote : "",
    stageRunning: typeof src.stageRunning === "boolean" ? src.stageRunning : false,
    activePolicies,
    finalizedPhases,
    codingPhase: normalizeCodingPhase(src.codingPhase),
    activeAudits,
    reviews,
    history,
    lastResetId: typeof src.lastResetId === "string" && src.lastResetId ? src.lastResetId : null,
    runStartedAt: typeof src.runStartedAt === "string" && src.runStartedAt ? src.runStartedAt : null,
    resetBoundary,
    updatedAt
  };
  if (typeof src.isGit === "boolean") {
    out.isGit = src.isGit;
  }
  return out;
}

const ARCHIVE_MARKER = ".pending-reset.json";
const ARCHIVE_ITEMS = ["plan.md", "plan.md.metadata.json", "reviews", "state.json"];

function isTransientArtifactName(name) {
  return name === ARCHIVE_MARKER || name.endsWith(".part") || name.endsWith(".tmp");
}

function writeJsonAtomically(filePath, data) {
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

function filesHaveIdenticalBytes(a, b) {
  return Buffer.compare(fs.readFileSync(a), fs.readFileSync(b)) === 0;
}

export function moveFilePortable(srcFile, dstFile, { idempotent = false } = {}) {
  fs.mkdirSync(path.dirname(dstFile), { recursive: true });
  try {
    fs.linkSync(srcFile, dstFile);
    fs.unlinkSync(srcFile);
    return;
  } catch (err) {
    if (err?.code === "EEXIST") {
      if (idempotent && filesHaveIdenticalBytes(srcFile, dstFile)) {
        fs.unlinkSync(srcFile);
        return;
      }
      throw err;
    }
    if (err?.code !== "EPERM" && err?.code !== "EBUSY" && err?.code !== "EXDEV" && err?.code !== "ENOTSUP") {
      throw err;
    }
  }

  const tmpDst = `${dstFile}.${crypto.randomUUID()}.part`;
  try {
    fs.copyFileSync(srcFile, tmpDst);
    try {
      fs.linkSync(tmpDst, dstFile);
    } catch (linkErr) {
      if (linkErr?.code === "EPERM" || linkErr?.code === "EBUSY" || linkErr?.code === "ENOTSUP") {
        if (fs.existsSync(dstFile)) {
          const existsErr = new Error(`Destination already exists: ${dstFile}`);
          existsErr.code = "EEXIST";
          throw existsErr;
        }
        fs.renameSync(tmpDst, dstFile);
      } else {
        throw linkErr;
      }
    }
  } catch (copyErr) {
    fs.rmSync(tmpDst, { force: true });
    if (copyErr?.code === "EEXIST" && idempotent && filesHaveIdenticalBytes(srcFile, dstFile)) {
      fs.unlinkSync(srcFile);
      return;
    }
    throw copyErr;
  }
  fs.rmSync(tmpDst, { force: true });
  fs.unlinkSync(srcFile);
}

function hasAnyFiles(dir) {
  if (!fs.existsSync(dir)) return false;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (hasAnyFiles(full)) return true;
    } else {
      return true;
    }
  }
  return false;
}

function removeDirIfEmptyBestEffort(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTEMPTY" || err?.code === "EEXIST") {
      return;
    }
    if ((err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES") && !hasAnyFiles(dir)) {
      return;
    }
    throw err;
  }
}

function moveTreeFiles(srcDir, dstDir, { idempotent = false } = {}) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      moveTreeFiles(srcPath, dstPath, { idempotent });
      removeDirIfEmptyBestEffort(srcPath);
    } else if (isTransientArtifactName(entry.name)) {
      if (entry.name !== ARCHIVE_MARKER) {
        fs.rmSync(srcPath, { force: true });
      }
    } else {
      moveFilePortable(srcPath, dstPath, { idempotent });
    }
  }
  if (!hasAnyFiles(srcDir)) {
    removeDirIfEmptyBestEffort(srcDir);
  }
}

function restoreTreeFiles(srcDir, dstDir, conflictDir) {
  if (!fs.existsSync(srcDir)) return;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const conflictPath = path.join(conflictDir, entry.name);
    if (entry.isDirectory()) {
      restoreTreeFiles(srcPath, dstPath, conflictPath);
      if (!hasAnyFiles(srcPath)) {
        removeDirIfEmptyBestEffort(srcPath);
      }
    } else if (isTransientArtifactName(entry.name)) {
      if (entry.name !== ARCHIVE_MARKER) {
        fs.rmSync(srcPath, { force: true });
      }
    } else {
      try {
        moveFilePortable(srcPath, dstPath, { idempotent: true });
      } catch (err) {
        if (err?.code === "EEXIST") {
          moveFilePortable(srcPath, conflictPath, { idempotent: true });
        } else {
          throw err;
        }
      }
    }
  }
}

function isWithinRoot(base, target) {
  const rel = path.relative(base, target);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function resolveRealAncestor(targetPath) {
  let cursor = targetPath;
  const suffix = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return targetPath;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(fs.realpathSync(cursor), ...suffix);
}

function resolveContainedSubpathOrNull(rootDir, relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0") || path.isAbsolute(relPath)) {
    return null;
  }
  const base = path.resolve(rootDir);
  const target = path.resolve(base, relPath);
  if (!isWithinRoot(base, target)) return null;
  if (fs.existsSync(base)) {
    const realBase = fs.realpathSync(base);
    const realTarget = resolveRealAncestor(target);
    if (!isWithinRoot(realBase, realTarget)) return null;
  }
  return target;
}

export function resolveContainedSubpath(rootDir, relPath) {
  const resolved = resolveContainedSubpathOrNull(rootDir, relPath);
  if (!resolved) {
    const err = new Error(`Path escapes containment root: ${String(relPath)}`);
    err.code = "PATH_CONTAINMENT";
    throw err;
  }
  return resolved;
}

function hasResetArtifacts(dir) {
  if (!fs.existsSync(dir)) return false;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (isTransientArtifactName(entry.name) || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (hasResetArtifacts(full)) return true;
    } else {
      return true;
    }
  }
  return false;
}

function findPendingArchiveEntries(stateDir) {
  if (!fs.existsSync(stateDir)) return [];
  const archiveRoot = resolveContainedSubpath(stateDir, "archive");
  if (!fs.existsSync(archiveRoot)) return [];
  const pending = [];
  for (const entry of fs.readdirSync(archiveRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const dir = resolveContainedSubpath(archiveRoot, entry.name);
    if (entry.name.startsWith(".tmp-")) {
      pending.push({ kind: "legacy_tmp", name: entry.name, dir, resetId: entry.name.slice(".tmp-".length) });
      continue;
    }
    const markerPath = resolveContainedSubpath(dir, ARCHIVE_MARKER);
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
      pending.push({ kind: "marker", name: entry.name, dir, markerPath, resetId: marker.resetId });
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
  }
  return pending;
}

const CONV_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function collectStateJobReferences(state) {
  const refs = new Set();
  if (!state || typeof state !== "object") return refs;
  const add = (id) => {
    if (typeof id === "string" && id.trim()) refs.add(id.trim());
  };
  add(state.planParentJobId);
  add(state.codeParentJobId);
  if (state.activeAudits && typeof state.activeAudits === "object") {
    for (const entry of Object.values(state.activeAudits)) {
      add(entry?.jobId);
    }
  }
  if (state.codingPhase?.slices && typeof state.codingPhase.slices === "object") {
    for (const entry of Object.values(state.codingPhase.slices)) {
      add(entry?.jobId);
    }
  }
  if (Array.isArray(state.reviews)) {
    for (const rec of state.reviews) {
      add(rec?.jobId);
    }
  }
  if (Array.isArray(state.history)) {
    for (const rec of state.history) {
      add(rec?.jobId);
    }
  }
  return refs;
}

function addProtectionFromStateFile(statePath, referencedJobIds, liveRunStartedAts) {
  const st = lstatOrNull(statePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return;
  const parsed = normalizeState(JSON.parse(fs.readFileSync(statePath, "utf8")));
  for (const jobId of collectStateJobReferences(parsed)) {
    referencedJobIds.add(jobId);
  }
  if (typeof parsed.runStartedAt === "string" && parsed.runStartedAt) {
    liveRunStartedAts.add(parsed.runStartedAt);
  }
  if (typeof parsed.codingPhase?.runStartedAt === "string" && parsed.codingPhase.runStartedAt) {
    liveRunStartedAts.add(parsed.codingPhase.runStartedAt);
  }
}

function collectSingleWorkflowDirProtection(wfDir, referencedJobIds, liveRunStartedAts) {
  addProtectionFromStateFile(path.join(wfDir, "state.json"), referencedJobIds, liveRunStartedAts);
  for (const pending of findPendingArchiveEntries(wfDir)) {
    addProtectionFromStateFile(path.join(pending.dir, "state.json"), referencedJobIds, liveRunStartedAts);
  }
}

function listSafeWorkflowDirs(brainRoot) {
  if (!brainRoot) return [];
  const rootStat = lstatOrNull(brainRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  const realBrainRoot = fs.realpathSync(brainRoot);
  const dirs = [];
  for (const entry of fs.readdirSync(brainRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !CONV_UUID_RE.test(entry.name)) continue;
    const wfDir = path.join(brainRoot, entry.name, "workflow");
    const wfStat = lstatOrNull(wfDir);
    if (!wfStat || wfStat.isSymbolicLink() || !wfStat.isDirectory()) continue;
    if (!isWithinRoot(realBrainRoot, fs.realpathSync(wfDir))) continue;
    dirs.push(wfDir);
  }
  dirs.sort();
  return dirs;
}

// Read-only protection scan for storage preview (zero locks, zero disk writes).
export function collectLiveWorkflowProtection(brainRoot) {
  const referencedJobIds = new Set();
  const liveRunStartedAts = new Set();
  for (const wfDir of listSafeWorkflowDirs(brainRoot)) {
    collectSingleWorkflowDirProtection(wfDir, referencedJobIds, liveRunStartedAts);
  }
  return { referencedJobIds, liveRunStartedAts };
}

// Execution-time protection scan (caller holds jobs-retention.lock level 6; acquires state.lock level 7 sequentially).
export async function collectLiveWorkflowProtectionLocked(brainRoot, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const referencedJobIds = new Set();
  const liveRunStartedAts = new Set();
  for (const wfDir of listSafeWorkflowDirs(brainRoot)) {
    const lock = await acquireLock({ dir: wfDir, lockName: "state.lock", timeoutMs });
    try {
      collectSingleWorkflowDirProtection(wfDir, referencedJobIds, liveRunStartedAts);
    } finally {
      releaseDirLockIfOwned(lock);
    }
  }
  return { referencedJobIds, liveRunStartedAts };
}

export function resolvePreCommitResetDir(stateDir, state = null) {
  if (!fs.existsSync(stateDir)) return null;
  const pendingEntries = findPendingArchiveEntries(stateDir).sort((a, b) => a.name.localeCompare(b.name));
  if (pendingEntries.length === 0) return null;
  const currentState = state || readState(stateDir);
  for (const item of pendingEntries) {
    if (item.resetId && currentState.lastResetId !== item.resetId && hasResetArtifacts(item.dir)) {
      return item.dir;
    }
  }
  return null;
}

// Recover interrupted reset ONLY while holding state.lock.
export function recoverPendingReset(stateDir) {
  const archiveRoot = resolveContainedSubpath(stateDir, "archive");
  const pendingEntries = findPendingArchiveEntries(stateDir);
  if (pendingEntries.length === 0) return false;

  const statePath = resolveContainedSubpath(stateDir, "state.json");
  const currentState = fs.existsSync(statePath)
    ? normalizeState(JSON.parse(fs.readFileSync(statePath, "utf8")))
    : null;

  let recovered = false;
  for (const item of pendingEntries) {
    if (item.kind === "legacy_tmp" && !hasResetArtifacts(item.dir)) {
      removeDirIfEmptyBestEffort(item.dir);
      continue;
    }

    if (currentState && currentState.lastResetId === item.resetId) {
      if (item.kind === "marker") {
        fs.rmSync(item.markerPath, { force: true });
      } else {
        const stamp = (currentState.updatedAt || new Date().toISOString()).replace(/[:.]/g, "-");
        const finalArchive = path.join(archiveRoot, `${stamp}-${item.resetId}`);
        moveTreeFiles(item.dir, finalArchive, { idempotent: true });
      }
      recovered = true;
      continue;
    }

    // Pre-commit crash before fresh state.json was written -> restore non-conflicting files individually.
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const conflictRoot = path.join(archiveRoot, `${stamp}-conflict-${item.resetId}`);
    for (const rel of ARCHIVE_ITEMS) {
      const src = path.join(item.dir, rel);
      const dst = path.join(stateDir, rel);
      const conflictDst = path.join(conflictRoot, rel);
      if (!fs.existsSync(src)) continue;
      if (rel === "reviews" && fs.statSync(src).isDirectory()) {
        restoreTreeFiles(src, dst, conflictDst);
        if (!hasAnyFiles(src)) {
          removeDirIfEmptyBestEffort(src);
        }
      } else if (!fs.statSync(src).isDirectory()) {
        try {
          moveFilePortable(src, dst, { idempotent: true });
        } catch (err) {
          if (err?.code === "EEXIST") {
            moveFilePortable(src, conflictDst, { idempotent: true });
          } else {
            throw err;
          }
        }
      }
    }
    for (const entry of fs.readdirSync(item.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && isTransientArtifactName(entry.name) && entry.name !== ARCHIVE_MARKER) {
        fs.rmSync(path.join(item.dir, entry.name), { force: true });
      }
    }
    if (item.kind === "marker") {
      fs.rmSync(item.markerPath, { force: true });
    }
    if (!hasAnyFiles(item.dir)) {
      removeDirIfEmptyBestEffort(item.dir);
    }
    recovered = true;
  }
  return recovered;
}

export async function ensurePendingResetRecovered(stateDir, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  if (findPendingArchiveEntries(stateDir).length === 0) return false;

  const lock = await acquireLock({ dir: stateDir, lockName: "state.lock", timeoutMs });
  try {
    return recoverPendingReset(stateDir);
  } finally {
    releaseDirLockIfOwned(lock);
  }
}

function readReviewHeadSafe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").slice(0, 512);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function recoverLegacyActivePolicies(stateDir, state) {
  let preCommitDir = null;
  let checkedPreCommit = false;
  for (const [mode, roundKey] of [["plan", "planRound"], ["code", "codeRound"]]) {
    if (state[roundKey] < 1 || state.activePolicies[mode]) continue;
    const revFile = state.reviews.find((r) => r && r.mode === mode && r.round === 1)?.file || `reviews/${mode}-round-1.md`;
    const primaryPath = resolveContainedSubpathOrNull(stateDir, revFile);
    let head = primaryPath ? readReviewHeadSafe(primaryPath) : null;
    if (head === null) {
      if (!checkedPreCommit) {
        checkedPreCommit = true;
        preCommitDir = resolvePreCommitResetDir(stateDir, state);
      }
      if (!preCommitDir) continue;
      const stagedPath = resolveContainedSubpathOrNull(preCommitDir, revFile);
      if (!stagedPath) continue;
      head = readReviewHeadSafe(stagedPath);
      if (head === null) continue;
    }
    const match = /\[my-workflow\s*\|[^\]]*\bpolicy=([a-z0-9_]+)/i.exec(head);
    if (match && Object.hasOwn(POLICY_SPECS, match[1])) {
      state.activePolicies[mode] = match[1];
    }
  }
}

// Read-only state inspection (never mutates filesystem without holding state.lock).
export function readState(stateDir) {
  if (!fs.existsSync(stateDir)) {
    return normalizeState({});
  }
  const statePath = resolveContainedSubpath(stateDir, "state.json");
  if (!fs.existsSync(statePath)) {
    return normalizeState({});
  }
  const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const state = normalizeState(raw);
  recoverLegacyActivePolicies(stateDir, state);
  return state;
}

export function isCommittedArchiveDirName(name) {
  if (typeof name !== "string" || !name) return false;
  if (name === "." || name === "..") return false;
  if (name.startsWith(".tmp-") || name.includes("-conflict-")) return false;
  return ARCHIVE_ID_RE.test(name);
}

function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
}

export function resolveCommittedArchiveEntry(stateDir, archiveId) {
  if (!stateDir || !isCommittedArchiveDirName(archiveId)) return null;
  const archiveRoot = resolveContainedSubpathOrNull(stateDir, "archive");
  if (!archiveRoot) return null;
  const rootStat = lstatOrNull(archiveRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  const dir = resolveContainedSubpathOrNull(archiveRoot, archiveId);
  if (!dir) return null;
  const dirStat = lstatOrNull(dir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  const markerPath = resolveContainedSubpathOrNull(dir, ARCHIVE_MARKER);
  if (!markerPath || lstatOrNull(markerPath)) return null;

  const stateCandidate = resolveContainedSubpathOrNull(dir, "state.json");
  const stateStat = stateCandidate ? lstatOrNull(stateCandidate) : null;
  const hasState = Boolean(stateStat && !stateStat.isSymbolicLink() && stateStat.isFile());

  const planCandidate = resolveContainedSubpathOrNull(dir, "plan.md");
  const planStat = planCandidate ? lstatOrNull(planCandidate) : null;
  const hasPlan = Boolean(planStat && !planStat.isSymbolicLink() && planStat.isFile());

  const reviewsCandidate = resolveContainedSubpathOrNull(dir, "reviews");
  const reviewsStat = reviewsCandidate ? lstatOrNull(reviewsCandidate) : null;
  const hasReviewsDir = Boolean(reviewsStat && !reviewsStat.isSymbolicLink() && reviewsStat.isDirectory());

  if (!hasState && !hasPlan && !hasReviewsDir) return null;

  return {
    archiveId,
    dir,
    dirStat,
    statePath: hasState ? stateCandidate : null,
    stateStat: hasState ? stateStat : null,
    planPath: hasPlan ? planCandidate : null,
    planStat: hasPlan ? planStat : null,
    reviewsDir: hasReviewsDir ? reviewsCandidate : null,
    hasState,
    hasPlan,
    hasReviewsDir
  };
}

const ARCHIVE_STAMP_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-/;

function resolveArchiveCreatedAt(archiveName, dirStat) {
  const m = ARCHIVE_STAMP_PREFIX_RE.exec(archiveName);
  if (m) {
    const iso = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
    if (Number.isFinite(Date.parse(iso))) {
      return iso;
    }
  }
  return new Date(dirStat.mtimeMs).toISOString();
}

export function listCommittedArchiveEntries(stateDir, _currentState = null) {
  if (!stateDir || !fs.existsSync(stateDir)) return [];
  const archiveRoot = resolveContainedSubpathOrNull(stateDir, "archive");
  const rootStat = archiveRoot ? lstatOrNull(archiveRoot) : null;
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  const results = [];
  for (const entry of fs.readdirSync(archiveRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const resolved = resolveCommittedArchiveEntry(stateDir, entry.name);
    if (!resolved) continue;
    const { dir, dirStat, statePath, stateStat, planPath, planStat, hasState, hasPlan } = resolved;
    let parsed = null;
    if (hasState && statePath) {
      try {
        parsed = normalizeState(JSON.parse(fs.readFileSync(statePath, "utf8")));
      } catch {
        parsed = null;
      }
    }
    const activeStage = parsed?.activeStage || "intake";
    const meta = stageMeta(activeStage);
    const archivedAt = resolveArchiveCreatedAt(entry.name, dirStat);
    const updatedAt = parsed?.updatedAt || archivedAt;
    let planHeading = "";
    if (hasPlan && planPath) {
      try {
        const planHead = fs.readFileSync(planPath, "utf8").slice(0, 4096);
        const m = planHead.match(/^#\s+(.+)$/m);
        if (m) planHeading = m[1].trim().slice(0, 72);
      } catch {}
    }
    results.push({
      id: entry.name,
      archiveId: entry.name,
      dir,
      title: planHeading || parsed?.stageNote || `归档 ${entry.name.slice(-8)}`,
      updatedAt,
      archivedAt,
      runStartedAt: parsed?.runStartedAt || null,
      activeStage,
      stageLabel: meta.label,
      stepNumber: meta.stepNumber,
      planRound: parsed?.planRound || 0,
      codeRound: parsed?.codeRound || 0,
      reviewCount: Array.isArray(parsed?.reviews) ? parsed.reviews.length : 0,
      hasPlan,
      statKey: `${dirStat.mtimeMs}:${stateStat ? `${stateStat.mtimeMs}:${stateStat.size}` : "none"}:${planStat ? `${planStat.mtimeMs}:${planStat.size}` : "none"}`
    });
  }
  results.sort((a, b) => b.archiveId.localeCompare(a.archiveId));
  return results;
}

export function recomputeStageRunning(state) {
  state.stageRunning = Object.values(state.activeAudits).some(
    (a) => a && ACTIVE_AUDIT_STATUSES.has(a.status)
  );
  return state.stageRunning;
}

export function evaluateReviewPhase(state, mode, policy = DEFAULT_WORKFLOW_SETTINGS.reviewPolicies[mode]) {
  if (mode !== "plan" && mode !== "code") {
    throw new Error(`Invalid review mode "${mode}".`);
  }
  const roundKey = mode === "plan" ? "planRound" : "codeRound";
  const completedRounds = state[roundKey];
  const finalizedEntry = state.finalizedPhases[mode] || null;
  const frozenPolicy =
    completedRounds >= 1 && state.activePolicies?.[mode] && Object.hasOwn(POLICY_SPECS, state.activePolicies[mode])
      ? state.activePolicies[mode]
      : null;

  const modeReviews = state.reviews
    .filter((r) => r && r.mode === mode)
    .sort((a, b) => (a.round || 0) - (b.round || 0));
  const lastReview = modeReviews.length > 0 ? modeReviews[modeReviews.length - 1] : null;
  const lastVerdict = lastReview?.verdict ?? null;

  if (finalizedEntry) {
    const effectivePolicy = finalizedEntry.policy || frozenPolicy || policy;
    const spec = POLICY_SPECS[effectivePolicy] || POLICY_SPECS[policy];
    const maxDisplay = Math.max(completedRounds, finalizedEntry.maxDisplay || spec.maxRounds);
    const escalation =
      maxDisplay >= 2 && completedRounds >= maxDisplay && lastVerdict === "REVISE"
        ? mode === "plan"
          ? "CONFIRM_WITH_USER"
          : "GEMINI_FINALIZE_AND_DISCLOSE"
        : "NONE";
    return {
      mode,
      policy: effectivePolicy,
      completedRounds,
      maxPermitted: completedRounds,
      maxDisplay,
      lastVerdict,
      canFinalize: true,
      nextAction: "FINALIZED",
      escalation,
      finalized: true
    };
  }

  const effectivePolicy = frozenPolicy || policy;
  const spec = POLICY_SPECS[effectivePolicy];
  if (!spec) {
    throw new Error(`Invalid review policy "${effectivePolicy}".`);
  }
  const maxPermitted = Math.max(completedRounds, spec.maxRounds);
  const maxDisplay = maxPermitted;

  let canFinalize = false;
  let nextAction = "RUN_ROUND_1";
  let escalation = "NONE";

  if (completedRounds === 0) {
    canFinalize = false;
    nextAction = "RUN_ROUND_1";
    escalation = "NONE";
  } else if (completedRounds >= 1 && spec.earlyPass && lastVerdict === "PASS") {
    canFinalize = true;
    nextAction = "FINALIZE_NOW";
    escalation = "NONE";
  } else if (completedRounds >= maxPermitted) {
    canFinalize = true;
    nextAction = "FINALIZE_NOW";
    escalation =
      maxPermitted >= 2 && lastVerdict === "REVISE"
        ? mode === "plan"
          ? "CONFIRM_WITH_USER"
          : "GEMINI_FINALIZE_AND_DISCLOSE"
        : "NONE";
  } else {
    canFinalize = false;
    nextAction = `RUN_ROUND_${completedRounds + 1}`;
    escalation = "NONE";
  }

  return {
    mode,
    policy: effectivePolicy,
    completedRounds,
    maxPermitted,
    maxDisplay,
    lastVerdict,
    canFinalize,
    nextAction,
    escalation,
    finalized: false
  };
}

function formatPhaseBadge(prefix, round, phaseEval) {
  if (round >= 1 && round < phaseEval.maxDisplay && phaseEval.lastVerdict === "PASS" && phaseEval.canFinalize) {
    return `${prefix} R${round}/${phaseEval.maxDisplay} (PASS)`;
  }
  return `${prefix} R${round}/${phaseEval.maxDisplay}`;
}

export function buildWorkflowSummary(state, workflowSettings = DEFAULT_WORKFLOW_SETTINGS) {
  const planEval = evaluateReviewPhase(state, "plan", workflowSettings.reviewPolicies.plan);
  const codeEval = evaluateReviewPhase(state, "code", workflowSettings.reviewPolicies.code);
  const planMax = planEval.maxDisplay;
  const codeMax = codeEval.maxDisplay;
  const planBadge = formatPhaseBadge("Plan", state.planRound, planEval);
  const codeBadge = formatPhaseBadge("Code", state.codeRound, codeEval);

  const meta = stageMeta(state.activeStage);
  const steps = PIPELINE_STEPS.map((step) => {
    let status = "pending";
    if (step.number < meta.stepNumber) {
      status = "done";
    } else if (step.number === meta.stepNumber) {
      status = state.activeStage === "done" && !state.stageRunning ? "done" : "active";
    }
    let detail = "";
    if (step.number === meta.stepNumber && state.stageNote) {
      detail = state.stageNote;
    } else if (step.number === 3 && (state.planRound > 0 || meta.stepNumber === 3)) {
      detail = planBadge;
    } else if (step.number === 5 && (state.codeRound > 0 || meta.stepNumber === 5)) {
      detail = codeBadge;
    } else if (step.number === meta.stepNumber) {
      detail = meta.label;
    }
    return {
      number: step.number,
      title: step.title,
      shortTitle: step.shortTitle,
      status,
      detail
    };
  });

  return {
    stepNumber: meta.stepNumber,
    activeStage: meta.id,
    stageLabel: meta.label,
    note: state.stageNote,
    isRunning: state.stageRunning,
    baselineSha: state.baselineSha,
    runStartedAt: state.runStartedAt,
    planRound: state.planRound,
    codeRound: state.codeRound,
    planMax,
    codeMax,
    planBadge,
    codeBadge,
    planNextAction: planEval.nextAction,
    codeNextAction: codeEval.nextAction,
    planEscalation: planEval.escalation,
    codeEscalation: codeEval.escalation,
    steps
  };
}

function appendHistory(state, entry) {
  state.history.push(entry);
  if (state.history.length > HISTORY_LIMIT) {
    state.history = state.history.slice(-HISTORY_LIMIT);
  }
}

function writeStateAtomically(stateDir, state) {
  writeJsonAtomically(path.join(stateDir, "state.json"), state);
}

function cleanupOrphanedReviewArtifacts(stateDir, state) {
  if (Object.values(state.activeAudits || {}).some((a) => a?.status === "running")) {
    return;
  }
  const reviewsDir = path.join(stateDir, "reviews");
  if (!fs.existsSync(reviewsDir)) return;
  for (const entry of fs.readdirSync(reviewsDir, { withFileTypes: true })) {
    if (entry.isFile() && (/^\.tmp-/.test(entry.name) || /\.bak\./.test(entry.name))) {
      fs.rmSync(path.join(reviewsDir, entry.name), { force: true });
    }
  }
}

function defaultJobsRootFor(jobsRoot) {
  return jobsRoot ? path.resolve(jobsRoot) : path.join(resolveRuntimeContext().storeDir, "jobs");
}

function readJobMetaByRoot(jobsRoot, jobId) {
  if (!jobId || !JOB_ID_RE.test(jobId)) return null;
  const metaPath = path.join(jobsRoot, jobId, "meta.json");
  let raw;
  try {
    raw = fs.readFileSync(metaPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  return JSON.parse(raw);
}

export function isAuditManagedAlive(
  entry,
  { jobsRoot = null, platform = process.platform, winJobAliveImpl, pidAliveImpl } = {}
) {
  if (!entry) return false;
  const checkPid = pidAliveImpl || pidAlive;
  if (Number.isInteger(entry.auditPid) && entry.auditPid > 0 && checkPid(entry.auditPid)) {
    return true;
  }
  if (entry.runnerPid || entry.runnerPgid || entry.runnerWinJobName) {
    if (
      isManagedTargetAlive(
        {
          pid: entry.runnerPid ?? null,
          pgid: entry.runnerPgid ?? null,
          winJobName: entry.runnerWinJobName ?? null
        },
        { platform, winJobAliveImpl, pidAliveImpl }
      )
    ) {
      return true;
    }
  }
  if (entry.jobId && JOB_ID_RE.test(entry.jobId)) {
    const resolvedJobsRoot = defaultJobsRootFor(jobsRoot);
    const jobMeta = readJobMetaByRoot(resolvedJobsRoot, entry.jobId);
    if (jobMeta && isJobProcessesAlive(jobMeta, { platform, winJobAliveImpl, pidAliveImpl })) {
      return true;
    }
  }
  return false;
}

function appendAuditCancelledOnce(state, { now, mode, round, runId, reason }) {
  if (state.history.some((h) => h && h.event === "audit_cancelled" && h.runId === runId)) {
    return;
  }
  appendHistory(state, {
    at: now,
    event: "audit_cancelled",
    mode,
    round,
    runId,
    reason: reason || "cancelled by user"
  });
}

export async function mutateState(
  stateDir,
  updater,
  { timeoutMs = LOCK_TIMEOUT_MS, jobsRoot = null, aliveOpts = {} } = {}
) {
  fs.mkdirSync(stateDir, { recursive: true });
  const lock = await acquireLock({ dir: stateDir, lockName: "state.lock", timeoutMs });
  let hooks = null;
  let stateCommitted = false;

  try {
    recoverPendingReset(stateDir);
    const statePath = path.join(stateDir, "state.json");
    const state = fs.existsSync(statePath)
      ? normalizeState(JSON.parse(fs.readFileSync(statePath, "utf8")))
      : normalizeState({});
    recoverLegacyActivePolicies(stateDir, state);
    reconcileDeadAudits(state, new Date().toISOString(), { jobsRoot, ...aliveOpts });
    cleanupOrphanedReviewArtifacts(stateDir, state);
    hooks = (await updater(state)) || null;
    state.updatedAt = new Date().toISOString();

    writeStateAtomically(stateDir, state);
    stateCommitted = true;

    if (typeof hooks?.afterCommit === "function") {
      hooks.afterCommit(state);
    }
    return state;
  } catch (err) {
    if (!stateCommitted && typeof hooks?.onAbort === "function") {
      hooks.onAbort();
    }
    throw err;
  } finally {
    releaseDirLockIfOwned(lock);
  }
}

export function reconcileDeadAudits(
  state,
  now = new Date().toISOString(),
  { jobsRoot = null, ...aliveOpts } = {}
) {
  for (const entry of Object.values(state.activeAudits)) {
    if (!entry || !ACTIVE_AUDIT_STATUSES.has(entry.status)) continue;
    if (!isAuditManagedAlive(entry, { jobsRoot, ...aliveOpts })) {
      if (entry.status === "cancelling") {
        entry.status = "cancelled";
        entry.finishedAt = now;
        entry.cancelReason = entry.cancelReason || "cancelled by user";
        appendAuditCancelledOnce(state, {
          now,
          mode: entry.mode,
          round: entry.round,
          runId: entry.runId,
          reason: entry.cancelReason
        });
      } else {
        entry.status = "interrupted";
        entry.finishedAt = now;
      }
    }
  }
  recomputeStageRunning(state);
}

export function validateRoundGuard(state, mode, round, policy = DEFAULT_WORKFLOW_SETTINGS.reviewPolicies[mode]) {
  const roundKey = mode === "plan" ? "planRound" : "codeRound";
  if (!Number.isInteger(round) || round < 1 || round > MAX_REVIEW_ROUNDS) {
    const err = new Error(`Invalid round: ${round}`);
    err.code = "INVALID_ROUND";
    err.exitCode = 1;
    throw err;
  }
  if (state.finalizedPhases[mode]) {
    const err = new Error(
      `HARD_STOP: ${mode} review phase is already finalized. Stop calling Codex and proceed immediately.`
    );
    err.code = "HARD_STOP";
    err.exitCode = 2;
    throw err;
  }
  const phaseEval = evaluateReviewPhase(state, mode, policy);
  if (round > phaseEval.maxPermitted) {
    const err = new Error(
      `HARD_STOP: Maximum ${phaseEval.maxPermitted} review round(s) reached for ${mode} (policy=${phaseEval.policy}). Stop calling Codex and proceed immediately.`
    );
    err.code = "HARD_STOP";
    err.exitCode = 2;
    throw err;
  }
  if (round <= state[roundKey]) {
    const err = new Error(
      `HARD_STOP: Round ${round} already completed for ${mode} (${roundKey}=${state[roundKey]}).`
    );
    err.code = "HARD_STOP";
    err.exitCode = 2;
    throw err;
  }
  if (state[roundKey] >= 1 && phaseEval.canFinalize) {
    const err = new Error(
      `HARD_STOP: ${mode} already passed in round ${state[roundKey]} under policy "${phaseEval.policy}". Proceed to finalize.`
    );
    err.code = "HARD_STOP";
    err.exitCode = 2;
    throw err;
  }
  if (round !== state[roundKey] + 1) {
    const err = new Error(`ORDER_ERROR: Must complete ${mode} round ${round - 1} before round ${round}.`);
    err.code = "ORDER_ERROR";
    err.exitCode = 1;
    throw err;
  }
}

function normalizeAuditRoute(route) {
  if (!route || typeof route !== "object" || Array.isArray(route)) {
    throw new Error("Audit route must be an object.");
  }
  if (typeof route.providerId !== "string" || !route.providerId) {
    throw new Error("Audit route requires providerId.");
  }
  if (typeof route.model !== "string" || !route.model) {
    throw new Error("Audit route requires model.");
  }
  if (typeof route.engine !== "string" || !route.engine) {
    throw new Error("Audit route requires engine.");
  }
  return {
    providerId: route.providerId,
    providerLabel: typeof route.providerLabel === "string" && route.providerLabel ? route.providerLabel : null,
    baseUrl: route.baseUrl ?? null,
    model: route.model,
    effort: typeof route.effort === "string" && route.effort ? route.effort : null,
    engine: route.engine
  };
}

export async function beginAudit(
  stateDir,
  {
    mode,
    round,
    runId,
    gitInfo = null,
    conversationId = null,
    stageNote = "",
    policy = null,
    planPolicy = null,
    route = null,
    jobId = null,
    jobsRoot = null,
    ctx = undefined
  }
) {
  const key = `${mode}:${round}`;
  const settings = policy && (mode !== "code" || planPolicy) ? null : readWorkflowSettings();
  const effectivePolicy = policy || settings.reviewPolicies[mode];
  const effectivePlanPolicy = planPolicy || settings?.reviewPolicies.plan || effectivePolicy;

  return mutateState(
    stateDir,
    (s) => {
      const now = new Date().toISOString();
      if (s.runStartedAt === null) {
        s.runStartedAt = s.history[0]?.at || Object.values(s.activeAudits)[0]?.startedAt || now;
      }

      // Code review cannot begin before the plan review phase is eligible/finalized.
      validateAuditEligibility(s, {
        mode,
        round,
        policy: effectivePolicy,
        planPolicy: effectivePlanPolicy,
        now,
        workflowSettings: settings,
        ctx
      });

      const active = Object.values(s.activeAudits).find((entry) => entry && ACTIVE_AUDIT_STATUSES.has(entry.status));
      if (active) {
        const err = new Error(
          `CONCURRENT_ERROR: Audit ${active.mode}:${active.round} is already ${active.status} (runId=${active.runId}, pid=${active.auditPid}).`
        );
        err.code = "CONCURRENT_ERROR";
        err.exitCode = 1;
        throw err;
      }

      if (s.isGit === undefined && gitInfo) {
        s.isGit = Boolean(gitInfo.isGit);
      }
      if (s.baselineSha == null && gitInfo?.baselineSha) {
        s.baselineSha = gitInfo.baselineSha;
      }

      s.activeAudits[key] = {
        runId,
        auditPid: process.pid,
        runnerPid: null,
        runnerPgid: null,
        runnerWinJobName: null,
        jobId: jobId || null,
        mode,
        round,
        policy: effectivePolicy,
        startedAt: now,
        status: "running",
        antigravityConversationId: conversationId || null,
        route: normalizeAuditRoute(route)
      };
      s.activeStage = mode === "plan" ? `plan_codex_r${round}` : `code_codex_r${round}`;
      s.stageNote = stageNote;
      recomputeStageRunning(s);
      appendHistory(s, { at: now, event: "audit_started", mode, round, runId });
    },
    { jobsRoot }
  );
}

export async function attachAuditRunner(
  stateDir,
  key,
  runId,
  { runnerPid = null, runnerPgid = null, runnerWinJobName = null, jobId = null, jobsRoot = null }
) {
  let attached = false;
  await mutateState(
    stateDir,
    (s) => {
      const entry = s.activeAudits[key];
      if (!entry || entry.runId !== runId || entry.status !== "running") return;
      if (runnerPid != null) entry.runnerPid = runnerPid;
      if (runnerPgid != null) entry.runnerPgid = runnerPgid;
      if (runnerWinJobName != null) entry.runnerWinJobName = runnerWinJobName;
      if (jobId != null) entry.jobId = jobId;
      attached = true;
    },
    { jobsRoot }
  );
  return attached;
}

export async function spawnAndAttachAuditRunner(
  stateDir,
  key,
  runId,
  {
    jobId = null,
    spawnFn,
    persistImpl = null,
    killOnAbort = null,
    timeoutMs = LOCK_TIMEOUT_MS,
    jobsRoot = null
  } = {}
) {
  fs.mkdirSync(stateDir, { recursive: true });
  const lock = await acquireLock({ dir: stateDir, lockName: "state.lock", timeoutMs });
  try {
    recoverPendingReset(stateDir);
    const statePath = path.join(stateDir, "state.json");
    const state = fs.existsSync(statePath)
      ? normalizeState(JSON.parse(fs.readFileSync(statePath, "utf8")))
      : normalizeState({});
    recoverLegacyActivePolicies(stateDir, state);
    reconcileDeadAudits(state, new Date().toISOString(), { jobsRoot });
    cleanupOrphanedReviewArtifacts(stateDir, state);

    const entry = state.activeAudits[key];
    if (!entry || entry.runId !== runId || entry.status !== "running") {
      return { spawned: false, status: entry?.status ?? null };
    }

    const spawned = spawnFn();
    const {
      child = null,
      runnerPid = null,
      runnerPgid = null,
      runnerWinJobName = null,
      releaseCommitBarrier = null,
      abortCommitBarrier = null
    } = spawned;

    entry.runnerPid = runnerPid ?? null;
    entry.runnerPgid = runnerPgid ?? null;
    entry.runnerWinJobName = runnerWinJobName ?? null;
    if (jobId != null) entry.jobId = jobId;
    state.updatedAt = new Date().toISOString();

    try {
      if (typeof persistImpl === "function") {
        persistImpl(stateDir, state);
      } else {
        writeStateAtomically(stateDir, state);
      }
    } catch (err) {
      try {
        abortCommitBarrier?.();
      } catch {}
      try {
        if (typeof killOnAbort === "function") {
          killOnAbort(spawned);
        } else {
          killPidTree(runnerPid ?? null, {
            signal: "SIGKILL",
            processGroup: process.platform !== "win32" && Boolean(runnerPgid),
            winJobName: runnerWinJobName || null
          });
        }
      } catch {}
      throw err;
    }

    releaseCommitBarrier?.();
    return {
      spawned: true,
      child,
      runnerPid: runnerPid ?? null,
      runnerPgid: runnerPgid ?? null,
      runnerWinJobName: runnerWinJobName ?? null,
      jobId: entry.jobId,
      state
    };
  } finally {
    releaseDirLockIfOwned(lock);
  }
}

export async function beginCancelAudit(
  stateDir,
  { key, runId, reason = "cancelled by user", jobsRoot = null, timeoutMs = LOCK_TIMEOUT_MS, aliveOpts = {} } = {}
) {
  let result = null;
  await mutateState(
    stateDir,
    (s) => {
      const entry = s.activeAudits[key];
      if (!entry || entry.runId !== runId) {
        result = { ok: false, reason: "NOT_FOUND" };
        return null;
      }
      if (entry.status === "cancelled") {
        result = { ok: true, alreadyCancelled: true, audit: structuredClone(entry) };
        return null;
      }
      if (!ACTIVE_AUDIT_STATUSES.has(entry.status)) {
        result = { ok: false, reason: "ALREADY_FINISHED", status: entry.status, audit: structuredClone(entry) };
        return null;
      }
      const now = new Date().toISOString();
      if (entry.status !== "cancelling") {
        entry.status = "cancelling";
        entry.cancelRequestedAt = now;
        entry.cancelReason = reason;
      }
      recomputeStageRunning(s);
      result = { ok: true, alreadyCancelled: false, audit: structuredClone(entry) };
    },
    { timeoutMs, jobsRoot, aliveOpts }
  );
  return result;
}

export async function abortCancelAudit(
  stateDir,
  { key, runId, jobsRoot = null, timeoutMs = LOCK_TIMEOUT_MS, aliveOpts = {} } = {}
) {
  let result = null;
  await mutateState(
    stateDir,
    (s) => {
      const entry = s.activeAudits[key];
      if (!entry || entry.runId !== runId) {
        result = { ok: false, restored: false, reason: "NOT_FOUND" };
        return null;
      }
      if (entry.status !== "cancelling") {
        result = { ok: false, restored: false, reason: "NOT_CANCELLING", status: entry.status };
        return null;
      }
      entry.status = "running";
      delete entry.cancelRequestedAt;
      delete entry.cancelReason;
      recomputeStageRunning(s);
      result = { ok: true, restored: true, audit: structuredClone(entry) };
    },
    { timeoutMs, jobsRoot, aliveOpts }
  );
  return result;
}

export async function completeCancelAudit(
  stateDir,
  { key, runId, reason = "cancelled by user", jobsRoot = null, timeoutMs = LOCK_TIMEOUT_MS, aliveOpts = {} } = {}
) {
  let result = null;
  await mutateState(
    stateDir,
    (s) => {
      const entry = s.activeAudits[key];
      if (!entry || entry.runId !== runId) {
        result = { ok: false, reason: "NOT_FOUND" };
        return null;
      }
      if (entry.status === "cancelled") {
        result = { ok: true, alreadyCancelled: true, audit: structuredClone(entry) };
        return null;
      }
      if (entry.status !== "cancelling") {
        result = { ok: false, reason: "ALREADY_FINISHED", status: entry.status, audit: structuredClone(entry) };
        return null;
      }
      if (isAuditManagedAlive(entry, { jobsRoot, ...aliveOpts })) {
        result = { ok: false, reason: "STILL_ALIVE", audit: structuredClone(entry) };
        return null;
      }
      const now = new Date().toISOString();
      entry.status = "cancelled";
      entry.finishedAt = now;
      entry.cancelReason = entry.cancelReason || reason;
      recomputeStageRunning(s);
      appendAuditCancelledOnce(s, {
        now,
        mode: entry.mode,
        round: entry.round,
        runId,
        reason: entry.cancelReason
      });
      result = { ok: true, alreadyCancelled: false, audit: structuredClone(entry) };
    },
    { timeoutMs, jobsRoot, aliveOpts }
  );
  return result;
}

export async function finishAudit(
  stateDir,
  {
    key,
    runId,
    mode,
    round,
    exitCode,
    signal = null,
    stagedReviewPath = null,
    stagedPlanSnapshotPath = null,
    reviewTreeSha = null,
    planSha256 = null,
    planContextComplete = false,
    verdict = null,
    severityCounts = null,
    policy = null,
    sessionId = null,
    jobId = null,
    destination = null,
    jobsRoot = null
  }
) {
  let outcome = null;
  let cleanupWarning = null;
  const stagedArtifacts = [stagedReviewPath, stagedPlanSnapshotPath].filter(Boolean);
  const removeStagedArtifacts = () => {
    for (const p of stagedArtifacts) {
      if (fs.existsSync(p)) {
        fs.rmSync(p, { force: true });
      }
    }
  };

  const state = await mutateState(stateDir, (s) => {
    const entry = s.activeAudits[key];
    if (!entry || entry.runId !== runId) {
      outcome = { committed: false, reason: "STALE_RUN" };
      return null;
    }
    if (entry.status !== "running") {
      outcome = { committed: false, reason: "ALREADY_FINISHED" };
      return null;
    }

    const now = new Date().toISOString();
    if (jobId) entry.jobId = jobId;

    if (exitCode === 0 && !signal) {
      if (!stagedReviewPath || !fs.existsSync(stagedReviewPath)) {
        throw new Error(`Missing staged review artifact for ${mode} round ${round}.`);
      }
      if (stagedPlanSnapshotPath) {
        if (mode !== "plan") {
          throw new Error(`stagedPlanSnapshotPath is only supported for plan audits (got mode=${mode}).`);
        }
        if (!fs.existsSync(stagedPlanSnapshotPath)) {
          throw new Error(`Missing staged plan snapshot artifact for ${mode} round ${round}.`);
        }
      }

      const reviewsDir = path.join(stateDir, "reviews");
      fs.mkdirSync(reviewsDir, { recursive: true });
      const relFile = `reviews/${mode}-round-${round}.md`;
      const finalPath = path.join(stateDir, relFile);
      const moves = [
        {
          staged: stagedReviewPath,
          final: finalPath,
          backup: fs.existsSync(finalPath) ? `${finalPath}.bak.${runId}` : null,
          movedToBackup: false,
          movedStaged: false
        }
      ];

      const planSnapshotFile = stagedPlanSnapshotPath ? `reviews/plan-snapshot-r${round}.md` : null;
      if (stagedPlanSnapshotPath && planSnapshotFile) {
        const planSnapFinal = path.join(stateDir, planSnapshotFile);
        moves.push({
          staged: stagedPlanSnapshotPath,
          final: planSnapFinal,
          backup: fs.existsSync(planSnapFinal) ? `${planSnapFinal}.bak.${runId}` : null,
          movedToBackup: false,
          movedStaged: false
        });
      }

      const rollbackArtifacts = () => {
        for (let i = moves.length - 1; i >= 0; i--) {
          const m = moves[i];
          if (m.movedStaged && fs.existsSync(m.final) && !fs.existsSync(m.staged)) {
            fs.renameSync(m.final, m.staged);
          }
          if (m.movedToBackup && m.backup && fs.existsSync(m.backup) && !fs.existsSync(m.final)) {
            fs.renameSync(m.backup, m.final);
          }
        }
      };

      try {
        for (const m of moves) {
          if (m.backup) {
            fs.renameSync(m.final, m.backup);
            m.movedToBackup = true;
          }
          fs.renameSync(m.staged, m.final);
          m.movedStaged = true;
        }
      } catch (err) {
        rollbackArtifacts();
        throw err;
      }

      const frozenPolicy = entry.policy || policy || DEFAULT_WORKFLOW_SETTINGS.reviewPolicies[mode];
      const reviewKey = `${mode}-round-${round}`;
      const record = {
        key: reviewKey,
        mode,
        round,
        file: relFile,
        policy: frozenPolicy,
        verdict: verdict ?? null,
        severityCounts: severityCounts ? { ...severityCounts } : null,
        updatedAt: now,
        sessionId: sessionId ?? null,
        jobId: entry.jobId ?? null,
        conversationId: entry.antigravityConversationId ?? null,
        destination: destination ? { ...destination } : entry.route ? { ...entry.route } : null,
        reviewTreeSha:
          typeof reviewTreeSha === "string" && SHA1_HEX_RE.test(reviewTreeSha)
            ? reviewTreeSha.toLowerCase()
            : null,
        planSnapshotFile,
        planSha256:
          typeof planSha256 === "string" && SHA256_HEX_RE.test(planSha256)
            ? planSha256.toLowerCase()
            : null,
        planContextComplete: planContextComplete === true
      };
      const idx = s.reviews.findIndex((r) => r.key === reviewKey);
      if (idx >= 0) s.reviews[idx] = record;
      else s.reviews.push(record);

      const roundKey = mode === "plan" ? "planRound" : "codeRound";
      const sessionKey = mode === "plan" ? "planSessionId" : "codeSessionId";
      const parentJobKey = mode === "plan" ? "planParentJobId" : "codeParentJobId";
      if (round > s[roundKey]) s[roundKey] = round;
      if (round === 1) {
        s.activePolicies[mode] = frozenPolicy;
      }
      if (sessionId) s[sessionKey] = sessionId;
      if (entry.jobId) s[parentJobKey] = entry.jobId;

      entry.status = "completed";
      entry.finishedAt = now;
      recomputeStageRunning(s);
      appendHistory(s, {
        at: now,
        event: "audit_completed",
        mode,
        round,
        runId,
        verdict: record.verdict,
        jobId: record.jobId
      });
      outcome = { committed: true, reason: "completed" };

      return {
        onAbort: rollbackArtifacts,
        afterCommit: () => {
          const warnings = [];
          for (const m of moves) {
            if (m.backup && fs.existsSync(m.backup)) {
              try {
                fs.rmSync(m.backup, { force: true });
              } catch (err) {
                warnings.push(`Backup cleanup warning (${path.basename(m.backup)}): ${err.message}`);
              }
            }
          }
          if (warnings.length > 0) cleanupWarning = warnings.join("; ");
        }
      };
    }

    entry.status = signal || exitCode == null ? "interrupted" : "failed";
    entry.finishedAt = now;
    recomputeStageRunning(s);
    appendHistory(s, {
      at: now,
      event: `audit_${entry.status}`,
      mode,
      round,
      runId,
      exitCode: exitCode ?? null,
      signal: signal ?? null
    });
    outcome = { committed: false, reason: entry.status };
    return {
      afterCommit: removeStagedArtifacts
    };
  }, { jobsRoot });

  if (!outcome.committed) {
    removeStagedArtifacts();
  }
  return { ...outcome, cleanupWarning, state };
}

function assertPhaseCanFinalize(
  state,
  mode,
  targetStage,
  policy,
  now,
  { confirmDisagreements = false } = {}
) {
  if (state.finalizedPhases[mode]) return;

  const runningAudit = Object.values(state.activeAudits).find(
    (entry) => entry && entry.mode === mode && ACTIVE_AUDIT_STATUSES.has(entry.status)
  );
  if (runningAudit) {
    const err = new Error(
      `CONCURRENT_ERROR: Cannot advance to "${targetStage}" while ${mode} audit round ${runningAudit.round} is still running.`
    );
    err.code = "CONCURRENT_ERROR";
    err.exitCode = 1;
    throw err;
  }

  const phaseEval = evaluateReviewPhase(state, mode, policy);
  if (!phaseEval.canFinalize) {
    const err = new Error(
      `ORDER_ERROR: Cannot advance to "${targetStage}" before completing ${mode} review under policy "${phaseEval.policy}" (next=${phaseEval.nextAction}).`
    );
    err.code = "ORDER_ERROR";
    err.exitCode = 1;
    throw err;
  }

  if (mode === "plan" && phaseEval.escalation === "CONFIRM_WITH_USER" && confirmDisagreements !== true) {
    const err = new Error(
      `ORDER_ERROR: PLAN_ESCALATION_CONFIRM_REQUIRED: Plan review exhausted ${phaseEval.maxPermitted} rounds with REVISE. Confirm unresolved disagreements with the user and pass --confirm-disagreements.`
    );
    err.code = "ORDER_ERROR";
    err.exitCode = 1;
    throw err;
  }

  if (
    mode === "code" &&
    targetStage === "done" &&
    phaseEval.escalation === "GEMINI_FINALIZE_AND_DISCLOSE" &&
    state.activeStage !== "code_gemini_final" &&
    state.activeStage !== "done"
  ) {
    const err = new Error(
      `ORDER_ERROR: Code review exhausted ${phaseEval.maxPermitted} rounds with REVISE (${phaseEval.escalation}). Record stage "code_gemini_final" after final fixes and self-review before advancing to "done".`
    );
    err.code = "ORDER_ERROR";
    err.exitCode = 1;
    throw err;
  }

  const roundKey = mode === "plan" ? "planRound" : "codeRound";
  const entry = {
    round: state[roundKey],
    maxDisplay: phaseEval.maxDisplay,
    policy: phaseEval.policy,
    finalizedAt: now
  };
  if (mode === "plan" && phaseEval.escalation === "CONFIRM_WITH_USER") {
    entry.escalatedConfirmed = true;
  }
  state.finalizedPhases[mode] = entry;
}

export function assertCodingPhaseReady(state, targetStage, workflowSettings = null, ctx = undefined) {
  const phase = state.codingPhase;
  if (!phase || phase.kind === null) {
    const workerModel = String(workflowSettings?.swarm?.workerModel || "");
    const activeStep = stageMeta(state.activeStage).stepNumber;
    const mustInitialize =
      state.activeStage === "plan_final" ||
      state.activeStage === "swarm_coding" ||
      workerModel.startsWith("provider:");
    if (mustInitialize && (activeStep < 5 || workerModel.startsWith("provider:"))) {
      const err = new Error(
        `CODING_GATE_ERROR: Cannot advance to "${targetStage}" while codingPhase is uninitialized. Run step --stage swarm_coding first.`
      );
      err.code = "CODING_GATE_ERROR";
      err.exitCode = 1;
      throw err;
    }
    return;
  }
  if (phase.kind !== "external_provider") return;

  const sliceEntries = Object.entries(phase.slices || {});
  if (sliceEntries.length === 0) {
    const err = new Error(
      `CODING_GATE_ERROR: Cannot advance to "${targetStage}" with zero recorded coding slices for external_provider.`
    );
    err.code = "CODING_GATE_ERROR";
    err.exitCode = 1;
    throw err;
  }
  for (const [sliceId, entry] of sliceEntries) {
    const receipt = entry?.integrationReceipt;
    const receiptValid =
      Boolean(receipt) &&
      typeof receipt === "object" &&
      receipt.sliceId === sliceId &&
      receipt.runStartedAt === phase.runStartedAt &&
      typeof receipt.jobId === "string" &&
      receipt.jobId === entry.jobId &&
      Array.isArray(receipt.allowedFiles) &&
      receipt.allowedFiles.length > 0 &&
      typeof receipt.integratedAt === "string" &&
      receipt.integratedAt.length > 0;
    if (entry?.status !== "passed" || !receiptValid) {
      const err = new Error(
        `CODING_GATE_ERROR: Cannot advance to "${targetStage}" — external coding slice "${sliceId}" is not passed with a valid integrationReceipt (status=${entry?.status || "missing"}).`
      );
      err.code = "CODING_GATE_ERROR";
      err.exitCode = 1;
      throw err;
    }
    if (ctx !== undefined) {
      const liveMeta = readMeta(entry.jobId, ctx);
      if (
        !liveMeta ||
        liveMeta.status !== "completed" ||
        liveMeta.exitCode !== 0 ||
        !liveMeta.integrationReceipt ||
        liveMeta.integrationReceipt.jobId !== entry.jobId ||
        liveMeta.integrationReceipt.sliceId !== sliceId ||
        liveMeta.integrationReceipt.runStartedAt !== phase.runStartedAt
      ) {
        const err = new Error(
          `CODING_GATE_ERROR: Cannot advance to "${targetStage}" — job "${entry.jobId}" for slice "${sliceId}" is no longer completed with a valid integrationReceipt.`
        );
        err.code = "CODING_GATE_ERROR";
        err.exitCode = 1;
        throw err;
      }
    }
  }
}

export function validateAuditEligibility(
  state,
  { mode, round, policy, planPolicy, now = new Date().toISOString(), workflowSettings = null, ctx = undefined }
) {
  if (mode === "code") {
    assertPhaseCanFinalize(state, "plan", "code_codex_r1", planPolicy, now);
    assertCodingPhaseReady(state, "code_codex_r1", workflowSettings, ctx);
  }
  validateRoundGuard(state, mode, round, policy);
}

export async function recordStep(
  stateDir,
  { stage, note = "", workflowSettings = null, confirmDisagreements = false, ctx = undefined }
) {
  if (!isValidStage(stage)) {
    throw new Error(`Invalid stage "${stage}". Allowed stages: ${STAGES.map((s) => s.id).join(", ")}`);
  }
  const settings = workflowSettings || readWorkflowSettings();
  const meta = stageMeta(stage);

  return mutateState(stateDir, (s) => {
    const now = new Date().toISOString();
    if (s.runStartedAt === null) {
      s.runStartedAt = s.history[0]?.at || Object.values(s.activeAudits)[0]?.startedAt || now;
    }

    if (stage === "plan_final" || meta.stepNumber >= 4) {
      assertPhaseCanFinalize(s, "plan", stage, settings.reviewPolicies.plan, now, { confirmDisagreements });
    }
    if (meta.stepNumber >= 5) {
      assertCodingPhaseReady(s, stage, settings, ctx);
    }
    if (stage === "done") {
      assertPhaseCanFinalize(s, "code", stage, settings.reviewPolicies.code, now);
    }

    s.activeStage = stage;
    s.stageNote = note;
    appendHistory(s, { at: now, event: "step", stage, note });
  });
}

export function captureSwarmBoundary(stateDir) {
  const convRoot = path.dirname(path.resolve(stateDir));
  const swarmDir = path.join(convRoot, ".system_generated", "swarm");
  const membersPath = path.join(swarmDir, "members.json");
  const memberConvIdsSet = new Set();
  const memberConvIdByName = {};
  const activeMemberNames = [];
  const activeNonAuxWorkerNames = [];

  if (fs.existsSync(membersPath)) {
    const parsedMembers = JSON.parse(fs.readFileSync(membersPath, "utf8"));
    const members =
      parsedMembers?.members && typeof parsedMembers.members === "object"
        ? parsedMembers.members
        : {};
    for (const [name, member] of Object.entries(members).sort(([a], [b]) => a.localeCompare(b))) {
      if (!member || member.role === "coordinator") continue;
      const isKilled = Boolean(member.killed) || String(member.phase || "").toUpperCase() === "KILLED";
      if (!isKilled) {
        activeMemberNames.push(name);
        if (name !== "monitor") {
          activeNonAuxWorkerNames.push(name);
        }
      }
      if (typeof member.conversation_id === "string" && member.conversation_id) {
        memberConvIdsSet.add(member.conversation_id);
        memberConvIdByName[name] = member.conversation_id;
      }
    }
  }

  let boardSeq = 0;
  const boardPath = path.join(swarmDir, "board.jsonl");
  if (fs.existsSync(boardPath)) {
    const rawBoard = fs.readFileSync(boardPath, "utf8");
    let fallbackSeq = 0;
    for (const line of rawBoard.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      fallbackSeq++;
      try {
        const rec = JSON.parse(trimmed);
        const seq = Number.isInteger(rec.seq) ? rec.seq : fallbackSeq;
        if (seq > boardSeq) boardSeq = seq;
      } catch {
        if (fallbackSeq > boardSeq) boardSeq = fallbackSeq;
      }
    }
  }

  return {
    boardSeq,
    memberConvIds: [...memberConvIdsSet].sort(),
    memberConvIdByName,
    activeMemberNames,
    activeNonAuxWorkerNames
  };
}

export async function initCodingPhase(
  stateDir,
  { kind, routeIdentity = null, slices = ["default"], note = "", workflowSettings = null, confirmDisagreements = false }
) {
  const settings = workflowSettings || readWorkflowSettings();
  const sliceIds = [...new Set(slices.map((s) => String(s).trim()).filter(Boolean))];
  if (sliceIds.length === 0) sliceIds.push("default");

  return mutateState(stateDir, (s) => {
    const now = new Date().toISOString();
    if (s.runStartedAt === null) {
      s.runStartedAt = s.history[0]?.at || Object.values(s.activeAudits)[0]?.startedAt || now;
    }
    assertPhaseCanFinalize(s, "plan", "swarm_coding", settings.reviewPolicies.plan, now, { confirmDisagreements });

    const boundary = captureSwarmBoundary(stateDir);
    if (isNativeSwarmCodingKind(kind) && boundary.activeNonAuxWorkerNames.length > 0) {
      const err = new Error(
        `ORDER_ERROR: Cannot start native Swarm coding while previous-round workers are still active (${boundary.activeNonAuxWorkerNames.join(", ")}). Kill them before starting a new coding round.`
      );
      err.code = "ORDER_ERROR";
      err.exitCode = 1;
      throw err;
    }

    const sliceMap = {};
    for (const id of sliceIds) {
      sliceMap[id] = { status: "pending", jobId: null, updatedAt: now };
    }
    s.codingPhase = {
      kind,
      runStartedAt: s.runStartedAt,
      codingRunId: crypto.randomUUID(),
      startedAt: now,
      swarmBoundary: {
        boardSeq: boundary.boardSeq,
        memberConvIds: boundary.memberConvIds,
        memberConvIdByName: boundary.memberConvIdByName
      },
      routeIdentity: routeIdentity ? structuredClone(routeIdentity) : null,
      slices: sliceMap,
      updatedAt: now
    };
    s.activeStage = "swarm_coding";
    s.stageNote = note;
    appendHistory(s, { at: now, event: "step", stage: "swarm_coding", note, codingKind: kind, slices: sliceIds });
  });
}

export async function recordCodingSliceResult(
  stateDir,
  { sliceId, result, jobId = null, integrationReceipt = null, ctx = undefined, note = "" }
) {
  if (result !== "passed" && result !== "failed") {
    const err = new Error(`Invalid --coding-result "${result}". Expected "passed" or "failed".`);
    err.code = "ORDER_ERROR";
    err.exitCode = 1;
    throw err;
  }
  const effectiveJobId = typeof jobId === "string" && jobId.trim() ? jobId.trim() : null;
  let retentionLock = null;
  if (effectiveJobId && ctx !== undefined) {
    const resolvedCtx = resolveRuntimeContext(ctx);
    fs.mkdirSync(resolvedCtx.storeDir, { recursive: true, mode: 0o700 });
    retentionLock = await acquireLock({
      dir: resolvedCtx.storeDir,
      lockName: "jobs-retention.lock",
      timeoutMs: ctx?.timeoutMs ?? LOCK_TIMEOUT_MS
    });
  }
  try {
    return await mutateState(stateDir, (s) => {
      const now = new Date().toISOString();
      const codingPhase = s.codingPhase;
      if (!codingPhase || !codingPhase.kind || !Object.hasOwn(codingPhase.slices, sliceId)) {
        const err = new Error(
          `CODING_GATE_ERROR: Coding slice "${sliceId}" is not initialized in codingPhase.slices.`
        );
        err.code = "CODING_GATE_ERROR";
        err.exitCode = 1;
        throw err;
      }

      let verifiedReceipt = null;
      if (result === "passed") {
        if (ctx === undefined) {
          const err = new Error("CODING_GATE_ERROR: ctx is required to verify job metadata for --coding-result passed.");
          err.code = "CODING_GATE_ERROR";
          err.exitCode = 1;
          throw err;
        }
        if (!effectiveJobId) {
          const err = new Error("CODING_GATE_ERROR: Missing required flag --job-id for --coding-result passed.");
          err.code = "CODING_GATE_ERROR";
          err.exitCode = 1;
          throw err;
        }
        const meta = readMeta(effectiveJobId, ctx);
        if (!meta || meta.status !== "completed" || meta.exitCode !== 0) {
          const err = new Error(`CODING_GATE_ERROR: Job "${effectiveJobId}" is not completed with exitCode=0.`);
          err.code = "CODING_GATE_ERROR";
          err.exitCode = 1;
          throw err;
        }
        if (codingPhase.runStartedAt && meta.createdAt && meta.createdAt < codingPhase.runStartedAt) {
          const err = new Error(`CODING_GATE_ERROR: Job "${effectiveJobId}" predates current codingPhase.runStartedAt.`);
          err.code = "CODING_GATE_ERROR";
          err.exitCode = 1;
          throw err;
        }
        if (codingPhase.kind === "external_provider" && codingPhase.routeIdentity) {
          const id = codingPhase.routeIdentity;
          if (
            meta.providerId !== id.providerId ||
            (meta.baseUrl ?? null) !== (id.baseUrl ?? null) ||
            meta.engine !== id.engine ||
            meta.model !== id.model ||
            meta.effort !== id.effort
          ) {
            const err = new Error(
              `CODING_GATE_ERROR: Job "${effectiveJobId}" route identity does not match codingPhase.routeIdentity.`
            );
            err.code = "CODING_GATE_ERROR";
            err.exitCode = 1;
            throw err;
          }
          const receipt = meta.integrationReceipt;
          if (
            !receipt ||
            receipt.sliceId !== sliceId ||
            receipt.jobId !== effectiveJobId ||
            receipt.runStartedAt !== codingPhase.runStartedAt ||
            !Array.isArray(receipt.allowedFiles) ||
            receipt.allowedFiles.length === 0 ||
            typeof receipt.integratedAt !== "string" ||
            !receipt.integratedAt
          ) {
            const err = new Error(`CODING_GATE_ERROR: Job "${effectiveJobId}" is missing a valid matching integrationReceipt.`);
            err.code = "CODING_GATE_ERROR";
            err.exitCode = 1;
            throw err;
          }
          verifiedReceipt = receipt;
        }
      }

      const entry = {
        status: result,
        jobId: effectiveJobId,
        updatedAt: now
      };
      if (result === "passed" && verifiedReceipt) {
        entry.integrationReceipt = structuredClone(verifiedReceipt);
      }
      codingPhase.slices[sliceId] = entry;
      codingPhase.updatedAt = now;
      if (note) s.stageNote = note;
      appendHistory(s, { at: now, event: "coding_slice", sliceId, status: result, jobId: entry.jobId });
    });
  } finally {
    if (retentionLock) {
      releaseDirLockIfOwned(retentionLock);
    }
  }
}

export async function resetWorkflowState(
  stateDir,
  { note = "", timeoutMs = LOCK_TIMEOUT_MS, jobsRoot = null } = {}
) {
  fs.mkdirSync(stateDir, { recursive: true });
  const lock = await acquireLock({ dir: stateDir, lockName: "state.lock", timeoutMs });

  try {
    recoverPendingReset(stateDir);
    const now = new Date().toISOString();
    const statePath = path.join(stateDir, "state.json");
    const current = fs.existsSync(statePath)
      ? normalizeState(JSON.parse(fs.readFileSync(statePath, "utf8")))
      : normalizeState({});
    reconcileDeadAudits(current, now, { jobsRoot });

    const active = Object.values(current.activeAudits).find(
      (entry) => entry && ACTIVE_AUDIT_STATUSES.has(entry.status)
    );
    if (active) {
      const err = new Error(
        `CONCURRENT_ERROR: Cannot reset while audit ${active.mode}:${active.round} is ${active.status} (runId=${active.runId}, pid=${active.auditPid}).`
      );
      err.code = "CONCURRENT_ERROR";
      err.exitCode = 1;
      throw err;
    }

    // Refuse reset until all previous-round Swarm members (including monitor) are permanently killed.
    const convRoot = path.dirname(path.resolve(stateDir));
    const sysGenDir = path.join(convRoot, ".system_generated");
    const swarmBoundary = captureSwarmBoundary(stateDir);
    if (swarmBoundary.activeMemberNames.length > 0) {
      const err = new Error(
        `CONCURRENT_ERROR: Cannot reset while Swarm member "${swarmBoundary.activeMemberNames[0]}" is not killed. Kill all previous-round Swarm members before resetting.`
      );
      err.code = "CONCURRENT_ERROR";
      err.exitCode = 1;
      throw err;
    }

    const subagentConvIdsSet = new Set();
    const subagentsDir = path.join(sysGenDir, "subagents");
    if (fs.existsSync(subagentsDir)) {
      for (const entry of fs.readdirSync(subagentsDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) continue;
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(subagentsDir, entry.name), "utf8"));
          const id =
            typeof rec?.conversationId === "string" && rec.conversationId
              ? rec.conversationId
              : entry.name.slice(0, -".json".length);
          if (id) subagentConvIdsSet.add(id);
        } catch {}
      }
    }

    const resetBoundary = {
      boardSeq: swarmBoundary.boardSeq,
      memberConvIds: swarmBoundary.memberConvIds,
      subagentConvIds: [...subagentConvIdsSet].sort()
    };

    const resetId = crypto.randomUUID().slice(0, 8);
    const stamp = now.replace(/[:.]/g, "-");
    const archiveRoot = path.join(stateDir, "archive");
    const finalArchive = path.join(archiveRoot, `${stamp}-${resetId}`);
    const markerPath = path.join(finalArchive, ARCHIVE_MARKER);

    fs.mkdirSync(finalArchive, { recursive: true });
    writeJsonAtomically(markerPath, { resetId, stamp });
    if (fs.existsSync(statePath)) {
      writeJsonAtomically(path.join(finalArchive, "state.json"), current);
    }
    const planPath = path.join(stateDir, "plan.md");
    if (fs.existsSync(planPath)) {
      moveFilePortable(planPath, path.join(finalArchive, "plan.md"));
    }
    const planMetaPath = path.join(stateDir, "plan.md.metadata.json");
    if (fs.existsSync(planMetaPath)) {
      moveFilePortable(planMetaPath, path.join(finalArchive, "plan.md.metadata.json"));
    }
    const reviewsPath = path.join(stateDir, "reviews");
    if (fs.existsSync(reviewsPath)) {
      moveTreeFiles(reviewsPath, path.join(finalArchive, "reviews"));
    }

    const fresh = normalizeState({
      activeStage: "intake",
      stageNote: note || "",
      baselineSha: null,
      planRound: 0,
      codeRound: 0,
      planSessionId: null,
      codeSessionId: null,
      planParentJobId: null,
      codeParentJobId: null,
      activePolicies: {},
      finalizedPhases: {},
      codingPhase: emptyCodingPhase(),
      activeAudits: {},
      reviews: [],
      lastResetId: resetId,
      runStartedAt: now,
      resetBoundary,
      history: [
        {
          at: now,
          event: "reset",
          archiveDir: path.relative(stateDir, finalArchive),
          note: note || ""
        }
      ],
      updatedAt: now
    });
    // Commit fresh state.json BEFORE removing .pending-reset.json so a crash before
    // commit rolls back plan.md/reviews, and a crash after finalizes archive cleanly.
    writeStateAtomically(stateDir, fresh);
    fs.rmSync(markerPath, { force: true });

    return { ok: true, archiveDir: finalArchive, state: fresh };
  } finally {
    releaseDirLockIfOwned(lock);
  }
}
