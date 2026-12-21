#!/usr/bin/env node
// codex-runner.mjs — Dual-engine Codex & Native HTTP Chat runner for My Workflow.
//
// Drives either `codex` CLI (`codex_cli`) or pure-Node HTTP Chat Completions (`native_http_chat`):
//   setup                check provider & runtime readiness
//   provider             list | set-default <id> | set-key <id> | delete <id>
//   config               inspect or update runtime models, effort, transport, and anti-defensive mode
//   review               read-only code review
//   adversarial-review   design-challenging review
//   task                 delegate coding/diagnosis or audit execution
//   status / result / cancel   manage foreground & background jobs
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  buildCodexArgs,
  codexVersion,
  createJsonlAccumulator,
  killPidTree,
  providerEnv,
  runCodex
} from "./lib/codex.mjs";
import { acquireLock, releaseDirLockIfOwned } from "./lib/file-lock.mjs";
import { describeReviewTarget, isGitRepo } from "./lib/git.mjs";
import { executeHttpChatJob } from "./lib/http-chat-engine.mjs";
import {
  JOB_ID_RE,
  adoptPreallocatedJob,
  cancelJobById,
  commitJobTerminalMeta,
  createJob,
  elapsed,
  isActiveStatus,
  listJobs,
  newJobId,
  paths,
  pidAlive,
  readMeta,
  readMetaUncached,
  resumeSession,
  spawnUnderJobLockSync,
  transitionJobToIntegrating,
  updateMeta
} from "./lib/jobs.mjs";
import { buildWinJobSpawnSpec, makeWinJobName } from "./lib/win-job.mjs";
import {
  activeSecrets,
  capturePublicStateSnapshot,
  deleteProvider,
  ensureMigrated,
  loadProviders,
  publicProviders,
  redactSecrets,
  requestKey,
  resolveProvider,
  resolveProviderEngine,
  resolveRoute,
  saveSettings,
  setDefaultProvider,
  setProviderKey,
  testProviderConnection
} from "./lib/providers.mjs";
import {
  ALLOWED_EFFORTS,
  ALLOWED_MODELS,
  ALLOWED_TRANSPORT_MODES,
  ANTI_DEFENSIVE_INSTRUCTIONS,
  PLUGIN_ROOT,
  loadSettings,
  resolveRuntimeContext,
  resolveTransportMode
} from "./lib/runtime-settings.mjs";
import {
  clearWsFailure,
  detectWsFallback,
  diagnosticMessage,
  recordWsFailure,
  resolveTransportPlan
} from "./lib/transport.mjs";

const __filename = fileURLToPath(import.meta.url);

const ADVERSARIAL_PREAMBLE = [
  "Perform an ADVERSARIAL design review of the changes below.",
  "Do not just list implementation defects — challenge the approach itself.",
  "Interrogate: Is this the right design? What assumptions does it depend on, and which are unstated or fragile?",
  "Where could it fail under real-world conditions (auth, data loss, rollback, races, reliability, scale)?",
  "Would a simpler or safer alternative have been better? Name the tradeoff.",
  "Cite specific files/lines. End with a one-paragraph verdict on whether the direction is sound.",
  ""
].join("\n");

// ---------------------------------------------------------------------------
// arg parsing & helpers
// ---------------------------------------------------------------------------

function tokenize(raw) {
  if (!raw) return [];
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

function parseFlags(tokens, valueFlags = []) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("--")) {
      const eqIdx = t.indexOf("=");
      if (eqIdx !== -1) {
        flags[t.slice(2, eqIdx)] = t.slice(eqIdx + 1);
      } else {
        const name = t.slice(2);
        if (valueFlags.includes(name)) {
          flags[name] = tokens[++i] ?? "";
        } else {
          flags[name] = true;
        }
      }
    } else {
      rest.push(t);
    }
  }
  return { flags, rest };
}

function parseReadRootsEnv() {
  const raw = process.env.MY_WORKFLOW_READ_ROOTS;
  if (!raw || !raw.trim()) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    throw new Error("MY_WORKFLOW_READ_ROOTS must be a JSON array of strings.");
  }
  return parsed;
}

function writePrivateText(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

const STAGING_SKIP_DIRS = new Set([".git", "node_modules"]);
const STAGING_SKIP_EXTS = [".tmp", ".part", ".lock"];
const PLUGIN_DATA_DIR = path.resolve(PLUGIN_ROOT, "data");

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isWithinOrEqualPath(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function shouldSkipStagingEntry(name, isDir, absPath = null) {
  if (isDir) {
    if (STAGING_SKIP_DIRS.has(name)) return true;
    if (name === "data" && absPath && path.resolve(absPath) === PLUGIN_DATA_DIR) return true;
    return false;
  }
  if (STAGING_SKIP_EXTS.some((ext) => name.endsWith(ext))) return true;
  return false;
}

function validateSafeRelativePath(rawItem, realCwd) {
  const trimmed = String(rawItem ?? "").trim();
  if (!trimmed || trimmed.includes("\0") || path.isAbsolute(trimmed)) {
    throw new Error(`Invalid path entry "${trimmed}": must be a relative workspace path without NUL bytes.`);
  }
  const candidate = path.resolve(realCwd, trimmed);
  const rel = path.relative(realCwd, candidate);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Invalid path entry "${trimmed}": escapes workspace root.`);
  }
  const norm = rel.replace(/\\/g, "/");
  const segs = norm.split("/");
  if (
    segs.some(
      (s) =>
        !s ||
        s === "." ||
        s === ".." ||
        s.toLowerCase() === ".git" ||
        s === "node_modules"
    )
  ) {
    throw new Error(`Invalid path entry "${trimmed}": cannot target .git, node_modules, or traversal segments.`);
  }
  if (STAGING_SKIP_EXTS.some((ext) => segs[segs.length - 1].endsWith(ext))) {
    throw new Error(`Invalid path entry "${trimmed}": transient file suffixes (.tmp/.part/.lock) are excluded from staging.`);
  }
  if (isWithinOrEqualPath(PLUGIN_DATA_DIR, candidate)) {
    throw new Error(`Invalid path entry "${trimmed}": plugin data directory is excluded from staging.`);
  }
  return { norm, segs, candidate };
}

function parseAllowedFilesCsv(rawCsv, cwd) {
  if (typeof rawCsv !== "string" || !rawCsv.trim()) return [];
  const realCwd = fs.realpathSync(path.resolve(cwd));
  const out = [];
  const seen = new Set();
  for (const rawItem of rawCsv.split(",")) {
    const trimmed = rawItem.trim();
    if (!trimmed) continue;
    const { norm, segs } = validateSafeRelativePath(trimmed, realCwd);
    let cursor = realCwd;
    for (const seg of segs) {
      cursor = path.join(cursor, seg);
      let st;
      try {
        st = fs.lstatSync(cursor);
      } catch (err) {
        if (err?.code === "ENOENT") break;
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new Error(`Invalid --files entry "${trimmed}": symlinks are not allowed.`);
      }
    }
    const key = process.platform === "win32" ? norm.toLowerCase() : norm;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(norm);
    }
  }
  return out;
}

function verifyExpectedRouteIdentity(flags, { provider, model, engine, effort }) {
  const checks = [
    ["expect-provider-id", provider.id],
    ["expect-model-id", model],
    ["expect-base-url", provider.baseUrl ?? "none"],
    ["expect-engine", engine]
  ];
  for (const [flagName, actual] of checks) {
    if (flags[flagName] === undefined) continue;
    if (String(flags[flagName]) !== String(actual)) {
      return `ROUTE_DRIFT_ERROR: Expected --${flagName}=${flags[flagName]}, resolved ${actual}.`;
    }
  }
  if (flags["expect-effort"] !== undefined) {
    const expectedEffort = String(flags["expect-effort"]).trim().toLowerCase();
    const actualEffort = effort === null ? "none" : String(effort);
    if (expectedEffort !== actualEffort) {
      return `ROUTE_DRIFT_ERROR: Expected --expect-effort=${flags["expect-effort"]}, resolved ${actualEffort}.`;
    }
  }
  return null;
}

function walkRegularFiles(rootDir, { copyToDir = null } = {}) {
  const map = {};
  const walk = (relPrefix) => {
    const absDir = relPrefix ? path.join(rootDir, relPrefix) : rootDir;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (shouldSkipStagingEntry(entry.name, true, path.join(absDir, entry.name))) continue;
        walk(rel);
      } else if (entry.isFile()) {
        if (shouldSkipStagingEntry(entry.name, false, path.join(absDir, entry.name))) continue;
        const absFile = path.join(rootDir, rel);
        const st = fs.lstatSync(absFile);
        const buf = fs.readFileSync(absFile);
        map[rel] = { sha256: sha256Hex(buf), mode: st.mode & 0o777, size: buf.length };
        if (copyToDir) {
          const dst = path.join(copyToDir, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, buf, { mode: st.mode & 0o777 });
          if (process.platform !== "win32") fs.chmodSync(dst, st.mode & 0o777);
        }
      }
    }
  };
  walk("");
  return map;
}

function createWorkspaceStaging(liveCwd, stagingDir) {
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  return walkRegularFiles(path.resolve(liveCwd), { copyToDir: stagingDir });
}

function readLiveFileState(absPath) {
  try {
    const lst = fs.lstatSync(absPath);
    if (lst.isSymbolicLink()) return { exists: true, symlink: true, sha256: null, mode: null };
    if (!lst.isFile()) return { exists: true, isFile: false, sha256: null, mode: null };
    const buf = fs.readFileSync(absPath);
    return { exists: true, isFile: true, symlink: false, sha256: sha256Hex(buf), mode: lst.mode & 0o777 };
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, isFile: false, symlink: false, sha256: null, mode: null };
    throw err;
  }
}

function writeFileAtomicWx(filePath, buf, mode = null) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(tmpPath, "wx", mode ?? 0o666);
  try {
    fs.writeFileSync(fd, buf);
  } finally {
    fs.closeSync(fd);
  }
  if (mode !== null && process.platform !== "win32") {
    fs.chmodSync(tmpPath, mode);
  }
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function assertNoSymlinkSegments(realRoot, relPath) {
  let cursor = realRoot;
  for (const seg of relPath.split("/")) {
    cursor = path.join(cursor, seg);
    let st;
    try {
      st = fs.lstatSync(cursor);
    } catch (err) {
      if (err?.code === "ENOENT") break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`LIVE_CONFLICT_ERROR: "${relPath}" traverses a symlink in live workspace.`);
    }
  }
}

function matchesAllowedFile(relPath, allowedSet) {
  if (process.platform === "win32") {
    const low = relPath.toLowerCase();
    return [...allowedSet].some((f) => f.toLowerCase() === low);
  }
  return allowedSet.has(relPath);
}

function writeBackupManifest(manifestPath, jobId, entries) {
  writePrivateText(manifestPath, JSON.stringify({ version: 1, jobId, entries }, null, 2) + "\n");
}

function assertLiveMatchesBaseline(livePath, baseEntry, relPath) {
  const cur = readLiveFileState(livePath);
  if (cur.symlink) {
    return `LIVE_CONFLICT_ERROR: "${relPath}" is now a symlink in live workspace.`;
  }
  if (baseEntry) {
    const modeMismatch = process.platform !== "win32" && cur.mode !== baseEntry.mode;
    if (!cur.exists || !cur.isFile || cur.sha256 !== baseEntry.sha256 || modeMismatch) {
      return `LIVE_CONFLICT_ERROR: "${relPath}" changed in live workspace since job started.`;
    }
  } else if (cur.exists) {
    return `LIVE_CONFLICT_ERROR: "${relPath}" already exists in live workspace (created concurrently).`;
  }
  return null;
}

function rollbackEntriesLocked({ liveCwd, backupDir, manifestPath, jobId, entries }) {
  const restored = [];
  const skipped = [];
  const conflicts = [];
  for (const entry of entries || []) {
    let safeRel;
    try {
      safeRel = validateSafeRelativePath(entry.path, liveCwd).norm;
      assertNoSymlinkSegments(liveCwd, safeRel);
    } catch {
      conflicts.push(String(entry.path || "<invalid>"));
      continue;
    }
    const livePath = path.join(liveCwd, safeRel);
    const cur = readLiveFileState(livePath);
    if (cur.symlink) {
      conflicts.push(safeRel);
      continue;
    }
    const baseModeOk = process.platform === "win32" || entry.baseMode == null || cur.mode === entry.baseMode;
    const matchesBase = entry.baseExisted
      ? cur.exists && cur.isFile && cur.sha256 === entry.baseSha256 && baseModeOk
      : !cur.exists;
    if (matchesBase) {
      skipped.push(safeRel);
      continue;
    }
    const appliedMode = entry.appliedMode ?? entry.baseMode ?? null;
    const appliedModeOk = process.platform === "win32" || appliedMode == null || cur.mode === appliedMode;
    const matchesApplied = entry.appliedExisted
      ? cur.exists && cur.isFile && cur.sha256 === entry.appliedSha256 && appliedModeOk
      : !cur.exists;
    if (!matchesApplied) {
      conflicts.push(safeRel);
      continue;
    }
    if (entry.baseExisted) {
      const origBuf = fs.readFileSync(path.join(backupDir, entry.backupFile));
      writeFileAtomicWx(livePath, origBuf, entry.baseMode ?? null);
    } else if (cur.exists) {
      fs.unlinkSync(livePath);
    }
    entry.status = "rolled_back";
    restored.push(safeRel);
  }
  writeBackupManifest(manifestPath, jobId, entries || []);
  return { restored, skipped, conflicts };
}

export async function integrateStagedChanges({ meta, invocation, ctx }) {
  const liveCwd = fs.realpathSync(path.resolve(meta.cwd));
  const stagingDir = path.resolve(invocation.execCwd);
  const baseline = invocation.stagingBaseline || {};
  const allowedList = invocation.allowedFiles || [];
  const allowedSet = new Set(allowedList);
  const afterMap = walkRegularFiles(stagingDir);

  const allPaths = [...new Set([...Object.keys(baseline), ...Object.keys(afterMap)])].sort();
  const changes = [];
  for (const rel of allPaths) {
    const base = baseline[rel] || null;
    const after = afterMap[rel] || null;
    const modeChanged = Boolean(base && after && process.platform !== "win32" && base.mode !== after.mode);
    if (base && after && base.sha256 === after.sha256 && !modeChanged) continue;
    changes.push({ rel, base, after });
  }

  // 1. Strict ownership check BEFORE acquiring lock or touching live workspace
  if (allowedSet.size > 0) {
    const violations = changes.filter((c) => !matchesAllowedFile(c.rel, allowedSet)).map((c) => c.rel);
    if (violations.length > 0) {
      const msg = `OWNERSHIP_VIOLATION: Staged job modified files outside allowedFiles: ${violations.join(", ")}`;
      const finished = updateMeta(
        meta.id,
        {
          status: "failed",
          phase: "OWNERSHIP_VIOLATION",
          exitCode: 1,
          integrationReceipt: null,
          finishedAt: new Date().toISOString()
        },
        ctx
      );
      return { ok: false, errorCode: "OWNERSHIP_VIOLATION", error: msg, finished };
    }
  }

  const p = paths(meta.id, ctx);
  const backupDir = path.join(p.dir, "backups");
  const backupFilesDir = path.join(backupDir, "files");
  const manifestPath = path.join(backupDir, "manifest.json");
  const lockName = `integrate-${sha256Hex(Buffer.from(liveCwd, "utf8")).slice(0, 12)}.lock`;
  const lock = await acquireLock({ dir: ctx.storeDir, lockName });

  try {
    // 2. Precondition check across ALL changed files before mutating ANY live file
    for (const { rel, base } of changes) {
      assertNoSymlinkSegments(liveCwd, rel);
      const conflict = assertLiveMatchesBaseline(path.join(liveCwd, rel), base, rel);
      if (conflict) {
        const finished = updateMeta(
          meta.id,
          {
            status: "failed",
            phase: "LIVE_CONFLICT_ERROR",
            exitCode: 1,
            integrationReceipt: null,
            finishedAt: new Date().toISOString()
          },
          ctx
        );
        return { ok: false, errorCode: "LIVE_CONFLICT_ERROR", error: conflict, finished };
      }
    }

    // 3. Journaled atomic apply with exclusive immutable backup manifest ownership
    const manifestEntries = [];
    const existingByPath = new Map();
    if (fs.existsSync(manifestPath)) {
      const prev = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (Array.isArray(prev?.entries)) {
        for (const e of prev.entries) {
          existingByPath.set(e.path, e);
          manifestEntries.push(e);
        }
      }
    }

    if (changes.length > 0) {
      fs.mkdirSync(backupFilesDir, { recursive: true, mode: 0o700 });
    }

    let appliedCount = 0;
    const committedEntries = [];
    try {
      for (const { rel, base, after } of changes) {
        const livePath = path.join(liveCwd, rel);
        let entry = existingByPath.get(rel);
        if (!entry) {
          let backupFile = null;
          if (base) {
            const origBuf = fs.readFileSync(livePath);
            const backupName = `${sha256Hex(Buffer.from(rel, "utf8")).slice(0, 16)}-${base.sha256.slice(0, 16)}`;
            backupFile = path.join("files", backupName);
            fs.writeFileSync(path.join(backupDir, backupFile), origBuf, { mode: 0o600 });
          }
          entry = {
            path: rel,
            baseExisted: Boolean(base),
            baseSha256: base ? base.sha256 : null,
            baseMode: base ? base.mode : null,
            backupFile,
            appliedExisted: Boolean(after),
            appliedSha256: after ? after.sha256 : null,
            appliedMode: after ? after.mode : null,
            status: "pending"
          };
          existingByPath.set(rel, entry);
          manifestEntries.push(entry);
          writeBackupManifest(manifestPath, meta.id, manifestEntries);
        }

        // Commit-time precondition re-check immediately before atomic rename/unlink
        assertNoSymlinkSegments(liveCwd, rel);
        const commitConflict = assertLiveMatchesBaseline(livePath, base, rel);
        if (commitConflict) {
          if (committedEntries.length > 0) {
            rollbackEntriesLocked({ liveCwd, backupDir, manifestPath, jobId: meta.id, entries: committedEntries });
          }
          const finished = updateMeta(
            meta.id,
            {
              status: "failed",
              phase: "LIVE_CONFLICT_ERROR",
              exitCode: 1,
              integrationReceipt: null,
              finishedAt: new Date().toISOString()
            },
            ctx
          );
          return { ok: false, errorCode: "LIVE_CONFLICT_ERROR", error: commitConflict, finished };
        }

        if (after) {
          const nextBuf = fs.readFileSync(path.join(stagingDir, rel));
          writeFileAtomicWx(livePath, nextBuf, after.mode);
        } else if (fs.existsSync(livePath)) {
          fs.unlinkSync(livePath);
        }
        entry.status = "committed";
        appliedCount++;
        committedEntries.push(entry);
        writeBackupManifest(manifestPath, meta.id, manifestEntries);
      }

      const modifiedFiles = changes.map((c) => c.rel);
      const integrationReceipt = {
        runStartedAt: invocation.runStartedAt || null,
        sliceId: invocation.sliceId || "default",
        allowedFiles: allowedList,
        jobId: meta.id,
        integratedAt: new Date().toISOString()
      };
      const patch = {
        status: "completed",
        phase: "done",
        exitCode: 0,
        modifiedFiles,
        integrationReceipt,
        finishedAt: new Date().toISOString()
      };
      if (changes.length > 0) {
        patch.backupDir = backupDir;
      }
      const finished = updateMeta(meta.id, patch, ctx);
      return { ok: true, modifiedFiles, backupDir: changes.length > 0 ? backupDir : null, integrationReceipt, finished };
    } catch (err) {
      if (committedEntries.length > 0) {
        rollbackEntriesLocked({ liveCwd, backupDir, manifestPath, jobId: meta.id, entries: committedEntries });
      }
      const finished = updateMeta(
        meta.id,
        {
          status: "failed",
          phase: "INTEGRATION_APPLY_ERROR",
          exitCode: 1,
          integrationReceipt: null,
          finishedAt: new Date().toISOString()
        },
        ctx
      );
      return {
        ok: false,
        errorCode: "INTEGRATION_APPLY_ERROR",
        error: `INTEGRATION_APPLY_ERROR: ${err.message}`,
        finished
      };
    }
  } finally {
    releaseDirLockIfOwned(lock);
  }
}

export async function rollbackStagedIntegration(jobId, ctx) {
  const meta = readMeta(jobId, ctx);
  if (!meta) throw new Error(`Unknown job "${jobId}".`);
  const p = paths(jobId, ctx);
  const backupDir = path.join(p.dir, "backups");
  const manifestPath = path.join(backupDir, "manifest.json");
  const liveCwd = fs.realpathSync(path.resolve(meta.cwd));
  const lockName = `integrate-${sha256Hex(Buffer.from(liveCwd, "utf8")).slice(0, 12)}.lock`;
  const lock = await acquireLock({ dir: ctx.storeDir, lockName });

  try {
    if (!fs.existsSync(manifestPath)) {
      return { restored: [], skipped: [], conflicts: [] };
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entries = manifest.entries || [];
    const result = rollbackEntriesLocked({ liveCwd, backupDir, manifestPath, jobId, entries });
    updateMeta(
      jobId,
      {
        status: result.conflicts.length > 0 ? "rollback_conflict" : "rolled_back",
        phase: result.conflicts.length > 0 ? "rollback conflict" : "rolled back",
        exitCode: 1,
        integrationReceipt: null
      },
      ctx
    );
    return result;
  } finally {
    releaseDirLockIfOwned(lock);
  }
}

function runGitChecked(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  });
  if (res.error) throw res.error;
  return res;
}

function parsePorcelainPaths(output) {
  const pathsOut = [];
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const body = rawLine.slice(3).trim();
    if (!body) continue;
    if (body.includes(" -> ")) {
      const [fromPath, toPath] = body.split(" -> ");
      if (fromPath) pathsOut.push(fromPath.trim().replace(/^"|"$/g, ""));
      if (toPath) pathsOut.push(toPath.trim().replace(/^"|"$/g, ""));
    } else {
      pathsOut.push(body.replace(/^"|"$/g, ""));
    }
  }
  return pathsOut;
}

async function cmdIntegrateGit(tokens, ctx) {
  const { flags } = parseFlags(tokens, [
    "job-id",
    "baseline",
    "worktree",
    "repo",
    "files",
    "slice",
    "run-started-at",
    "job-id"
  ]);
  const jobId = flags["job-id"];
  const baseline = flags.baseline;
  const worktreeDir = flags.worktree;
  const repoDir = flags.repo || process.cwd();
  if (!jobId || !baseline || !worktreeDir || flags.files === undefined) {
    process.stderr.write(
      "Usage: integrate-git --job-id <id> --baseline <sha> --worktree <dir> --repo <dir> --files <csv> [--slice <id>] [--run-started-at <iso>]\n"
    );
    return 1;
  }
  const meta = readMeta(jobId, ctx);
  if (!meta || meta.status !== "completed" || meta.exitCode !== 0) {
    process.stderr.write(`GIT_INTEGRATION_ERROR: Job "${jobId}" is not completed with exitCode=0.\n`);
    return 1;
  }
  const realWorktree = fs.realpathSync(path.resolve(worktreeDir));
  const realRepo = fs.realpathSync(path.resolve(repoDir));
  if (fs.realpathSync(path.resolve(meta.cwd)) !== realWorktree) {
    process.stderr.write(`GIT_INTEGRATION_ERROR: Job "${jobId}" cwd does not match --worktree.\n`);
    return 1;
  }
  if (meta.integrationReceipt) {
    process.stderr.write(`GIT_INTEGRATION_ERROR: Job "${jobId}" already has an integrationReceipt.\n`);
    return 1;
  }
  const allowedFiles = parseAllowedFilesCsv(flags.files, realWorktree);
  if (allowedFiles.length === 0) {
    process.stderr.write("GIT_INTEGRATION_ERROR: --files must list at least one valid relative path.\n");
    return 1;
  }
  const sliceId = flags.slice || "default";
  const runStartedAt = flags["run-started-at"] || null;
  if (Array.isArray(meta.allowedFiles) && meta.allowedFiles.length > 0) {
    const expectedSet = new Set(meta.allowedFiles);
    if (allowedFiles.length !== meta.allowedFiles.length || allowedFiles.some((f) => !matchesAllowedFile(f, expectedSet))) {
      process.stderr.write(`GIT_INTEGRATION_ERROR: --files does not match job "${jobId}" assigned allowedFiles.\n`);
      return 1;
    }
  }
  if (meta.sliceId && meta.sliceId !== sliceId) {
    process.stderr.write(`GIT_INTEGRATION_ERROR: --slice "${sliceId}" does not match job "${jobId}" sliceId "${meta.sliceId}".\n`);
    return 1;
  }
  if (meta.runStartedAt && meta.runStartedAt !== runStartedAt) {
    process.stderr.write(`GIT_INTEGRATION_ERROR: --run-started-at does not match job "${jobId}" runStartedAt.\n`);
    return 1;
  }
  const allowedSet = new Set(allowedFiles);
  const diffRes = runGitChecked(["diff", "--name-only", "--no-renames", `${baseline}...HEAD`], realWorktree);
  if (diffRes.status !== 0) {
    process.stderr.write(`GIT_INTEGRATION_ERROR: git diff failed: ${(diffRes.stderr || "").trim()}\n`);
    return 1;
  }
  const statusRes = runGitChecked(["status", "--porcelain=v1", "-uall"], realWorktree);
  if (statusRes.status !== 0) {
    process.stderr.write(`GIT_INTEGRATION_ERROR: git status failed: ${(statusRes.stderr || "").trim()}\n`);
    return 1;
  }
  const committedPaths = String(diffRes.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const workingPaths = parsePorcelainPaths(statusRes.stdout);
  const allChanged = [...new Set([...committedPaths, ...workingPaths])].sort();
  const violations = allChanged.filter((rel) => !matchesAllowedFile(rel, allowedSet));
  if (violations.length > 0) {
    const msg = `OWNERSHIP_VIOLATION: Git worktree modified files outside allowedFiles: ${violations.join(", ")}`;
    updateMeta(
      jobId,
      { status: "failed", phase: "OWNERSHIP_VIOLATION", exitCode: 1, integrationReceipt: null },
      ctx
    );
    process.stderr.write(`${msg}\n`);
    return 1;
  }
  if (workingPaths.length > 0) {
    const addRes = runGitChecked(["add", "-A", "--", ...workingPaths], realWorktree);
    if (addRes.status !== 0) {
      process.stderr.write(`GIT_INTEGRATION_ERROR: git add failed: ${(addRes.stderr || "").trim()}\n`);
      return 1;
    }
    const commitRes = runGitChecked(["commit", "-m", `my-workflow slice ${sliceId} (${jobId})`], realWorktree);
    if (commitRes.status !== 0) {
      process.stderr.write(`GIT_INTEGRATION_ERROR: git commit failed: ${(commitRes.stderr || "").trim()}\n`);
      return 1;
    }
  }
  const headRes = runGitChecked(["rev-parse", "HEAD"], realWorktree);
  if (headRes.status !== 0) {
    process.stderr.write(`GIT_INTEGRATION_ERROR: git rev-parse HEAD failed: ${(headRes.stderr || "").trim()}\n`);
    return 1;
  }
  const worktreeHead = headRes.stdout.trim();
  const mergeRes = runGitChecked(
    ["merge", "--no-ff", worktreeHead, "-m", `Merge my-workflow slice ${sliceId} (${jobId})`],
    realRepo
  );
  if (mergeRes.status !== 0) {
    runGitChecked(["merge", "--abort"], realRepo);
    updateMeta(
      jobId,
      { status: "failed", phase: "GIT_MERGE_CONFLICT", exitCode: 1, integrationReceipt: null },
      ctx
    );
    process.stderr.write(`GIT_MERGE_CONFLICT: ${(mergeRes.stderr || mergeRes.stdout || "").trim()}\n`);
    return 1;
  }
  const integrationReceipt = {
    runStartedAt: flags["run-started-at"] || null,
    sliceId,
    allowedFiles,
    jobId,
    integratedAt: new Date().toISOString()
  };
  updateMeta(jobId, { modifiedFiles: allChanged, integrationReceipt }, ctx);
  print(JSON.stringify({ ok: true, modifiedFiles: allChanged, integrationReceipt }, null, 2) + "\n", ctx);
  return 0;
}

// ---------------------------------------------------------------------------
// setup, provider & config
// ---------------------------------------------------------------------------

async function cmdSetup(tokens, ctx) {
  const { flags } = parseFlags(tokens, ["provider"]);
  const registry = await loadProviders(ctx);
  const provider = resolveProvider(flags.provider, registry);
  const engine = resolveProviderEngine(provider);
  const version =
    engine === "codex_cli"
      ? codexVersion()
      : { available: true, version: "native_http_chat", detail: "built-in" };
  const connection =
    engine === "native_http_chat" || version.available
      ? await testProviderConnection(provider.id, null, ctx)
      : { ok: false, error: version.detail, engine, capabilities: null };
  const settings = loadSettings(ctx);
  const allowedModels = provider.models?.map((m) => m.alias) ?? ALLOWED_MODELS;
  const report = {
    tool: "codex",
    available: version.available,
    version: version.version,
    provider: provider.id,
    engine,
    ready: connection.ok,
    loggedIn: connection.ok,
    detail: connection.error,
    connection,
    allowedModels,
    settings
  };
  if (engine === "codex_cli" && !version.available) {
    report.fix = "Install Codex with npm install -g @openai/codex.";
  }
  print(
    flags.json
      ? JSON.stringify(report, null, 2) + "\n"
      : [
          "## Codex setup",
          `- Engine: ${engine}`,
          `- Runtime: ${version.version ?? version.detail}`,
          `- Provider: ${provider.label}`,
          `- Models: ${allowedModels.join(", ")}`,
          `- Ready: ${connection.ok ? "✅" : connection.error}`,
          report.fix
        ]
          .filter(Boolean)
          .join("\n") + "\n",
    ctx
  );
  return connection.ok ? 0 : 1;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function readKey() {
  if (!process.stdin.isTTY) return (await readStdin()).trim();
  const muted = new Writable({
    write(_chunk, _encoding, done) {
      done();
    }
  });
  const terminal = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
  const controller = new AbortController();
  terminal.once("SIGINT", () => controller.abort());
  process.stderr.write("API key (hidden): ");
  try {
    return await terminal.question("", { signal: controller.signal });
  } finally {
    terminal.close();
    process.stderr.write("\n");
  }
}

async function cmdProvider([action, id], ctx) {
  if (action === "list") {
    const registry = await loadProviders(ctx);
    print(
      JSON.stringify(
        { defaultProvider: registry.defaultProvider, providers: publicProviders(registry, ctx) },
        null,
        2
      ) + "\n",
      ctx
    );
  } else if (action === "set-default") {
    print("Default provider: " + (await setDefaultProvider(id, ctx)) + "\n", ctx);
  } else if (action === "set-key" && id) {
    await setProviderKey(id, await readKey(), ctx);
    print("API key saved.\n", ctx);
  } else if (action === "delete" && id) {
    print("Default provider: " + (await deleteProvider(id, ctx)) + "\n", ctx);
  } else {
    throw new Error("Usage: provider list | set-key <id> (key on stdin) | set-default <id> | delete <id>");
  }
  return 0;
}

async function cmdConfig(tokens, ctx) {
  const { flags } = parseFlags(tokens, [
    "task-model",
    "review-model",
    "effort",
    "transport",
    "anti-defensive",
    "remote-host",
    "merge-remote"
  ]);
  try {
    const patch = {};
    if (flags["task-model"]) patch.taskModel = flags["task-model"];
    if (flags["review-model"]) patch.reviewModel = flags["review-model"];
    if (flags.effort) patch.defaultEffort = flags.effort;
    if (flags.transport) patch.transportMode = flags.transport;
    if (flags["remote-host"]) patch.remoteHost = flags["remote-host"];
    if (flags["merge-remote"]) patch.mergeRemote = ["on", "true"].includes(flags["merge-remote"]);
    if (flags["anti-defensive"] !== undefined) {
      const v = String(flags["anti-defensive"]).toLowerCase();
      patch.antiDefensive = !["off", "false", "0", "no"].includes(v);
    }
    const next = Object.keys(patch).length > 0 ? await saveSettings(patch, ctx) : loadSettings(ctx);
    print(
      JSON.stringify(
        {
          allowedModels: ALLOWED_MODELS,
          allowedEfforts: ALLOWED_EFFORTS,
          allowedTransportModes: ALLOWED_TRANSPORT_MODES,
          settings: next
        },
        null,
        2
      ) + "\n",
      ctx
    );
    return 0;
  } catch (err) {
    print(`Error: ${err.message}\n`, ctx);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// review / adversarial-review
// ---------------------------------------------------------------------------

async function cmdReview(kind, tokens, ctx) {
  const cwd = process.cwd();
  const { flags, rest } = parseFlags(tokens, [
    "base",
    "scope",
    "provider",
    "model",
    "effort",
    "transport",
    "files",
    "parent-job",
    "resume",
    "job-id"
  ]);
  const snap = await capturePublicStateSnapshot(ctx);
  const settings = snap.runtimeSettings;
  const registry = snap.providers;
  const provider = resolveProvider(flags.provider, registry);
  const engine = resolveProviderEngine(provider);
  const { model, effort, modelEfforts } = resolveRoute(provider, flags, settings.reviewModel, settings, "review");

  const focus = rest.join(" ").trim();
  const background = Boolean(flags.background);
  const scope = flags.scope || "auto";
  const base = flags.base || null;
  const filesCsv = typeof flags.files === "string" && flags.files.trim() ? flags.files.trim() : null;
  const antiDefensive = flags.raw || flags["no-anti-defensive"] ? false : settings.antiDefensive;
  const inGit = isGitRepo(cwd);

  let target;
  let reviewScope;
  if (inGit) {
    target = describeReviewTarget(cwd, { base, scope });
    if (target.empty && !filesCsv) {
      print(`No changes to review (${target.scope}: ${target.summary}).\n`, ctx);
      return 0;
    }
    reviewScope = target.scope === "branch" ? `branch:${target.base}` : target.scope;
  } else {
    if (engine === "codex_cli" && !filesCsv) {
      print("Not inside a git repository — nothing for Codex to review.\n", ctx);
      return 1;
    }
    target = {
      empty: false,
      scope: filesCsv ? "files" : "workspace",
      summary: filesCsv ? `files: ${filesCsv}` : "non-git workspace",
      base: null
    };
    reviewScope = filesCsv ? `files:${filesCsv}` : "workspace";
  }

  const resumed = resumeSession(flags, provider, cwd, { model, kind, reviewScope, ctx });

  const promptParts = [];
  if (kind === "adversarial-review") {
    promptParts.push(ADVERSARIAL_PREAMBLE);
  }
  if (engine === "native_http_chat" && inGit) {
    promptParts.push(
      target.scope === "branch"
        ? `Review git changes against base ref \`${target.base}\` (${target.summary}). Call \`git_diff\` with \`base_ref: "${target.base}"\` and inspect touched files.`
        : `Review uncommitted git workspace changes (${target.summary}). Call \`git_diff\` and inspect touched files.`
    );
  }
  if (filesCsv) {
    promptParts.push(`Target files to review: ${filesCsv}`);
  }
  if (focus) {
    promptParts.push(kind === "adversarial-review" ? `Extra focus from the user: ${focus}` : focus);
  }
  if (!inGit && promptParts.length === 0) {
    promptParts.push("Review the workspace files in read-only mode and report concrete findings.");
  }
  const prompt = promptParts.length > 0 ? promptParts.join("\n") : null;

  let preallocated = false;
  let id;
  if (flags["job-id"] !== undefined) {
    if (typeof flags["job-id"] !== "string" || !JOB_ID_RE.test(flags["job-id"])) {
      process.stderr.write("Invalid --job-id.\n");
      return 1;
    }
    id = flags["job-id"];
    preallocated = true;
  } else {
    id = newJobId(kind);
  }
  const jobMeta = {
    id,
    kind,
    providerId: provider.id,
    providerLabel: provider.label,
    baseUrl: provider.baseUrl ?? null,
    wireApi: provider.wireApi,
    engine,
    mode: background ? "background" : "foreground",
    transportMode: resolveTransportMode(flags.transport, settings.transportMode),
    cwd,
    model,
    effort,
    sandbox: "read-only",
    parentJobId: resumed?.parentJobId ?? null,
    reviewScope,
    isResume: Boolean(resumed),
    antiDefensive,
    summary: `${kind} (${target.scope}${focus ? `: ${shorten(focus, 40, ctx)}` : ""})`
  };

  const cliNonGitExec = engine === "codex_cli" && !inGit;
  return startJob(
    jobMeta,
    {
      provider,
      kind: cliNonGitExec ? "exec" : "review",
      cwd,
      prompt,
      model,
      effort,
      modelEfforts,
      developerInstructions: antiDefensive ? ANTI_DEFENSIVE_INSTRUCTIONS : null,
      sandbox: "read-only",
      resumeId: resumed?.sessionId ?? null,
      base: target.scope === "branch" ? target.base : null,
      uncommitted: target.scope !== "branch",
      json: true,
      skipGitCheck: !inGit
    },
    ctx,
    null,
    { preallocated }
  );
}

// ---------------------------------------------------------------------------
// task (rescue / delegation)
// ---------------------------------------------------------------------------

async function cmdTask(tokens, ctx) {
  const cwd = process.cwd();
  const { flags, rest } = parseFlags(tokens, [
    "provider",
    "model",
    "effort",
    "transport",
    "sandbox",
    "resume",
    "parent-job",
    "files",
    "expect-provider-id",
    "expect-model-id",
    "expect-base-url",
    "expect-engine",
    "expect-effort",
    "slice",
    "run-started-at",
    "job-id"
  ]);
  const snap = await capturePublicStateSnapshot(ctx);
  const settings = snap.runtimeSettings;
  const registry = snap.providers;
  const provider = resolveProvider(flags.provider, registry);
  const engine = resolveProviderEngine(provider);
  const { model, effort, modelEfforts } = resolveRoute(provider, flags, settings.taskModel, settings, "task");

  const driftError = verifyExpectedRouteIdentity(flags, { provider, model, engine, effort });
  if (driftError) {
    process.stderr.write(`${driftError}\n`);
    return 1;
  }

  const prompt = rest.join(" ").trim();
  if (!prompt) {
    print(
      "No task text provided. Usage: task [--provider <id|alias>] [--model <alias|id>] [--effort high|xhigh|max] [--transport ws-first|stream-only] [--background] [--write] [--files <csv>] [--parent-job <jobId>] [--resume <id>|--resume-last] [--raw] <prompt>\n",
      ctx
    );
    return 1;
  }

  const background = Boolean(flags.background);
  const write = Boolean(flags.write);
  const strictCoding = write && Boolean(flags["strict-model-alias"]);
  const hasFilesFlag = flags.files !== undefined;
  let allowedFiles = [];
  if (hasFilesFlag) {
    if (flags.files === true) {
      process.stderr.write("Missing value for --files <csv>.\n");
      return 1;
    }
    allowedFiles = parseAllowedFilesCsv(flags.files, cwd);
    if (allowedFiles.length === 0) {
      process.stderr.write("Empty --files <csv>; provide at least one valid relative file path.\n");
      return 1;
    }
  }
  if (strictCoding && allowedFiles.length === 0) {
    process.stderr.write("Missing or empty required --files <csv> when using --write --strict-model-alias.\n");
    return 1;
  }

  const inGit = isGitRepo(cwd);
  const shouldStage = write && !inGit && (strictCoding || allowedFiles.length > 0);
  const sandbox = flags.sandbox || (write ? "workspace-write" : "read-only");
  const resumed = resumeSession(flags, provider, cwd, { model, kind: "task", reviewScope: null, ctx });
  const antiDefensive = flags.raw || flags["no-anti-defensive"] ? false : settings.antiDefensive;

  let preallocated = false;
  let id;
  if (flags["job-id"] !== undefined) {
    if (typeof flags["job-id"] !== "string" || !JOB_ID_RE.test(flags["job-id"])) {
      process.stderr.write("Invalid --job-id.\n");
      return 1;
    }
    id = flags["job-id"];
    preallocated = true;
  } else {
    id = newJobId("task");
  }
  const jobMeta = {
    id,
    kind: "task",
    providerId: provider.id,
    providerLabel: provider.label,
    baseUrl: provider.baseUrl ?? null,
    wireApi: provider.wireApi,
    engine,
    mode: background ? "background" : "foreground",
    transportMode: resolveTransportMode(flags.transport, settings.transportMode),
    cwd,
    model,
    effort,
    sandbox,
    parentJobId: resumed?.parentJobId ?? null,
    reviewScope: null,
    isResume: Boolean(resumed),
    antiDefensive,
    allowedFiles: allowedFiles.length > 0 ? allowedFiles : null,
    sliceId: flags.slice || "default",
    runStartedAt: flags["run-started-at"] || null,
    summary: shorten(prompt, 72, ctx)
  };

  return startJob(
    jobMeta,
    {
      provider,
      kind: "exec",
      cwd,
      prompt,
      model,
      effort,
      modelEfforts,
      developerInstructions: antiDefensive ? ANTI_DEFENSIVE_INSTRUCTIONS : null,
      sandbox,
      resumeId: resumed?.sessionId ?? null,
      json: true,
      skipGitCheck: !inGit,
      allowedFiles: allowedFiles.length > 0 ? allowedFiles : null
    },
    ctx,
    {
      shouldStage,
      allowedFiles,
      sliceId: flags.slice || "default",
      runStartedAt: flags["run-started-at"] || null
    },
    { preallocated }
  );
}

// ---------------------------------------------------------------------------
// foreground & background execution
// ---------------------------------------------------------------------------

async function startJob(jobMeta, options, ctx, stagingOptions = null, { preallocated = false } = {}) {
  const { provider } = options;
  const engine = resolveProviderEngine(provider);
  const transportPlan = resolveTransportPlan(provider, jobMeta.transportMode, ctx);
  const initialRecord = {
    ...jobMeta,
    engine,
    transportMode: transportPlan.transportMode,
    transportPolicy: transportPlan.transportPolicy,
    fallbackObserved: false,
    fallbackReason: null
  };
  let effectiveMeta = jobMeta;
  if (preallocated) {
    const adoptRes = adoptPreallocatedJob(
      jobMeta.id,
      {
        ...initialRecord,
        status: "running",
        phase: "queued",
        pid: process.pid,
        pgid: process.platform !== "win32" ? process.pid : null,
        winJobName: process.env.MY_WORKFLOW_WIN_JOB_NAME || null
      },
      ctx
    );
    if (!adoptRes.adopted) {
      return 130;
    }
    effectiveMeta = adoptRes.meta;
  } else {
    effectiveMeta = createJob(initialRecord, ctx);
  }

  const apiKey = provider.auth === "api_key" ? requestKey(provider, ctx) : null;
  const secrets = [...new Set([...activeSecrets(ctx), apiKey].filter(Boolean))];
  const extraReadRoots = parseReadRootsEnv();

  let execCwd = options.cwd;
  let stagingBaseline = null;
  const shouldStage = Boolean(stagingOptions?.shouldStage);
  if (shouldStage) {
    execCwd = path.join(paths(jobMeta.id, ctx).dir, "staging");
    stagingBaseline = createWorkspaceStaging(options.cwd, execCwd);
  }
  const effectiveCliOptions = shouldStage ? { ...options, cwd: execCwd } : options;

  const invocation =
    engine === "codex_cli"
      ? {
          engine,
          provider,
          args: buildCodexArgs({ ...effectiveCliOptions, supportsWebsockets: transportPlan.supportsWebsockets }),
          streamFallbackArgs: transportPlan.supportsWebsockets
            ? buildCodexArgs({ ...effectiveCliOptions, supportsWebsockets: false })
            : null,
          secrets,
          transportPlan,
          extraReadRoots,
          shouldStage,
          execCwd: shouldStage ? execCwd : null,
          stagingBaseline,
          allowedFiles: stagingOptions?.allowedFiles || options.allowedFiles || null,
          sliceId: stagingOptions?.sliceId || "default",
          runStartedAt: stagingOptions?.runStartedAt || null
        }
      : {
          engine,
          provider,
          options: {
            kind: options.kind,
            cwd: options.cwd,
            execCwd: shouldStage ? execCwd : null,
            allowedFiles: options.allowedFiles ?? null,
            prompt: options.prompt,
            model: options.model,
            effort: options.effort,
            modelEfforts: options.modelEfforts,
            developerInstructions: options.developerInstructions,
            sandbox: options.sandbox,
            base: options.base ?? null,
            uncommitted: Boolean(options.uncommitted),
            parentJobId: jobMeta.parentJobId ?? null,
            reviewScope: jobMeta.reviewScope ?? null,
            resumeId: options.resumeId ?? null
          },
          secrets,
          transportPlan,
          extraReadRoots,
          shouldStage,
          execCwd: shouldStage ? execCwd : null,
          stagingBaseline,
          allowedFiles: stagingOptions?.allowedFiles || options.allowedFiles || null,
          sliceId: stagingOptions?.sliceId || "default",
          runStartedAt: stagingOptions?.runStartedAt || null
        };

  if (jobMeta.mode === "foreground") {
    return executeForeground(effectiveMeta, invocation, apiKey, ctx);
  }

  // Hand off the frozen invocation over a private pipe under job.lock.
  // Parent persists pid/pgid/winJobName FIRST, then writes JSON payload and closes stdin.
  // If persist throws, empty stdin is closed and child is killed immediately.
  const payload = JSON.stringify({ ...invocation, apiKey });
  let spawnedChild = null;
  let sendPromise = null;
  const wrapped = spawnUnderJobLockSync(
    jobMeta.id,
    ctx,
    () => {
      if (process.platform === "win32") {
        const winJobName = makeWinJobName("bg");
        const spec = buildWinJobSpawnSpec({
          jobName: winJobName,
          command: process.execPath,
          args: [__filename, "__run-job", jobMeta.id],
          waitCommit: false
        });
        const proc = spawn(spec.cmd, spec.args, {
          windowsHide: true,
          stdio: ["pipe", "ignore", "ignore"],
          env: providerEnv(undefined, ctx)
        });
        proc.stdin.on("error", () => {});
        spawnedChild = proc;
        return {
          child: proc,
          pid: proc.pid ?? null,
          pgid: null,
          winJobName,
          abortCommitBarrier: () => {
            try {
              proc.stdin.end();
            } catch {}
          },
          releaseCommitBarrier: () => {
            sendPromise = new Promise((resolve, reject) => {
              proc.once("error", reject);
              proc.stdin.once("error", reject);
              proc.stdin.end(payload, resolve);
            });
          }
        };
      }
      const proc = spawn(process.execPath, [__filename, "__run-job", jobMeta.id], {
        detached: true,
        windowsHide: true,
        stdio: ["pipe", "ignore", "ignore"],
        env: providerEnv(undefined, ctx)
      });
      proc.stdin.on("error", () => {});
      spawnedChild = proc;
      return {
        child: proc,
        pid: proc.pid ?? null,
        pgid: proc.pid ?? null,
        winJobName: null,
        abortCommitBarrier: () => {
          try {
            proc.stdin.end();
          } catch {}
        },
        releaseCommitBarrier: () => {
          sendPromise = new Promise((resolve, reject) => {
            proc.once("error", reject);
            proc.stdin.once("error", reject);
            proc.stdin.end(payload, resolve);
          });
        }
      };
    },
    { fieldPrefix: "root" }
  );
  if (!wrapped.spawned) {
    return 130;
  }
  try {
    await sendPromise;
  } catch (err) {
    killPidTree(spawnedChild.pid, {
      signal: "SIGKILL",
      processGroup: process.platform !== "win32",
      winJobName: wrapped.winJobName
    });
    updateMeta(
      jobMeta.id,
      { status: "failed", phase: "worker launch failed", finishedAt: new Date().toISOString() },
      ctx
    );
    throw err;
  }
  spawnedChild.unref();
  print(
    `Started Codex ${jobMeta.kind} in the background.\n- Job ID: ${jobMeta.id}\n- Provider: ${provider.label}\n- Engine: ${engine}\n- Model: ${jobMeta.model} (effort=${jobMeta.effort})\n`,
    ctx
  );
  return 0;
}

async function executeCliJob(meta, invocation, apiKey, ctx, opts = {}) {
  const { args, streamFallbackArgs = null, secrets, transportPlan } = invocation;
  const env = providerEnv(apiKey, ctx);
  const p = paths(meta.id, ctx);
  const startMeta = updateMeta(meta.id, { status: "running", phase: "codex working", pid: process.pid }, ctx);
  if (!startMeta || startMeta.status === "cancelling" || startMeta.status === "cancelled") {
    return { finished: startMeta, code: 130, cancelled: true, body: "", stderr: "", cooldownWarnings: [] };
  }
  let persistedSessionId = meta.sessionId || null;
  let fallbackReason = null;
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const log = fs.openSync(p.log, "w", 0o600);
  if (process.platform !== "win32") fs.chmodSync(p.log, 0o600);
  let code;
  let parsed;
  let stderr = [];
  let body;
  const cooldownWarnings = [];
  let pendingCooldownAction = null;
  const persistCooldown = async (fn, appendLog) => {
    try {
      await fn();
    } catch (err) {
      const msg = `[transport] Cooldown cache warning: ${err.message}`;
      cooldownWarnings.push(msg);
      appendLog(msg);
    }
  };
  let abortedExternally = Boolean(opts.signal?.aborted);
  const onJobAbort = () => {
    abortedExternally = true;
  };
  process.on("SIGINT", onJobAbort);
  process.on("SIGTERM", onJobAbort);
  if (opts.signal && !abortedExternally) {
    opts.signal.addEventListener("abort", onJobAbort, { once: true });
  }
  try {
    const runAttempt = async (attemptArgs) => {
      const attemptStdout = [];
      const attemptStderr = [];
      const acc = createJsonlAccumulator();
      let attemptFallbackReason = null;
      let lastDiagnosticMessage = null;
      const res = await runCodex(attemptArgs, {
        cwd: invocation.execCwd || meta.cwd,
        env,
        timeoutMs: 55 * 60 * 1000,
        signal: opts.signal || null,
        spawnWrapper: (spawnFn) => spawnUnderJobLockSync(meta.id, ctx, spawnFn, { fieldPrefix: "child" }),
        onLine(source, line) {
          const safe = redactSecrets(line, secrets);
          fs.writeSync(log, safe + "\n");
          const diag = diagnosticMessage(source, line);
          if (typeof diag === "string" && diag.trim()) {
            lastDiagnosticMessage = diag.trim();
          }
          const detected = detectWsFallback(source, line);
          if (detected && !attemptFallbackReason) {
            attemptFallbackReason = detected;
          }
          if (source === "stdout") {
            attemptStdout.push(safe);
            acc.push(safe);
            if (acc.info.sessionId && acc.info.sessionId !== persistedSessionId) {
              persistedSessionId = acc.info.sessionId;
              updateMeta(meta.id, { sessionId: persistedSessionId }, ctx);
            }
          } else {
            attemptStderr.push(safe);
          }
        }
      });
      return {
        code: res.code,
        cancelled: res.cancelled,
        stdout: attemptStdout,
        stderr: attemptStderr,
        acc,
        parsed: acc.finish(),
        attemptFallbackReason,
        lastDiagnosticMessage
      };
    };

    const attempt1 = await runAttempt(args);
    let finalAttempt = attempt1;
    const terminalDiagFallback = attempt1.lastDiagnosticMessage
      ? detectWsFallback("stderr", attempt1.lastDiagnosticMessage)
      : null;

    const shouldRetryStream =
      transportPlan.supportsWebsockets &&
      Array.isArray(streamFallbackArgs) &&
      attempt1.code !== 0 &&
      !attempt1.cancelled &&
      !attempt1.acc.info.turnCompleted &&
      !attempt1.acc.info.hasExecutionActivity &&
      Boolean(terminalDiagFallback);

    if (shouldRetryStream) {
      fallbackReason = terminalDiagFallback;
      if (transportPlan.providerKey) {
        await persistCooldown(
          () => recordWsFailure(transportPlan.providerKey, fallbackReason, ctx),
          (msg) => fs.writeSync(log, msg + "\n")
        );
      }
      if (!abortedExternally && !opts.signal?.aborted) {
        persistedSessionId = null;
        updateMeta(
          meta.id,
          {
            phase: "ws failed, retrying stream",
            transportPolicy: "stream-fallback",
            fallbackObserved: true,
            fallbackReason,
            sessionId: null
          },
          ctx
        );
        fs.writeSync(
          log,
          `[transport] WebSocket pre-execution failure (${fallbackReason}); retrying over HTTPS stream...\n`
        );
        finalAttempt = await runAttempt(streamFallbackArgs);
      }
    } else if (attempt1.attemptFallbackReason) {
      fallbackReason = attempt1.attemptFallbackReason;
      updateMeta(meta.id, { fallbackObserved: true, fallbackReason }, ctx);
      if (transportPlan.supportsWebsockets && transportPlan.providerKey) {
        pendingCooldownAction = () => recordWsFailure(transportPlan.providerKey, fallbackReason, ctx);
      }
    } else if (transportPlan.supportsWebsockets && attempt1.code === 0 && !attempt1.cancelled) {
      pendingCooldownAction = () => clearWsFailure(transportPlan.providerKey, transportPlan.wsGeneration, ctx);
    }

    code = finalAttempt.code;
    parsed = finalAttempt.parsed;
    stderr = finalAttempt.stderr;
    const raw = finalAttempt.stdout.join("\n");
    body = redactSecrets(parsed.lastAgentMessage || raw || stderr.join("\n"), secrets).trim();
    if (finalAttempt.cancelled && code === 130) {
      const currentMeta = readMetaUncached(meta.id, ctx);
      if (currentMeta && (currentMeta.status === "cancelling" || currentMeta.status === "cancelled")) {
        return { finished: currentMeta, code: 130, cancelled: true, body, stderr: stderr.join("\n"), cooldownWarnings };
      }
    }
    writePrivateText(p.output, body);
    if (!parsed.hasTerminalEvent) {
      const terminalEv =
        code === 0
          ? { type: "turn.completed", usage: null }
          : { type: "turn.failed", error: { message: `codex exited ${code}` } };
      fs.writeSync(log, redactSecrets(JSON.stringify(terminalEv), secrets) + "\n");
    }
  } finally {
    process.off("SIGINT", onJobAbort);
    process.off("SIGTERM", onJobAbort);
    if (opts.signal) opts.signal.removeEventListener("abort", onJobAbort);
    fs.closeSync(log);
  }

  const tokens = {
    input: parsed.inputTokens,
    cachedInput: parsed.cachedInputTokens,
    output: parsed.outputTokens,
    total: parsed.totalTokens,
    tokensKnown: parsed.tokensKnown
  };
  if (parsed.hasCacheWrite) tokens.cacheWrite = parsed.cacheWriteTokens;
  const terminalPatch = {
    status: code === 0 ? "completed" : "failed",
    phase: code === 0 ? "done" : `codex exited ${code}`,
    exitCode: code,
    sessionId: parsed.sessionId || persistedSessionId,
    tokens
  };
  let finished;
  if (invocation.shouldStage && code === 0) {
    const trans = await transitionJobToIntegrating(
      meta.id,
      {
        sessionId: parsed.sessionId || persistedSessionId,
        tokens,
        stagedFiles: parsed.modifiedFiles
      },
      ctx
    );
    if (!trans.allowed) {
      return {
        finished: trans.meta,
        code: 130,
        cancelled: true,
        body,
        stderr: stderr.join("\n"),
        cooldownWarnings
      };
    }
    finished = trans.meta;
  } else {
    if (invocation.shouldStage) {
      terminalPatch.stagedFiles = parsed.modifiedFiles;
      terminalPatch.finishedAt = new Date().toISOString();
    } else {
      terminalPatch.finishedAt = new Date().toISOString();
      terminalPatch.modifiedFiles = parsed.modifiedFiles;
    }
    const commit = await commitJobTerminalMeta(meta.id, terminalPatch, ctx);
    if (!commit.committed) {
      return {
        finished: commit.meta,
        code: 130,
        cancelled: true,
        body,
        stderr: stderr.join("\n"),
        cooldownWarnings
      };
    }
    finished = commit.meta;
  }
  if (pendingCooldownAction) {
    await persistCooldown(pendingCooldownAction, (msg) => fs.appendFileSync(p.log, msg + "\n"));
  }
  return { finished, code, body, stderr: stderr.join("\n"), cooldownWarnings };
}

export async function executeJob(meta, invocation, apiKey, ctx, opts = {}) {
  const engine = invocation.engine || resolveProviderEngine(invocation.provider);
  const result =
    engine === "native_http_chat"
      ? await executeHttpChatJob(meta, invocation, apiKey, ctx, opts)
      : await executeCliJob(meta, invocation, apiKey, ctx, opts);

  if (result.code === 0 && invocation.shouldStage && invocation.execCwd) {
    let integration;
    try {
      integration = await integrateStagedChanges({ meta, invocation, ctx });
    } catch (err) {
      const finished = updateMeta(
        meta.id,
        {
          status: "failed",
          phase: "integration error",
          exitCode: 1,
          integrationReceipt: null,
          finishedAt: new Date().toISOString()
        },
        ctx
      );
      return {
        ...result,
        code: 1,
        finished,
        stderr: result.stderr ? `${result.stderr}\n${err.message}` : err.message
      };
    }
    if (!integration.ok) {
      return {
        ...result,
        code: 1,
        finished: integration.finished,
        stderr: result.stderr ? `${result.stderr}\n${integration.error}` : integration.error
      };
    }
    return {
      ...result,
      finished: integration.finished
    };
  }
  return result;
}

async function executeForeground(meta, invocation, apiKey, ctx, opts = {}) {
  const { finished, code, body, stderr, cooldownWarnings = [] } = await executeJob(meta, invocation, apiKey, ctx, opts);
  const fields = [
    `provider=${meta.providerLabel}`,
    `engine=${finished.engine || meta.engine}`,
    `model=${meta.model}`,
    `effort=${meta.effort}`,
    `sandbox=${meta.sandbox}`,
    `elapsed=${elapsed(finished)}`
  ];
  if (finished.tokens?.tokensKnown && finished.tokens?.total) {
    fields.push(`tokens=${formatCompactTokens(finished.tokens.total)}`);
  }
  if (finished.fallbackObserved) fields.push("transport=ws->stream");
  if (finished.sessionId) fields.push(`session=${finished.sessionId}`);
  if (finished.modifiedFiles?.length) fields.push(`files=${finished.modifiedFiles.join(",")}`);
  print(`[codex ${meta.kind} | ${fields.join(" | ")}]\n\n${body}\n`, ctx);
  if (cooldownWarnings.length > 0) {
    process.stderr.write(cooldownWarnings.join("\n") + "\n");
  }
  if (code && stderr && stderr !== body) print(stderr + "\n", ctx);
  return code;
}

async function runJob(id, ctx) {
  const raw = await readStdin();
  if (!raw.trim()) {
    return 130;
  }
  const meta = readMetaUncached(id, ctx);
  if (!meta) return 130;
  if (meta.status === "cancelling" || meta.status === "cancelled") return 130;
  const { apiKey, ...invocation } = JSON.parse(raw);
  const result = await executeJob(meta, invocation, apiKey, ctx);
  return result.code;
}

// ---------------------------------------------------------------------------
// status / result / cancel
// ---------------------------------------------------------------------------

function cmdStatus(tokens, ctx) {
  const cwd = process.cwd();
  const { flags, rest } = parseFlags(tokens, ["timeout-ms"]);
  const id = rest[0];

  if (id) {
    const meta = readMeta(id, ctx);
    if (!meta) {
      print(`No Codex job found with ID \`${id}\`.\n`, ctx);
      return 1;
    }
    const lines = [
      `# Codex job ${id}`,
      ``,
      `- Kind: ${meta.kind} (${meta.mode || "background"})`,
      `- Engine: ${meta.engine || "codex_cli"}`,
      `- Model: ${meta.model || "default"} (effort=${meta.effort || "high"})`,
      `- Status: ${meta.status} (${meta.phase})`,
      `- Elapsed: ${elapsed(meta)}`,
      `- Tokens: ${meta.tokens?.total ? formatCompactTokens(meta.tokens.total) : "—"}`,
      `- Session: ${meta.sessionId || "—"}`,
      `- Summary: ${meta.summary ?? "—"}`
    ];
    if (meta.status === "completed" || meta.status === "failed") {
      lines.push(``, `Result: \`result ${id}\``);
    }
    print(lines.join("\n") + "\n", ctx);
    return 0;
  }

  const jobs = listJobs({ cwd, all: Boolean(flags.all), ctx });
  if (jobs.length === 0) {
    print("No Codex jobs recorded yet.\n", ctx);
    return 0;
  }
  const rows = jobs
    .slice(0, 20)
    .map(
      (j) =>
        `| ${j.id} | ${j.kind} | ${j.model || "—"} | ${j.status} | ${elapsed(j)} | ${
          j.tokens?.total ? formatCompactTokens(j.tokens.total) : "—"
        } | ${j.summary ?? ""} |`
    )
    .join("\n");
  print(
    `| Job ID | Kind | Model | Status | Elapsed | Tokens | Summary |\n|---|---|---|---|---|---|---|\n${rows}\n`,
    ctx
  );
  return 0;
}

function cmdResult(tokens, ctx) {
  const cwd = process.cwd();
  const { rest } = parseFlags(tokens);
  let id = rest[0];
  if (!id) {
    const jobs = listJobs({ cwd, all: true, ctx }).filter(
      (j) => j.status === "completed" || j.status === "failed"
    );
    if (jobs.length === 0) {
      print("No finished Codex jobs to show. Try `status --all`.\n", ctx);
      return 1;
    }
    id = jobs[0].id;
  }
  const meta = readMeta(id, ctx);
  if (!meta) {
    print(`No Codex job found with ID \`${id}\`.\n`, ctx);
    return 1;
  }
  if (isActiveStatus(meta.status)) {
    print(`Job \`${id}\` is still ${meta.status} (${elapsed(meta)}).\n`, ctx);
    return 0;
  }
  const p = paths(id, ctx);
  const body = fs.existsSync(p.output) ? fs.readFileSync(p.output, "utf8").trim() : "(no output captured)";
  const header = `[codex ${meta.kind} | id=${id} | status=${meta.status} | model=${meta.model || "—"} | effort=${
    meta.effort || "high"
  } | elapsed=${elapsed(meta)}${meta.sessionId ? ` | session=${meta.sessionId}` : ""}]`;
  print(`${header}\n\n${body}\n`, ctx);
  return meta.status === "completed" ? 0 : 1;
}

export async function cmdCancel(tokens, ctx) {
  const cwd = process.cwd();
  const { rest } = parseFlags(tokens);
  let id = rest[0];
  if (!id) {
    const active = listJobs({ cwd, all: true, ctx }).filter((j) => isActiveStatus(j.status));
    if (active.length === 0) {
      print("No active Codex jobs to cancel.\n", ctx);
      return 0;
    }
    id = active[0].id;
  }
  let res;
  try {
    res = await cancelJobById(id, ctx);
  } catch (err) {
    if (err?.code === "JOB_INTEGRATING") {
      print(`Job \`${id}\` is currently committing staged integration; wait for completion.\n`, ctx);
      return 1;
    }
    throw err;
  }
  if (res.status === "missing") {
    print(`No Codex job found with ID \`${id}\`.\n`, ctx);
    return 1;
  }
  if (res.alreadyFinished) {
    print(`Job \`${id}\` is already ${res.status}; nothing to cancel.\n`, ctx);
    return 0;
  }
  if (!res.ok) {
    print(`Timed out waiting for Codex job \`${id}\` to stop (${res.code}).\n`, ctx);
    return 1;
  }
  print(`Cancelled Codex job \`${id}\`.\n`, ctx);
  return 0;
}

// ---------------------------------------------------------------------------
// helpers + dispatch
// ---------------------------------------------------------------------------

function print(message, ctx) {
  process.stdout.write(redactSecrets(message, activeSecrets(ctx)));
}

function shorten(text, limit = 72, ctx) {
  const s = redactSecrets(String(text ?? ""), activeSecrets(ctx))
    .replace(/\s+/g, " ")
    .trim();
  return s.length <= limit ? s : `${s.slice(0, limit - 1)}…`;
}

function formatCompactTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

function waitForCommitGo(timeoutMs = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onEnd);
      process.stdin.pause();
      resolve(ok);
    };
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        finish(buf.slice(0, nl).replace(/\r$/, "") === "GO");
      } else if (buf.length > 64) {
        finish(false);
      }
    };
    const onEnd = () => {
      finish(buf.replace(/\r$/, "") === "GO");
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onEnd);
    process.stdin.resume();
  });
}

async function main() {
  if (process.env.MY_WORKFLOW_WAIT_COMMIT === "1") {
    const committed = await waitForCommitGo(5000);
    if (!committed) return 130;
  }
  const ctx = resolveRuntimeContext();
  const [command, ...rest] = process.argv.slice(2);
  const tokens = rest.length === 1 ? tokenize(rest[0]) : rest;

  if (["setup", "provider", "config", "review", "adversarial-review", "task"].includes(command)) {
    await ensureMigrated(ctx);
  }

  switch (command) {
    case "setup":
      return cmdSetup(tokens, ctx);
    case "provider":
      return cmdProvider(tokens, ctx);
    case "config":
      return cmdConfig(tokens, ctx);
    case "review":
      return cmdReview("review", tokens, ctx);
    case "adversarial-review":
      return cmdReview("adversarial-review", tokens, ctx);
    case "task":
      return cmdTask(tokens, ctx);
    case "integrate-git":
      return cmdIntegrateGit(tokens, ctx);
    case "status":
      return cmdStatus(tokens, ctx);
    case "result":
      return cmdResult(tokens, ctx);
    case "cancel":
      return cmdCancel(tokens, ctx);
    case "__run-job":
      return runJob(rest[0], ctx);
    default:
      print(
        "Usage: codex-runner.mjs <setup|provider|config|review|adversarial-review|task|status|result|cancel> [args…]\n",
        ctx
      );
      return 1;
  }
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    process.exitCode = await main();
  } catch (err) {
    print("Error: " + err.message + "\n", resolveRuntimeContext());
    process.exitCode = 1;
  }
}
