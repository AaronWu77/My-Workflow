// Native HTTP Chat Completions engine with centralized workspace containment,
// read-only & bounded write tools, DeepSeek reasoning_content compliance, and durable job commit order.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { validateGitRef } from "./git.mjs";
import {
  commitJobTerminalMeta,
  paths as jobPaths,
  readSession,
  transitionJobToIntegrating,
  updateMeta,
  writeSession
} from "./jobs.mjs";
import { resolveLegacyHttpWireEffort, resolveWireEffortForModel } from "./model-capabilities.mjs";
import { activeSecrets, redactSecrets } from "./providers.mjs";
import { resolveRuntimeContext } from "./runtime-settings.mjs";

export const REQUEST_TIMEOUT_MS = 90_000;
export const JOB_TIMEOUT_MS = 15 * 60_000;
export const MAX_TURNS = 60;
export const MAX_TOOL_CALLS = 120;
export const MAX_WRITE_TURNS = 60;
export const MAX_WRITE_TOOL_CALLS = 128;
export const MAX_WRITE_FILE_BYTES = 1024 * 1024;
export const MAX_READ_LINES = 800;
export const MAX_READ_OUTPUT_BYTES = 64 * 1024;
export const MAX_CONTEXT_BYTES = 8 * 1024 * 1024;
export const WRAP_UP_TIME_RESERVE_MS = 90_000;

export const MAX_READ_FILE_BYTES = 1024 * 1024;

/**
 * Simulate exact `read_file` line + UTF-8 byte-offset pagination to compute the minimum
 * number of `read_file` tool calls required to inspect `text` completely.
 */
export function estimateRequiredReadCalls(text) {
  if (!text) return 1;
  const lines = text.split(/\r?\n/);
  let reads = 0;
  let lineNo = 1;
  while (lineNo <= lines.length) {
    const firstLine = `${lineNo}: ${lines[lineNo - 1]}`;
    const firstBytes = Buffer.byteLength(firstLine, "utf8");
    if (firstBytes > MAX_READ_OUTPUT_BYTES) {
      let offset = 0;
      while (offset < firstBytes) {
        const sliced = sliceUtf8BytesSafe(firstLine, offset, MAX_READ_OUTPUT_BYTES);
        reads += 1;
        offset += sliced.returnedBytes;
      }
      lineNo += 1;
      continue;
    }
    const cappedEnd = Math.min(lines.length, lineNo + MAX_READ_LINES - 1);
    let usedBytes = firstBytes;
    let cur = lineNo + 1;
    while (cur <= cappedEnd) {
      const nextBytes = Buffer.byteLength(`${cur}: ${lines[cur - 1]}`, "utf8");
      if (usedBytes + 1 + nextBytes > MAX_READ_OUTPUT_BYTES) break;
      usedBytes += 1 + nextBytes;
      cur += 1;
    }
    reads += 1;
    lineNo = cur;
  }
  return Math.max(1, reads);
}
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MAX_LIST_DIR_ENTRIES = 200;
const MAX_LIST_DIR_OUTPUT_BYTES = 24 * 1024;
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_HITS = 100;
const MAX_SEARCH_OUTPUT_BYTES = 32 * 1024;
const MAX_ECHOED_ARG_BYTES = 512;
const MAX_TOOL_ERROR_BYTES = 4 * 1024;
const DEFAULT_DIFF_OUTPUT_BYTES = 128 * 1024;
const MAX_DIFF_OUTPUT_BYTES = 128 * 1024;
const MAX_DIFF_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_DIFF_FILES_LIMIT = 100;
const MAX_DIFF_FILES_LIMIT = 200;
const MIN_DIFF_LIMIT_BYTES = 4;
const GIT_TIMEOUT_MS = 15_000;

const WRAP_UP_USER_MESSAGE = Object.freeze({
  role: "user",
  content:
    "Budget or deadline reached. Tools are now disabled. Immediately output your complete final response based strictly on the workspace files and diffs you have already inspected, following all required output formatting (including VERDICT and SEVERITY_SUMMARY when requested)."
});

const STOP_STUB_CONTENT = JSON.stringify({
  error: "Budget or deadline reached. Stop calling tools and produce your final response now."
});

function makeStopStubToolMsg(tc) {
  return {
    role: "tool",
    tool_call_id: tc.id,
    content: STOP_STUB_CONTENT
  };
}

class ExplorationDeadlineError extends Error {
  constructor() {
    super("Exploration deadline reached; entering graceful wrap-up.");
    this.name = "ExplorationDeadlineError";
  }
}

const SKIP_SEARCH_DIRS = new Set([".git", "node_modules"]);

function normalizeComparePath(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithinOrEqual(root, target) {
  const cmpRoot = normalizeComparePath(root);
  const cmpTarget = normalizeComparePath(target);
  const rel = path.relative(cmpRoot, cmpTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveRealPathOrAncestor(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  let cursor = abs;
  const suffix = [];
  for (;;) {
    try {
      const realCursor = fs.realpathSync(cursor);
      return path.join(realCursor, ...suffix);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return abs;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function writePrivateText(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

/**
 * Centralized read-only workspace access guard.
 * Canonicalizes cwd + extraReadRoots with fs.realpathSync, rejects NUL bytes and symlink
 * escapes outside [realCwd, ...realExtraRoots], and explicitly denies storeDir, auth.json,
 * ~/.ssh, ~/.gnupg, and ~/.aws even if nested inside an allowed root.
 */
export function createWorkspaceAccessGuard({
  cwd,
  storeDir,
  codexHome,
  extraReadRoots = [],
  allowStagingRoot = false
}) {
  if (typeof cwd !== "string" || !cwd.trim() || cwd.includes("\0")) {
    throw new Error("Invalid workspace cwd.");
  }
  const realCwd = fs.realpathSync(path.resolve(cwd));
  const realExtraRoots = [];
  const seenRoots = new Set([normalizeComparePath(realCwd)]);

  for (const rawRoot of extraReadRoots) {
    if (typeof rawRoot !== "string" || !rawRoot.trim() || rawRoot.includes("\0")) continue;
    const absRoot = path.resolve(rawRoot);
    if (!fs.existsSync(absRoot)) continue;
    const realRoot = fs.realpathSync(absRoot);
    const key = normalizeComparePath(realRoot);
    if (!seenRoots.has(key)) {
      seenRoots.add(key);
      realExtraRoots.push(realRoot);
    }
  }

  const allowedRoots = [realCwd, ...realExtraRoots];
  const home = os.homedir();
  const realStoreDir = storeDir ? resolveRealPathOrAncestor(path.resolve(storeDir)) : null;
  const rawDenyPaths = [
    storeDir ? path.resolve(storeDir) : null,
    codexHome ? path.join(path.resolve(codexHome), "auth.json") : null,
    path.join(home, ".ssh"),
    path.join(home, ".gnupg"),
    path.join(home, ".aws")
  ].filter(Boolean);

  const denyPrefixes = rawDenyPaths.map((p) => resolveRealPathOrAncestor(p));
  const stagingInJobsDir =
    Boolean(allowStagingRoot && realStoreDir) &&
    isWithinOrEqual(path.join(realStoreDir, "jobs"), realCwd) &&
    path.basename(realCwd) === "staging";

  function isDeniedTarget(realTarget) {
    for (const deny of denyPrefixes) {
      if (!isWithinOrEqual(deny, realTarget)) continue;
      if (
        stagingInJobsDir &&
        normalizeComparePath(deny) === normalizeComparePath(realStoreDir) &&
        isWithinOrEqual(realCwd, realTarget)
      ) {
        continue;
      }
      return true;
    }
    return false;
  }

  function isRealPathAllowed(realTarget) {
    if (isDeniedTarget(realTarget)) {
      return false;
    }
    return allowedRoots.some((root) => isWithinOrEqual(root, realTarget));
  }

  function assertPathAllowed(rawPath, { allowMissing = false } = {}) {
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
      throw new Error("Path must be a non-empty string without NUL bytes.");
    }
    const trimmed = rawPath.trim();
    const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(realCwd, trimmed);

    let realTarget;
    if (allowMissing) {
      realTarget = resolveRealPathOrAncestor(candidate);
    } else {
      realTarget = fs.realpathSync(candidate);
    }

    if (isDeniedTarget(realTarget)) {
      throw new Error(`Access denied: "${trimmed}" points to a protected credential or store location.`);
    }
    if (!allowedRoots.some((root) => isWithinOrEqual(root, realTarget))) {
      throw new Error(`Access denied: "${trimmed}" resolves outside allowed workspace roots.`);
    }

    const withinCwd = isWithinOrEqual(realCwd, realTarget);
    const displayPath = withinCwd ? path.relative(realCwd, realTarget).replace(/\\/g, "/") || "." : realTarget;
    return { realPath: realTarget, candidatePath: candidate, withinCwd, displayPath };
  }

  function assertWritePathAllowed(rawPath, { allowedFiles = null } = {}) {
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
      throw new Error("Write path must be a non-empty string without NUL bytes.");
    }
    const trimmed = rawPath.trim();
    const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(realCwd, trimmed);
    const relRaw = path.relative(realCwd, candidate);
    if (!relRaw || relRaw === "." || relRaw.startsWith("..") || path.isAbsolute(relRaw)) {
      throw new Error(`Write denied: "${trimmed}" must stay strictly inside workspace root.`);
    }
    const displayPath = relRaw.replace(/\\/g, "/");
    const segments = displayPath.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.toLowerCase() === ".git")) {
      throw new Error(`Write denied: "${trimmed}" cannot target .git or traversal segments.`);
    }

    // Walk every existing segment from realCwd down to target and reject any symlink.
    let cursor = realCwd;
    for (const seg of segments) {
      cursor = path.join(cursor, seg);
      let st;
      try {
        st = fs.lstatSync(cursor);
      } catch (err) {
        if (err?.code === "ENOENT") break;
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new Error(`Write denied: "${trimmed}" traverses a symlink segment.`);
      }
    }

    const realTarget = resolveRealPathOrAncestor(candidate);
    if (isDeniedTarget(realTarget)) {
      throw new Error(`Write denied: "${trimmed}" points to a protected credential or store location.`);
    }
    if (!isWithinOrEqual(realCwd, realTarget)) {
      throw new Error(`Write denied: "${trimmed}" resolves outside workspace root.`);
    }
    if (allowedFiles && allowedFiles.size > 0) {
      const matched =
        process.platform === "win32"
          ? [...allowedFiles].some((f) => f.toLowerCase() === displayPath.toLowerCase())
          : allowedFiles.has(displayPath);
      if (!matched) {
        throw new Error(`Write denied: "${displayPath}" is outside allowedFiles ownership slice.`);
      }
    }
    return { realPath: realTarget, candidatePath: candidate, withinCwd: true, displayPath };
  }

  return {
    realCwd,
    allowedRoots,
    denyPrefixes,
    isRealPathAllowed,
    assertPathAllowed,
    assertWritePathAllowed
  };
}

export function readRegularUtf8FileBounded(filePath, maxBytes = MAX_WRITE_FILE_BYTES) {
  const lst = fs.lstatSync(filePath);
  if (!lst.isFile()) {
    throw new Error(`Path "${filePath}" is not a regular file.`);
  }
  if (lst.size > maxBytes) {
    throw new Error(`File "${filePath}" exceeds ${maxBytes} byte limit (${lst.size} bytes).`);
  }
  const buf = fs.readFileSync(filePath);
  if (buf.includes(0)) {
    throw new Error(`File "${filePath}" appears to be binary (contains NUL byte).`);
  }
  const text = UTF8_FATAL_DECODER.decode(buf);
  return { text, buf, size: buf.length };
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function writeFileAtomicWx(filePath, buf, mode = null) {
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

function recordFirstLiveBackup(realPath, displayPath, ctx) {
  if (!ctx.backupDir || !ctx.backupsManifestPath) return;
  if (!ctx.backupState.entries) {
    ctx.backupState.entries = new Map();
  }
  if (ctx.backupState.entries.has(displayPath)) return;

  fs.mkdirSync(ctx.backupDir, { recursive: true, mode: 0o700 });
  let baseExisted = false;
  let baseSha256 = null;
  let baseMode = null;
  let backupFile = null;
  try {
    const lst = fs.lstatSync(realPath);
    if (lst.isFile()) {
      const origBuf = fs.readFileSync(realPath);
      baseExisted = true;
      baseSha256 = sha256Hex(origBuf);
      baseMode = lst.mode & 0o777;
      const filesDir = path.join(ctx.backupDir, "files");
      fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
      const backupName = `${sha256Hex(Buffer.from(displayPath, "utf8")).slice(0, 16)}-${baseSha256.slice(0, 16)}`;
      backupFile = path.join("files", backupName);
      fs.writeFileSync(path.join(ctx.backupDir, backupFile), origBuf, { mode: 0o600 });
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  ctx.backupState.entries.set(displayPath, {
    path: displayPath,
    baseExisted,
    baseSha256,
    baseMode,
    backupFile,
    status: "pending"
  });
  ctx.backupState.created = true;
  writePrivateText(
    ctx.backupsManifestPath,
    JSON.stringify({ version: 1, jobId: ctx.meta.id, entries: [...ctx.backupState.entries.values()] }, null, 2) + "\n"
  );
}

function writeFileAtomicChecked(realPath, displayPath, contentBuf, ctx) {
  let existingMode = null;
  try {
    const lst = fs.lstatSync(realPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Write denied: "${displayPath}" is not a regular file.`);
    }
    if (lst.size > MAX_WRITE_FILE_BYTES) {
      throw new Error(`File "${displayPath}" exceeds ${MAX_WRITE_FILE_BYTES} byte limit (${lst.size} bytes).`);
    }
    existingMode = lst.mode & 0o777;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  if (!ctx.stagedMode) {
    recordFirstLiveBackup(realPath, displayPath, ctx);
  }

  writeFileAtomicWx(realPath, contentBuf, existingMode);
  ctx.onFileMutated?.(realPath);

  if (ctx.stagedMode) {
    ctx.stagedPaths?.add(displayPath);
  } else {
    if (ctx.backupState?.entries?.has(displayPath)) {
      const entry = ctx.backupState.entries.get(displayPath);
      entry.appliedExisted = true;
      entry.appliedSha256 = sha256Hex(contentBuf);
      entry.status = "committed";
      writePrivateText(
        ctx.backupsManifestPath,
        JSON.stringify({ version: 1, jobId: ctx.meta.id, entries: [...ctx.backupState.entries.values()] }, null, 2) + "\n"
      );
    }
    ctx.modifiedPaths?.add(displayPath);
    if (ctx.meta && ctx.ctx) {
      const patch = { modifiedFiles: [...ctx.modifiedPaths] };
      if (ctx.backupState?.created && ctx.backupDir) {
        patch.backupDir = ctx.backupDir;
      }
      updateMeta(ctx.meta.id, patch, ctx.ctx);
    }
  }
}

function truncateUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

function sliceUtf8BytesSafe(str, byteOffset, maxBytes) {
  const buf = Buffer.from(str, "utf8");
  const totalBytes = buf.length;
  if (byteOffset > totalBytes) {
    return { error: `byte_offset (${byteOffset}) exceeds line byte length (${totalBytes}).` };
  }
  if (byteOffset === totalBytes) {
    return { text: "", returnedBytes: 0, totalBytes, hasMore: false };
  }
  if ((buf[byteOffset] & 0xc0) === 0x80) {
    return {
      error: `byte_offset (${byteOffset}) lands on a UTF-8 continuation byte; use the exact nextByteOffset returned by the previous page.`
    };
  }
  let end = Math.min(totalBytes, byteOffset + maxBytes);
  if (end < totalBytes) {
    while (end > byteOffset && (buf[end] & 0xc0) === 0x80) end--;
  }
  const sliceBuf = buf.subarray(byteOffset, end);
  return {
    text: sliceBuf.toString("utf8"),
    returnedBytes: sliceBuf.length,
    totalBytes,
    hasMore: end < totalBytes
  };
}

function capToolError(msg, secrets) {
  return { error: truncateUtf8Bytes(redactSecrets(String(msg || ""), secrets), MAX_TOOL_ERROR_BYTES).text };
}

function mergeInclusiveIntervals(intervals, start, end) {
  const next = [...intervals, [start, end]].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [next[0]];
  for (let i = 1; i < next.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = next[i];
    if (cur[0] <= prev[1] + 1) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function recordInspection(inspection, ok) {
  if (!inspection) return;
  if (ok) inspection.successfulReadCount++;
  else inspection.failedReadCount++;
}

function estimateWriteToolResultBytes(tc) {
  const fnName = tc?.function?.name || "";
  const rawByteCap =
    fnName === "read_file"
      ? MAX_READ_OUTPUT_BYTES
      : fnName === "git_diff"
        ? MAX_DIFF_OUTPUT_BYTES
        : fnName === "search_text"
          ? MAX_SEARCH_OUTPUT_BYTES
          : fnName === "list_dir"
            ? MAX_LIST_DIR_OUTPUT_BYTES
            : MAX_TOOL_ERROR_BYTES;
  const idStr = String(tc?.id || "");
  const idBound = Math.max(
    2 * Buffer.byteLength(idStr, "utf8"),
    Buffer.byteLength(JSON.stringify(idStr), "utf8")
  );
  return 7 * rawByteCap + 32768 + idBound;
}

function toolReadFile(args, { guard, secrets, inspectedPaths, inspection, pendingInspection = null }) {
  const { realPath, withinCwd, displayPath } = guard.assertPathAllowed(args?.path);
  if (args?.byte_offset !== undefined && (!Number.isInteger(args.byte_offset) || args.byte_offset < 0)) {
    if (withinCwd) recordInspection(inspection, false);
    return { error: "byte_offset must be a non-negative integer." };
  }
  const byteOffset = args?.byte_offset ?? 0;

  let textRaw;
  let contentSha256;
  try {
    const readRes = readRegularUtf8FileBounded(realPath, MAX_READ_FILE_BYTES);
    textRaw = readRes.text;
    contentSha256 = sha256Hex(readRes.buf);
  } catch (err) {
    if (withinCwd) recordInspection(inspection, false);
    return capToolError(err.message, secrets);
  }

  const lines = textRaw.split(/\r?\n/);
  const startLine = Math.max(1, Number.isInteger(args?.start_line) ? args.start_line : 1);
  const hasExplicitEnd = Number.isInteger(args?.end_line);
  const requestedEnd = hasExplicitEnd ? args.end_line : startLine + MAX_READ_LINES - 1;
  if (requestedEnd < startLine) {
    if (withinCwd) recordInspection(inspection, false);
    return { error: "end_line must be >= start_line." };
  }
  const cappedEnd = Math.min(lines.length, startLine + MAX_READ_LINES - 1, requestedEnd);
  const targetEnd = hasExplicitEnd ? Math.min(lines.length, requestedEnd) : lines.length;

  if (startLine > lines.length) {
    return {
      path: displayPath,
      startLine,
      endLine: cappedEnd,
      totalLines: lines.length,
      truncated: false,
      nextStartLine: null,
      content: ""
    };
  }

  const firstRedactedLine = redactSecrets(`${startLine}: ${lines[startLine - 1]}`, secrets);
  const firstLineBytes = Buffer.byteLength(firstRedactedLine, "utf8");
  if (byteOffset > 0 || firstLineBytes > MAX_READ_OUTPUT_BYTES) {
    const sliced = sliceUtf8BytesSafe(firstRedactedLine, byteOffset, MAX_READ_OUTPUT_BYTES);
    if (sliced.error) {
      if (withinCwd) recordInspection(inspection, false);
      return { error: sliced.error };
    }
    const lineHasMore = sliced.hasMore;
    const truncated = lineHasMore || startLine < targetEnd;
    const nextStartLine = lineHasMore ? startLine : startLine < targetEnd ? startLine + 1 : null;
    const hasContent = textRaw.length > 0 && sliced.text.length > 0;
    if (pendingInspection) {
      if (withinCwd && hasContent) {
        pendingInspection.inspectedPaths.push(displayPath);
        pendingInspection.successfulRead = true;
      }
      if (hasContent) {
        pendingInspection.readFileCoverage = {
          realPath,
          contentSha256,
          startLine,
          endLine: startLine,
          totalLines: lines.length,
          byteOffset,
          returnedBytes: sliced.returnedBytes,
          lineTotalBytes: sliced.totalBytes,
          isOversizedSingleLine: true
        };
      }
    } else if (withinCwd && hasContent) {
      inspectedPaths.add(displayPath);
      recordInspection(inspection, true);
    }

    const result = {
      path: displayPath,
      startLine,
      endLine: startLine,
      totalLines: lines.length,
      truncated,
      nextStartLine,
      content: sliced.text
    };
    if (lineHasMore) {
      result.nextByteOffset = byteOffset + sliced.returnedBytes;
    }
    return result;
  }

  const outLines = [];
  let usedBytes = 0;
  let actualEndLine = startLine - 1;
  let byteTruncated = false;

  for (let lineNo = startLine; lineNo <= cappedEnd; lineNo++) {
    const redactedLine =
      lineNo === startLine ? firstRedactedLine : redactSecrets(`${lineNo}: ${lines[lineNo - 1]}`, secrets);
    const lineBytes = lineNo === startLine ? firstLineBytes : Buffer.byteLength(redactedLine, "utf8");
    const sepBytes = outLines.length > 0 ? 1 : 0;
    if (usedBytes + sepBytes + lineBytes > MAX_READ_OUTPUT_BYTES) {
      byteTruncated = true;
      break;
    }
    outLines.push(redactedLine);
    usedBytes += sepBytes + lineBytes;
    actualEndLine = lineNo;
  }

  const text = outLines.join("\n");
  const truncated = byteTruncated || actualEndLine < targetEnd;
  const nextStartLine = truncated ? actualEndLine + 1 : null;
  const hasContent = outLines.length > 0 && textRaw.length > 0 && text.length > 0;
  if (pendingInspection) {
    if (withinCwd && hasContent) {
      pendingInspection.inspectedPaths.push(displayPath);
      pendingInspection.successfulRead = true;
    }
    if (hasContent) {
      pendingInspection.readFileCoverage = {
        realPath,
        contentSha256,
        startLine,
        endLine: actualEndLine,
        totalLines: lines.length,
        byteOffset: 0,
        returnedBytes: usedBytes,
        lineTotalBytes: null,
        isOversizedSingleLine: false
      };
    }
  } else if (withinCwd && hasContent) {
    inspectedPaths.add(displayPath);
    recordInspection(inspection, true);
  }

  return {
    path: displayPath,
    startLine,
    endLine: actualEndLine,
    totalLines: lines.length,
    truncated,
    nextStartLine,
    content: text
  };
}

function toolListDir(args, { guard, secrets }) {
  const { realPath, displayPath } = guard.assertPathAllowed(args?.path || ".");
  const lst = fs.lstatSync(realPath);
  if (!lst.isDirectory()) {
    return capToolError(`Path "${displayPath}" is not a directory.`, secrets);
  }
  const rawEntries = fs.readdirSync(realPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const entries = [];
  let entriesBytes = 2; // "[]"
  let truncated = false;
  for (const dirent of rawEntries) {
    if (entries.length >= MAX_LIST_DIR_ENTRIES) {
      truncated = true;
      break;
    }
    const childPath = path.join(realPath, dirent.name);
    let realChild;
    try {
      realChild = fs.realpathSync(childPath);
    } catch {
      continue;
    }
    if (!guard.isRealPathAllowed(realChild)) continue;
    const type = dirent.isDirectory()
      ? "dir"
      : dirent.isFile()
        ? "file"
        : dirent.isSymbolicLink()
          ? "symlink"
          : "other";
    const entry = { name: redactSecrets(dirent.name, secrets), type };
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + (entries.length > 0 ? 1 : 0);
    if (entriesBytes + entryBytes > MAX_LIST_DIR_OUTPUT_BYTES) {
      truncated = true;
      break;
    }
    entries.push(entry);
    entriesBytes += entryBytes;
  }
  return {
    path: truncateUtf8Bytes(redactSecrets(displayPath, secrets), MAX_ECHOED_ARG_BYTES).text,
    entries,
    truncated
  };
}

function toolSearchText(args, { guard, secrets, inspectedPaths, inspection, pendingInspection = null }) {
  const { realPath: startRoot, withinCwd, displayPath: startDisplay } = guard.assertPathAllowed(args?.path || ".");
  const query = typeof args?.query === "string" ? args.query : "";
  if (!query) {
    if (withinCwd) recordInspection(inspection, false);
    return { error: "query must be a non-empty string." };
  }
  const caseSensitive = Boolean(args?.case_sensitive);
  const needle = caseSensitive ? query : query.toLowerCase();

  const hits = [];
  const workspaceHitPaths = [];
  let filesScanned = 0;
  let totalBytes = 2; // "[]"
  let truncated = false;

  const scanFile = (realChild, { explicitTarget = false } = {}) => {
    let st;
    try {
      st = fs.lstatSync(realChild);
    } catch (err) {
      if (explicitTarget) throw err;
      return null;
    }
    if (!st.isFile()) return null;
    if (st.size > MAX_READ_FILE_BYTES) {
      if (explicitTarget) {
        if (withinCwd) recordInspection(inspection, false);
        return capToolError(`File "${startDisplay}" exceeds ${MAX_READ_FILE_BYTES} byte limit (${st.size} bytes).`, secrets);
      }
      return null;
    }

    filesScanned++;
    let buf;
    try {
      buf = fs.readFileSync(realChild);
    } catch (err) {
      if (explicitTarget) throw err;
      return null;
    }
    if (buf.includes(0)) {
      if (explicitTarget) {
        if (withinCwd) recordInspection(inspection, false);
        return capToolError(`File "${startDisplay}" appears to be binary (contains NUL byte).`, secrets);
      }
      return null;
    }
    const text = buf.toString("utf8");
    const haystack = caseSensitive ? text : text.toLowerCase();
    if (!haystack.includes(needle)) return null;

    const fileLabel = isWithinOrEqual(guard.realCwd, realChild)
      ? path.relative(guard.realCwd, realChild).replace(/\\/g, "/")
      : realChild;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      const cmpLine = caseSensitive ? lineText : lineText.toLowerCase();
      if (!cmpLine.includes(needle)) continue;
      const safeLine = redactSecrets(lineText.slice(0, 400), secrets);
      const hit = { file: redactSecrets(fileLabel, secrets), line: i + 1, text: safeLine };
      const serializedSize = Buffer.byteLength(JSON.stringify(hit), "utf8") + (hits.length > 0 ? 1 : 0);
      if (hits.length >= MAX_SEARCH_HITS || totalBytes + serializedSize > MAX_SEARCH_OUTPUT_BYTES) {
        truncated = true;
        break;
      }
      hits.push(hit);
      totalBytes += serializedSize;
      if (withinCwd && isWithinOrEqual(guard.realCwd, realChild)) {
        workspaceHitPaths.push(fileLabel);
      }
    }
    return null;
  };

  const startStat = fs.lstatSync(startRoot);
  if (startStat.isFile()) {
    const fileErr = scanFile(startRoot, { explicitTarget: true });
    if (fileErr) return fileErr;
  } else if (startStat.isDirectory()) {
    // Let initial-target directory read errors propagate to executeWorkspaceTool's bounded error path.
    const initialDirents = fs.readdirSync(startRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const visitedDirs = new Set([normalizeComparePath(startRoot)]);
    const queue = [{ dir: startRoot, dirents: initialDirents }];

    while (queue.length > 0 && !truncated) {
      const item = queue.shift();
      let dirents = item.dirents;
      if (!dirents) {
        try {
          dirents = fs.readdirSync(item.dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        } catch {
          continue;
        }
      }
      for (const dirent of dirents) {
        if (filesScanned >= MAX_SEARCH_FILES || hits.length >= MAX_SEARCH_HITS || totalBytes >= MAX_SEARCH_OUTPUT_BYTES) {
          truncated = true;
          break;
        }
        const full = path.join(item.dir, dirent.name);
        const relFromCwd = path.relative(guard.realCwd, full).replace(/\\/g, "/");
        if (SKIP_SEARCH_DIRS.has(dirent.name) || relFromCwd === "mcp/dist" || relFromCwd.startsWith("mcp/dist/")) {
          continue;
        }
        let realChild;
        try {
          realChild = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (!guard.isRealPathAllowed(realChild)) continue;
        let st;
        try {
          st = fs.lstatSync(realChild);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          const dirKey = normalizeComparePath(realChild);
          if (!visitedDirs.has(dirKey)) {
            visitedDirs.add(dirKey);
            queue.push({ dir: realChild, dirents: null });
          }
          continue;
        }
        scanFile(realChild);
        if (truncated) break;
      }
    }
  } else {
    if (withinCwd) recordInspection(inspection, false);
    return capToolError(`Path "${startDisplay}" is neither a file nor a directory.`, secrets);
  }

  if (workspaceHitPaths.length > 0) {
    if (pendingInspection) {
      for (const fileLabel of workspaceHitPaths) pendingInspection.inspectedPaths.push(fileLabel);
      pendingInspection.successfulRead = true;
    } else {
      for (const fileLabel of workspaceHitPaths) inspectedPaths.add(fileLabel);
      recordInspection(inspection, true);
    }
  }

  return {
    root: truncateUtf8Bytes(redactSecrets(startDisplay, secrets), MAX_ECHOED_ARG_BYTES).text,
    query: truncateUtf8Bytes(redactSecrets(query, secrets), MAX_ECHOED_ARG_BYTES).text,
    filesScanned,
    hits,
    truncated
  };
}

function runReadOnlyGit(args, cwd, { maxBuffer = 2 * 1024 * 1024, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    timeout: Math.max(1, timeoutMs),
    maxBuffer,
    env: {
      ...process.env,
      LC_ALL: "C",
      LANG: "C",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0"
    }
  });
}

function runGitDiffCommand(gitArgs, cwd, { timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const res = runReadOnlyGit(gitArgs, cwd, { maxBuffer: MAX_DIFF_BUFFER_BYTES, timeoutMs });
  if (res.error) {
    if (res.error.code === "ENOBUFS") {
      return {
        ok: false,
        error: "git diff output exceeded 16 MiB buffer limit; retry with name_only: true to list files and then query per file with file_path."
      };
    }
    return { ok: false, error: res.error.message };
  }
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || "git diff failed").trim() };
  }
  return { ok: true, stdout: res.stdout || "" };
}

function toolGitDiff(args, { guard, secrets, inspectedPaths, inspection, pendingInspection = null, toolDeadlineMs = null }) {
  const remainingGitTimeoutMs = () => {
    if (toolDeadlineMs === null) return GIT_TIMEOUT_MS;
    const rem = toolDeadlineMs - Date.now();
    return rem > 0 ? Math.min(GIT_TIMEOUT_MS, rem) : null;
  };
  const runGitBounded = (gitArgs) => {
    const t = remainingGitTimeoutMs();
    if (t === null) return { ok: false, error: "Deadline reached before git_diff could finish." };
    return runGitDiffCommand(gitArgs, guard.realCwd, { timeoutMs: t });
  };
  const checkHasHeadBounded = () => {
    const t = remainingGitTimeoutMs();
    if (t === null) return { ok: false, error: "Deadline reached before git_diff could finish." };
    const res = runReadOnlyGit(["rev-parse", "--verify", "--quiet", "HEAD"], guard.realCwd, { timeoutMs: t });
    if (res.error) return { ok: false, error: res.error.message };
    if (res.status === 0) return { ok: true, hasHead: true };
    const errDetail = (res.stderr || "").trim();
    if (res.status === 1 && !errDetail) {
      return { ok: true, hasHead: false };
    }
    return { ok: false, error: errDetail || `git rev-parse --verify --quiet HEAD failed (${res.status})` };
  };

  let relFile = null;
  if (typeof args?.file_path === "string" && args.file_path.trim()) {
    const checked = guard.assertPathAllowed(args.file_path.trim(), { allowMissing: true });
    if (!checked.withinCwd) {
      return { error: "git_diff file_path must stay inside the repository workspace." };
    }
    relFile = checked.displayPath === "." ? null : checked.displayPath;
  }

  if (args?.base_ref !== undefined && args?.base_ref !== null && typeof args.base_ref !== "string") {
    recordInspection(inspection, false);
    return { error: "base_ref must be a string." };
  }
  if (args?.head_ref !== undefined && args?.head_ref !== null && typeof args.head_ref !== "string") {
    recordInspection(inspection, false);
    return { error: "head_ref must be a string." };
  }
  const rawBaseRef = typeof args?.base_ref === "string" ? args.base_ref.trim() : "";
  const rawHeadRef = typeof args?.head_ref === "string" ? args.head_ref.trim() : "";
  if (rawHeadRef && !rawBaseRef) {
    recordInspection(inspection, false);
    return { error: "git_diff head_ref requires base_ref." };
  }
  const baseRef = rawBaseRef ? validateGitRef(rawBaseRef) : null;
  const headRef = rawHeadRef ? validateGitRef(rawHeadRef) : null;
  if (args?.name_only !== undefined && typeof args.name_only !== "boolean") {
    recordInspection(inspection, false);
    return { error: "name_only must be a boolean." };
  }
  const nameOnly = args?.name_only === true;

  const repoTimeout = remainingGitTimeoutMs();
  if (repoTimeout === null) {
    recordInspection(inspection, false);
    return { error: "Deadline reached before git_diff could finish." };
  }
  const repoCheck = runReadOnlyGit(["rev-parse", "--is-inside-work-tree"], guard.realCwd, { timeoutMs: repoTimeout });
  if (repoCheck.error) {
    recordInspection(inspection, false);
    return capToolError(repoCheck.error.message, secrets);
  }
  if (repoCheck.status !== 0) {
    recordInspection(inspection, false);
    const repoErr = (repoCheck.stderr || "").trim();
    if (/not a git repository/i.test(repoErr)) {
      return { error: "Not a git repository; use read_file, list_dir, or search_text." };
    }
    return capToolError(repoErr || `git rev-parse failed (${repoCheck.status})`, secrets);
  }
  if ((repoCheck.stdout || "").trim() !== "true") {
    recordInspection(inspection, false);
    return { error: "Not a git repository; use read_file, list_dir, or search_text." };
  }

  const refArgs = baseRef ? (headRef ? [baseRef, headRef] : [baseRef]) : null;
  const pathSuffix = ["--", ...(relFile ? [relFile] : [])];

  if (nameOnly) {
    const offset = args?.offset === undefined ? 0 : args.offset;
    const limit = args?.limit === undefined ? DEFAULT_DIFF_FILES_LIMIT : args.limit;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      recordInspection(inspection, false);
      return { error: "offset must be a non-negative integer." };
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DIFF_FILES_LIMIT) {
      recordInspection(inspection, false);
      return { error: `limit must be an integer between 1 and ${MAX_DIFF_FILES_LIMIT}.` };
    }

    let rawNames = "";
    if (refArgs) {
      const res = runGitBounded(["diff", "--name-only", "-z", ...refArgs, ...pathSuffix]);
      if (!res.ok) {
        recordInspection(inspection, false);
        return capToolError(res.error, secrets);
      }
      rawNames = res.stdout;
    } else {
      const headRes = checkHasHeadBounded();
      if (!headRes.ok) {
        recordInspection(inspection, false);
        return capToolError(headRes.error, secrets);
      }
      if (headRes.hasHead) {
        const res = runGitBounded(["diff", "--name-only", "-z", "HEAD", ...pathSuffix]);
        if (!res.ok) {
          recordInspection(inspection, false);
          return capToolError(res.error, secrets);
        }
        rawNames = res.stdout;
      } else {
        const staged = runGitBounded(["diff", "--name-only", "-z", "--cached", ...pathSuffix]);
        if (!staged.ok) {
          recordInspection(inspection, false);
          return capToolError(staged.error, secrets);
        }
        const unstaged = runGitBounded(["diff", "--name-only", "-z", ...pathSuffix]);
        if (!unstaged.ok) {
          recordInspection(inspection, false);
          return capToolError(unstaged.error, secrets);
        }
        rawNames = `${staged.stdout}\0${unstaged.stdout}`;
      }
    }

    const seen = new Set();
    const allFiles = [];
    for (const item of rawNames.split("\0")) {
      if (!item || seen.has(item)) continue;
      seen.add(item);
      allFiles.push(redactSecrets(item, secrets));
    }
    const files = [];
    let filesBytes = 2; // "[]"
    for (let i = offset; i < allFiles.length && files.length < limit; i++) {
      const name = allFiles[i];
      const itemBytes = Buffer.byteLength(JSON.stringify(name), "utf8") + (files.length > 0 ? 1 : 0);
      if (filesBytes + itemBytes > MAX_DIFF_OUTPUT_BYTES) break;
      files.push(name);
      filesBytes += itemBytes;
    }
    // Filename-only listings intentionally do not record diff inspection (same contract as list_dir).
    return {
      files,
      total: allFiles.length,
      offset,
      limit,
      hasMore: offset + files.length < allFiles.length
    };
  }

  const offsetBytes = args?.offset_bytes === undefined ? 0 : args.offset_bytes;
  const limitBytes = args?.limit_bytes === undefined ? DEFAULT_DIFF_OUTPUT_BYTES : args.limit_bytes;
  if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) {
    recordInspection(inspection, false);
    return { error: "offset_bytes must be a non-negative integer." };
  }
  if (!Number.isSafeInteger(limitBytes) || limitBytes < MIN_DIFF_LIMIT_BYTES || limitBytes > MAX_DIFF_OUTPUT_BYTES) {
    recordInspection(inspection, false);
    return { error: `limit_bytes must be an integer between ${MIN_DIFF_LIMIT_BYTES} and ${MAX_DIFF_OUTPUT_BYTES}.` };
  }

  let rawDiff = "";
  if (refArgs) {
    const res = runGitBounded(["diff", ...refArgs, ...pathSuffix]);
    if (!res.ok) {
      recordInspection(inspection, false);
      return capToolError(res.error, secrets);
    }
    rawDiff = res.stdout;
  } else {
    const headRes = checkHasHeadBounded();
    if (!headRes.ok) {
      recordInspection(inspection, false);
      return capToolError(headRes.error, secrets);
    }
    if (headRes.hasHead) {
      const res = runGitBounded(["diff", "HEAD", ...pathSuffix]);
      if (!res.ok) {
        recordInspection(inspection, false);
        return capToolError(res.error, secrets);
      }
      rawDiff = res.stdout;
    } else {
      const staged = runGitBounded(["diff", "--cached", ...pathSuffix]);
      if (!staged.ok) {
        recordInspection(inspection, false);
        return capToolError(staged.error, secrets);
      }
      const unstaged = runGitBounded(["diff", ...pathSuffix]);
      if (!unstaged.ok) {
        recordInspection(inspection, false);
        return capToolError(unstaged.error, secrets);
      }
      rawDiff = [staged.stdout, unstaged.stdout].filter(Boolean).join("\n");
    }
  }

  const redacted = redactSecrets(rawDiff, secrets);
  const fullBuf = Buffer.from(redacted, "utf8");
  const totalBytes = fullBuf.length;
  if (offsetBytes > totalBytes) {
    recordInspection(inspection, false);
    return { error: `offset_bytes (${offsetBytes}) exceeds totalBytes (${totalBytes}).` };
  }
  if (offsetBytes < totalBytes && (fullBuf[offsetBytes] & 0xc0) === 0x80) {
    recordInspection(inspection, false);
    return {
      error: `offset_bytes (${offsetBytes}) lands on a UTF-8 continuation byte; use the exact nextOffsetBytes returned by the previous page.`
    };
  }

  let end = Math.min(totalBytes, offsetBytes + limitBytes);
  if (end < totalBytes) {
    while (end > offsetBytes && (fullBuf[end] & 0xc0) === 0x80) end--;
  }
  const sliceBuf = fullBuf.subarray(offsetBytes, end);
  const returnedBytes = sliceBuf.length;
  const text = sliceBuf.toString("utf8");
  const truncated = end < totalBytes;
  const nextOffsetBytes = truncated ? end : null;

  if (rawDiff.trim().length > 0 && returnedBytes > 0) {
    if (pendingInspection) {
      pendingInspection.inspectedPaths.push(relFile || ".");
      pendingInspection.successfulRead = true;
    } else {
      inspectedPaths.add(relFile || ".");
      recordInspection(inspection, true);
    }
  }

  const result = {
    diff: totalBytes === 0 ? "(no diff)" : text,
    truncated,
    totalBytes,
    offsetBytes,
    returnedBytes,
    nextOffsetBytes
  };
  if (truncated) {
    result.hint = `Diff truncated at byte ${end}/${totalBytes}. Call git_diff again with offset_bytes=${nextOffsetBytes} (same base_ref/head_ref/file_path) to continue, or use name_only: true to paginate changed files.`;
  }
  return result;
}

function toolWriteFile(args, ctx) {
  const content = args?.content;
  if (typeof content !== "string" || content.includes("\0")) {
    return { error: "content must be a UTF-8 string without NUL bytes." };
  }
  const contentBuf = Buffer.from(content, "utf8");
  if (contentBuf.length > MAX_WRITE_FILE_BYTES) {
    return { error: `content exceeds ${MAX_WRITE_FILE_BYTES} byte limit (${contentBuf.length} bytes).` };
  }

  const preCheck = ctx.guard.assertWritePathAllowed(args?.path, { allowedFiles: ctx.allowedFiles });
  try {
    const lst = fs.lstatSync(preCheck.realPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return capToolError(`Path "${preCheck.displayPath}" is not a regular file.`, ctx.secrets);
    }
    if (lst.size > MAX_WRITE_FILE_BYTES) {
      return capToolError(`File "${preCheck.displayPath}" exceeds ${MAX_WRITE_FILE_BYTES} byte limit (${lst.size} bytes).`, ctx.secrets);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  fs.mkdirSync(path.dirname(preCheck.realPath), { recursive: true });
  const postCheck = ctx.guard.assertWritePathAllowed(args?.path, { allowedFiles: ctx.allowedFiles });
  writeFileAtomicChecked(postCheck.realPath, postCheck.displayPath, contentBuf, ctx);
  return { ok: true, path: postCheck.displayPath, bytes: contentBuf.length };
}

function toolEditFile(args, ctx) {
  const oldText = args?.old_text;
  const newText = args?.new_text;
  const replaceAll = Boolean(args?.replace_all);
  if (typeof oldText !== "string" || !oldText.length || oldText.includes("\0")) {
    return { error: "old_text must be a non-empty string without NUL bytes." };
  }
  if (typeof newText !== "string" || newText.includes("\0")) {
    return { error: "new_text must be a string without NUL bytes." };
  }

  const checked = ctx.guard.assertWritePathAllowed(args?.path, { allowedFiles: ctx.allowedFiles });
  const { text: origText, size: origBytes } = readRegularUtf8FileBounded(checked.realPath, MAX_WRITE_FILE_BYTES);

  let matchCount = 0;
  let searchIdx = 0;
  while ((searchIdx = origText.indexOf(oldText, searchIdx)) !== -1) {
    matchCount++;
    searchIdx += oldText.length;
  }
  if (matchCount === 0) {
    return capToolError(`old_text not found in "${checked.displayPath}".`, ctx.secrets);
  }
  if (matchCount > 1 && !replaceAll) {
    return capToolError(
      `old_text matched ${matchCount} times in "${checked.displayPath}"; set replace_all: true or provide more context.`,
      ctx.secrets
    );
  }

  const oldBytes = Buffer.byteLength(oldText, "utf8");
  const newBytes = Buffer.byteLength(newText, "utf8");
  const projectedBytes = origBytes + (newBytes - oldBytes) * matchCount;
  if (projectedBytes > MAX_WRITE_FILE_BYTES) {
    return capToolError(
      `Edited file "${checked.displayPath}" would exceed ${MAX_WRITE_FILE_BYTES} byte limit (${projectedBytes} bytes).`,
      ctx.secrets
    );
  }

  const nextText = origText.split(oldText).join(newText);
  const nextBuf = Buffer.from(nextText, "utf8");
  const postCheck = ctx.guard.assertWritePathAllowed(args?.path, { allowedFiles: ctx.allowedFiles });
  writeFileAtomicChecked(postCheck.realPath, postCheck.displayPath, nextBuf, ctx);
  return { ok: true, path: postCheck.displayPath, replacements: matchCount, bytes: nextBuf.length };
}

export const HTTP_CHAT_READ_TOOLS = Object.freeze([
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file inside the workspace (max 800 lines / 64 KiB per call).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative or workspace-contained file path." },
          start_line: { type: "integer", description: "1-based start line number (default 1)." },
          end_line: { type: "integer", description: "1-based inclusive end line number." },
          byte_offset: { type: "integer", description: "0-based UTF-8 byte offset within start_line when resuming a single line that exceeds 64 KiB." }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and directories inside the workspace (max 200 entries).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path (default '.')." }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search_text",
      description: "Search text across workspace files (skips .git, node_modules, mcp/dist; max 100 hits).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Exact substring to search for." },
          path: { type: "string", description: "Directory or file path to search (default '.')." },
          case_sensitive: { type: "boolean", description: "Case-sensitive search (default false)." }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "git_diff",
      description:
        "Show read-only git diff for the workspace (only inside git repositories). Supports two-tree diff via base_ref + head_ref, file list pagination via name_only, and UTF-8 byte pagination via offset_bytes/limit_bytes.",
      parameters: {
        type: "object",
        properties: {
          base_ref: { type: "string", description: "Optional git ref/commit/tree/branch to diff against." },
          head_ref: { type: "string", description: "Optional second git ref/commit/tree for two-tree diff (requires base_ref)." },
          file_path: { type: "string", description: "Optional workspace file path filter." },
          name_only: { type: "boolean", description: "When true, return paginated changed file paths instead of diff content (default false)." },
          offset: { type: "integer", description: "Zero-based file offset when name_only is true (default 0)." },
          limit: { type: "integer", description: "Max files per page when name_only is true (1..200, default 100)." },
          offset_bytes: { type: "integer", description: "UTF-8 byte offset on a codepoint boundary for paginated diff content (default 0)." },
          limit_bytes: { type: "integer", description: "Max UTF-8 bytes per diff page (4..131072, default 131072)." }
        }
      }
    }
  }
]);

export const HTTP_CHAT_TOOLS = HTTP_CHAT_READ_TOOLS;

export const HTTP_CHAT_WRITE_TOOLS = Object.freeze([
  ...HTTP_CHAT_READ_TOOLS,
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a UTF-8 text file inside the workspace (max 1 MiB).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative workspace file path." },
          content: { type: "string", description: "Full UTF-8 file contents." }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace exact literal text in an existing UTF-8 file inside the workspace (max 1 MiB).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative workspace file path." },
          old_text: { type: "string", description: "Exact literal substring to replace." },
          new_text: { type: "string", description: "Literal replacement text." },
          replace_all: { type: "boolean", description: "Replace all occurrences (default false)." }
        },
        required: ["path", "old_text", "new_text"]
      }
    }
  }
]);

export function executeWorkspaceTool(name, rawArgs, ctx) {
  let args = {};
  if (typeof rawArgs === "string" && rawArgs.trim()) {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      return capToolError(`Invalid JSON arguments for tool ${name}.`, ctx.secrets);
    }
  } else if (rawArgs && typeof rawArgs === "object") {
    args = rawArgs;
  }

  try {
    switch (name) {
      case "read_file":
        return toolReadFile(args, ctx);
      case "list_dir":
        return toolListDir(args, ctx);
      case "search_text":
        return toolSearchText(args, ctx);
      case "git_diff":
        return toolGitDiff(args, ctx);
      case "write_file":
        if (ctx.allowWrite !== true) {
          return { error: "Write tools are disabled in read-only mode." };
        }
        return toolWriteFile(args, ctx);
      case "edit_file":
        if (ctx.allowWrite !== true) {
          return { error: "Write tools are disabled in read-only mode." };
        }
        return toolEditFile(args, ctx);
      default:
        return capToolError(`Unknown tool "${name}".`, ctx.secrets);
    }
  } catch (err) {
    if (ctx.inspection && (name === "read_file" || name === "search_text" || name === "git_diff")) {
      const rawTarget = name === "git_diff" ? args?.file_path : name === "search_text" ? args?.path || "." : args?.path;
      let isInWorkspace = name === "git_diff" && !(typeof rawTarget === "string" && rawTarget.trim());
      if (!isInWorkspace && typeof rawTarget === "string" && rawTarget.trim() && !rawTarget.includes("\0")) {
        const candidate = path.isAbsolute(rawTarget.trim())
          ? path.resolve(rawTarget.trim())
          : path.resolve(ctx.guard.realCwd, rawTarget.trim());
        try {
          const realTarget = resolveRealPathOrAncestor(candidate);
          isInWorkspace = isWithinOrEqual(ctx.guard.realCwd, realTarget) && ctx.guard.isRealPathAllowed(realTarget);
        } catch {
          isInWorkspace = isWithinOrEqual(ctx.guard.realCwd, candidate);
        }
      }
      if (isInWorkspace) recordInspection(ctx.inspection, false);
    }
    return capToolError(err.message, ctx.secrets);
  }
}

export function shouldSendReasoningEffort(baseUrl, model, effort, modelEfforts = undefined) {
  const wireEffort =
    modelEfforts !== undefined
      ? resolveWireEffortForModel({
          engine: "native_http_chat",
          baseUrl,
          model,
          effort,
          modelEfforts
        })
      : resolveLegacyHttpWireEffort(baseUrl, model, effort);
  return Boolean(wireEffort);
}

function shouldEchoReasoningContent(baseUrl, model, msg) {
  if (msg.reasoning_content !== undefined) return true;
  if (/deepseek/i.test(String(model || ""))) return true;
  try {
    return new URL(baseUrl).hostname.toLowerCase().endsWith("deepseek.com");
  } catch {
    return false;
  }
}

/**
 * Execute a native HTTP Chat Completions job with read-only workspace tools,
 * bounded turns/tool calls/timeouts, signal cancellation, and durable commit order.
 */
export async function executeHttpChatJob(meta, invocation, apiKey, ctx, opts = {}) {
  const resolvedCtx = resolveRuntimeContext(ctx);
  const p = jobPaths(meta.id, resolvedCtx);
  const secrets = [...new Set([...(invocation.secrets || []), ...activeSecrets(resolvedCtx), apiKey].filter(Boolean))];
  const redact = (text) => redactSecrets(text, secrets);
  const options = invocation.options || {};
  const provider = invocation.provider;
  const sessionId = options.resumeId || meta.sessionId || `http_${crypto.randomUUID()}`;
  const allowWrite = options.sandbox === "workspace-write";
  const effectiveCwd = options.execCwd ? path.resolve(options.execCwd) : path.resolve(meta.cwd);
  const stagedMode = Boolean(options.execCwd && path.resolve(options.execCwd) !== path.resolve(meta.cwd));
  const allowedFiles =
    Array.isArray(options.allowedFiles) && options.allowedFiles.length > 0
      ? new Set(options.allowedFiles)
      : null;

  const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const jobTimeoutMs = opts.jobTimeoutMs ?? JOB_TIMEOUT_MS;
  const maxTurns = opts.maxTurns ?? (allowWrite ? MAX_WRITE_TURNS : MAX_TURNS);
  const maxToolCalls = opts.maxToolCalls ?? (allowWrite ? MAX_WRITE_TOOL_CALLS : MAX_TOOL_CALLS);
  const maxContextBytes = opts.maxContextBytes ?? MAX_CONTEXT_BYTES;
  const wrapUpReserveMs =
    opts.wrapUpReserveMs ?? Math.min(WRAP_UP_TIME_RESERVE_MS, requestTimeoutMs, Math.floor(jobTimeoutMs * 0.2));
  const jobDeadlineMs = Date.now() + jobTimeoutMs;
  const explorationDeadlineMs = allowWrite
    ? jobDeadlineMs
    : Math.max(Date.now(), jobDeadlineMs - wrapUpReserveMs);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  const wireEffort =
    options.modelEfforts !== undefined
      ? resolveWireEffortForModel({
          engine: "native_http_chat",
          baseUrl: provider.baseUrl,
          model: options.model,
          effort: options.effort,
          modelEfforts: options.modelEfforts
        })
      : resolveLegacyHttpWireEffort(provider.baseUrl, options.model, options.effort);
  const startMeta = updateMeta(
    meta.id,
    { status: "running", phase: "http chat working", pid: process.pid, sessionId, wireEffort },
    resolvedCtx
  );
  if (!startMeta || startMeta.status === "cancelling" || startMeta.status === "cancelled") {
    return {
      finished: startMeta,
      code: 130,
      cancelled: true,
      body: "",
      stderr: ""
    };
  }

  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(p.log, "w", 0o600);
  if (process.platform !== "win32") fs.chmodSync(p.log, 0o600);

  const writeLogLine = (obj) => {
    const line = redact(JSON.stringify(obj));
    fs.writeSync(logFd, line + "\n");
  };

  writeLogLine({ type: "thread.started", thread_id: sessionId });

  const jobController = new AbortController();
  let abortReason = null;
  let abortKind = null;

  const onSignal = (sig) => {
    if (jobController.signal.aborted) return;
    abortKind = "cancelled";
    abortReason = `Cancelled by ${sig}`;
    jobController.abort(new Error(abortReason));
  };
  const onExternalAbort = () => {
    if (jobController.signal.aborted) return;
    abortKind = "cancelled";
    abortReason = "Cancelled";
    jobController.abort(new Error(abortReason));
  };
  const externalSignal = opts.signal || opts.abortSignal || null;
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const jobTimer = setTimeout(() => {
    if (jobController.signal.aborted) return;
    abortKind = "timeout";
    abortReason = `Job timed out after ${Math.round(jobTimeoutMs / 1000)}s`;
    jobController.abort(new Error(abortReason));
  }, jobTimeoutMs);

  let finalStatus = "failed";
  let exitCode = 1;
  let phase = "http chat failed";
  let bodyText = "";
  let errorText = "";

  let inputTokens = null;
  let cachedInputTokens = null;
  let outputTokens = null;
  let totalTokens = null;
  let tokensKnown = false;
  const toFiniteNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const addMeasured = (acc, val) => (val === null ? acc : acc === null ? val : acc + val);

  const inspectedPaths = new Set();
  const readFiles = new Set();
  const fullyReadFiles = new Set();
  const readFileRanges = new Map();
  const inspection = { successfulReadCount: 0, failedReadCount: 0 };
  const modifiedPaths = new Set();
  const stagedPaths = new Set();
  const backupDir = !stagedMode && allowWrite ? path.join(p.dir, "backups") : null;
  const backupsManifestPath = backupDir ? path.join(backupDir, "manifest.json") : null;
  const backupState = { created: false, entries: new Map() };
  const cleanMessages = [];

  let toolCallsUsed = 0;
  let turnsUsed = 0;
  let wrapUpAttempted = false;
  let wrapUpCompleted = false;
  let stopReason = null;

  try {
    if (!apiKey) {
      throw new Error(`Configure an API key for ${provider.label}.`);
    }

    const guard = createWorkspaceAccessGuard({
      cwd: effectiveCwd,
      storeDir: resolvedCtx.storeDir,
      codexHome: resolvedCtx.codexHome,
      extraReadRoots: invocation.extraReadRoots || [],
      allowStagingRoot: stagedMode
    });

    const activeTools = allowWrite ? HTTP_CHAT_WRITE_TOOLS : HTTP_CHAT_READ_TOOLS;
    const warnThreshold = Math.max(1, Math.min(10, Math.floor(maxToolCalls * 0.2)));
    const modeHint = allowWrite
      ? [
          `You are operating in workspace-write mode with tools: read_file (max ${MAX_READ_LINES} lines / ${Math.round(MAX_READ_OUTPUT_BYTES / 1024)} KiB per call), list_dir, search_text, git_diff, write_file, edit_file.`,
          `Budget: max ${maxToolCalls} tool calls across max ${maxTurns} turns. Plan tool usage efficiently and batch independent calls.`,
          "Inspect files before editing. Make surgical changes with edit_file or write_file.",
          allowedFiles ? `You may modify ONLY these files: ${[...allowedFiles].join(", ")}.` : null
        ]
          .filter(Boolean)
          .join(" ")
      : [
          `You are operating in read-only workspace mode with tools: read_file (max ${MAX_READ_LINES} lines / ${Math.round(MAX_READ_OUTPUT_BYTES / 1024)} KiB per call), list_dir, search_text, git_diff.`,
          `Budget: max ${maxToolCalls} tool calls across max ${maxTurns} turns. Inspect files directly using your tools before making claims, batch independent calls, and leave room to conclude.`
        ].join(" ");
    const systemParts = [options.developerInstructions, modeHint].filter(Boolean);
    const messages = [{ role: "system", content: systemParts.join("\n\n") }];

    let userPrompt = options.prompt || "Review the workspace changes carefully.";
    if (options.parentJobId) {
      const parentSession = readSession(options.parentJobId, resolvedCtx);
      if (!parentSession || !Array.isArray(parentSession.messages)) {
        throw new Error(`Parent session "${options.parentJobId}" is missing or corrupt.`);
      }
      for (const m of parentSession.messages) {
        if ((m.role === "user" || m.role === "assistant") && typeof m.content === "string") {
          const cleanTurn = { role: m.role, content: m.content };
          messages.push(cleanTurn);
          cleanMessages.push(cleanTurn);
        }
      }
      if (Array.isArray(parentSession.inspectedPaths) && parentSession.inspectedPaths.length > 0) {
        userPrompt = `[Round 1 inspected paths: ${parentSession.inspectedPaths.join(", ")}]\n\n${userPrompt}`;
      }
    }

    const currentUserMsg = { role: "user", content: userPrompt };
    messages.push(currentUserMsg);
    cleanMessages.push({ role: "user", content: redact(userPrompt) });

    let assistantFinal = "";

    const checkAbsoluteDeadlineInTry = () => {
      if (jobController.signal.aborted) {
        throw jobController.signal.reason || new Error(abortReason || "Aborted");
      }
      if (Date.now() >= jobDeadlineMs) {
        abortKind = "timeout";
        abortReason = `Job timed out after ${Math.round(jobTimeoutMs / 1000)}s`;
        jobController.abort(new Error(abortReason));
        throw jobController.signal.reason;
      }
    };

    const buildRequestBody = (messagesArr, toolsArr) => {
      const body = {
        model: options.model,
        messages: messagesArr
      };
      if (toolsArr) {
        body.tools = toolsArr;
        body.tool_choice = "auto";
      }
      if (wireEffort) {
        body.reasoning_effort = wireEffort;
      }
      return body;
    };

    const serializedRequestBytes = (messagesArr, toolsArr) =>
      Buffer.byteLength(JSON.stringify(buildRequestBody(messagesArr, toolsArr)), "utf8");

    const recordTurnUsage = (usage) => {
      if (!usage || typeof usage !== "object") return;
      const turnIn = toFiniteNum(usage.prompt_tokens ?? usage.input_tokens);
      const turnCached = toFiniteNum(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_input_tokens);
      const turnOut = toFiniteNum(usage.completion_tokens ?? usage.output_tokens);
      const turnTotal = toFiniteNum(usage.total_tokens);
      if (turnIn !== null || turnCached !== null || turnOut !== null || turnTotal !== null) {
        tokensKnown = true;
        inputTokens = addMeasured(inputTokens, turnIn);
        cachedInputTokens = addMeasured(cachedInputTokens, turnCached);
        outputTokens = addMeasured(outputTokens, turnOut);
        if (turnTotal !== null) {
          totalTokens = addMeasured(totalTokens, turnTotal);
        } else if (turnIn !== null && turnOut !== null) {
          totalTokens = addMeasured(totalTokens, turnIn + turnOut);
        }
        writeLogLine({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                cached_input_tokens: cachedInputTokens
              }
            }
          }
        });
      }
    };

    const invalidateFileCoverage = (realPath) => {
      const key = normalizeComparePath(realPath);
      const existing = readFileRanges.get(key);
      if (existing) {
        fullyReadFiles.delete(existing.realPath);
        readFileRanges.delete(key);
      }
    };

    const commitPendingInspection = (pending) => {
      if (pending.successfulRead === true) {
        inspection.successfulReadCount++;
        for (const pLabel of pending.inspectedPaths) {
          inspectedPaths.add(pLabel);
        }
      }
      const cov = pending.readFileCoverage;
      if (!cov) return;
      readFiles.add(cov.realPath);
      const key = normalizeComparePath(cov.realPath);
      let entry = readFileRanges.get(key);
      if (!entry || entry.contentSha256 !== cov.contentSha256) {
        if (entry) {
          fullyReadFiles.delete(entry.realPath);
        }
        entry = {
          realPath: cov.realPath,
          contentSha256: cov.contentSha256,
          totalLines: cov.totalLines,
          fullLines: [],
          partialLines: new Map()
        };
        readFileRanges.set(key, entry);
      }
      if (!cov.isOversizedSingleLine) {
        entry.fullLines = mergeInclusiveIntervals(entry.fullLines, cov.startLine, cov.endLine);
        for (const lineNo of entry.partialLines.keys()) {
          if (lineNo >= cov.startLine && lineNo <= cov.endLine) {
            entry.partialLines.delete(lineNo);
          }
        }
      } else {
        let partial = entry.partialLines.get(cov.startLine);
        if (!partial) {
          partial = { totalBytes: cov.lineTotalBytes, byteIntervals: [] };
        }
        partial.totalBytes = cov.lineTotalBytes;
        partial.byteIntervals = mergeInclusiveIntervals(
          partial.byteIntervals,
          cov.byteOffset,
          cov.byteOffset + cov.returnedBytes - 1
        );
        if (
          partial.byteIntervals.length === 1 &&
          partial.byteIntervals[0][0] === 0 &&
          partial.byteIntervals[0][1] >= partial.totalBytes - 1
        ) {
          entry.partialLines.delete(cov.startLine);
          entry.fullLines = mergeInclusiveIntervals(entry.fullLines, cov.startLine, cov.startLine);
        } else {
          entry.partialLines.set(cov.startLine, partial);
        }
      }
      if (
        entry.fullLines.length === 1 &&
        entry.fullLines[0][0] === 1 &&
        entry.fullLines[0][1] >= entry.totalLines
      ) {
        fullyReadFiles.add(entry.realPath);
      }
    };

    const requestChatCompletionTurn = async ({ tools, turnTimeoutMs, softDeadlineMs = null }) => {
      checkAbsoluteDeadlineInTry();
      const reqBodyJson = JSON.stringify(buildRequestBody(messages, tools));
      if (Buffer.byteLength(reqBodyJson, "utf8") > maxContextBytes) {
        throw new Error(`Exceeded maximum request context budget (${maxContextBytes} bytes).`);
      }

      const reqController = new AbortController();
      const onJobAbort = () => reqController.abort(jobController.signal.reason);
      jobController.signal.addEventListener("abort", onJobAbort, { once: true });

      const softRemaining = softDeadlineMs !== null ? softDeadlineMs - Date.now() : Infinity;
      if (softRemaining <= 0) {
        jobController.signal.removeEventListener("abort", onJobAbort);
        throw new ExplorationDeadlineError();
      }
      const useSoftTimer = softRemaining < turnTimeoutMs;
      const localTimeoutMs = useSoftTimer ? softRemaining : turnTimeoutMs;
      const reqTimer = setTimeout(() => {
        if (useSoftTimer) {
          reqController.abort(new ExplorationDeadlineError());
        } else {
          reqController.abort(new Error(`Request timed out after ${Math.round(turnTimeoutMs / 1000)}s`));
        }
      }, localTimeoutMs);

      let response;
      let respJson;
      try {
        response = await fetchImpl(`${provider.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`
          },
          body: reqBodyJson,
          redirect: "error",
          signal: reqController.signal
        });
        const rawText = await response.text();
        try {
          respJson = rawText ? JSON.parse(rawText) : null;
        } catch {
          respJson = null;
        }
        if (!response.ok) {
          checkAbsoluteDeadlineInTry();
          const msgDetail = respJson?.error?.message || respJson?.message || rawText.slice(0, 300);
          throw Object.assign(
            new Error(redact(`HTTP ${response.status} from ${provider.label}: ${msgDetail}`)),
            { status: response.status }
          );
        }
      } catch (err) {
        if (jobController.signal.aborted) {
          throw jobController.signal.reason || err;
        }
        if (reqController.signal.aborted) {
          throw reqController.signal.reason || err;
        }
        throw err;
      } finally {
        clearTimeout(reqTimer);
        jobController.signal.removeEventListener("abort", onJobAbort);
      }

      recordTurnUsage(respJson?.usage);
      checkAbsoluteDeadlineInTry();

      const choice = respJson?.choices?.[0];
      const msg = choice?.message;
      if (!msg || typeof msg !== "object") {
        throw new Error("Invalid chat/completions response: missing choices[0].message.");
      }
      const hasFinishReason =
        Object.prototype.hasOwnProperty.call(choice, "finish_reason") && choice.finish_reason !== undefined;
      if (hasFinishReason) {
        const rawFinishReason = choice.finish_reason;
        if (typeof rawFinishReason !== "string" || !rawFinishReason.trim()) {
          throw new Error(
            `Malformed finish_reason (${JSON.stringify(rawFinishReason)}) from ${provider.label}.`
          );
        }
        if (rawFinishReason === "length") {
          throw new Error(`Truncated response (finish_reason=length) from ${provider.label}.`);
        }
        if (
          rawFinishReason !== "stop" &&
          rawFinishReason !== "end_turn" &&
          rawFinishReason !== "tool_calls" &&
          rawFinishReason !== "function_call"
        ) {
          throw new Error(`Incomplete response (finish_reason=${rawFinishReason}) from ${provider.label}.`);
        }
      }
      if (msg.tool_calls !== undefined && msg.tool_calls !== null) {
        if (!Array.isArray(msg.tool_calls)) {
          throw new Error("Invalid chat/completions response: tool_calls must be an array.");
        }
        const seenToolCallIds = new Set();
        for (const tc of msg.tool_calls) {
          if (!tc || typeof tc !== "object" || Array.isArray(tc)) {
            throw new Error("Invalid chat/completions response: each tool_call must be an object.");
          }
          if (typeof tc.id !== "string" || !tc.id.trim()) {
            throw new Error("Invalid chat/completions response: tool_call.id must be a non-empty string.");
          }
          if (seenToolCallIds.has(tc.id)) {
            throw new Error(`Invalid chat/completions response: duplicate tool_call.id "${tc.id}".`);
          }
          seenToolCallIds.add(tc.id);
          if (tc.type !== "function") {
            throw new Error('Invalid chat/completions response: tool_call.type must be "function".');
          }
          if (!tc.function || typeof tc.function !== "object" || Array.isArray(tc.function)) {
            throw new Error("Invalid chat/completions response: tool_call.function must be an object.");
          }
          if (typeof tc.function.name !== "string" || !tc.function.name.trim()) {
            throw new Error("Invalid chat/completions response: tool_call.function.name must be a non-empty string.");
          }
          if (typeof tc.function.arguments !== "string") {
            throw new Error("Invalid chat/completions response: tool_call.function.arguments must be a string.");
          }
        }
      }
      return { choice, msg };
    };

    const validateFinalCompletion = (choice, msg, contextLabel) => {
      if (choice.finish_reason !== undefined && choice.finish_reason !== "stop" && choice.finish_reason !== "end_turn") {
        throw new Error(`Incomplete assistant response (finish_reason=${choice.finish_reason}) in ${contextLabel}.`);
      }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        throw new Error(`Unexpected tool_calls in ${contextLabel}.`);
      }
      const content = typeof msg.content === "string" ? msg.content : "";
      if (!content.trim()) {
        throw new Error(`Empty assistant response in ${contextLabel}.`);
      }
      return content;
    };

    const commitFinalAssistant = (content) => {
      checkAbsoluteDeadlineInTry();
      const redacted = redact(content);
      cleanMessages.push({ role: "assistant", content: redacted });
      writeLogLine({
        type: "item.completed",
        item: { type: "agent_message", text: redacted }
      });
      assistantFinal = content;
    };

    // Pre-Turn-1 context preflight (handles oversized resumed history).
    if (serializedRequestBytes(messages, activeTools) > maxContextBytes) {
      if (!allowWrite && serializedRequestBytes([...messages, WRAP_UP_USER_MESSAGE], null) <= maxContextBytes) {
        stopReason = "context_budget";
      } else {
        throw new Error(`Exceeded maximum request context budget (${maxContextBytes} bytes).`);
      }
    }

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (stopReason !== null) break;
      checkAbsoluteDeadlineInTry();
      if (!allowWrite && Date.now() >= explorationDeadlineMs) {
        stopReason = "deadline_reserve";
        break;
      }
      if (turn > 1 && serializedRequestBytes(messages, activeTools) > maxContextBytes) {
        if (!allowWrite) {
          stopReason = "context_budget";
          break;
        }
        throw new Error(`Exceeded maximum request context budget (${maxContextBytes} bytes).`);
      }

      turnsUsed++;
      let turnResp;
      try {
        turnResp = await requestChatCompletionTurn({
          tools: activeTools,
          turnTimeoutMs: requestTimeoutMs,
          softDeadlineMs: allowWrite ? null : explorationDeadlineMs
        });
      } catch (err) {
        if (!allowWrite && err instanceof ExplorationDeadlineError && !jobController.signal.aborted) {
          stopReason = "deadline_reserve";
          break;
        }
        throw err;
      }

      const { choice, msg } = turnResp;
      const toolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 ? msg.tool_calls : null;
      if (toolCalls) {
        const assistantToolMsg = {
          role: "assistant",
          content: msg.content ?? "",
          tool_calls: toolCalls
        };
        if (shouldEchoReasoningContent(provider.baseUrl, options.model, msg)) {
          assistantToolMsg.reasoning_content = msg.reasoning_content ?? "";
        }
        if (msg.reasoning_details !== undefined) {
          assistantToolMsg.reasoning_details = msg.reasoning_details;
        }

        if (allowWrite) {
          if (turn >= maxTurns) {
            throw new Error(`Exceeded maximum turns (${maxTurns}) without a final response.`);
          }
          if (toolCallsUsed + toolCalls.length > maxToolCalls) {
            throw new Error(`Exceeded maximum tool call budget (${maxToolCalls}).`);
          }
          const batchWorstCaseBytes = toolCalls.reduce((sum, tc) => sum + estimateWriteToolResultBytes(tc), 0);
          if (serializedRequestBytes([...messages, assistantToolMsg], activeTools) + batchWorstCaseBytes > maxContextBytes) {
            throw new Error(`Exceeded maximum request context budget (${maxContextBytes} bytes).`);
          }
        } else {
          const allStopStubs = toolCalls.map((tc) => makeStopStubToolMsg(tc));
          if (serializedRequestBytes([...messages, assistantToolMsg, ...allStopStubs, WRAP_UP_USER_MESSAGE], null) > maxContextBytes) {
            stopReason = "context_budget";
            break;
          }
        }

        messages.push(assistantToolMsg);

        for (let idx = 0; idx < toolCalls.length; idx++) {
          checkAbsoluteDeadlineInTry();
          const tc = toolCalls[idx];
          const remainingStubs = toolCalls.slice(idx + 1).map((rTc) => makeStopStubToolMsg(rTc));

          if (!allowWrite && (stopReason !== null || toolCallsUsed >= maxToolCalls || Date.now() >= explorationDeadlineMs)) {
            stopReason = stopReason || (toolCallsUsed >= maxToolCalls ? "tool_budget" : "deadline_reserve");
            messages.push(makeStopStubToolMsg(tc));
            continue;
          }

          toolCallsUsed++;
          const fnName = tc.function.name;
          const fnArgs = tc.function.arguments;
          const pendingInspection = { successfulRead: false, inspectedPaths: [], readFileCoverage: null };
          const toolDeadlineMs = allowWrite ? jobDeadlineMs : explorationDeadlineMs;
          writeLogLine({ type: "item.started", item: { type: "tool_call", name: fnName } });
          const resultObj = executeWorkspaceTool(fnName, fnArgs, {
            guard,
            secrets,
            inspectedPaths,
            inspection,
            pendingInspection,
            toolDeadlineMs,
            onFileMutated: invalidateFileCoverage,
            allowWrite,
            allowedFiles,
            stagedMode,
            modifiedPaths,
            stagedPaths,
            meta,
            backupDir,
            backupsManifestPath,
            backupState,
            ctx: resolvedCtx
          });
          writeLogLine({ type: "item.completed", item: { type: "tool_call", name: fnName } });
          checkAbsoluteDeadlineInTry();

          const toolCallId = tc.id;
          const plainMsg = {
            role: "tool",
            tool_call_id: toolCallId,
            content: redact(JSON.stringify(resultObj))
          };
          let withWarningMsg = null;
          if (idx === toolCalls.length - 1 && stopReason === null) {
            const remainingCalls = maxToolCalls - toolCallsUsed;
            const remainingTurns = maxTurns - turn;
            const remainingContextBytes = maxContextBytes - serializedRequestBytes([...messages, plainMsg], activeTools);
            const shouldWarn =
              (remainingCalls > 0 && remainingCalls <= warnThreshold) ||
              (remainingTurns > 0 && remainingTurns <= 2) ||
              remainingContextBytes < Math.floor(maxContextBytes * 0.2);
            if (shouldWarn) {
              withWarningMsg = {
                role: "tool",
                tool_call_id: toolCallId,
                content: redact(
                  JSON.stringify({
                    ...resultObj,
                    _budget_warning: {
                      remainingToolCalls: remainingCalls,
                      remainingTurns,
                      remainingContextBytes,
                      message: "Budget is running low. Consolidate remaining checks and prepare your final response."
                    }
                  })
                )
              };
            }
          }

          if (!allowWrite) {
            if (
              withWarningMsg &&
              serializedRequestBytes([...messages, withWarningMsg, ...remainingStubs, WRAP_UP_USER_MESSAGE], null) <=
                maxContextBytes
            ) {
              messages.push(withWarningMsg);
              commitPendingInspection(pendingInspection);
            } else if (
              serializedRequestBytes([...messages, plainMsg, ...remainingStubs, WRAP_UP_USER_MESSAGE], null) <=
              maxContextBytes
            ) {
              messages.push(plainMsg);
              commitPendingInspection(pendingInspection);
            } else {
              messages.push(makeStopStubToolMsg(tc));
              stopReason = "context_budget";
            }
          } else {
            if (withWarningMsg && serializedRequestBytes([...messages, withWarningMsg], activeTools) <= maxContextBytes) {
              messages.push(withWarningMsg);
            } else {
              messages.push(plainMsg);
            }
            commitPendingInspection(pendingInspection);
          }
        }

        checkAbsoluteDeadlineInTry();
        if (!allowWrite) {
          if (stopReason !== null) break;
          if (toolCallsUsed >= maxToolCalls) {
            stopReason = "tool_budget";
            break;
          }
          if (Date.now() >= explorationDeadlineMs) {
            stopReason = "deadline_reserve";
            break;
          }
          if (turn === maxTurns) {
            stopReason = "turn_budget";
            break;
          }
        }
        continue;
      }

      commitFinalAssistant(validateFinalCompletion(choice, msg, "assistant turn"));
      stopReason = "completed";
      break;
    }

    if (stopReason !== "completed") {
      if (allowWrite) {
        throw new Error(`Exceeded maximum turns (${maxTurns}) without a final response.`);
      }
      if (stopReason === null) {
        stopReason = "turn_budget";
      }
      checkAbsoluteDeadlineInTry();
      wrapUpAttempted = true;
      messages.push(WRAP_UP_USER_MESSAGE);
      const { choice: wrapChoice, msg: wrapMsg } = await requestChatCompletionTurn({
        tools: null,
        turnTimeoutMs: requestTimeoutMs
      });
      commitFinalAssistant(validateFinalCompletion(wrapChoice, wrapMsg, "final wrap-up"));
      wrapUpCompleted = true;
    }

    bodyText = redact(assistantFinal).trim();
    finalStatus = "completed";
    exitCode = 0;
    phase = "done";
  } catch (err) {
    if (abortKind === "cancelled") {
      finalStatus = "cancelled";
      exitCode = 130;
      phase = "cancelled";
      errorText = redact(abortReason || err.message || "Cancelled");
    } else if (abortKind === "timeout") {
      finalStatus = "failed";
      exitCode = 124;
      phase = "timeout";
      errorText = redact(abortReason || err.message || "Job timed out");
    } else {
      finalStatus = "failed";
      exitCode = 1;
      phase = err?.status ? `http ${err.status}` : "http chat failed";
      errorText = redact(err?.message || "HTTP chat execution failed");
    }
    bodyText = bodyText || errorText;
  } finally {
    clearTimeout(jobTimer);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  // Durable commit order:
  // 1. JSONL already streamed above
  // 2. Atomically write redacted output.txt (0o600)
  writePrivateText(p.output, bodyText);

  // 3. For completed HTTP jobs, atomically write redacted session.json (0o600, NO reasoning_content)
  if (finalStatus === "completed") {
    writeSession(
      meta.id,
      {
        version: 1,
        jobId: meta.id,
        sessionId,
        parentJobId: meta.parentJobId ?? null,
        providerId: meta.providerId,
        baseUrl: meta.baseUrl ?? null,
        model: meta.model,
        kind: meta.kind,
        cwd: path.resolve(meta.cwd),
        reviewScope: meta.reviewScope ?? null,
        inspectedPaths: [...inspectedPaths],
        messages: cleanMessages,
        createdAt: meta.createdAt || new Date().toISOString()
      },
      resolvedCtx
    );
  }

  // 4. Append terminal turn.completed / turn.failed JSONL event and close codex.log
  try {
    if (finalStatus === "completed") {
      writeLogLine({
        type: "turn.completed",
        usage: tokensKnown
          ? {
              input_tokens: inputTokens,
              cached_input_tokens: cachedInputTokens,
              output_tokens: outputTokens
            }
          : null
      });
    } else {
      writeLogLine({
        type: "turn.failed",
        error: { message: errorText || phase }
      });
    }
  } finally {
    fs.closeSync(logFd);
  }

  // 5. Last step: atomically commit meta.json (0o600)
  const tokens = tokensKnown
    ? {
        input: inputTokens,
        cachedInput: cachedInputTokens,
        output: outputTokens,
        total: totalTokens,
        tokensKnown: true
      }
    : {
        input: null,
        cachedInput: null,
        output: null,
        total: null,
        tokensKnown: false
      };
  const toolBudget = {
    toolCallsUsed,
    maxToolCalls,
    turnsUsed,
    maxTurns,
    wrapUpAttempted,
    wrapUpCompleted,
    stopReason
  };
  const workspaceInspection = {
    inspected: inspection.successfulReadCount > 0,
    successfulReads: inspection.successfulReadCount,
    failedReads: inspection.failedReadCount,
    inspectedPaths: [...inspectedPaths],
    readFiles: [...readFiles],
    fullyReadFiles: [...fullyReadFiles]
  };
  const terminalPatch = {
    status: finalStatus,
    phase,
    exitCode,
    sessionId,
    wireEffort,
    tokens,
    toolBudget,
    workspaceInspection
  };
  if (stagedMode && finalStatus === "completed") {
    const trans = await transitionJobToIntegrating(
      meta.id,
      {
        sessionId,
        wireEffort,
        tokens,
        toolBudget,
        workspaceInspection,
        stagedFiles: [...stagedPaths]
      },
      resolvedCtx
    );
    if (!trans.allowed) {
      return {
        finished: trans.meta,
        code: 130,
        cancelled: true,
        body: bodyText,
        stderr: errorText
      };
    }
    return {
      finished: trans.meta,
      code: exitCode,
      body: bodyText,
      stderr: ""
    };
  }
  if (stagedMode) {
    terminalPatch.stagedFiles = [...stagedPaths];
    terminalPatch.finishedAt = new Date().toISOString();
  } else {
    terminalPatch.finishedAt = new Date().toISOString();
    terminalPatch.modifiedFiles = [...modifiedPaths];
    if (backupState.created && backupDir) {
      terminalPatch.backupDir = backupDir;
    }
  }
  const commit = await commitJobTerminalMeta(meta.id, terminalPatch, resolvedCtx);
  if (!commit.committed) {
    return {
      finished: commit.meta,
      code: 130,
      cancelled: true,
      body: bodyText,
      stderr: errorText
    };
  }

  return {
    finished: commit.meta,
    code: exitCode,
    body: bodyText,
    stderr: finalStatus === "completed" ? "" : errorText
  };
}
