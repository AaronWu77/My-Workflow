// Read-only telemetry aggregator for My Workflow: top-level conversations,
// native subagents, Swarm workers, cached transcripts, deterministic Codex job
// correlation, and consistent ETag snapshots.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { extractMarkdownOutline } from "../../mcp/ui/markdown.js";
import { readWorkflowSettings, resolveEffectiveCodingRoute, resolveRuntimeContext } from "./settings.mjs";
import { SEVERITY_LINE_RE, SEVERITY_SUMMARY_RE, normalizeSeverity } from "./severity.mjs";
import {
  ACTIVE_AUDIT_STATUSES,
  ARCHIVE_ID_RE,
  buildWorkflowSummary,
  isAuditManagedAlive,
  isCommittedArchiveDirName,
  isNativeSwarmCodingKind,
  listCommittedArchiveEntries,
  normalizeState,
  readState,
  resolveCommittedArchiveEntry
} from "./workflow-state.mjs";

export { ARCHIVE_ID_RE };

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SWARM_NAME_RE = /^[a-z0-9_-]{1,32}$/;
export const JOB_ID_RE = /^[a-zA-Z0-9_-]+$/;
export const MAX_VIEWER_BYTES = 524288;

const FULL_TRANSCRIPT_MAX_BYTES = 2 * 1024 * 1024;
const TAIL_TRANSCRIPT_BYTES = 512 * 1024;
const HEAD_METADATA_BYTES = 4096;
const MAX_CONVERSATIONS = 30;
const MAX_STEPS = 30;
const MAX_BOARD_TAIL = 30;

class ConcurrentSnapshotChangeError extends Error {
  constructor(filePath) {
    super(`Concurrent snapshot change while reading ${filePath}`);
    this.code = "CONCURRENT_SNAPSHOT_CHANGE";
  }
}

export function defaultBrainRoot(ctx) {
  return resolveRuntimeContext(ctx).brainRoot;
}

export function defaultJobsRoot(ctx) {
  return path.join(resolveRuntimeContext(ctx).storeDir, "jobs");
}

export function isSafeConversationId(id) {
  return typeof id === "string" && UUID_RE.test(id);
}

export function isSafeAgentId(id) {
  return typeof id === "string" && (UUID_RE.test(id) || SWARM_NAME_RE.test(id));
}

export function isSafeArchiveId(id) {
  return typeof id === "string" && isCommittedArchiveDirName(id);
}

function isWithinRoot(base, target) {
  const rel = path.relative(base, target);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function canonicalComparePath(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function lstatIfExists(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
}

function containmentError(message) {
  const err = new Error(message);
  err.code = "PATH_CONTAINMENT";
  return err;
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

function resolveContainedPathOrNull(rootDir, ...parts) {
  const base = path.resolve(rootDir);
  for (const part of parts) {
    if (typeof part !== "string" || !part || part.includes("\0") || path.isAbsolute(part)) {
      return null;
    }
  }
  const target = path.resolve(base, ...parts);
  if (!isWithinRoot(base, target)) return null;
  if (fs.existsSync(base)) {
    const realBase = fs.realpathSync(base);
    const realTarget = resolveRealAncestor(target);
    if (!isWithinRoot(realBase, realTarget)) return null;
  }
  return target;
}

export function resolveContainedPath(rootDir, ...parts) {
  const base = path.resolve(rootDir);
  for (const part of parts) {
    if (typeof part !== "string" || !part || part.includes("\0")) {
      throw containmentError("Invalid path segment.");
    }
  }
  const target = path.resolve(base, ...parts);
  if (!isWithinRoot(base, target)) {
    throw containmentError("Path escapes root boundary.");
  }
  if (fs.existsSync(base)) {
    const realBase = fs.realpathSync(base);
    const realTarget = resolveRealAncestor(target);
    if (!isWithinRoot(realBase, realTarget)) {
      throw containmentError("Path escapes root boundary via symlink.");
    }
  }
  return target;
}

export function resolveConversationRoot(brainRoot, convId) {
  if (!isSafeConversationId(convId)) {
    throw containmentError("Invalid conversationId.");
  }
  const convDir = resolveContainedPath(brainRoot, convId);
  const st = lstatIfExists(convDir);
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw containmentError("Conversation root must be a real directory.");
    }
    const expectedReal = path.join(fs.realpathSync(brainRoot), convId);
    const actualReal = fs.realpathSync(convDir);
    if (canonicalComparePath(actualReal) !== canonicalComparePath(expectedReal)) {
      throw containmentError("Conversation root aliases another directory.");
    }
  }
  return convDir;
}

export function resolveConversationWorkflowDir(brainRoot, convId) {
  const convDir = resolveConversationRoot(brainRoot, convId);
  return resolveContainedPath(convDir, "workflow");
}

function canOpenLocalConversation(brainRoot, childConvId) {
  if (!isSafeConversationId(childConvId)) return false;
  try {
    const childDir = resolveConversationRoot(brainRoot, childConvId);
    return fs.existsSync(childDir);
  } catch (err) {
    if (err?.code === "PATH_CONTAINMENT") return false;
    throw err;
  }
}

function isSafeArchiveEntryName(name) {
  return (
    typeof name === "string" &&
    Boolean(name) &&
    !name.includes("\0") &&
    !name.includes("/") &&
    !name.includes("\\") &&
    name !== "." &&
    name !== ".."
  );
}

function createLru(maxEntries = 256) {
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const val = map.get(key);
      map.delete(key);
      map.set(key, val);
      return val;
    },
    set(key, val) {
      if (map.has(key)) map.delete(key);
      map.set(key, val);
      while (map.size > maxEntries) {
        map.delete(map.keys().next().value);
      }
      return val;
    },
    delete(key) {
      return map.delete(key);
    }
  };
}

const transientJsonCache = createLru(512);
const transcriptCache = createLru(256);

function statOf(filePath) {
  if (!filePath) return { mtime: 0, size: -1, ino: 0 };
  try {
    const s = fs.statSync(filePath);
    return { mtime: s.mtimeMs, size: s.size, ino: Number(s.ino) || 0 };
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { mtime: 0, size: -1, ino: 0 };
    }
    throw err;
  }
}

function statKey(s) {
  return `${s.mtime}:${s.size}:${s.ino}`;
}

function readTransientJsonCached(filePath) {
  const st = statOf(filePath);
  if (st.size < 0) {
    transientJsonCache.delete(filePath);
    return null;
  }
  const key = statKey(st);
  const hit = transientJsonCache.get(filePath);
  if (hit && hit.key === key) return hit.data;
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      transientJsonCache.delete(filePath);
      return null;
    }
    throw err;
  }
  try {
    const data = JSON.parse(raw);
    transientJsonCache.set(filePath, { key, data });
    return data;
  } catch (err) {
    if (err instanceof SyntaxError) {
      transientJsonCache.delete(filePath);
      return null;
    }
    throw err;
  }
}

function readAuthoritativeState(brainRoot, convId) {
  const convDir = resolveConversationRoot(brainRoot, convId);
  const wfDir = resolveContainedPath(convDir, "workflow");
  const statePath = resolveContainedPath(wfDir, "state.json");
  if (!fs.existsSync(statePath)) return null;
  return readState(wfDir);
}

function dirHasNonMarkerFiles(dir) {
  for (const entry of readDirEntriesIfExists(dir)) {
    if (
      entry.name === ".pending-reset.json" ||
      entry.name.endsWith(".part") ||
      entry.name.endsWith(".tmp") ||
      entry.isSymbolicLink()
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dirHasNonMarkerFiles(full)) return true;
    } else {
      return true;
    }
  }
  return false;
}

function findPreCommitResetName(brainRoot, convId, state) {
  const convDir = resolveConversationRoot(brainRoot, convId);
  const workflowDir = resolveContainedPath(convDir, "workflow");
  const archiveDir = resolveContainedPath(workflowDir, "archive");
  const entries = readDirEntriesIfExists(archiveDir)
    .filter((e) => !e.isSymbolicLink() && e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const dir = resolveContainedPath(archiveDir, entry.name);
    if (entry.name.startsWith(".tmp-")) {
      const resetId = entry.name.slice(".tmp-".length);
      if (resetId && state.lastResetId !== resetId && dirHasNonMarkerFiles(dir)) {
        return entry.name;
      }
      continue;
    }
    const markerPath = resolveContainedPath(dir, ".pending-reset.json");
    let markerRaw;
    try {
      markerRaw = fs.readFileSync(markerPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    const marker = JSON.parse(markerRaw);
    if (marker?.resetId && state.lastResetId !== marker.resetId && dirHasNonMarkerFiles(dir)) {
      return entry.name;
    }
  }
  return null;
}

export function inspectConversationWorkflowPresence(brainRoot, conversationId) {
  const convDir = resolveConversationRoot(brainRoot, conversationId);
  if (!fs.existsSync(convDir)) {
    return {
      convExists: false,
      hasWorkflow: false,
      hasStateFile: false,
      hasPlanFile: false,
      preCommitResetName: null,
      state: null
    };
  }
  const workflowDir = resolveContainedPath(convDir, "workflow");
  const statePath = resolveContainedPath(workflowDir, "state.json");
  const planPath = resolveContainedPath(workflowDir, "plan.md");
  const hasStateFile = fs.existsSync(statePath);
  const state = hasStateFile ? readAuthoritativeState(brainRoot, conversationId) : null;
  const preCommitResetName = findPreCommitResetName(brainRoot, conversationId, state || normalizeState({}));
  const hasPlanFile = fs.existsSync(planPath);
  const hasWorkflow = hasStateFile || hasPlanFile || Boolean(preCommitResetName);
  return {
    convExists: true,
    hasWorkflow,
    hasStateFile,
    hasPlanFile,
    preCommitResetName,
    state
  };
}

function resolvePreCommitFallbackDir(workflowDir, preCommitResetName) {
  if (!preCommitResetName || !isSafeArchiveEntryName(preCommitResetName)) return null;
  return resolveContainedPathOrNull(workflowDir, "archive", preCommitResetName);
}

export function resolveArtifactInRoot(artifactRootDir, relPath, fallbackDir = null) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0") || path.isAbsolute(relPath)) {
    return null;
  }
  const primaryPath = resolveContainedPathOrNull(artifactRootDir, relPath);
  if (!primaryPath) return null;
  if (fs.existsSync(primaryPath) || !fallbackDir) return primaryPath;
  const stagedPath = resolveContainedPathOrNull(fallbackDir, relPath);
  if (!stagedPath) return null;
  return fs.existsSync(stagedPath) ? stagedPath : primaryPath;
}

export function resolveValidatedReviewsInRoot(artifactRootDir, rawReviews, fallbackDir = null) {
  const validReviews = [];
  const reviewPathByKey = new Map();
  for (const rec of rawReviews || []) {
    if (!rec || typeof rec.file !== "string") continue;
    const reviewPath = resolveArtifactInRoot(artifactRootDir, rec.file, fallbackDir);
    if (!reviewPath) continue;
    validReviews.push({ rec, reviewPath });
    if (rec.key !== undefined) {
      reviewPathByKey.set(rec.key, reviewPath);
    }
  }
  return { validReviews, reviewPathByKey };
}

function listConversationArchives(brainRoot, convId, currentState = null) {
  const wfDir = resolveConversationWorkflowDir(brainRoot, convId);
  return listCommittedArchiveEntries(wfDir, currentState)
    .slice(0, 30)
    .map((e) => ({
      id: e.id,
      archiveId: e.archiveId,
      title: e.title,
      updatedAt: e.updatedAt,
      archivedAt: e.archivedAt,
      runStartedAt: e.runStartedAt,
      activeStage: e.activeStage,
      stageLabel: e.stageLabel,
      stepNumber: e.stepNumber,
      planRound: e.planRound,
      codeRound: e.codeRound,
      reviewCount: e.reviewCount,
      hasPlan: e.hasPlan
    }));
}

function readExact(fd, length, position) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) return null;
    total += n;
  }
  return buf;
}

function trimIncompleteTrailingUtf8(buf) {
  const len = buf.length;
  if (len === 0 || (buf[len - 1] & 0x80) === 0) return buf;
  let i = len - 1;
  const minStart = Math.max(0, len - 4);
  while (i > minStart && (buf[i] & 0xc0) === 0x80) i--;
  const lead = buf[i];
  let expected = 1;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return buf.subarray(0, i);
  return len - i < expected ? buf.subarray(0, i) : buf;
}

function trimLeadingUtf8Continuation(buf) {
  let start = 0;
  const maxSkip = Math.min(3, buf.length);
  while (start < maxSkip && (buf[start] & 0xc0) === 0x80) start++;
  return start > 0 ? buf.subarray(start) : buf;
}

function readHeadText(filePath, maxBytes = 8192) {
  const st = statOf(filePath);
  if (st.size <= 0) return "";
  let fd = -1;
  try {
    try {
      fd = fs.openSync(filePath, "r");
    } catch (err) {
      if (err?.code === "ENOENT") throw new ConcurrentSnapshotChangeError(filePath);
      throw err;
    }
    const toRead = Math.min(st.size, maxBytes);
    const buf = readExact(fd, toRead, 0);
    if (!buf) return "";
    return (st.size > toRead ? trimIncompleteTrailingUtf8(buf) : buf).toString("utf8");
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}

function readTailText(filePath, maxBytes = 8192) {
  const st = statOf(filePath);
  if (st.size <= 0) return "";
  let fd = -1;
  try {
    try {
      fd = fs.openSync(filePath, "r");
    } catch (err) {
      if (err?.code === "ENOENT") throw new ConcurrentSnapshotChangeError(filePath);
      throw err;
    }
    if (st.size <= maxBytes) {
      const buf = readExact(fd, st.size, 0);
      return buf ? trimIncompleteTrailingUtf8(buf).toString("utf8") : "";
    }
    const startPos = st.size - maxBytes;
    const raw = readExact(fd, maxBytes + 1, startPos - 1);
    if (!raw) return "";
    const prevByte = raw[0];
    let slice = raw.subarray(1);
    if (prevByte !== 0x0a) {
      const firstNl = slice.indexOf(0x0a);
      slice =
        firstNl >= 0 && firstNl + 1 < slice.length
          ? slice.subarray(firstNl + 1)
          : trimLeadingUtf8Continuation(slice);
    }
    return trimIncompleteTrailingUtf8(slice).toString("utf8");
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}

// Unwrap one JSON-quoted string literal per transcript invariant.
export function unwrapToolArg(val) {
  if (typeof val === "string" && val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
    try {
      return JSON.parse(val);
    } catch (err) {
      if (err instanceof SyntaxError) return val;
      throw err;
    }
  }
  return val;
}

function stripThinkingFromValue(value) {
  if (Array.isArray(value)) {
    return value.map(stripThinkingFromValue);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.toLowerCase() === "thinking") continue;
      out[k] = stripThinkingFromValue(v);
    }
    return out;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        const sanitized = stripThinkingFromValue(parsed);
        return typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized);
      } catch (err) {
        if (err instanceof SyntaxError) return value;
        throw err;
      }
    }
  }
  return value;
}

function compactLine(text, maxLen = 120) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function stripPromptTags(text) {
  const raw = String(text ?? "");
  const userReq = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (userReq) return userReq[1].trim();
  const sysMsg = raw.match(/<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/);
  if (sysMsg) return sysMsg[1].trim();
  return raw.trim();
}

function sanitizeToolArgs(args) {
  if (!args || typeof args !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k.toLowerCase() === "thinking") continue;
    out[k] = stripThinkingFromValue(unwrapToolArg(v));
  }
  return out;
}

function parseTimeMs(val) {
  if (typeof val !== "string" || !val.trim()) return null;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : null;
}

const SWARM_WORKSPACE_META = Object.freeze({
  inherit: Object.freeze({
    label: "共用主目录",
    tooltip: "与主协调器共用当前工作区目录"
  }),
  share: Object.freeze({
    label: "独立分支",
    tooltip: "拥有独立的工作副本以避免并发编辑冲突"
  }),
  branch: Object.freeze({
    label: "隔离克隆",
    tooltip: "拥有完全隔离的仓库克隆工作区"
  })
});

function resolveSwarmWorkspaceMeta(rawMode) {
  const mode = rawMode || "inherit";
  const hit = SWARM_WORKSPACE_META[mode];
  return {
    workspaceMode: mode,
    workspaceLabel: hit ? hit.label : mode,
    workspaceTooltip: hit ? hit.tooltip : `工作区模式: ${mode}`
  };
}

export function cleanAgentMessage(text) {
  let s = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!s) return "";
  s = s.replace(/^You have just started\.\s*Your assignment[^:\n]*:\s*/i, "");
  s = s.replace(/\[(?:my-workflow|codex(?:\s+[\w-]+)?)\s*\|[^\n\]]*\]\s*/gi, "");

  const keptLines = [];
  for (const rawLine of s.split("\n")) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^(?:Command output|Verbatim output|Result)\s*:\s*/i, "").trim();
    line = line.replace(/^(?:post_message|send_message|发送消息)\s*:\s*/i, "").trim();
    if (!line) continue;

    if (/^\[(?:my-workflow|codex(?:\s+[\w-]+)?)\s*\|[^\n]*$/i.test(line)) continue;
    if (/^Duration:\s*\d+(?:\.\d+)?\s*(?:ms|s|m(?:\s*\d+s)?|h(?:\s*\d+m)?)\.?$/i.test(line)) continue;
    if (/^Command exited with code \d+\.?$/i.test(line)) continue;
    if (/^Session ID:\s*(?:[A-Za-z0-9_.:-]+)?$/i.test(line)) continue;
    if (/^Verdict:\s*(?:PASS|REVISE)?$/i.test(line)) continue;
    if (/^`?VERDICT:\s*(?:PASS|REVISE)`?$/i.test(line)) continue;
    if (SEVERITY_SUMMARY_RE.test(line)) continue;
    if (/^ {0,3}(?:`{3,}|~{3,})[^\n]*$/.test(line)) continue;

    keptLines.push(line);
  }

  s = keptLines.join("\n").trim();
  s = s.replace(/^(?:@[a-z0-9_-]+\s*)+/i, "");
  s = s.replace(/\[done\]\s*/gi, "");
  s = s.replace(/\[run:[^\]\s]+\]\s*/gi, "");
  s = s.replace(/^(?:@[a-z0-9_-]+\s*)+/i, "");
  return s.trim();
}

function isSystemGeneratedPath(p) {
  return /(?:^|[\\/])\.system_generated(?:[\\/]|$)/i.test(String(p || ""));
}

function canonicalFileKey(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveToolPath(rawPath, cwd) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : cwd
      ? path.resolve(cwd, trimmed)
      : null;
  if (!resolved || isSystemGeneratedPath(resolved)) return null;
  return resolved;
}

function parseMaybeJson(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      if (err instanceof SyntaxError) return val;
      throw err;
    }
  }
  return val;
}

function extractMutationPathsFromToolCall(tc) {
  const name = tc?.name || "";
  const args = sanitizeToolArgs(tc?.args);
  const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : null;
  const paths = [];
  if (name === "edit_file" || name === "write_file") {
    const raw = args.Path ?? args.path;
    const resolved = resolveToolPath(raw, cwd);
    if (resolved) paths.push(resolved);
  } else if (name === "mcp_agy-fast_fast_apply_edits") {
    const edits = parseMaybeJson(args.edits ?? args.Edits);
    if (Array.isArray(edits)) {
      for (const item of edits) {
        const raw = item?.path ?? item?.Path;
        const resolved = resolveToolPath(raw, cwd);
        if (resolved) paths.push(resolved);
      }
    }
  }
  return paths;
}

function extractDoneMessageFromToolCall(tc) {
  const name = tc?.name || "";
  if (name !== "post_message" && name !== "send_message") return null;
  const args = sanitizeToolArgs(tc?.args);
  const msg = String(args.text || args.message || args.content || "").trim();
  return /\[done\]/i.test(msg) ? msg : null;
}

function formatToolCallSummary(tc) {
  const name = tc?.name || "tool";
  const args = sanitizeToolArgs(tc?.args);
  if (name === "update_focus") {
    return args.focus ? compactLine(args.focus, 80) : "更新状态";
  }
  if (name === "update_steps") {
    return "更新进度清单";
  }
  if (name === "read_file" || name === "view_file") {
    const p = args.Path || args.path || args.AbsolutePath;
    return p ? `读取 ${path.basename(String(p))}` : "读取文件";
  }
  if (name === "edit_file" || name === "replace_file_content" || name === "multi_replace_file_content") {
    const p = args.Path || args.path || args.TargetFile;
    return p ? `编辑 ${path.basename(String(p))}` : "编辑文件";
  }
  if (name === "write_file" || name === "write_to_file") {
    const p = args.Path || args.path || args.TargetFile;
    return p ? `写入 ${path.basename(String(p))}` : "写入文件";
  }
  if (name === "mcp_agy-fast_fast_apply_edits") {
    const edits = parseMaybeJson(args.edits ?? args.Edits);
    if (Array.isArray(edits) && edits.length > 0) {
      const firstPath = edits[0]?.path ?? edits[0]?.Path;
      if (edits.length === 1 && firstPath) return `编辑 ${path.basename(String(firstPath))}`;
      return `编辑 ${edits.length} 个文件`;
    }
    return "编辑文件";
  }
  if (name === "run_command") {
    const label = args.toolSummary || args.CommandLine;
    return `运行: ${compactLine(label || "命令", 80)}`;
  }
  if (name === "search_web" || name === "grep_search" || name === "find_by_name") {
    const q = args.query || args.Query || args.Pattern;
    return q ? `搜索 ${compactLine(q, 60)}` : "搜索代码";
  }
  if (name === "post_message" || name === "send_message") {
    const msg = cleanAgentMessage(args.text || args.message || args.content);
    return msg ? `发送消息: ${compactLine(msg, 70)}` : "发送消息";
  }
  if (name === "swarm_wait") {
    return "等待消息";
  }
  if (name === "read_board") {
    return "读取消息板";
  }
  if (name === "swarm") {
    return `Swarm ${args.action || "操作"}${args.name ? `: ${args.name}` : ""}`;
  }
  if (args.Path || args.path) {
    return `${name}: ${path.basename(String(args.Path || args.path))}`;
  }
  const firstVal = Object.values(args)[0];
  return firstVal ? `${name}: ${compactLine(firstVal, 60)}` : name;
}

function formatToolCallDetail(tc) {
  const name = tc?.name || "tool";
  return `${name}(${JSON.stringify(sanitizeToolArgs(tc?.args))})`;
}

const EMPTY_TRANSCRIPT = Object.freeze({
  stepCount: 0,
  totalTokens: 0,
  statsScope: "lifetime",
  model: "",
  startedAt: null,
  startedAtMs: null,
  updatedAt: null,
  prompt: "",
  latestOutput: "",
  latestSnippet: "",
  currentAction: "",
  steps: [],
  hasActiveTurn: false,
  isTerminalDone: false,
  reportedDone: false,
  reportedDoneText: "",
  hasUnrecoveredError: false,
  codexJobId: null,
  filePaths: [],
  mutatedPaths: []
});

function extractHeadMetadata(transcriptPath) {
  const head = readHeadText(transcriptPath, HEAD_METADATA_BYTES);
  let startedAt = null;
  let prompt = "";
  for (const rawLine of head.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch (err) {
      if (err instanceof SyntaxError) continue;
      throw err;
    }
    if (!rec || typeof rec !== "object") continue;
    if (!startedAt && typeof rec.created_at === "string") {
      startedAt = rec.created_at;
    }
    if (!prompt && (rec.type === "USER_INPUT" || rec.type === "SYSTEM_MESSAGE" || rec.type === "ERROR_MESSAGE")) {
      const cleaned = stripPromptTags(rec.error || rec.content);
      if (cleaned) prompt = cleaned.slice(0, 4000);
    }
    if (startedAt && prompt) break;
  }
  return { startedAt, prompt };
}

export function parseTranscript(transcriptPath) {
  const st = statOf(transcriptPath);
  if (st.size < 0) {
    transcriptCache.delete(transcriptPath);
    return { ...EMPTY_TRANSCRIPT, steps: [], filePaths: [], mutatedPaths: [] };
  }
  if (st.size === 0) {
    return {
      ...EMPTY_TRANSCRIPT,
      updatedAt: new Date(st.mtime).toISOString(),
      steps: [],
      filePaths: [],
      mutatedPaths: []
    };
  }

  const key = statKey(st);
  const hit = transcriptCache.get(transcriptPath);
  if (hit && hit.key === key) {
    return hit.data;
  }

  const isWindowed = st.size > FULL_TRANSCRIPT_MAX_BYTES;
  const headMeta = isWindowed ? extractHeadMetadata(transcriptPath) : { startedAt: null, prompt: "" };
  const text = isWindowed
    ? readTailText(transcriptPath, TAIL_TRANSCRIPT_BYTES)
    : readHeadText(transcriptPath, FULL_TRANSCRIPT_MAX_BYTES);
  const statsScope = isWindowed ? "recent-window" : "lifetime";

  let parsedCount = 0;
  let maxStepIndex = -1;
  let totalTokens = 0;
  let model = "";
  let startedAt = headMeta.startedAt;
  let updatedAt = null;
  let prompt = headMeta.prompt;
  let latestOutput = "";
  let currentAction = "";
  let pendingTools = 0;
  let pendingToolQueue = [];
  let turnHadError = false;
  let turnPlannerDone = false;
  let lastPlannerTerminal = false;
  let lastRecStatus = null;
  let reportedDone = false;
  let reportedDoneText = "";
  let hasUnrecoveredError = false;
  let codexJobId = null;
  const steps = [];
  const filePaths = new Set();
  const mutatedPathMap = new Map();

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch (err) {
      if (err instanceof SyntaxError) continue;
      throw err;
    }
    if (!rec || typeof rec !== "object") continue;

    parsedCount++;
    lastRecStatus = rec.status || null;
    if (Number.isInteger(rec.step_index) && rec.step_index > maxStepIndex) {
      maxStepIndex = rec.step_index;
    }
    totalTokens +=
      (Number(rec.input_tokens) || 0) +
      (Number(rec.cache_read_tokens) || 0) +
      (Number(rec.output_tokens) || 0);

    if (typeof rec.model === "string" && rec.model) model = rec.model;
    if (!startedAt && typeof rec.created_at === "string") startedAt = rec.created_at;
    if (typeof rec.created_at === "string") updatedAt = rec.created_at;

    const stepIndex = Number.isInteger(rec.step_index) ? rec.step_index : parsedCount - 1;
    const time = typeof rec.created_at === "string" ? rec.created_at : "";

    if (rec.type === "USER_INPUT") {
      const cleaned = stripPromptTags(rec.content);
      if (!prompt && cleaned) prompt = cleaned.slice(0, 4000);
      pendingTools = 0;
      pendingToolQueue = [];
      turnHadError = false;
      turnPlannerDone = false;
      lastPlannerTerminal = false;
      steps.push({
        stepIndex,
        time,
        kind: "message",
        summary: `User: ${compactLine(cleaned, 100)}`,
        detail: cleaned.slice(0, 2000)
      });
    } else if (rec.type === "SYSTEM_MESSAGE" || rec.type === "ERROR_MESSAGE") {
      const cleaned = stripPromptTags(rec.error || rec.content);
      if (!prompt && cleaned) prompt = cleaned.slice(0, 4000);
      pendingTools = 0;
      pendingToolQueue = [];
      turnHadError = false;
      turnPlannerDone = false;
      lastPlannerTerminal = false;
      if (rec.type === "ERROR_MESSAGE") {
        hasUnrecoveredError = true;
      }
      steps.push({
        stepIndex,
        time,
        kind: "system",
        summary: compactLine(cleaned, 120),
        detail: cleaned.slice(0, 2000)
      });
    } else if (rec.type === "PLANNER_RESPONSE") {
      const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      if (calls.length > 0) {
        pendingTools = calls.length;
        turnHadError = rec.status === "ERROR";
        turnPlannerDone = rec.status === "DONE";
        pendingToolQueue = calls.map((tc) => ({
          paths: extractMutationPathsFromToolCall(tc),
          doneMessage: extractDoneMessageFromToolCall(tc),
          runningStep: null
        }));
        lastPlannerTerminal = false;
        if (rec.status === "ERROR") {
          hasUnrecoveredError = true;
        }
        const summary = calls.map(formatToolCallSummary).join(" · ");
        currentAction = compactLine(summary, 120);
        for (const tc of calls) {
          const p = tc?.args?.Path ? unwrapToolArg(tc.args.Path) : null;
          if (typeof p === "string" && p.trim()) filePaths.add(p.trim());
        }
        steps.push({
          stepIndex,
          time,
          kind: "tool",
          summary: compactLine(summary, 140),
          detail: calls.map(formatToolCallDetail).join("\n").slice(0, 2000)
        });
      } else {
        pendingTools = 0;
        pendingToolQueue = [];
        turnHadError = false;
        turnPlannerDone = false;
        lastPlannerTerminal = rec.status === "DONE";
        if (rec.status === "ERROR") {
          hasUnrecoveredError = true;
        } else if (rec.status === "DONE") {
          hasUnrecoveredError = false;
        }
        if (typeof rec.content === "string" && rec.content.trim()) {
          latestOutput = rec.content.trim();
          const jobMatch = latestOutput.match(/(?:^|\n)\s*-?\s*Job ID:\s*([a-zA-Z0-9_-]+)/i);
          if (jobMatch && JOB_ID_RE.test(jobMatch[1])) {
            codexJobId = jobMatch[1];
          }
          const cleanedOutput = cleanAgentMessage(latestOutput);
          currentAction = compactLine(cleanedOutput, 120);
          steps.push({
            stepIndex,
            time,
            kind: "message",
            summary: compactLine(cleanedOutput, 140) || "完成输出",
            detail: latestOutput.slice(0, 2000)
          });
        }
      }
    } else if (rec.type === "GENERIC") {
      const textVal = String(rec.error || rec.content || "").trim();
      const jobMatch = textVal.match(/(?:^|\n)\s*-?\s*Job ID:\s*([a-zA-Z0-9_-]+)/i);
      if (jobMatch && JOB_ID_RE.test(jobMatch[1])) {
        codexJobId = jobMatch[1];
      }
      const cleanedStepText = cleanAgentMessage(textVal);
      if (pendingToolQueue[0] && pendingToolQueue[0].runningStep !== null && pendingToolQueue[0].runningStep !== stepIndex) {
        pendingToolQueue.shift();
      }
      if (rec.status === "RUNNING") {
        if (pendingToolQueue[0]) {
          pendingToolQueue[0].runningStep = stepIndex;
        }
      } else if (rec.status === "ERROR") {
        if (pendingTools > 0) pendingTools--;
        pendingToolQueue.shift();
        turnHadError = true;
        hasUnrecoveredError = true;
        currentAction = `Error: ${compactLine(cleanedStepText || textVal, 100)}`;
      } else if (rec.status === "DONE") {
        if (pendingTools > 0) pendingTools--;
        const slot = pendingToolQueue.shift();
        if (slot) {
          for (const p of slot.paths) {
            const cKey = canonicalFileKey(p);
            if (!mutatedPathMap.has(cKey)) mutatedPathMap.set(cKey, p);
          }
          if (slot.doneMessage) {
            reportedDone = true;
            reportedDoneText = slot.doneMessage;
          }
        }
        if (turnPlannerDone && !turnHadError && pendingToolQueue.length === 0) {
          hasUnrecoveredError = false;
        }
      }
      const stepSummary =
        rec.status === "ERROR"
          ? `Error: ${compactLine(cleanedStepText || textVal, 100)}`
          : rec.status === "DONE" && !cleanedStepText
            ? "命令执行完成"
            : `Result: ${compactLine(cleanedStepText, 100)}`;
      steps.push({
        stepIndex,
        time,
        kind: "tool",
        summary: stepSummary,
        detail: textVal.slice(0, 1200)
      });
    }
  }

  const hasActiveTurn = lastRecStatus === "RUNNING" || pendingTools > 0;
  const isTerminalDone = !hasActiveTurn && lastPlannerTerminal;
  const finalStartedAt = isWindowed ? headMeta.startedAt || null : startedAt;
  const result = {
    stepCount: isWindowed ? parsedCount : maxStepIndex >= 0 ? maxStepIndex + 1 : parsedCount,
    totalTokens,
    statsScope,
    model,
    startedAt: finalStartedAt,
    startedAtMs: parseTimeMs(finalStartedAt),
    updatedAt: updatedAt || new Date(st.mtime).toISOString(),
    prompt,
    latestOutput,
    latestSnippet: compactLine(cleanAgentMessage(reportedDoneText || latestOutput || currentAction), 140),
    currentAction,
    steps: steps.slice(-MAX_STEPS),
    hasActiveTurn,
    isTerminalDone,
    reportedDone,
    reportedDoneText,
    hasUnrecoveredError,
    codexJobId,
    filePaths: [...filePaths],
    mutatedPaths: [...mutatedPathMap.values()]
  };

  transcriptCache.set(transcriptPath, { key, data: result });
  return result;
}

function readDirEntriesIfExists(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return [];
    throw err;
  }
}

function readSubagentRecords(brainRoot, convId) {
  const convDir = resolveConversationRoot(brainRoot, convId);
  const subDir = resolveContainedPath(convDir, ".system_generated", "subagents");
  const entries = readDirEntriesIfExists(subDir);
  const records = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) continue;
    const subFile = resolveContainedPath(subDir, entry.name);
    const data = readTransientJsonCached(subFile);
    if (!data || typeof data !== "object") continue;
    const childId = data.conversationId || entry.name.slice(0, -5);
    if (isSafeConversationId(childId)) {
      let birthtimeMs = null;
      try {
        const st = fs.statSync(subFile);
        if (Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0) birthtimeMs = st.birthtimeMs;
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      records.push({
        ...data,
        conversationId: childId,
        _birthtimeMs: parseTimeMs(data.createdAt) ?? birthtimeMs
      });
    }
  }
  return records;
}

function parseBoardLine(trimmed, seqFallback) {
  if (!trimmed) return null;
  let entry;
  try {
    entry = JSON.parse(trimmed);
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  if (!entry || typeof entry !== "object") return null;
  const seq = Number(entry.seq) || 0;
  const text = String(entry.text || "");
  const time = String(entry.time || "");
  const kind = entry.kind ?? null;
  const isBrief = kind === "brief";
  const conversationId =
    typeof entry.conversation_id === "string" && entry.conversation_id.trim()
      ? entry.conversation_id.trim()
      : typeof entry.conversationId === "string" && entry.conversationId.trim()
        ? entry.conversationId.trim()
        : null;
  const textRunMatch = text.match(/\[run:([^\]\s]+)\]/i);
  const runId =
    typeof entry.run_id === "string" && entry.run_id.trim()
      ? entry.run_id.trim()
      : typeof entry.runId === "string" && entry.runId.trim()
        ? entry.runId.trim()
        : textRunMatch
          ? textRunMatch[1]
          : null;
  return {
    key: seq > 0 ? `seq:${seq}` : `idx:${seqFallback}`,
    seq,
    agent: String(entry.agent || ""),
    text,
    time,
    timeMs: parseTimeMs(time),
    kind,
    isBrief,
    conversationId,
    runId,
    preview: compactLine(cleanAgentMessage(text), 120)
  };
}

function scanFullBoardFile(boardPath) {
  const bySeq = new Map();
  let fd = -1;
  try {
    try {
      fd = fs.openSync(boardPath, "r");
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      throw err;
    }
    const chunkBuf = Buffer.allocUnsafe(256 * 1024);
    let carry = Buffer.alloc(0);
    let pos = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const combined = carry.length > 0 ? Buffer.concat([carry, chunkBuf.subarray(0, bytesRead)]) : chunkBuf.subarray(0, bytesRead);
      let start = 0;
      while (true) {
        const nl = combined.indexOf(0x0a, start);
        if (nl < 0) break;
        const parsed = parseBoardLine(combined.subarray(start, nl).toString("utf8").trim(), bySeq.size);
        if (parsed) bySeq.set(parsed.key, parsed);
        start = nl + 1;
      }
      carry = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    }
    if (carry.length > 0) {
      const parsed = parseBoardLine(carry.toString("utf8").trim(), bySeq.size);
      if (parsed) bySeq.set(parsed.key, parsed);
    }
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function readSwarmBundle(brainRoot, convId) {
  const convDir = resolveConversationRoot(brainRoot, convId);
  const swarmDir = resolveContainedPath(convDir, ".system_generated", "swarm");
  const swarmFile = resolveContainedPath(swarmDir, "swarm.json");
  const membersFile = resolveContainedPath(swarmDir, "members.json");
  const planJsonPath = resolveContainedPath(swarmDir, "plan.json");
  const boardPath = resolveContainedPath(swarmDir, "board.jsonl");
  if (!fs.existsSync(swarmFile) && !fs.existsSync(membersFile) && !fs.existsSync(planJsonPath) && !fs.existsSync(boardPath)) {
    return null;
  }
  const swarmJson = readTransientJsonCached(swarmFile);
  const membersJson = readTransientJsonCached(membersFile);
  const planJson = readTransientJsonCached(planJsonPath);
  const planJsonStat = statOf(planJsonPath);
  const planJsonMtimeMs = planJsonStat.size >= 0 ? planJsonStat.mtime : null;
  const allEntries = fs.existsSync(boardPath) ? scanFullBoardFile(boardPath) : [];
  const firstBriefByAgent = new Map();
  for (const entry of allEntries) {
    if (!entry.isBrief) continue;
    const m = entry.text.trim().match(/^@([a-z0-9_-]+)/i);
    if (m && !firstBriefByAgent.has(m[1])) {
      firstBriefByAgent.set(m[1], entry);
    }
  }
  return {
    swarmJson,
    membersJson,
    planJson,
    planJsonMtimeMs,
    allEntries,
    firstBriefByAgent,
    boardTail: allEntries.slice(-MAX_BOARD_TAIL).map(({ seq, agent, text, time, kind, isBrief, preview }) => ({
      seq,
      agent,
      text,
      time,
      kind,
      isBrief,
      preview
    }))
  };
}

function buildConversationIndex(brainRoot) {
  const entries = readDirEntriesIfExists(brainRoot);
  const allIds = [];
  const childIds = new Set();
  const subagentsByParent = new Map();
  const swarmByParent = new Map();

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !isSafeConversationId(entry.name)) continue;
    const convId = entry.name;
    const convDir = resolveConversationRoot(brainRoot, convId);
    allIds.push(convId);

    const subagents = readSubagentRecords(brainRoot, convId);
    if (subagents.length > 0) {
      subagentsByParent.set(convId, subagents);
      for (const s of subagents) childIds.add(s.conversationId);
    }

    const membersPath = resolveContainedPath(convDir, ".system_generated", "swarm", "members.json");
    const swarmMembers = readTransientJsonCached(membersPath);
    if (swarmMembers?.members && typeof swarmMembers.members === "object") {
      swarmByParent.set(convId, swarmMembers);
      for (const member of Object.values(swarmMembers.members)) {
        if (member && member.role !== "coordinator" && isSafeConversationId(member.conversation_id)) {
          childIds.add(member.conversation_id);
        }
      }
    }
  }

  const topIds = allIds.filter((id) => !childIds.has(id));
  return { allIds, topIds, childIds, subagentsByParent, swarmByParent };
}

function conversationMtimeMs(brainRoot, convId) {
  const convDir = resolveConversationRoot(brainRoot, convId);
  return Math.max(
    statOf(resolveContainedPath(convDir, "workflow", "state.json")).mtime,
    statOf(resolveContainedPath(convDir, ".system_generated", "logs", "transcript.jsonl")).mtime,
    statOf(resolveContainedPath(convDir, ".system_generated", "swarm", "members.json")).mtime,
    statOf(convDir).mtime
  );
}

function extractPlanHeadingTitle(planPath) {
  if (!planPath) return "";
  const st = statOf(planPath);
  if (st.size <= 0) return "";
  const head = readHeadText(planPath, 16384);
  return extractMarkdownOutline(head).title || "";
}

function isSwarmCurrentRunFromBoundary(wfState, swarmMembers) {
  if (!swarmMembers?.members || typeof swarmMembers.members !== "object") return false;
  if (!wfState?.resetBoundary) return true;
  const oldMemberConvIds = new Set(wfState.resetBoundary.memberConvIds || []);
  for (const member of Object.values(swarmMembers.members)) {
    if (!member || member.role === "coordinator") continue;
    if (isSafeConversationId(member.conversation_id) && !oldMemberConvIds.has(member.conversation_id)) {
      return true;
    }
  }
  return false;
}

function conversationTitle(
  brainRoot,
  convId,
  swarmMembers,
  { planTitle = null, swarmIsCurrentRun = false } = {}
) {
  const convDir = resolveConversationRoot(brainRoot, convId);
  const resolvedPlanTitle =
    planTitle !== null
      ? planTitle
      : extractPlanHeadingTitle(resolveContainedPath(convDir, "workflow", "plan.md"));
  if (resolvedPlanTitle) return compactLine(resolvedPlanTitle, 72);
  if (swarmIsCurrentRun) {
    const planJson = readTransientJsonCached(
      resolveContainedPath(convDir, ".system_generated", "swarm", "plan.json")
    );
    if (planJson?.goal?.title) return compactLine(planJson.goal.title, 72);
    if (swarmMembers?.title) return compactLine(swarmMembers.title, 72);
  }
  const head = readHeadText(
    resolveContainedPath(convDir, ".system_generated", "logs", "transcript.jsonl"),
    16384
  );
  for (const line of head.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.type === "USER_INPUT" && rec.content) {
        const cleaned = stripPromptTags(rec.content);
        if (cleaned) return compactLine(cleaned, 72);
      }
    } catch (err) {
      if (err instanceof SyntaxError) break;
      throw err;
    }
  }
  return `Conversation ${convId.slice(0, 8)}`;
}

function findCorrelatedAudit(state, agentConversationId) {
  const candidates = Object.entries(state.activeAudits)
    .filter(([, a]) => a && a.antigravityConversationId === agentConversationId)
    .map(([key, a]) => ({ ...a, _key: key }));
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const aa = ACTIVE_AUDIT_STATUSES.has(a.status) ? 0 : 1;
    const ba = ACTIVE_AUDIT_STATUSES.has(b.status) ? 0 : 1;
    if (aa !== ba) return aa - ba;
    return String(b.startedAt || "").localeCompare(String(a.startedAt || ""));
  });
  return candidates[0];
}

function findCorrelatedReview(validReviewRecs, agentConversationId, audit) {
  if (audit) {
    return (
      validReviewRecs.find((r) => r && r.mode === audit.mode && r.round === audit.round) ||
      null
    );
  }
  const direct = validReviewRecs.find((r) => r && r.conversationId === agentConversationId);
  if (direct) return direct;
  return null;
}

function isAuditEntryLive(audit, jobsRoot = null) {
  if (!audit || !ACTIVE_AUDIT_STATUSES.has(audit.status)) return false;
  return isAuditManagedAlive(audit, { jobsRoot });
}

function extractLiveActivityFromLog(logTail) {
  if (!logTail) return "";
  const lines = String(logTail).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith("{")) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if ((ev.type === "item.started" || ev.type === "item.completed") && ev.item) {
      const t = ev.item.type;
      if (t === "command_execution") {
        return compactLine(`执行命令: ${ev.item.command || ""}`, 120);
      }
      if (t === "tool_call") {
        return compactLine(`调用工具: ${ev.item.name || ""}`, 120);
      }
      if (t === "mcp_tool_call") {
        return compactLine(`调用 MCP: ${ev.item.tool || ev.item.name || ""}`, 120);
      }
      if (t === "file_change") {
        return "修改文件";
      }
      if (t === "reasoning") {
        return "思考分析中…";
      }
      if (t === "agent_message") {
        return "生成审查意见…";
      }
    }
    if (ev.type === "turn.failed") {
      return compactLine(`失败: ${ev.error?.message || ""}`, 120);
    }
    if (ev.type === "turn.completed") {
      return "审查回合完成";
    }
    if (ev.type === "thread.started") {
      return "会话已建立";
    }
  }
  return "";
}

function formatAuditMetaFields(audit, { isLive = false, codexJob = null } = {}) {
  if (!audit) {
    return {
      auditKey: null,
      auditRunId: null,
      auditStartedAt: null,
      auditStatus: null,
      canCancelAudit: false
    };
  }
  const auditKey = audit._key || (audit.mode && audit.round ? `${audit.mode}:${audit.round}` : null);
  return {
    auditKey,
    auditRunId: audit.runId || null,
    auditStartedAt: audit.startedAt || null,
    auditStatus: audit.status || null,
    canCancelAudit: Boolean(
      (isLive || audit.status === "cancelling") &&
      audit.runId &&
      ACTIVE_AUDIT_STATUSES.has(audit.status) &&
      codexJob?.phase !== "integrating staged changes"
    )
  };
}

function formatElapsed(meta) {
  const start = Date.parse(meta.createdAt);
  if (!Number.isFinite(start)) return "";
  const active =
    meta.status === "queued" ||
    meta.status === "starting" ||
    meta.status === "running" ||
    meta.status === "cancelling";
  const endRaw = meta.finishedAt || (active ? null : meta.updatedAt);
  const end = endRaw ? Date.parse(endRaw) : active ? Date.now() : start;
  if (!Number.isFinite(end) || end < start) return "";
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  return `${mins}m${String(secs % 60).padStart(2, "0")}s`;
}

function readCodexJob(jobsRoot, jobId) {
  if (!jobId || !JOB_ID_RE.test(jobId) || !jobsRoot) return null;
  const metaPath = resolveContainedPath(jobsRoot, jobId, "meta.json");
  const meta = readTransientJsonCached(metaPath);
  if (!meta) return null;
  const logTail = readTailText(resolveContainedPath(jobsRoot, jobId, "codex.log"), 8192).trim();
  const outputPreview = readHeadText(resolveContainedPath(jobsRoot, jobId, "output.txt"), 8192).trim();
  return {
    jobId: meta.id || jobId,
    status: meta.status || "unknown",
    phase: meta.phase || "",
    engine: meta.engine ?? null,
    providerId: meta.providerId ?? null,
    model: meta.model ?? null,
    effort: meta.effort ?? null,
    providerLabel: meta.providerLabel ?? null,
    sessionId: meta.sessionId ?? null,
    elapsed: formatElapsed(meta),
    liveActivity: extractLiveActivityFromLog(logTail),
    logTail,
    outputPreview,
    _cwd: meta.cwd || null,
    _modifiedFiles: Array.isArray(meta.modifiedFiles) ? meta.modifiedFiles : []
  };
}

function extractBoardMentions(text) {
  const mentions = [];
  const re = /@([a-z0-9_-]+)/gi;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    mentions.push(m[1].toLowerCase());
  }
  return mentions;
}

function mentionsCurrentRunMember(text, currentRunMemberNames) {
  if (!currentRunMemberNames || currentRunMemberNames.size === 0) return false;
  const mentions = extractBoardMentions(text);
  if (mentions.length === 0) return false;
  if (mentions.includes("all")) return true;
  return mentions.some((name) => currentRunMemberNames.has(name));
}

function computeSwarmIsolation(state, swarmBundle, workflowSettings, ctx = undefined) {
  const boardEntries = swarmBundle?.allEntries || [];
  const { codingPhase, resetBoundary } = state;
  const codingBoundary = codingPhase.swarmBoundary;
  const hasResetBoundary = resetBoundary !== null;
  const hasCodingBoundary = codingBoundary !== null;
  const useBoundary = hasResetBoundary || hasCodingBoundary;

  const oldMemberConvIds = new Set(hasResetBoundary ? resetBoundary.memberConvIds : []);
  const oldSubagentConvIds = new Set(hasResetBoundary ? resetBoundary.subagentConvIds : []);
  const codingOldMemberConvIds = new Set(hasCodingBoundary ? codingBoundary.memberConvIds : []);
  const codingOldMemberConvIdByName = hasCodingBoundary ? codingBoundary.memberConvIdByName : {};
  const codingStartedMs = parseTimeMs(codingPhase.startedAt);

  const resetBoardSeq = hasResetBoundary ? resetBoundary.boardSeq : 0;
  const codingBoardSeq = hasCodingBoundary ? codingBoundary.boardSeq : 0;
  const effectiveBoundaryBoardSeq = Math.max(resetBoardSeq, codingBoardSeq);

  const effectiveCodingKind =
    codingPhase.kind !== null
      ? codingPhase.kind
      : resolveEffectiveCodingRoute({ workflowSettings, ctx }).kind;
  const isNativeSwarmStartupEligible =
    state.activeStage === "swarm_coding" && isNativeSwarmCodingKind(effectiveCodingKind);

  const workflowFirstBriefByAgent = new Map();
  for (const entry of boardEntries) {
    if (!entry.isBrief) continue;
    if (hasResetBoundary && entry.seq <= resetBoardSeq) continue;
    const m = entry.text.trim().match(/^@([a-z0-9_-]+)/i);
    if (m && !workflowFirstBriefByAgent.has(m[1])) {
      workflowFirstBriefByAgent.set(m[1], entry);
    }
  }

  let currentRunMemberNames = null;
  let swarmIsCurrentRun = null;
  let runStartBoardSeq;
  let visibleBoardEntries;
  let visibleFirstBriefByAgent;

  if (!useBoundary) {
    runStartBoardSeq = computeRunStartBoardSeq(state, boardEntries);
    visibleBoardEntries = boardEntries;
    visibleFirstBriefByAgent = swarmBundle?.firstBriefByAgent || new Map();
  } else {
    currentRunMemberNames = new Set();
    if (swarmBundle?.membersJson?.members && typeof swarmBundle.membersJson.members === "object") {
      for (const [name, member] of Object.entries(swarmBundle.membersJson.members)) {
        if (!member || member.role === "coordinator") continue;
        if (
          isSafeConversationId(member.conversation_id) &&
          !oldMemberConvIds.has(member.conversation_id) &&
          !codingOldMemberConvIds.has(member.conversation_id)
        ) {
          currentRunMemberNames.add(name);
        }
      }
    }
    swarmIsCurrentRun = currentRunMemberNames.size > 0;
    if (!swarmIsCurrentRun) {
      runStartBoardSeq = Infinity;
      visibleBoardEntries = [];
      visibleFirstBriefByAgent = new Map();
    } else {
      const allowedEntries = boardEntries.filter(
        (e) =>
          e.seq > effectiveBoundaryBoardSeq &&
          (currentRunMemberNames.has(e.agent) ||
            (e.agent === "coordinator" && mentionsCurrentRunMember(e.text, currentRunMemberNames)))
      );
      const firstCurrentRunBoardSeq = allowedEntries.length > 0 ? allowedEntries[0].seq : Infinity;
      visibleBoardEntries = allowedEntries.filter((e) => e.seq >= firstCurrentRunBoardSeq);
      visibleFirstBriefByAgent = new Map();
      for (const entry of visibleBoardEntries) {
        if (!entry.isBrief) continue;
        const m = entry.text.trim().match(/^@([a-z0-9_-]+)/i);
        if (m && !visibleFirstBriefByAgent.has(m[1])) {
          visibleFirstBriefByAgent.set(m[1], entry);
        }
      }
      runStartBoardSeq = firstCurrentRunBoardSeq;
    }
  }

  let startupMilestones = [];
  let hasStartupSignal = false;
  if (isNativeSwarmStartupEligible) {
    const archivedNames = new Set();
    for (const [mName, mObj] of Object.entries(swarmBundle?.membersJson?.members || {})) {
      if (!mObj || mObj.role === "coordinator") continue;
      const cid = mObj.conversation_id;
      const isOld = oldMemberConvIds.has(cid) || codingOldMemberConvIds.has(cid);
      const isNew = isSafeConversationId(cid) && !isOld;
      if (isOld && !isNew) archivedNames.add(mName.toLowerCase());
    }
    const isOnlyAddressingArchived = (text) => {
      const mentions = extractBoardMentions(text);
      if (mentions.length === 0 || mentions.includes("all")) return false;
      return mentions.every((n) => archivedNames.has(n));
    };
    const startupEntries = boardEntries.filter((e) => {
      if (useBoundary && e.seq <= effectiveBoundaryBoardSeq) return false;
      if (e.agent !== "coordinator" || !e.text.trim()) return false;
      if (isOnlyAddressingArchived(e.text)) return false;
      if (codingStartedMs !== null) {
        return e.timeMs !== null && e.timeMs >= codingStartedMs - 2000;
      }
      return e.isBrief && (useBoundary ? true : e.seq >= runStartBoardSeq);
    });
    startupMilestones = startupEntries.slice(-8).map((e) => ({
      seq: e.seq,
      agent: e.agent,
      summary: e.preview,
      time: e.time
    }));
    const planJsonMtimeMs = swarmBundle?.planJsonMtimeMs ?? null;
    const planSignal =
      codingStartedMs !== null && planJsonMtimeMs !== null && planJsonMtimeMs >= codingStartedMs - 2000;
    hasStartupSignal = planSignal || startupMilestones.length > 0;
  }

  const swarmRunId =
    codingPhase.codingRunId ||
    swarmBundle?.swarmJson?.id ||
    swarmBundle?.swarmJson?.swarm_id ||
    (codingPhase.startedAt ? `coding:${codingPhase.startedAt}` : null) ||
    state.runStartedAt ||
    (Number.isFinite(runStartBoardSeq) ? `board:${runStartBoardSeq}` : "default");

  return {
    useBoundary,
    useResetBoundary: hasResetBoundary,
    hasCodingBoundary,
    effectiveBoundaryBoardSeq,
    effectiveCodingKind,
    workflowFirstBriefByAgent,
    oldMemberConvIds,
    oldSubagentConvIds,
    codingOldMemberConvIds,
    codingOldMemberConvIdByName,
    codingStartedMs,
    currentRunMemberNames,
    swarmIsCurrentRun,
    runStartBoardSeq,
    visibleBoardEntries,
    visibleFirstBriefByAgent,
    swarmRunId,
    isNativeSwarmStartupEligible,
    hasStartupSignal,
    startupMilestones
  };
}

function computeRunStartBoardSeq(state, allEntries) {
  if (!state.runStartedAt && !state.lastResetId) return 0;
  const runStartMs = parseTimeMs(state.runStartedAt);
  if (runStartMs === null) return Infinity;
  for (const entry of allEntries) {
    if (entry.isBrief && entry.timeMs !== null && entry.timeMs >= runStartMs - 2000) {
      return entry.seq;
    }
  }
  return Infinity;
}

function resolveAgentState({
  kind,
  member,
  subagent,
  audit,
  correlatedReview,
  codexJob,
  transcript,
  boardReportedDone,
  jobsRoot = null
}) {
  const reportedDone = Boolean(transcript.reportedDone || boardReportedDone);
  const isLiveAudit = isAuditEntryLive(audit, jobsRoot);
  const memberPhaseUpper = String(member?.phase || "").toUpperCase();
  const subStateUpper = String(subagent?.state || "").toUpperCase();
  const isKilled =
    kind === "swarm"
      ? Boolean(member?.killed) || memberPhaseUpper === "KILLED"
      : kind === "audit"
        ? false
        : subStateUpper.includes("KILLED") || subStateUpper === "SUBAGENT_STATE_CLOSED";

  // 0. Explicit cancellation states
  if (audit?.status === "cancelling") {
    return { status: "running", outcome: "running" };
  }
  if (audit?.status === "cancelled") {
    return { status: "killed", outcome: "closed" };
  }
  // 1. Live audit
  if (isLiveAudit) {
    return { status: "running", outcome: "running" };
  }
  // 2. Dead running audit or failed/interrupted audit or failed Codex job
  if (
    (audit?.status === "running" && !isLiveAudit) ||
    audit?.status === "failed" ||
    audit?.status === "interrupted" ||
    codexJob?.status === "failed"
  ) {
    return { status: "killed", outcome: "error" };
  }
  // 3. Completed audit or committed review record
  if (audit?.status === "completed" || correlatedReview) {
    return { status: "done", outcome: "completed" };
  }
  // 4. Explicitly killed/closed lifecycle
  if (isKilled) {
    if (kind === "swarm") {
      if (reportedDone) return { status: "done", outcome: "completed" };
      if (transcript.hasUnrecoveredError) return { status: "killed", outcome: "error" };
      return { status: "killed", outcome: "closed" };
    }
    if (reportedDone || transcript.isTerminalDone) return { status: "done", outcome: "completed" };
    if (transcript.hasUnrecoveredError) return { status: "killed", outcome: "error" };
    return { status: "killed", outcome: "closed" };
  }
  // 5. Active execution turn
  if (transcript.hasActiveTurn || member?.wake_mode === "working" || memberPhaseUpper === "WORKING") {
    return { status: "running", outcome: "running" };
  }
  // 6. Assignment-scoped completion while idle
  if (kind === "swarm") {
    if (reportedDone) return { status: "done", outcome: "completed" };
  } else if (reportedDone || transcript.isTerminalDone) {
    return { status: "done", outcome: "completed" };
  }
  // 7. Unrecovered error while idle
  if (transcript.hasUnrecoveredError) {
    return { status: "done", outcome: "error" };
  }
  // 8. Fallback
  return { status: "waiting", outcome: "waiting" };
}

function checkBelongsToCurrentRun({
  state,
  audit,
  correlatedReview,
  boardBriefMs,
  transcriptStartedAtMs,
  subagentBirthtimeMs,
  isKilled
}) {
  if (audit || correlatedReview) return true;
  const creationMs = boardBriefMs ?? transcriptStartedAtMs ?? subagentBirthtimeMs ?? null;
  if (state.lastResetId !== null || state.runStartedAt !== null) {
    if (creationMs === null) return false;
    const runStartMs = parseTimeMs(state.runStartedAt);
    if (runStartMs === null) return false;
    return creationMs >= runStartMs - 2000;
  }
  return !isKilled || (state.history.length === 0 && state.reviews.length === 0) || creationMs !== null;
}

function verifyTouchedFiles(candidatePaths, codexJob) {
  const seen = new Map();
  const addIfFile = (rawPath, cwd = null) => {
    const resolved = resolveToolPath(rawPath, cwd);
    if (!resolved) return;
    try {
      if (!fs.statSync(resolved).isFile()) return;
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return;
      throw err;
    }
    const key = canonicalFileKey(resolved);
    if (!seen.has(key)) seen.set(key, resolved);
  };

  for (const p of candidatePaths) addIfFile(p, null);
  const jobCwd = codexJob?._cwd ? path.resolve(codexJob._cwd) : null;
  for (const p of codexJob?._modifiedFiles || []) addIfFile(p, jobCwd);

  const all = [...seen.values()];
  return {
    touchedFiles: all.slice(0, 6),
    touchedFileCount: all.length,
    _allTouchedPaths: all
  };
}

function formatReviewInsightSummary(reviewInsight) {
  if (!reviewInsight) return "";
  if (Array.isArray(reviewInsight.findings) && reviewInsight.findings.length > 0) {
    const first = reviewInsight.findings[0];
    const summaryText =
      reviewInsight.findings.length > 1
        ? `${reviewInsight.findings.length} 项发现 · [${first.severity}] ${first.title}`
        : `[${first.severity}] ${first.title}`;
    return compactLine(summaryText, 140);
  }
  if (reviewInsight.leadSummary) {
    return compactLine(reviewInsight.leadSummary, 140);
  }
  return "";
}

function resolveInvocationModelInfo({ kind, member, desc, audit, correlatedReview, codexJob, transcript }) {
  const isReviewEngineModel =
    kind === "audit" ||
    (kind === "subagent" &&
      Boolean(
        audit ||
          correlatedReview ||
          codexJob ||
          desc?.typeName === "codex-reviewer" ||
          desc?.typeName === "codex-rescue"
      ));

  if (!isReviewEngineModel) {
    const model =
      kind === "swarm"
        ? member?.model || member?.applied_model || transcript.model || ""
        : transcript.model || "";
    return {
      isReviewEngineModel: false,
      actualEngine: null,
      actualProviderLabel: null,
      actualModel: model,
      actualEffort: null,
      model,
      primaryModelLabel: model,
      shellModel: null
    };
  }

  const actualEngine =
    codexJob?.engine || audit?.route?.engine || correlatedReview?.destination?.engine || null;
  const actualProviderId =
    codexJob?.providerId || audit?.route?.providerId || correlatedReview?.destination?.providerId || null;
  const actualProviderLabel =
    codexJob?.providerLabel ||
    audit?.route?.providerLabel ||
    correlatedReview?.destination?.providerLabel ||
    actualProviderId ||
    null;
  const actualModel =
    codexJob?.model || audit?.route?.model || correlatedReview?.destination?.model || "";
  const actualEffort =
    codexJob?.effort || audit?.route?.effort || correlatedReview?.destination?.effort || null;
  const primaryModelLabel = actualModel
    ? `${actualProviderLabel ? `${actualProviderLabel} · ` : ""}${actualModel}${actualEffort ? ` · ${actualEffort}` : ""}`
    : actualProviderLabel || "";

  return {
    isReviewEngineModel: true,
    actualEngine,
    actualProviderLabel,
    actualModel,
    actualEffort,
    model: actualModel,
    primaryModelLabel,
    shellModel: transcript.model || null
  };
}

function buildAgentCopy({
  outcome,
  liveJob,
  transcript,
  boardBriefText,
  boardDoneText,
  codexJob,
  audit = null,
  isReviewEngineModel = false,
  reviewInsight = null
}) {
  const taskGoal = compactLine(cleanAgentMessage(boardBriefText || transcript.prompt), 140);
  const isTerminal = outcome === "completed" || outcome === "closed" || outcome === "error";
  let resultSummary = "";
  if (audit?.status === "cancelled") {
    resultSummary = "已手动中止审查（未计入轮次）";
  } else if (isTerminal) {
    const insightSummary = isReviewEngineModel ? formatReviewInsightSummary(reviewInsight) : "";
    const rawResult =
      boardDoneText ||
      transcript.reportedDoneText ||
      transcript.latestOutput ||
      (outcome === "error" ? codexJob?.phase || transcript.currentAction : "");
    resultSummary = insightSummary || compactLine(cleanAgentMessage(rawResult), 140);
  } else if (transcript.latestOutput) {
    resultSummary = compactLine(cleanAgentMessage(transcript.latestOutput), 140);
  }

  let liveAction = "";
  if (audit?.status === "cancelling") {
    liveAction = "正在中止审查…";
  } else if (outcome === "running") {
    if (isReviewEngineModel) {
      liveAction =
        liveJob?.liveActivity ||
        (liveJob?.phase && liveJob.phase !== "codex working" && liveJob.phase !== "queued"
          ? `正在审查分析: ${liveJob.phase}`
          : "正在审查分析…");
    } else {
      liveAction = liveJob?.phase
        ? `Codex ${liveJob.status}: ${liveJob.phase}`
        : cleanAgentMessage(transcript.currentAction) || "正在执行";
    }
  } else if (outcome === "waiting") {
    const cleaned = cleanAgentMessage(transcript.currentAction);
    liveAction = cleaned && cleaned !== resultSummary ? cleaned : "等待指令";
  } else if (!isReviewEngineModel) {
    const cleaned = cleanAgentMessage(transcript.currentAction);
    liveAction = cleaned && cleaned !== resultSummary ? cleaned : "";
  }

  const currentAction =
    audit?.status === "cancelling"
      ? "正在中止审查…"
      : isReviewEngineModel && outcome === "running"
        ? liveAction
        : liveJob?.phase
          ? `Codex ${liveJob.status}: ${liveJob.phase}`
          : cleanAgentMessage(transcript.currentAction);

  return { taskGoal, resultSummary, liveAction, currentAction };
}

function resolveGroup({ belongsToCurrentRun, status, isAuxiliary }) {
  if (!belongsToCurrentRun) return "archived";
  if (status === "running" || (status === "waiting" && !isAuxiliary)) return "active";
  if (!isAuxiliary) return "current";
  return "archived";
}

const GROUP_RANK = { active: 0, current: 1, archived: 2 };

function compareAgents(a, b) {
  const ga = GROUP_RANK[a.group];
  const gb = GROUP_RANK[b.group];
  if (ga !== gb) return ga - gb;
  if (a.group === "active") {
    const ra = a.status === "running" ? 0 : 1;
    const rb = b.status === "running" ? 0 : 1;
    if (ra !== rb) return ra - rb;
  }
  const ta = Date.parse(a.updatedAt) || 0;
  const tb = Date.parse(b.updatedAt) || 0;
  if (tb !== ta) return tb - ta;
  return String(a.name).localeCompare(String(b.name));
}

function collectConversationAgents(
  brainRoot,
  jobsRoot,
  state,
  subagents,
  swarmBundle,
  { reviewInsightsByKey = null, reviewPathByKey = null, validReviewRecs, workflowSettings, ctx = undefined }
) {
  const agents = [];
  const swarmConvIds = new Set();
  const matchedAuditKeys = new Set();
  const matchedAgentIdByAuditKey = new Map();
  const isolation = computeSwarmIsolation(state, swarmBundle, workflowSettings, ctx);
  const { runStartBoardSeq, visibleBoardEntries, visibleFirstBriefByAgent } = isolation;

  const getReviewInsight = (correlatedReview) => {
    if (!correlatedReview) return null;
    if (reviewInsightsByKey && reviewInsightsByKey.has(correlatedReview.key)) {
      return reviewInsightsByKey.get(correlatedReview.key);
    }
    const reviewPath = reviewPathByKey ? reviewPathByKey.get(correlatedReview.key) : null;
    if (reviewPath) {
      const revStat = statOf(reviewPath);
      if (revStat.size > 0) {
        return parseReviewInsights(readHeadText(reviewPath, MAX_VIEWER_BYTES), correlatedReview);
      }
    }
    return null;
  };

  if (swarmBundle?.membersJson?.members) {
    for (const [name, member] of Object.entries(swarmBundle.membersJson.members)) {
      if (!member || member.role === "coordinator") continue;
      if (!isSafeAgentId(name) || !isSafeConversationId(member.conversation_id)) continue;
      swarmConvIds.add(member.conversation_id);
      const childConvDir = resolveConversationRoot(brainRoot, member.conversation_id);
      const tPath = resolveContainedPath(childConvDir, ".system_generated", "logs", "transcript.jsonl");
      const transcript = parseTranscript(tPath);
      const audit = findCorrelatedAudit(state, member.conversation_id);
      if (audit?._key) {
        matchedAuditKeys.add(audit._key);
        matchedAgentIdByAuditKey.set(audit._key, name);
      }
      const correlatedReview = findCorrelatedReview(validReviewRecs, member.conversation_id, audit);
      const effectiveJobId = audit?.jobId || correlatedReview?.jobId || null;
      const codexJobId = effectiveJobId && JOB_ID_RE.test(effectiveJobId) ? effectiveJobId : null;
      const codexJob = codexJobId ? readCodexJob(jobsRoot, codexJobId) : null;
      const liveJob = codexJob && isAuditEntryLive(audit, jobsRoot) ? codexJob : null;

      const isAuxiliary = name === "monitor";
      const isKilled = Boolean(member.killed) || String(member.phase || "").toUpperCase() === "KILLED";
      const isCodingOldMember =
        isolation.hasCodingBoundary && isolation.codingOldMemberConvIds.has(member.conversation_id);
      const isPostCodingBoundaryMember = isolation.hasCodingBoundary && !isCodingOldMember;
      const priorConvId = isolation.codingOldMemberConvIdByName[name] || null;
      const isReusedRoleName = Boolean(priorConvId && priorConvId !== member.conversation_id);
      const boardBrief = isPostCodingBoundaryMember
        ? visibleFirstBriefByAgent.get(name) || null
        : isAuxiliary
          ? isolation.workflowFirstBriefByAgent.get(name) || null
          : isolation.hasCodingBoundary
            ? null
            : (isolation.useResetBoundary ? visibleFirstBriefByAgent : swarmBundle.firstBriefByAgent).get(name) || null;
      let boardDoneEntry = null;
      for (let i = visibleBoardEntries.length - 1; i >= 0; i--) {
        const e = visibleBoardEntries[i];
        if (e.seq < runStartBoardSeq) continue;
        if (isolation.useBoundary && e.seq <= isolation.effectiveBoundaryBoardSeq) continue;
        if (e.agent !== name || !/\[done\]/i.test(e.text)) continue;
        if (boardBrief && e.seq <= boardBrief.seq) continue;
        if (transcript.startedAtMs !== null && e.timeMs !== null && e.timeMs < transcript.startedAtMs - 2000) continue;
        if (e.conversationId && e.conversationId !== member.conversation_id) continue;
        if (e.runId && e.runId !== isolation.swarmRunId) continue;
        if (isReusedRoleName) {
          const explicitMatch =
            (e.runId !== null && e.runId === isolation.swarmRunId) ||
            (e.conversationId !== null && e.conversationId === member.conversation_id);
          if (!explicitMatch) continue;
        }
        boardDoneEntry = e;
        break;
      }
      const { status, outcome } = resolveAgentState({
        kind: "swarm",
        member,
        subagent: null,
        audit,
        correlatedReview,
        codexJob,
        transcript,
        boardReportedDone: Boolean(boardDoneEntry),
        jobsRoot
      });

      const belongsToWorkflowRun = isolation.useResetBoundary
        ? Boolean(audit || correlatedReview || !isolation.oldMemberConvIds.has(member.conversation_id))
        : checkBelongsToCurrentRun({
            state,
            audit,
            correlatedReview,
            boardBriefMs: boardBrief?.timeMs ?? null,
            transcriptStartedAtMs: transcript.startedAtMs,
            subagentBirthtimeMs: null,
            isKilled
          });
      const creationMs = boardBrief?.timeMs ?? transcript.startedAtMs ?? null;
      const belongsToCodingRound = isolation.hasCodingBoundary
        ? !isCodingOldMember
        : isolation.codingStartedMs !== null
          ? creationMs !== null && creationMs >= isolation.codingStartedMs - 2000
          : true;
      const belongsToCurrentRun = belongsToWorkflowRun && (isAuxiliary || belongsToCodingRound);
      const isCurrentSwarmWorker = belongsToWorkflowRun && !isAuxiliary && belongsToCodingRound;
      const group = resolveGroup({ belongsToCurrentRun, status, isAuxiliary });
      const { touchedFiles, touchedFileCount, _allTouchedPaths } = verifyTouchedFiles(
        transcript.mutatedPaths,
        codexJob
      );
      const copy = buildAgentCopy({
        outcome,
        liveJob,
        transcript,
        boardBriefText: boardBrief?.text || "",
        boardDoneText: boardDoneEntry?.text || "",
        codexJob,
        audit
      });
      const modelInfo = resolveInvocationModelInfo({
        kind: "swarm",
        member,
        desc: null,
        audit,
        correlatedReview,
        codexJob,
        transcript
      });
      const workspaceMeta = resolveSwarmWorkspaceMeta(member.workspace_mode);
      const auditFields = formatAuditMetaFields(audit, {
        isLive: isAuditEntryLive(audit, jobsRoot),
        codexJob
      });

      agents.push({
        agentId: name,
        conversationId: member.conversation_id,
        kind: "swarm",
        name,
        typeName: member.role || "worker",
        status,
        outcome,
        group,
        isAuxiliary,
        roleLabel: isAuxiliary ? "巡检辅助" : member.role === "worker" ? "Swarm 编码" : member.role || "Swarm",
        auditVerdict: correlatedReview?.verdict ?? null,
        ...auditFields,
        model: modelInfo.model,
        primaryModelLabel: modelInfo.primaryModelLabel,
        isReviewEngineModel: modelInfo.isReviewEngineModel,
        shellModel: modelInfo.shellModel,
        actualEngine: modelInfo.actualEngine,
        actualProviderLabel: modelInfo.actualProviderLabel,
        actualModel: modelInfo.actualModel,
        actualEffort: modelInfo.actualEffort,
        workspaceMode: workspaceMeta.workspaceMode,
        workspaceLabel: workspaceMeta.workspaceLabel,
        workspaceTooltip: workspaceMeta.workspaceTooltip,
        startedAt: transcript.startedAt,
        updatedAt: transcript.updatedAt,
        stepCount: transcript.stepCount,
        totalTokens: transcript.totalTokens,
        statsScope: transcript.statsScope,
        currentAction: copy.currentAction,
        liveAction: copy.liveAction,
        taskGoal: copy.taskGoal,
        resultSummary: copy.resultSummary,
        touchedFiles,
        touchedFileCount,
        touchedFilesScope: transcript.statsScope,
        codexJobId,
        _belongsToCurrentRun: belongsToCurrentRun,
        _isCurrentSwarmWorker: isCurrentSwarmWorker,
        _allTouchedPaths
      });
    }
  }

  for (const sub of subagents) {
    if (swarmConvIds.has(sub.conversationId)) continue;
    const childConvDir = resolveConversationRoot(brainRoot, sub.conversationId);
    const tPath = resolveContainedPath(childConvDir, ".system_generated", "logs", "transcript.jsonl");
    const transcript = parseTranscript(tPath);
    const audit = findCorrelatedAudit(state, sub.conversationId);
    if (audit?._key) {
      matchedAuditKeys.add(audit._key);
      matchedAgentIdByAuditKey.set(audit._key, sub.conversationId);
    }
    const correlatedReview = findCorrelatedReview(validReviewRecs, sub.conversationId, audit);
    const effectiveJobId = audit?.jobId || correlatedReview?.jobId || transcript.codexJobId || null;
    const codexJobId = effectiveJobId && JOB_ID_RE.test(effectiveJobId) ? effectiveJobId : null;
    const codexJob = codexJobId ? readCodexJob(jobsRoot, codexJobId) : null;
    const liveJob = codexJob && isAuditEntryLive(audit, jobsRoot) ? codexJob : null;
    const desc = sub.subagentDescriptor || {};
    const reviewInsight = getReviewInsight(correlatedReview);
    const modelInfo = resolveInvocationModelInfo({
      kind: "subagent",
      member: null,
      desc,
      audit,
      correlatedReview,
      codexJob,
      transcript
    });

    const { status, outcome } = resolveAgentState({
      kind: "subagent",
      member: null,
      subagent: sub,
      audit,
      correlatedReview,
      codexJob,
      transcript,
      boardReportedDone: false,
      jobsRoot
    });
    const subStateUpper = String(sub.state || "").toUpperCase();
    const isKilled = subStateUpper.includes("KILLED") || subStateUpper === "SUBAGENT_STATE_CLOSED";
    const belongsToCurrentRun = isolation.useResetBoundary
      ? Boolean(audit || correlatedReview || !isolation.oldSubagentConvIds.has(sub.conversationId))
      : checkBelongsToCurrentRun({
          state,
          audit,
          correlatedReview,
          boardBriefMs: null,
          transcriptStartedAtMs: transcript.startedAtMs,
          subagentBirthtimeMs: sub._birthtimeMs ?? null,
          isKilled
        });
    const group = resolveGroup({ belongsToCurrentRun, status, isAuxiliary: false });
    const { touchedFiles, touchedFileCount, _allTouchedPaths } = verifyTouchedFiles(
      transcript.mutatedPaths,
      codexJob
    );
    const copy = buildAgentCopy({
      outcome,
      liveJob,
      transcript,
      boardBriefText: "",
      boardDoneText: "",
      codexJob,
      audit,
      isReviewEngineModel: modelInfo.isReviewEngineModel,
      reviewInsight
    });
    const auditFields = formatAuditMetaFields(audit, {
      isLive: isAuditEntryLive(audit, jobsRoot),
      codexJob
    });

    agents.push({
      agentId: sub.conversationId,
      conversationId: sub.conversationId,
      kind: "subagent",
      name: desc.role || desc.typeName || sub.conversationId.slice(0, 8),
      typeName: desc.typeName || "subagent",
      status,
      outcome,
      group,
      isAuxiliary: false,
      roleLabel: (audit || correlatedReview)
        ? ((audit?.mode || correlatedReview?.mode) === "plan" ? "计划审核" : "代码审核")
        : desc.typeName === "codex-rescue"
          ? "Codex 执行"
          : desc.typeName || "子代理",
      auditVerdict: correlatedReview?.verdict ?? null,
      ...auditFields,
      model: modelInfo.model,
      primaryModelLabel: modelInfo.primaryModelLabel,
      isReviewEngineModel: modelInfo.isReviewEngineModel,
      shellModel: modelInfo.shellModel,
      actualEngine: modelInfo.actualEngine,
      actualProviderLabel: modelInfo.actualProviderLabel,
      actualModel: modelInfo.actualModel,
      actualEffort: modelInfo.actualEffort,
      workspaceMode: null,
      workspaceLabel: null,
      workspaceTooltip: null,
      startedAt: transcript.startedAt,
      updatedAt: transcript.updatedAt,
      stepCount: transcript.stepCount,
      totalTokens: transcript.totalTokens,
      statsScope: transcript.statsScope,
      currentAction: copy.currentAction,
      liveAction: copy.liveAction,
      taskGoal: copy.taskGoal,
      resultSummary: copy.resultSummary,
      touchedFiles,
      touchedFileCount,
      touchedFilesScope: transcript.statsScope,
      codexJobId,
      _workspaceUris: Array.isArray(sub.workspaceUris) ? sub.workspaceUris : [],
      _belongsToCurrentRun: belongsToCurrentRun,
      _allTouchedPaths
    });
  }

  // Synthesize authoritative audit cards for CLI-launched / unmatched state.activeAudits entries
  for (const [key, rawAudit] of Object.entries(state.activeAudits || {})) {
    if (!rawAudit || matchedAuditKeys.has(key)) continue;
    const audit = { ...rawAudit, _key: key };
    const mode = audit.mode === "code" ? "code" : "plan";
    const round = Number.isInteger(audit.round) ? audit.round : 1;
    const agentId = `audit_${mode}_r${round}`;
    matchedAgentIdByAuditKey.set(key, agentId);
    const correlatedReview = findCorrelatedReview(validReviewRecs, null, audit);
    const effectiveJobId = audit.jobId || correlatedReview?.jobId || null;
    const codexJobId = effectiveJobId && JOB_ID_RE.test(effectiveJobId) ? effectiveJobId : null;
    const codexJob = codexJobId ? readCodexJob(jobsRoot, codexJobId) : null;
    const liveJob = codexJob && isAuditEntryLive(audit, jobsRoot) ? codexJob : null;
    const reviewInsight = getReviewInsight(correlatedReview);
    const emptyTranscript = {
      prompt: `${mode === "plan" ? "计划" : "代码"}审查 R${round}`,
      latestOutput: "",
      reportedDone: false,
      reportedDoneText: "",
      currentAction: "",
      hasActiveTurn: false,
      isTerminalDone: false,
      hasUnrecoveredError: false,
      model: ""
    };
    const modelInfo = resolveInvocationModelInfo({
      kind: "audit",
      member: null,
      desc: null,
      audit,
      correlatedReview,
      codexJob,
      transcript: emptyTranscript
    });
    const { status, outcome } = resolveAgentState({
      kind: "audit",
      member: null,
      subagent: null,
      audit,
      correlatedReview,
      codexJob,
      transcript: emptyTranscript,
      boardReportedDone: false,
      jobsRoot
    });
    const copy = buildAgentCopy({
      outcome,
      liveJob,
      transcript: emptyTranscript,
      boardBriefText: "",
      boardDoneText: "",
      codexJob,
      audit,
      isReviewEngineModel: true,
      reviewInsight
    });
    const group = resolveGroup({ belongsToCurrentRun: true, status, isAuxiliary: false });
    const auditFields = formatAuditMetaFields(audit, {
      isLive: isAuditEntryLive(audit, jobsRoot),
      codexJob
    });

    agents.push({
      agentId,
      conversationId: null,
      kind: "audit",
      name: `${mode === "plan" ? "计划" : "代码"}审查 R${round}`,
      typeName: "audit",
      status,
      outcome,
      group,
      isAuxiliary: false,
      roleLabel: mode === "plan" ? "计划审核" : "代码审核",
      auditVerdict: correlatedReview?.verdict ?? null,
      ...auditFields,
      model: modelInfo.model,
      primaryModelLabel: modelInfo.primaryModelLabel,
      isReviewEngineModel: true,
      shellModel: null,
      actualEngine: modelInfo.actualEngine,
      actualProviderLabel: modelInfo.actualProviderLabel,
      actualModel: modelInfo.actualModel,
      actualEffort: modelInfo.actualEffort,
      workspaceMode: null,
      workspaceLabel: null,
      workspaceTooltip: null,
      startedAt: audit.startedAt || null,
      updatedAt: audit.finishedAt || audit.startedAt || state.updatedAt || null,
      stepCount: 0,
      totalTokens: null,
      statsScope: "audit",
      currentAction: copy.currentAction,
      liveAction: copy.liveAction,
      taskGoal: `${mode === "plan" ? "计划" : "代码"}审查 R${round}`,
      resultSummary: copy.resultSummary,
      touchedFiles: [],
      touchedFileCount: 0,
      touchedFilesScope: "audit",
      codexJobId,
      _workspaceUris: [],
      _belongsToCurrentRun: true,
      _allTouchedPaths: []
    });
  }

  agents.sort(compareAgents);
  return { agents, runStartBoardSeq, isolation, matchedAgentIdByAuditKey };
}

function selectScope(brainRoot, conversationId, focusId) {
  const index = buildConversationIndex(brainRoot);
  const ranked = index.topIds
    .map((id) => ({ id, mtimeMs: conversationMtimeMs(brainRoot, id) }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_CONVERSATIONS);

  let selectedId = null;
  if (conversationId) {
    const convDir = resolveConversationRoot(brainRoot, conversationId);
    if (!fs.existsSync(convDir)) {
      const err = new Error("Conversation not found.");
      err.code = "CONVERSATION_NOT_FOUND";
      throw err;
    }
    selectedId = conversationId;
  } else if (
    focusId &&
    isSafeConversationId(focusId) &&
    canOpenLocalConversation(brainRoot, focusId)
  ) {
    selectedId = focusId;
  } else {
    for (const item of ranked) {
      const convDir = resolveConversationRoot(brainRoot, item.id);
      if (fs.existsSync(resolveContainedPath(convDir, "workflow", "state.json"))) {
        selectedId = item.id;
        break;
      }
    }
    if (!selectedId) selectedId = ranked[0]?.id || null;
  }

  return { index, ranked, selectedId };
}

function appendConversationFingerprintParts(
  parts,
  { brainRoot, jobsRoot, conversationId, subagents, swarmMembers, presence, archiveId = null, versionTag = null }
) {
  parts.push(`ver:${versionTag || ""}`);
  parts.push(`selArch:${archiveId || "live"}`);
  const resolvedPresence = presence || inspectConversationWorkflowPresence(brainRoot, conversationId);
  parts.push(
    `presence:${resolvedPresence.convExists}:${resolvedPresence.hasWorkflow}:${resolvedPresence.hasStateFile}:${resolvedPresence.hasPlanFile}:${resolvedPresence.preCommitResetName || "none"}`
  );
  if (!resolvedPresence.convExists) return;

  const convDir = resolveConversationRoot(brainRoot, conversationId);
  const workflowDir = resolveContainedPath(convDir, "workflow");
  const archiveDir = resolveContainedPath(workflowDir, "archive");
  const statePath = resolveContainedPath(workflowDir, "state.json");
  const convTranscriptPath = resolveContainedPath(convDir, ".system_generated", "logs", "transcript.jsonl");
  const state = resolvedPresence.state || normalizeState({});
  const preCommitResetName = resolvedPresence.preCommitResetName;
  const fallbackDir = resolvePreCommitFallbackDir(workflowDir, preCommitResetName);
  const planPath = resolveArtifactInRoot(workflowDir, "plan.md", fallbackDir);

  parts.push(`ctrans:${statKey(statOf(convTranscriptPath))}`);
  parts.push(`wfdir:${statKey(statOf(workflowDir))}:${statKey(statOf(archiveDir))}`);
  parts.push(`resetView:${preCommitResetName || "none"}`);
  parts.push(`state:${statKey(statOf(statePath))}`);
  parts.push(`plan:${planPath || ""}:${statKey(statOf(planPath))}`);

  const committedArchives = listCommittedArchiveEntries(workflowDir, state).slice(0, 30);
  for (const a of committedArchives) {
    parts.push(`arch:${a.archiveId}:${a.statKey}`);
  }

  if (archiveId) {
    const resolvedArch = resolveCommittedArchiveEntry(workflowDir, archiveId);
    const targetArchiveDir = resolvedArch?.dir || null;
    const archStatePath = resolvedArch?.statePath || null;
    const archPlanPath = resolvedArch?.planPath || null;
    parts.push(
      `selArchDir:${statKey(statOf(targetArchiveDir))}:${statKey(statOf(archStatePath))}:${statKey(statOf(archPlanPath))}`
    );
    if (archStatePath && targetArchiveDir) {
      let archState = null;
      try {
        archState = normalizeState(JSON.parse(fs.readFileSync(archStatePath, "utf8")));
      } catch {
        archState = null;
      }
      if (archState) {
        const { validReviews: archReviews } = resolveValidatedReviewsInRoot(
          targetArchiveDir,
          archState.reviews,
          null
        );
        for (const { rec, reviewPath } of archReviews) {
          parts.push(`selArchRev:${rec.key}:${reviewPath}:${statKey(statOf(reviewPath))}`);
        }
      }
    }
  }

  const swarmDir = resolveContainedPath(convDir, ".system_generated", "swarm");
  parts.push(
    `swarm:${statKey(statOf(resolveContainedPath(swarmDir, "members.json")))}:${statKey(statOf(resolveContainedPath(swarmDir, "plan.json")))}:${statKey(statOf(resolveContainedPath(swarmDir, "board.jsonl")))}:${statKey(statOf(resolveContainedPath(swarmDir, "swarm.json")))}`
  );

  const subDir = resolveContainedPath(convDir, ".system_generated", "subagents");
  const subFiles = readDirEntriesIfExists(subDir)
    .filter((e) => !e.isSymbolicLink() && e.isFile() && e.name.endsWith(".json"))
    .map((e) => e.name)
    .sort();
  for (const name of subFiles) {
    const p = resolveContainedPath(subDir, name);
    parts.push(`submeta:${name}:${statKey(statOf(p))}`);
  }

  for (const [key, a] of Object.entries(state.activeAudits).sort(([ka], [kb]) => ka.localeCompare(kb))) {
    parts.push(`auditLive:${key}:${a?.runId || ""}:${a?.status || ""}:${a?.jobId || ""}:${isAuditEntryLive(a, jobsRoot)}`);
    if (a?.jobId && JOB_ID_RE.test(a.jobId) && jobsRoot) {
      const metaPath = resolveContainedPath(jobsRoot, a.jobId, "meta.json");
      const meta = readTransientJsonCached(metaPath);
      parts.push(
        `auditJob:${a.jobId}:${meta?.status || ""}:${meta?.phase || ""}:${statKey(statOf(metaPath))}:${statKey(statOf(resolveContainedPath(jobsRoot, a.jobId, "codex.log")))}:${statKey(statOf(resolveContainedPath(jobsRoot, a.jobId, "output.txt")))}`
      );
    }
  }

  const { validReviews } = resolveValidatedReviewsInRoot(workflowDir, state.reviews, fallbackDir);
  const validReviewRecs = validReviews.map((v) => v.rec);
  for (const { rec, reviewPath } of validReviews) {
    parts.push(
      `rev:${rec.key}:${rec.jobId || ""}:${rec.destination?.providerId || ""}:${rec.destination?.model || ""}:${rec.destination?.effort || ""}:${rec.destination?.engine || ""}:${reviewPath}:${statKey(statOf(reviewPath))}`
    );
  }

  const childIds = new Set();
  for (const s of subagents) {
    childIds.add(s.conversationId);
  }
  if (swarmMembers?.members) {
    for (const m of Object.values(swarmMembers.members)) {
      if (m && m.role !== "coordinator" && isSafeConversationId(m.conversation_id)) {
        childIds.add(m.conversation_id);
      }
    }
  }
  const mutatedCandidates = new Map();
  for (const childId of [...childIds].sort()) {
    const childConvDir = resolveConversationRoot(brainRoot, childId);
    const childDirStatKey = statKey(statOf(childConvDir));
    const tPath = resolveContainedPath(childConvDir, ".system_generated", "logs", "transcript.jsonl");
    const audit = findCorrelatedAudit(state, childId);
    const review = findCorrelatedReview(validReviewRecs, childId, audit);
    const tr = parseTranscript(tPath);
    const effectiveJobId = audit?.jobId || review?.jobId || tr.codexJobId || null;
    parts.push(
      `ag:${childId}:${childDirStatKey}:${isAuditEntryLive(audit, jobsRoot)}:${effectiveJobId || ""}:${audit?.route?.providerId || ""}:${audit?.route?.model || ""}:${audit?.route?.effort || ""}:${audit?.route?.engine || ""}:${statKey(statOf(tPath))}`
    );
    for (const mp of tr.mutatedPaths) {
      mutatedCandidates.set(canonicalFileKey(mp), mp);
    }
    if (effectiveJobId && JOB_ID_RE.test(effectiveJobId) && jobsRoot) {
      const metaPath = resolveContainedPath(jobsRoot, effectiveJobId, "meta.json");
      const meta = readTransientJsonCached(metaPath);
      parts.push(
        `job:${effectiveJobId}:${meta?.providerId || ""}:${meta?.model || ""}:${meta?.effort || ""}:${meta?.engine || ""}:${statKey(statOf(metaPath))}:${statKey(statOf(resolveContainedPath(jobsRoot, effectiveJobId, "codex.log")))}:${statKey(statOf(resolveContainedPath(jobsRoot, effectiveJobId, "output.txt")))}`
      );
      if (meta && Array.isArray(meta.modifiedFiles)) {
        const jobCwd = meta.cwd ? path.resolve(meta.cwd) : null;
        for (const rawPath of meta.modifiedFiles) {
          const resolved = resolveToolPath(rawPath, jobCwd);
          if (resolved) mutatedCandidates.set(canonicalFileKey(resolved), resolved);
        }
      }
    }
  }
  for (const key of [...mutatedCandidates.keys()].sort()) {
    const p = mutatedCandidates.get(key);
    parts.push(`mut:${p}:${statKey(statOf(p))}`);
  }
}

function computeConversationFingerprint(
  brainRoot,
  jobsRoot,
  conversationId,
  resolvedCtx,
  presence = null,
  { archiveId = null, versionTag = null } = {}
) {
  const parts = [
    `conv:${conversationId}`,
    `settings:${statKey(statOf(resolvedCtx.workflowSettingsPath))}:${statKey(statOf(path.join(resolvedCtx.storeDir, "provider.tx.json")))}`
  ];
  const resolvedPresence = presence || inspectConversationWorkflowPresence(brainRoot, conversationId);
  let subagents = [];
  let swarmMembers = null;
  if (resolvedPresence.convExists) {
    const convDir = resolveConversationRoot(brainRoot, conversationId);
    subagents = readSubagentRecords(brainRoot, conversationId);
    swarmMembers = readTransientJsonCached(
      resolveContainedPath(convDir, ".system_generated", "swarm", "members.json")
    );
  }
  appendConversationFingerprintParts(parts, {
    brainRoot,
    jobsRoot,
    conversationId,
    subagents,
    swarmMembers,
    presence: resolvedPresence,
    archiveId,
    versionTag
  });
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

function computeScopeFingerprint(brainRoot, jobsRoot, scope, ctx) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const { index, ranked, selectedId } = scope;
  const parts = [
    `sel:${selectedId || "none"}`,
    `top:${ranked.map((r) => r.id).join(",")}`,
    `settings:${statKey(statOf(resolvedCtx.workflowSettingsPath))}:${statKey(statOf(path.join(resolvedCtx.storeDir, "provider.tx.json")))}`
  ];

  for (const { id } of ranked) {
    const rConvDir = resolveConversationRoot(brainRoot, id);
    parts.push(
      `c:${id}:${statKey(statOf(resolveContainedPath(rConvDir, "workflow", "state.json")))}:${statKey(statOf(resolveContainedPath(rConvDir, ".system_generated", "logs", "transcript.jsonl")))}:${statKey(statOf(resolveContainedPath(rConvDir, ".system_generated", "swarm", "members.json")))}:${statKey(statOf(resolveContainedPath(rConvDir, ".system_generated", "swarm", "plan.json")))}`
    );
  }

  if (selectedId) {
    appendConversationFingerprintParts(parts, {
      brainRoot,
      jobsRoot,
      conversationId: selectedId,
      subagents: index.subagentsByParent.get(selectedId) || [],
      swarmMembers: index.swarmByParent.get(selectedId) || null,
      presence: null
    });
  }

  return crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

export function parsePlanInsights(content) {
  const { title, sections } = extractMarkdownOutline(String(content ?? ""));
  return { title, sections };
}

function parseBracketMetaLine(rawBody) {
  const pairs = {};
  for (const part of rawBody.split("|")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim().toLowerCase();
    const v = part.slice(eqIdx + 1).trim();
    if (k && v) pairs[k] = v;
  }
  return pairs;
}

const FINDINGS_HEADING_RE =
  /^#{1,4}\s+.*(?:finding|issue|defect|bug|risk|problem|bloat|defensive|gap|remaining|审查发现|发现|问题|缺陷|风险)/i;
const BOLD_BULLET_RE = /^(?:[-*+]|\d+\.)\s+\*\*(.+?)\*\*[\s:：-]*(.*)$/;
const CODE_BULLET_RE = /^(?:[-*+]|\d+\.)\s+\`([^`\n]+)\`(?:\s*[—:\-：]+\s*(.+))?$/;

export function parseReviewInsights(content, _rec = {}) {
  const normalized = String(content ?? "").replace(/\r\n?/g, "\n");
  const meta = {
    provider: null,
    model: null,
    effort: null,
    elapsed: null,
    tokens: null,
    policy: null,
    roundLabel: null,
    nextAction: null,
    severity: null,
    escalation: null
  };

  const lines = normalized.split("\n");
  let bodyStart = 0;
  let inspectedHeaders = 0;
  while (bodyStart < lines.length && inspectedHeaders < 6) {
    const trimmed = lines[bodyStart].trim();
    if (!trimmed) {
      bodyStart++;
      continue;
    }
    const mwMatch = /^\[my-workflow\s*\|([^\]]+)\]$/i.exec(trimmed);
    if (mwMatch) {
      const pairs = parseBracketMetaLine(mwMatch[1]);
      if (pairs.policy) meta.policy = pairs.policy;
      if (pairs.round) meta.roundLabel = pairs.round;
      if (pairs.next) meta.nextAction = pairs.next;
      if (pairs.severity) meta.severity = pairs.severity;
      if (pairs.escalation) meta.escalation = pairs.escalation;
      bodyStart++;
      inspectedHeaders++;
      continue;
    }
    const codexMatch = /^\[codex(?:\s+\w+)?\s*\|([^\]]+)\]$/i.exec(trimmed);
    if (codexMatch) {
      const pairs = parseBracketMetaLine(codexMatch[1]);
      if (pairs.provider) meta.provider = pairs.provider;
      if (pairs.model) meta.model = pairs.model;
      if (pairs.effort) meta.effort = pairs.effort;
      if (pairs.elapsed) meta.elapsed = pairs.elapsed;
      if (pairs.tokens) meta.tokens = pairs.tokens;
      bodyStart++;
      inspectedHeaders++;
      continue;
    }
    break;
  }

  let bodySlice = lines.slice(bodyStart);
  while (bodySlice.length > 0 && !bodySlice[bodySlice.length - 1].trim()) {
    bodySlice.pop();
  }
  if (bodySlice.length > 0 && /^`?VERDICT:\s*(?:PASS|REVISE)`?$/i.test(bodySlice[bodySlice.length - 1].trim())) {
    bodySlice.pop();
  }
  while (bodySlice.length > 0 && !bodySlice[bodySlice.length - 1].trim()) {
    bodySlice.pop();
  }
  if (bodySlice.length > 0 && SEVERITY_SUMMARY_RE.test(bodySlice[bodySlice.length - 1].trim())) {
    bodySlice.pop();
  }
  bodySlice = bodySlice.filter((line) => !SEVERITY_SUMMARY_RE.test(line.trim()));
  const cleanBody = bodySlice.join("\n").trim();
  const bodyLines = cleanBody ? cleanBody.split("\n") : [];

  const findings = [];
  let fenceChar = "";
  let fenceLen = 0;
  let inFindingsSection = false;
  let leadSummary = "";

  for (const rawLine of bodyLines) {
    const trimmed = rawLine.trim();
    if (fenceChar) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch && !(fenceMatch[1][0] === "`" && fenceMatch[2].includes("`"))) {
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      continue;
    }
    if (!trimmed) continue;
    if (SEVERITY_SUMMARY_RE.test(trimmed)) continue;

    if (/^#{1,4}\s+/.test(trimmed)) {
      inFindingsSection = FINDINGS_HEADING_RE.test(trimmed);
    }

    const sevMatch = SEVERITY_LINE_RE.exec(trimmed);
    if (sevMatch) {
      const title = compactLine(sevMatch[2].replace(/\*\*/g, "").replace(/`/g, ""), 140);
      if (title) {
        findings.push({ severity: normalizeSeverity(sevMatch[1]), title });
      }
      continue;
    }

    if (inFindingsSection) {
      const boldMatch = BOLD_BULLET_RE.exec(trimmed);
      if (boldMatch) {
        const combined = boldMatch[2] ? `${boldMatch[1]}: ${boldMatch[2]}` : boldMatch[1];
        const title = compactLine(combined.replace(/\*\*/g, "").replace(/`/g, ""), 140);
        if (title) {
          findings.push({ severity: "ISSUE", title });
        }
        continue;
      }
      const codeMatch = CODE_BULLET_RE.exec(trimmed);
      if (codeMatch) {
        const combined = codeMatch[2] ? `${codeMatch[1]} — ${codeMatch[2]}` : codeMatch[1];
        const title = compactLine(combined.replace(/\*\*/g, "").replace(/`/g, ""), 140);
        if (title) {
          findings.push({ severity: "ISSUE", title });
        }
        continue;
      }
    }

    if (
      !leadSummary &&
      !/^#{1,4}\s+/.test(trimmed) &&
      !/^(?:---+|===+|\*\*\*+)$/.test(trimmed) &&
      !/^`?VERDICT:\s*(?:PASS|REVISE)`?$/i.test(trimmed) &&
      !SEVERITY_SUMMARY_RE.test(trimmed)
    ) {
      leadSummary = compactLine(
        trimmed.replace(/^[-*+]\s+/, "").replace(/\*\*/g, "").replace(/`/g, ""),
        180
      );
    }
  }

  if (!leadSummary && findings.length > 0) {
    leadSummary = findings[0].title;
  }

  return { meta, leadSummary, findings, cleanBody };
}

function buildDigest(workflow, agentsWithInternals, reviews) {
  const activeAgents = agentsWithInternals
    .filter((a) => a.group === "active")
    .map((a) => ({
      agentId: a.agentId,
      name: a.name,
      roleLabel: a.roleLabel,
      liveAction: a.liveAction
    }));
  const currentAgentCount = agentsWithInternals.filter(
    (a) => a.group === "active" || a.group === "current"
  ).length;
  const archivedAgentCount = agentsWithInternals.filter((a) => a.group === "archived").length;

  const planReviews = reviews.filter((r) => r.mode === "plan").sort((a, b) => a.round - b.round);
  const codeReviews = reviews.filter((r) => r.mode === "code").sort((a, b) => a.round - b.round);

  const summarizeLatestReview = (sortedReviews) => {
    const latest = sortedReviews.length > 0 ? sortedReviews[sortedReviews.length - 1] : null;
    const sc = latest?.severityCounts ?? null;
    const hasSc = sc !== null && typeof sc === "object";
    const latestFindingsCount = hasSc
      ? (Number(sc.CRITICAL) || 0) +
        (Number(sc.HIGH) || 0) +
        (Number(sc.MEDIUM) || 0) +
        (Number(sc.LOW) || 0)
      : latest
        ? latest.findings.length
        : 0;
    const latestBlockingCount = hasSc
      ? (Number(sc.CRITICAL) || 0) + (Number(sc.HIGH) || 0) + (Number(sc.MEDIUM) || 0)
      : null;
    return {
      roundCount: sortedReviews.length,
      latestSeverityCounts: hasSc ? sc : null,
      latestFindingsCount,
      latestBlockingCount,
      latestVerdict: latest ? latest.verdict : null
    };
  };
  const planLatest = summarizeLatestReview(planReviews);
  const codeLatest = summarizeLatestReview(codeReviews);

  const swarmWorkers = agentsWithInternals.filter(
    (a) => a.kind === "swarm" && a._isCurrentSwarmWorker
  );
  const swarmTouchedMap = new Map();
  for (const w of swarmWorkers) {
    for (const p of w._allTouchedPaths) {
      const k = canonicalFileKey(p);
      if (!swarmTouchedMap.has(k)) swarmTouchedMap.set(k, p);
    }
  }
  const allSwarmTouched = [...swarmTouchedMap.values()];

  return {
    activeAgents,
    currentAgentCount,
    archivedAgentCount,
    planSummary: {
      badge: workflow.planBadge,
      verdictTrail: planReviews.map((r) => r.verdict).filter(Boolean),
      totalFindings: planReviews.reduce((sum, r) => sum + r.findings.length, 0),
      ...planLatest,
      targetTab: planReviews.length > 0 ? "reviews" : "plan"
    },
    swarmSummary: {
      totalWorkers: swarmWorkers.length,
      completedWorkers: swarmWorkers.filter((w) => w.outcome === "completed").length,
      runningWorkers: swarmWorkers.filter((w) => w.outcome === "running").length,
      errorWorkers: swarmWorkers.filter((w) => w.outcome === "error").length,
      touchedFiles: allSwarmTouched.slice(0, 6),
      touchedFileCount: allSwarmTouched.length,
      targetTab: "agents"
    },
    codeSummary: {
      badge: workflow.codeBadge,
      verdictTrail: codeReviews.map((r) => r.verdict).filter(Boolean),
      ...codeLatest,
      targetTab: "reviews"
    }
  };
}

function stripAgentInternals(agent) {
  const { _workspaceUris, _belongsToCurrentRun, _isCurrentSwarmWorker, _allTouchedPaths, ...pub } = agent;
  return pub;
}

function buildLiveAuditSummary(state, jobsRoot, matchedAgentIdByAuditKey) {
  const candidates = Object.entries(state.activeAudits || {})
    .filter(([, a]) => a && ACTIVE_AUDIT_STATUSES.has(a.status))
    .map(([key, a]) => ({ key, entry: a, isLive: isAuditEntryLive(a, jobsRoot) }))
    .filter((c) => c.isLive || c.entry.status === "cancelling");
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    return String(b.entry.startedAt || "").localeCompare(String(a.entry.startedAt || ""));
  });
  const { key, entry, isLive } = candidates[0];
  const job = entry.jobId && JOB_ID_RE.test(entry.jobId) ? readCodexJob(jobsRoot, entry.jobId) : null;
  const mode = entry.mode === "code" ? "code" : "plan";
  const round = Number.isInteger(entry.round) ? entry.round : 1;
  const model = job?.model || entry.route?.model || null;
  const effort = job?.effort || entry.route?.effort || null;
  const providerLabel = job?.providerLabel || entry.route?.providerLabel || entry.route?.providerId || null;
  const modelLabel = [providerLabel, model, effort].filter(Boolean).join(" · ") || null;
  return {
    key,
    auditKey: key,
    runId: entry.runId || null,
    agentId: matchedAgentIdByAuditKey.get(key) || `audit_${mode}_r${round}`,
    mode,
    round,
    status: entry.status,
    isLive,
    startedAt: entry.startedAt || null,
    phase:
      entry.status === "cancelling"
        ? isLive
          ? "正在中止审查…"
          : "待完成中止确认"
        : job?.phase || "running",
    liveActivity:
      entry.status === "cancelling"
        ? isLive
          ? "正在中止审查…"
          : "进程已退出，点击重试完成中止"
        : job?.liveActivity || "",
    jobId: entry.jobId || null,
    model,
    effort,
    providerLabel,
    modelLabel,
    canCancel: Boolean(
      (isLive || entry.status === "cancelling") &&
      entry.runId &&
      ACTIVE_AUDIT_STATUSES.has(entry.status) &&
      job?.phase !== "integrating staged changes"
    )
  };
}

function buildReviewsAndInsights(validReviews) {
  const reviews = [];
  const reviewInsightsByKey = new Map();
  for (const { rec, reviewPath } of validReviews) {
    const revStat = statOf(reviewPath);
    const totalBytes = Math.max(0, revStat.size);
    const truncated = revStat.size > MAX_VIEWER_BYTES;
    const content = revStat.size > 0 ? readHeadText(reviewPath, MAX_VIEWER_BYTES) : "";
    const insights = parseReviewInsights(content, rec);
    reviewInsightsByKey.set(rec.key, insights);
    reviews.push({
      key: rec.key,
      mode: rec.mode,
      round: rec.round,
      verdict: rec.verdict ?? null,
      severityCounts: rec.severityCounts ?? null,
      updatedAt: rec.updatedAt,
      sessionId: rec.sessionId ?? null,
      jobId: rec.jobId ?? null,
      path: revStat.size >= 0 ? reviewPath : null,
      shortPath: rec.file,
      truncated,
      totalBytes,
      content,
      meta: insights.meta,
      leadSummary: insights.leadSummary,
      findings: insights.findings,
      cleanBody: insights.cleanBody
    });
  }
  return { reviews, reviewInsightsByKey };
}

function readPlanFromPath(planPath, shortPathLabel) {
  const planStat = statOf(planPath);
  if (planStat.size >= 0) {
    const content = readHeadText(planPath, MAX_VIEWER_BYTES);
    const { title, sections } = parsePlanInsights(content);
    return {
      exists: true,
      path: planPath,
      shortPath: shortPathLabel,
      title,
      updatedAt: new Date(planStat.mtime).toISOString(),
      truncated: planStat.size > MAX_VIEWER_BYTES,
      totalBytes: Math.max(0, planStat.size),
      sections,
      content
    };
  }
  return {
    exists: false,
    path: null,
    shortPath: null,
    title: "",
    updatedAt: null,
    truncated: false,
    totalBytes: 0,
    sections: [],
    content: ""
  };
}

function readSnapshotFromScope(brainRoot, jobsRoot, scope, workflowSettings, ctx = undefined) {
  const { index, ranked, selectedId } = scope;

  if (!selectedId) {
    const emptyWorkflow = buildWorkflowSummary(normalizeState({}), workflowSettings);
    return {
      generatedAt: new Date().toISOString(),
      selectedConversationId: null,
      readOnlyArchive: false,
      selectedArchiveId: null,
      archives: [],
      liveAudit: null,
      conversations: [],
      workflow: emptyWorkflow,
      digest: buildDigest(emptyWorkflow, [], []),
      agents: [],
      swarm: null,
      plan: {
        exists: false,
        path: null,
        shortPath: null,
        title: "",
        updatedAt: null,
        truncated: false,
        totalBytes: 0,
        sections: [],
        content: ""
      },
      reviews: [],
      appearance: { ...workflowSettings.appearance }
    };
  }

  const state = readAuthoritativeState(brainRoot, selectedId) || normalizeState({});
  const preCommitResetName = findPreCommitResetName(brainRoot, selectedId, state);
  const workflowDir = resolveConversationWorkflowDir(brainRoot, selectedId);
  const fallbackDir = resolvePreCommitFallbackDir(workflowDir, preCommitResetName);
  const { validReviews, reviewPathByKey } = resolveValidatedReviewsInRoot(
    workflowDir,
    state.reviews,
    fallbackDir
  );
  const validReviewRecs = validReviews.map((v) => v.rec);
  const validatedState = { ...state, reviews: validReviewRecs };
  const workflow = buildWorkflowSummary(validatedState, workflowSettings);
  // Read fresh subagent & swarm descriptors inside the [preEtag, postEtag] window.
  const subagents = readSubagentRecords(brainRoot, selectedId);
  const swarmBundle = readSwarmBundle(brainRoot, selectedId);

  const { reviews, reviewInsightsByKey } = buildReviewsAndInsights(validReviews);
  const { agents: agentsWithInternals, runStartBoardSeq, isolation, matchedAgentIdByAuditKey } =
    collectConversationAgents(
      brainRoot,
      jobsRoot,
      validatedState,
      subagents,
      swarmBundle,
      { reviewInsightsByKey, reviewPathByKey, validReviewRecs, workflowSettings, ctx }
    );
  const currentSwarmWorkers = agentsWithInternals.filter((a) => a.kind === "swarm" && a._isCurrentSwarmWorker);
  const currentSwarmConvIdSet = new Set(currentSwarmWorkers.map((w) => w.conversationId));
  const agents = agentsWithInternals.map((agent) => ({
    ...stripAgentInternals(agent),
    swarmRunId: currentSwarmConvIdSet.has(agent.conversationId) ? isolation.swarmRunId : null,
    canOpenConversation: Boolean(agent.conversationId && canOpenLocalConversation(brainRoot, agent.conversationId))
  }));

  const planPath = resolveArtifactInRoot(workflowDir, "plan.md", fallbackDir);
  const plan = readPlanFromPath(planPath, "workflow/plan.md");

  let swarm = null;
  if (swarmBundle) {
    const isExternalCoding = isolation.effectiveCodingKind === "external_provider";
    const isCurrentRun =
      currentSwarmWorkers.length > 0 ||
      isolation.hasStartupSignal ||
      (isolation.useBoundary
        ? Boolean(isolation.swarmIsCurrentRun)
        : !isExternalCoding && agentsWithInternals.some((a) => a.kind === "swarm" && a._belongsToCurrentRun));
    const shouldReturnSwarm = isolation.useBoundary
      ? isCurrentRun
      : !isExternalCoding || currentSwarmWorkers.length > 0;
    if (shouldReturnSwarm) {
      const boardSource = isolation.useBoundary ? isolation.visibleBoardEntries : swarmBundle.allEntries;
      swarm = {
        title: swarmBundle.membersJson?.title || swarmBundle.planJson?.goal?.title || "Swarm",
        goalTitle: swarmBundle.planJson?.goal?.title || swarmBundle.membersJson?.title || "",
        goalLine: swarmBundle.planJson?.goal?.line || "",
        isCurrentRun,
        runId: isolation.swarmRunId,
        isStarting: currentSwarmWorkers.length === 0 && isolation.hasStartupSignal,
        memberConvIds: currentSwarmWorkers.map((w) => w.conversationId),
        memberAgentIds: currentSwarmWorkers.map((w) => w.agentId),
        startupMilestones: isolation.startupMilestones,
        milestones: boardSource
          .filter((e) => e.seq >= runStartBoardSeq && !e.isBrief && e.text.trim())
          .slice(-8)
          .map((e) => ({ seq: e.seq, agent: e.agent, summary: e.preview, time: e.time })),
        boardTail: boardSource
          .slice(-MAX_BOARD_TAIL)
          .map(({ seq, agent, text, time, kind, isBrief, preview }) => ({
            seq,
            agent,
            text,
            time,
            kind,
            isBrief,
            preview
          }))
      };
    }
  }

  const selectedSwarmIsCurrent = Boolean(swarm?.isCurrentRun);
  const conversations = ranked.map(({ id, mtimeMs }) => {
    const wfState = id === selectedId ? state : readAuthoritativeState(brainRoot, id);
    const summary = id === selectedId ? workflow : wfState ? buildWorkflowSummary(wfState, workflowSettings) : null;
    const swMembers = index.swarmByParent.get(id) || null;
    const title =
      id === selectedId
        ? conversationTitle(brainRoot, id, swMembers, {
            planTitle: plan.title,
            swarmIsCurrentRun: selectedSwarmIsCurrent
          })
        : conversationTitle(brainRoot, id, swMembers, {
            swarmIsCurrentRun: isSwarmCurrentRunFromBoundary(wfState, swMembers)
          });
    return {
      id,
      title,
      updatedAt: wfState?.updatedAt || new Date(mtimeMs).toISOString(),
      stepNumber: summary ? summary.stepNumber : 0,
      stageLabel: summary ? summary.stageLabel : "未启用工作流",
      isRunning: summary ? summary.isRunning : false
    };
  });

  const digest = buildDigest(workflow, agentsWithInternals, reviews);
  const archives = listConversationArchives(brainRoot, selectedId, state);
  const liveAudit = buildLiveAuditSummary(validatedState, jobsRoot, matchedAgentIdByAuditKey);

  return {
    generatedAt: new Date().toISOString(),
    selectedConversationId: selectedId,
    readOnlyArchive: false,
    selectedArchiveId: null,
    archives,
    liveAudit,
    conversations,
    workflow,
    digest,
    agents,
    swarm,
    plan,
    reviews,
    appearance: { ...workflowSettings.appearance }
  };
}

function readArchivedConversationSnapshot(
  brainRoot,
  conversationId,
  archiveId,
  presenceState,
  workflowSettings
) {
  const workflowDir = resolveConversationWorkflowDir(brainRoot, conversationId);
  const archiveEntry = resolveCommittedArchiveEntry(workflowDir, archiveId);
  if (!archiveEntry) {
    const err = new Error(`Archive "${archiveId}" not found.`);
    err.code = "ARCHIVE_NOT_FOUND";
    throw err;
  }
  const targetArchiveDir = archiveEntry.dir;
  const archivedState = archiveEntry.statePath
    ? normalizeState(JSON.parse(fs.readFileSync(archiveEntry.statePath, "utf8")))
    : normalizeState({});
  // Strict archive-root isolation: fallbackDir is always null.
  const { validReviews } = resolveValidatedReviewsInRoot(
    targetArchiveDir,
    archivedState.reviews,
    null
  );
  const validReviewRecs = validReviews.map((v) => v.rec);
  const workflow = buildWorkflowSummary({ ...archivedState, reviews: validReviewRecs }, workflowSettings);
  const { reviews } = buildReviewsAndInsights(validReviews);
  const plan = readPlanFromPath(
    archiveEntry.planPath,
    `workflow/archive/${archiveId}/plan.md`
  );
  const archives = listConversationArchives(brainRoot, conversationId, presenceState);
  const title = conversationTitle(brainRoot, conversationId, null, {
    planTitle: plan.title,
    swarmIsCurrentRun: false
  });
  const updatedAt = archivedState.updatedAt || new Date(archiveEntry.dirStat.mtimeMs).toISOString();
  const conversations = [
    {
      id: conversationId,
      title,
      updatedAt,
      stepNumber: workflow.stepNumber,
      stageLabel: workflow.stageLabel,
      isRunning: false
    }
  ];
  const digest = buildDigest(workflow, [], reviews);

  return {
    generatedAt: new Date().toISOString(),
    selectedConversationId: conversationId,
    readOnlyArchive: true,
    selectedArchiveId: archiveId,
    archives,
    liveAudit: null,
    conversations,
    workflow,
    digest,
    agents: [],
    swarm: null,
    plan,
    reviews,
    appearance: { ...workflowSettings.appearance }
  };
}

export function buildConversationWorkflowSnapshot({
  brainRoot,
  jobsRoot,
  conversationId,
  etag = null,
  archiveId = null,
  versionTag = null,
  workflowSettingsPath,
  ctx = null
} = {}) {
  if (!isSafeConversationId(conversationId)) {
    throw containmentError("Invalid conversationId.");
  }
  const normalizedArchiveId =
    typeof archiveId === "string" && archiveId.trim() ? archiveId.trim() : null;
  if (normalizedArchiveId && !isSafeArchiveId(normalizedArchiveId)) {
    const err = new Error("Invalid archiveId.");
    err.code = "INVALID_ARCHIVE_ID";
    throw err;
  }
  const resolvedCtx = resolveRuntimeContext({
    ...(ctx || {}),
    ...(brainRoot ? { brainRoot } : {}),
    ...(workflowSettingsPath ? { workflowSettingsPath } : {})
  });
  const resolvedBrainRoot = resolvedCtx.brainRoot;
  const resolvedJobsRoot = jobsRoot ? path.resolve(jobsRoot) : path.join(resolvedCtx.storeDir, "jobs");
  const convDir = resolveConversationRoot(resolvedBrainRoot, conversationId);

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const prePresence = inspectConversationWorkflowPresence(resolvedBrainRoot, conversationId);
      const preEtag = computeConversationFingerprint(
        resolvedBrainRoot,
        resolvedJobsRoot,
        conversationId,
        resolvedCtx,
        prePresence,
        { archiveId: normalizedArchiveId, versionTag }
      );

      if (normalizedArchiveId) {
        const wfDir = resolveConversationWorkflowDir(resolvedBrainRoot, conversationId);
        if (!resolveCommittedArchiveEntry(wfDir, normalizedArchiveId)) {
          const err = new Error(`Archive "${normalizedArchiveId}" not found.`);
          err.code = "ARCHIVE_NOT_FOUND";
          throw err;
        }
        if (etag && etag === preEtag && attempt === 0) {
          return {
            conversationId,
            hasWorkflow: true,
            unchanged: true,
            etag: preEtag,
            readOnlyArchive: true,
            selectedArchiveId: normalizedArchiveId
          };
        }
        const workflowSettings = readWorkflowSettings(resolvedCtx);
        const archivedSnapshot = readArchivedConversationSnapshot(
          resolvedBrainRoot,
          conversationId,
          normalizedArchiveId,
          prePresence.state,
          workflowSettings
        );
        const postPresence = inspectConversationWorkflowPresence(resolvedBrainRoot, conversationId);
        const postEtag = computeConversationFingerprint(
          resolvedBrainRoot,
          resolvedJobsRoot,
          conversationId,
          resolvedCtx,
          postPresence,
          { archiveId: normalizedArchiveId, versionTag }
        );
        if (preEtag === postEtag) {
          return { conversationId, hasWorkflow: true, etag: postEtag, ...archivedSnapshot };
        }
        continue;
      }

      if (etag && etag === preEtag && attempt === 0) {
        return prePresence.hasWorkflow
          ? { conversationId, hasWorkflow: true, unchanged: true, etag: preEtag }
          : { conversationId, hasWorkflow: false, reason: "no_workflow", unchanged: true, etag: preEtag };
      }

      if (!prePresence.hasWorkflow) {
        const workflowSettings = readWorkflowSettings(resolvedCtx);
        const postPresence = inspectConversationWorkflowPresence(resolvedBrainRoot, conversationId);
        const postEtag = computeConversationFingerprint(
          resolvedBrainRoot,
          resolvedJobsRoot,
          conversationId,
          resolvedCtx,
          postPresence,
          { archiveId: null, versionTag }
        );
        if (preEtag === postEtag) {
          return {
            conversationId,
            hasWorkflow: false,
            reason: "no_workflow",
            etag: postEtag,
            appearance: { ...workflowSettings.appearance }
          };
        }
        continue;
      }

      const workflowSettings = readWorkflowSettings(resolvedCtx);
      const mtimeMs = conversationMtimeMs(resolvedBrainRoot, conversationId);
      const swarmMembers = readTransientJsonCached(
        resolveContainedPath(convDir, ".system_generated", "swarm", "members.json")
      );
      const swarmByParent = swarmMembers ? new Map([[conversationId, swarmMembers]]) : new Map();
      const singleScope = {
        index: { swarmByParent },
        ranked: [{ id: conversationId, mtimeMs }],
        selectedId: conversationId
      };
      const snapshot = readSnapshotFromScope(resolvedBrainRoot, resolvedJobsRoot, singleScope, workflowSettings, resolvedCtx);
      const postPresence = inspectConversationWorkflowPresence(resolvedBrainRoot, conversationId);
      const postEtag = computeConversationFingerprint(
        resolvedBrainRoot,
        resolvedJobsRoot,
        conversationId,
        resolvedCtx,
        postPresence,
        { archiveId: null, versionTag }
      );
      if (preEtag === postEtag) {
        return { conversationId, hasWorkflow: true, etag: postEtag, ...snapshot };
      }
    } catch (err) {
      if (err?.code === "CONCURRENT_SNAPSHOT_CHANGE") {
        continue;
      }
      throw err;
    }
  }

  throw new Error("Snapshot inputs changed concurrently across repeated read attempts.");
}

export function buildWorkflowSnapshot({
  brainRoot,
  jobsRoot,
  conversationId = null,
  focusId = null,
  etag = null,
  workflowSettingsPath,
  ctx = null
} = {}) {
  const resolvedCtx = resolveRuntimeContext({
    ...(ctx || {}),
    ...(brainRoot ? { brainRoot } : {}),
    ...(workflowSettingsPath ? { workflowSettingsPath } : {})
  });
  const resolvedBrainRoot = resolvedCtx.brainRoot;
  const resolvedJobsRoot = jobsRoot ? path.resolve(jobsRoot) : path.join(resolvedCtx.storeDir, "jobs");

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const preScope = selectScope(resolvedBrainRoot, conversationId, focusId);
      const preEtag = computeScopeFingerprint(resolvedBrainRoot, resolvedJobsRoot, preScope, resolvedCtx);
      if (etag && etag === preEtag && attempt === 0) {
        return { unchanged: true, etag: preEtag };
      }

      const workflowSettings = readWorkflowSettings(resolvedCtx);
      const snapshot = readSnapshotFromScope(resolvedBrainRoot, resolvedJobsRoot, preScope, workflowSettings, resolvedCtx);
      const postScope = selectScope(resolvedBrainRoot, conversationId, focusId);
      const postEtag = computeScopeFingerprint(resolvedBrainRoot, resolvedJobsRoot, postScope, resolvedCtx);
      if (preEtag === postEtag) {
        return { etag: postEtag, ...snapshot };
      }
    } catch (err) {
      if (err?.code === "CONCURRENT_SNAPSHOT_CHANGE") {
        continue;
      }
      throw err;
    }
  }

  throw new Error("Snapshot inputs changed concurrently across repeated read attempts.");
}

function resolveAgentFileUris(workspaceUris, transcriptFilePaths, codexJob) {
  const seen = new Set();
  const out = [];

  for (const rawUri of workspaceUris || []) {
    if (typeof rawUri !== "string" || !rawUri.startsWith("file://")) continue;
    let fsPath;
    try {
      fsPath = fileURLToPath(rawUri);
    } catch {
      continue;
    }
    if (!fs.existsSync(fsPath)) continue;
    if (seen.has(rawUri)) continue;
    seen.add(rawUri);
    out.push({ label: path.basename(fsPath) || rawUri, uri: rawUri });
  }

  const jobCwd = codexJob?._cwd ? path.resolve(codexJob._cwd) : null;
  for (const rawPath of codexJob?._modifiedFiles || []) {
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) continue;
    const resolved = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : jobCwd
        ? path.resolve(jobCwd, rawPath)
        : null;
    if (!resolved || !fs.existsSync(resolved)) continue;
    const uri = pathToFileURL(resolved).href;
    if (seen.has(uri)) continue;
    seen.add(uri);
    out.push({ label: path.basename(resolved), uri });
  }

  for (const rawPath of transcriptFilePaths || []) {
    if (!path.isAbsolute(rawPath) || !fs.existsSync(rawPath)) continue;
    const uri = pathToFileURL(rawPath).href;
    if (seen.has(uri)) continue;
    seen.add(uri);
    out.push({ label: path.basename(rawPath), uri });
  }

  return out.slice(0, 25);
}

export function buildAgentDetail({
  brainRoot,
  jobsRoot,
  conversationId,
  agentId,
  workflowSettingsPath,
  ctx = null
}) {
  const resolvedCtx = resolveRuntimeContext({
    ...(ctx || {}),
    ...(brainRoot ? { brainRoot } : {}),
    ...(workflowSettingsPath ? { workflowSettingsPath } : {})
  });
  const resolvedBrainRoot = resolvedCtx.brainRoot;
  const resolvedJobsRoot = jobsRoot ? path.resolve(jobsRoot) : path.join(resolvedCtx.storeDir, "jobs");
  if (!isSafeConversationId(conversationId)) {
    throw new Error("Invalid conversationId.");
  }
  if (!isSafeAgentId(agentId)) {
    throw new Error("Invalid agentId.");
  }

  const convDir = resolveConversationRoot(resolvedBrainRoot, conversationId);
  if (!fs.existsSync(convDir)) {
    const err = new Error("Conversation not found.");
    err.code = "CONVERSATION_NOT_FOUND";
    throw err;
  }

  const state = readAuthoritativeState(resolvedBrainRoot, conversationId) || normalizeState({});
  const preCommitResetName = findPreCommitResetName(resolvedBrainRoot, conversationId, state);
  const subagents = readSubagentRecords(resolvedBrainRoot, conversationId);
  const swarmBundle = readSwarmBundle(resolvedBrainRoot, conversationId);
  const workflowDir = resolveConversationWorkflowDir(resolvedBrainRoot, conversationId);
  const fallbackDir = resolvePreCommitFallbackDir(workflowDir, preCommitResetName);
  const { validReviews, reviewPathByKey } = resolveValidatedReviewsInRoot(
    workflowDir,
    state.reviews,
    fallbackDir
  );
  const workflowSettings = readWorkflowSettings(resolvedCtx);
  const { agents } = collectConversationAgents(
    resolvedBrainRoot,
    resolvedJobsRoot,
    state,
    subagents,
    swarmBundle,
    {
      reviewPathByKey,
      validReviewRecs: validReviews.map((v) => v.rec),
      workflowSettings,
      ctx: resolvedCtx
    }
  );

  const agent = agents.find((a) => a.agentId === agentId || (a.conversationId && a.conversationId === agentId));
  if (!agent) {
    const err = new Error("Unknown or unauthorized agent for this conversation.");
    err.code = "AGENT_NOT_FOUND";
    throw err;
  }

  const transcript =
    agent.kind === "audit" || !isSafeConversationId(agent.conversationId)
      ? { prompt: agent.taskGoal || "", latestOutput: agent.resultSummary || "", steps: [], filePaths: [] }
      : parseTranscript(
          resolveContainedPath(
            resolveConversationRoot(resolvedBrainRoot, agent.conversationId),
            ".system_generated",
            "logs",
            "transcript.jsonl"
          )
        );
  const rawJob = agent.codexJobId ? readCodexJob(resolvedJobsRoot, agent.codexJobId) : null;
  const fileUris = resolveAgentFileUris(agent._workspaceUris, transcript.filePaths, rawJob);

  let codexJob = null;
  if (rawJob) {
    const { _cwd, _modifiedFiles, ...publicJob } = rawJob;
    codexJob = publicJob;
  }

  return {
    conversationId,
    agentId: agent.agentId,
    auditKey: agent.auditKey ?? null,
    auditRunId: agent.auditRunId ?? null,
    auditStartedAt: agent.auditStartedAt ?? null,
    auditStatus: agent.auditStatus ?? null,
    canCancelAudit: Boolean(agent.canCancelAudit),
    primaryModelLabel: agent.primaryModelLabel,
    isReviewEngineModel: agent.isReviewEngineModel,
    shellModel: agent.shellModel,
    workspaceMode: agent.workspaceMode,
    workspaceLabel: agent.workspaceLabel,
    workspaceTooltip: agent.workspaceTooltip,
    prompt: transcript.prompt,
    latestOutput: transcript.latestOutput,
    steps: transcript.steps,
    codexJob,
    fileUris
  };
}
