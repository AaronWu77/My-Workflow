// Incremental file readers, LRU cache, expanding-window rollout metrics cache,
// and safe activity/URI helpers for Codex Monitor. Pure Node ESM, zero external deps.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ANCHOR_CHECK_BYTES = 64;
const MAX_APPEND_DELTA_BYTES = 256 * 1024;
const ROLLOUT_CACHE_MAX_ENTRIES = 1024;
const ROLLOUT_WINDOWS = [
  32 * 1024,
  64 * 1024,
  128 * 1024,
  256 * 1024,
  512 * 1024,
  1024 * 1024,
  2 * 1024 * 1024
];
const TOKEN_COUNT_NEEDLE = Buffer.from("token_count");

export const EMPTY_ROLLOUT_METRICS = Object.freeze({
  sizeBytes: 0,
  inputTokens: null,
  outputTokens: null,
  cacheWriteTokens: null,
  cacheReadTokens: null,
  found: false
});

/**
 * Stat a file path without throwing. Returns `size: -1` when missing/unreadable.
 * @param {string} filePath
 * @returns {{ mtime: number, size: number, ino: number }}
 */
export function statOf(filePath) {
  if (!filePath) return { mtime: 0, size: -1, ino: 0 };
  try {
    const s = fs.statSync(filePath);
    return { mtime: s.mtimeMs, size: s.size, ino: Number(s.ino) || 0 };
  } catch {
    return { mtime: 0, size: -1, ino: 0 };
  }
}

/**
 * Compact stat signature suitable as a cache or ETag component.
 * @param {{ mtime: number, size: number, ino: number }} s
 */
export function statKey(s) {
  return `${s.mtime}:${s.size}:${s.ino}`;
}

/**
 * Bounded Map-backed LRU cache.
 * @param {number} [maxEntries=512]
 */
export function createLru(maxEntries = 512) {
  const limit = Math.max(1, Math.floor(Number(maxEntries) || 512));
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > limit) {
        map.delete(map.keys().next().value);
      }
      return value;
    },
    has(key) {
      return map.has(key);
    },
    delete(key) {
      return map.delete(key);
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    }
  };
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
  if (len === 0) return buf;
  if ((buf[len - 1] & 0x80) === 0) return buf;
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

/**
 * Read at most the first `maxBytes` of a file via openSync + readSync,
 * avoiding full-file reads and trimming any split trailing UTF-8 sequence.
 * @param {string} filePath
 * @param {number} [maxBytes=4096]
 * @returns {string}
 */
export function readHeadText(filePath, maxBytes = 4096) {
  if (!filePath) return "";
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 4096));
  let fd = -1;
  try {
    fd = fs.openSync(filePath, "r");
    const st = fs.fstatSync(fd);
    if (st.size <= 0) return "";
    const truncated = st.size > limit;
    const toRead = truncated ? limit : st.size;
    const buf = readExact(fd, toRead, 0);
    if (!buf) return "";
    const clean = truncated ? trimIncompleteTrailingUtf8(buf) : buf;
    return clean.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Read at most the last `maxBytes` of a file via openSync + readSync without
 * breaking line or UTF-8 character boundaries when truncated.
 * @param {string} filePath
 * @param {number} [maxBytes=16384]
 * @returns {{ text: string, truncated: boolean, size: number }}
 */
export function readTailText(filePath, maxBytes = 16384) {
  if (!filePath) return { text: "", truncated: false, size: 0 };
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 16384));
  let fd = -1;
  try {
    fd = fs.openSync(filePath, "r");
    const st = fs.fstatSync(fd);
    const size = st.size;
    if (size <= 0) return { text: "", truncated: false, size: 0 };
    const truncated = size > limit;
    if (!truncated) {
      const buf = readExact(fd, size, 0);
      return { text: buf ? buf.toString("utf8") : "", truncated: false, size };
    }
    const startPos = size - limit;
    const raw = readExact(fd, limit + 1, startPos - 1);
    if (!raw) return { text: "", truncated: true, size };
    const prevByte = raw[0];
    const slice = raw.subarray(1);
    let clean = slice;
    if (prevByte !== 0x0a) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl >= 0 && firstNl + 1 < slice.length) {
        clean = slice.subarray(firstNl + 1);
      } else {
        clean = trimLeadingUtf8Continuation(slice);
      }
    }
    return { text: clean.toString("utf8"), truncated: true, size };
  } catch {
    return { text: "", truncated: false, size: 0 };
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function nextTailAnchor(prevAnchor, slice, completeLen) {
  if (completeLen >= ANCHOR_CHECK_BYTES) {
    return Buffer.from(slice.subarray(completeLen - ANCHOR_CHECK_BYTES, completeLen));
  }
  const keep = Buffer.concat([prevAnchor, slice.subarray(0, completeLen)]);
  return Buffer.from(keep.subarray(Math.max(0, keep.length - ANCHOR_CHECK_BYTES)));
}

function nextHeadAnchor(prevHead, slice, completeLen) {
  if (prevHead.length >= ANCHOR_CHECK_BYTES || completeLen <= 0) return prevHead;
  const keep = Buffer.concat([prevHead, slice.subarray(0, completeLen)]);
  return Buffer.from(keep.subarray(0, Math.min(ANCHOR_CHECK_BYTES, keep.length)));
}

function scanBufferForTokenCount(buf) {
  let end = buf.length;
  while (end > 0) {
    const nl = buf.lastIndexOf(0x0a, end - 1);
    const start = nl + 1;
    if (end > start) {
      const lineEnd = buf[end - 1] === 0x0d ? end - 1 : end;
      if (lineEnd > start && buf.subarray(start, lineEnd).includes(TOKEN_COUNT_NEEDLE)) {
        const line = buf.toString("utf8", start, lineEnd).trim();
        if (line.startsWith("{")) {
          try {
            const ev = JSON.parse(line);
            const u = ev?.payload?.type === "token_count" ? ev.payload.info?.total_token_usage : null;
            if (u) {
              const nullableNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
              return {
                inputTokens: nullableNum(u.input_tokens),
                outputTokens: nullableNum(u.output_tokens),
                cacheWriteTokens: nullableNum(u.cache_write_input_tokens),
                cacheReadTokens: nullableNum(u.cached_input_tokens),
                found: true
              };
            }
          } catch {}
        }
      }
    }
    end = nl;
  }
  return null;
}

const rolloutCache = createLru(ROLLOUT_CACHE_MAX_ENTRIES);
const rolloutStats = { hits: 0, appends: 0, misses: 0 };

export function getRolloutCacheStats() {
  return { ...rolloutStats, size: rolloutCache.size };
}

export function clearRolloutCache() {
  rolloutCache.clear();
  rolloutStats.hits = 0;
  rolloutStats.appends = 0;
  rolloutStats.misses = 0;
}

function tryReadRolloutAppend(rolloutPath, hit) {
  let fd = -1;
  try {
    fd = fs.openSync(rolloutPath, "r");
    const st = fs.fstatSync(fd);
    const ino = Number(st.ino) || 0;
    if (ino !== hit.ino || st.size < hit.size || hit.readOffset > st.size) return null;
    if (st.size - hit.readOffset > MAX_APPEND_DELTA_BYTES) return null;
    if (hit.headAnchor.length > 0) {
      const head = readExact(fd, hit.headAnchor.length, 0);
      if (!head || !head.equals(hit.headAnchor)) return null;
    }
    if (hit.anchor.length > 0) {
      const tail = readExact(fd, hit.anchor.length, hit.readOffset - hit.anchor.length);
      if (!tail || !tail.equals(hit.anchor)) return null;
    }
    const delta = readExact(fd, st.size - hit.readOffset, hit.readOffset);
    if (!delta) return null;
    if (hit.rem.length > 0 && (delta.length < hit.rem.length || !delta.subarray(0, hit.rem.length).equals(hit.rem))) {
      return null;
    }

    const found = scanBufferForTokenCount(delta);
    const metrics = found
      ? { sizeBytes: st.size, ...found }
      : { ...hit.metrics, sizeBytes: st.size };

    const lastNl = delta.lastIndexOf(0x0a);
    let readOffset = hit.readOffset;
    let anchor = hit.anchor;
    let headAnchor = hit.headAnchor;
    if (lastNl >= 0) {
      const completeLen = lastNl + 1;
      readOffset = hit.readOffset + completeLen;
      anchor = nextTailAnchor(hit.anchor, delta, completeLen);
      headAnchor = nextHeadAnchor(hit.headAnchor, delta, completeLen);
    }
    const rem = Buffer.from(delta.subarray(lastNl + 1));
    return {
      mtime: st.mtimeMs,
      size: st.size,
      ino,
      readOffset,
      anchor,
      headAnchor,
      rem,
      metrics
    };
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readRolloutExpandingWindow(rolloutPath) {
  let fd = -1;
  try {
    fd = fs.openSync(rolloutPath, "r");
    const st = fs.fstatSync(fd);
    const ino = Number(st.ino) || 0;
    if (st.size <= 0) {
      return {
        mtime: st.mtimeMs,
        size: st.size,
        ino,
        readOffset: 0,
        anchor: Buffer.alloc(0),
        headAnchor: Buffer.alloc(0),
        rem: Buffer.alloc(0),
        metrics: { ...EMPTY_ROLLOUT_METRICS, sizeBytes: 0 }
      };
    }

    let found = null;
    let lastBuf = null;
    let lastStartPos = 0;

    for (const winBytes of ROLLOUT_WINDOWS) {
      const readLen = Math.min(st.size, winBytes);
      const startPos = st.size - readLen;
      const buf = readExact(fd, readLen, startPos);
      if (!buf) return null;
      lastBuf = buf;
      lastStartPos = startPos;

      let scanBuf = buf;
      if (startPos > 0) {
        const firstNl = buf.indexOf(0x0a);
        if (firstNl < 0) {
          if (readLen === st.size) break;
          continue;
        }
        scanBuf = buf.subarray(firstNl + 1);
      }

      found = scanBufferForTokenCount(scanBuf);
      if (found || startPos === 0) break;
    }

    let readOffset = 0;
    let anchor = Buffer.alloc(0);
    let headAnchor = Buffer.alloc(0);
    let rem = Buffer.alloc(0);
    if (lastBuf) {
      const lastNl = lastBuf.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        const inBufEnd = lastNl + 1;
        readOffset = lastStartPos + inBufEnd;
        anchor = inBufEnd >= ANCHOR_CHECK_BYTES
          ? Buffer.from(lastBuf.subarray(inBufEnd - ANCHOR_CHECK_BYTES, inBufEnd))
          : (readExact(fd, Math.min(ANCHOR_CHECK_BYTES, readOffset), Math.max(0, readOffset - ANCHOR_CHECK_BYTES)) || Buffer.alloc(0));
        headAnchor = lastStartPos === 0
          ? Buffer.from(lastBuf.subarray(0, Math.min(ANCHOR_CHECK_BYTES, readOffset)))
          : (readExact(fd, Math.min(ANCHOR_CHECK_BYTES, readOffset), 0) || Buffer.alloc(0));
        rem = Buffer.from(lastBuf.subarray(lastNl + 1));
      } else if (lastStartPos === 0) {
        rem = Buffer.from(lastBuf);
      }
    }

    const metrics = found
      ? { sizeBytes: st.size, ...found }
      : { ...EMPTY_ROLLOUT_METRICS, sizeBytes: st.size };

    return {
      mtime: st.mtimeMs,
      size: st.size,
      ino,
      readOffset,
      anchor,
      headAnchor,
      rem,
      metrics
    };
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Incrementally cached expanding-window EOF reader for Codex rollout JSONL metrics.
 * @param {string} rolloutPath
 * @returns {{ sizeBytes: number, inputTokens: number | null, outputTokens: number | null, cacheWriteTokens: number | null, cacheReadTokens: number | null, found: boolean }}
 */
export function readRolloutTailMetricsCached(rolloutPath) {
  if (!rolloutPath) return { ...EMPTY_ROLLOUT_METRICS };
  const s = statOf(rolloutPath);
  if (s.size < 0) {
    rolloutCache.delete(rolloutPath);
    return { ...EMPTY_ROLLOUT_METRICS };
  }

  const hit = rolloutCache.get(rolloutPath);
  if (hit && hit.mtime === s.mtime && hit.size === s.size && hit.ino === s.ino) {
    rolloutStats.hits++;
    return { ...hit.metrics };
  }

  if (
    hit &&
    hit.readOffset > 0 &&
    s.ino === hit.ino &&
    s.size > hit.size &&
    s.size - hit.readOffset <= MAX_APPEND_DELTA_BYTES
  ) {
    const appended = tryReadRolloutAppend(rolloutPath, hit);
    if (appended) {
      rolloutCache.set(rolloutPath, appended);
      rolloutStats.appends++;
      return { ...appended.metrics };
    }
  }

  rolloutStats.misses++;
  const fresh = readRolloutExpandingWindow(rolloutPath);
  if (!fresh) {
    rolloutCache.delete(rolloutPath);
    return { ...EMPTY_ROLLOUT_METRICS };
  }
  rolloutCache.set(rolloutPath, fresh);
  return { ...fresh.metrics };
}

function summarizeJsonlEvent(ev) {
  if (!ev || typeof ev !== "object") return "";
  if (ev.item && typeof ev.item === "object") {
    const item = ev.item;
    const verb = ev.type === "item.completed" ? "Done" : "Running";
    if (item.type === "command_execution") {
      const cmd = item.command || item.cmd || "";
      return cmd ? `${verb}: ${cmd}` : `${verb}: command`;
    }
    if (item.type === "mcp_tool_call") {
      const toolName = item.server && item.tool ? `${item.server}.${item.tool}` : (item.tool || item.server || "mcp");
      return `Tool: ${toolName}`;
    }
    if (item.type === "tool_call" || item.type === "function_call") {
      return `Tool: ${item.name || item.tool || "call"}`;
    }
    if (item.type === "file_change") {
      const paths = Array.isArray(item.changes) ? item.changes.map((c) => c?.path).filter(Boolean) : [];
      return paths.length ? `Edit: ${paths.join(", ")}` : "Edit files";
    }
    if (item.type === "web_search") {
      return item.query ? `Search: ${item.query}` : "Web search";
    }
    if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
      return item.text;
    }
    if (item.type === "reasoning" && typeof item.text === "string" && item.text.trim()) {
      return `Thinking: ${item.text}`;
    }
    const detail = item.command || item.tool || item.name || item.text || item.status || "";
    if (item.type) return detail ? `${item.type}: ${detail}` : String(item.type);
  }
  if (ev.type === "turn.started") return "Turn started";
  if (ev.type === "turn.completed") return "Turn completed";
  if (ev.type === "turn.failed") return ev.error?.message ? `Failed: ${ev.error.message}` : "Turn failed";
  if (ev.type === "thread.started") return "Session started";
  if (ev.type === "error") return ev.message || ev.error?.message || "Error";
  if (typeof ev.command === "string" && ev.command.trim()) return `Running: ${ev.command}`;
  if (typeof ev.tool === "string" && ev.tool.trim()) return `Tool: ${ev.tool}`;
  if (typeof ev.phase === "string" && ev.phase.trim()) return ev.phase;
  if (typeof ev.message === "string" && ev.message.trim()) return ev.message;
  if (typeof ev.status === "string" && ev.status.trim()) return ev.status;
  if (typeof ev.type === "string" && ev.type.trim()) return ev.type;
  return "";
}

/**
 * Extract a concise redacted single-line activity string (<= maxLength chars)
 * from the newest JSONL event in a codex.log tail.
 * @param {string} tailText
 * @param {{ fallback?: string, redact?: (s: string) => string, maxLength?: number }} [opts]
 * @returns {string}
 */
export function extractLogActivity(tailText, { fallback = "", redact = (s) => s, maxLength = 120 } = {}) {
  const limit = Math.max(16, Math.floor(Number(maxLength) || 120));
  const normalize = (raw) => {
    const clean = redact(String(raw ?? "")).replace(/\s+/g, " ").trim();
    if (!clean) return "";
    return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
  };
  if (tailText) {
    const lines = String(tailText).split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const ev = JSON.parse(trimmed);
        const summary = summarizeJsonlEvent(ev);
        if (summary) {
          const formatted = normalize(summary);
          if (formatted) return formatted;
        }
      } catch {}
    }
  }
  return normalize(fallback);
}

/**
 * Safely resolve modified file paths against `cwd` into `{ label, uri }[]`
 * using `pathToFileURL`, keeping only existing regular files with no NUL bytes.
 * @param {unknown} modifiedFiles
 * @param {string} cwd
 * @param {{ redact?: (s: string) => string }} [opts]
 * @returns {Array<{ label: string, uri: string }>}
 */
export function resolveFileUris(modifiedFiles, cwd, { redact = (s) => s } = {}) {
  if (!Array.isArray(modifiedFiles) || modifiedFiles.length === 0) return [];
  const validCwd = typeof cwd === "string" && cwd.trim() && !cwd.includes("\0") ? path.resolve(cwd) : null;
  const seen = new Set();
  const out = [];
  for (const raw of modifiedFiles) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("\0")) continue;
    let resolved;
    if (path.isAbsolute(trimmed)) {
      resolved = path.resolve(trimmed);
    } else if (validCwd) {
      resolved = path.resolve(validCwd, trimmed);
    } else {
      continue;
    }
    let st;
    try {
      st = fs.statSync(resolved);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const uri = pathToFileURL(resolved).href;
    if (seen.has(uri)) continue;
    seen.add(uri);

    let label = trimmed.replace(/\\/g, "/");
    if (validCwd) {
      const rel = path.relative(validCwd, resolved);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        label = rel.replace(/\\/g, "/");
      }
    }
    out.push({ label: redact(label), uri });
  }
  return out;
}
