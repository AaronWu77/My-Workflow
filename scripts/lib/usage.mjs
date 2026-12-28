// Local & Remote Codex account, dynamic rate-limit windows, detailed token metrics, and job history aggregator.
// Compatible with both Node 22/24 (`node:sqlite`) and Node 20 (`python3 sqlite3` fallback).
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createLru, readHeadText, readRolloutTailMetricsCached, statKey, statOf } from "./cache.mjs";
import { providerEnv, queryAppServer } from "./codex.mjs";
import { elapsed, jobsRoot, listJobs, paths as jobPaths, pidAlive, readMeta } from "./jobs.mjs";
import {
  activeSecrets,
  fetchOpenAiAdminBilling,
  loadProviders,
  publicProviders,
  readProvidersSnapshotSync,
  redactSecrets,
  resolveProvider,
  resolveProviderEngine,
  safeJson
} from "./providers.mjs";
import * as runtimeSettings from "./runtime-settings.mjs";

const { loadSettings, pluginStoreDir, resolveRuntimeContext, settingsPath: runtimeSettingsPath } = runtimeSettings;

export const JOB_TRANSPORT_FIELDS = ["transportMode", "transportPolicy", "fallbackObserved", "fallbackReason"];
const JOB_ID_RE = /^[a-zA-Z0-9_-]+$/;
const BILLING_CACHE_TTL_MS = 10 * 60 * 1000;
const sessionIdCache = createLru(1024);
const previewCache = createLru(512);
const sqliteCache = createLru(32);
const rolloutLookupCache = createLru(64);
const billingCache = createLru(128);
let lastRateAttemptMs = 0;
let lastRemoteAttemptMs = 0;
let billingCacheGeneration = 0;

function nullableCount(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

async function fetchBillingCached({ route, resolved, credentialsStatKey, forceRefresh }) {
  const key = `${resolved.storeDir}|${route.id}|${route.baseUrl ?? ""}|${credentialsStatKey}`;
  const nowMs = Date.now();
  const hit = billingCache.get(key);
  if (!forceRefresh && hit && nowMs - hit.lastAttemptMs < BILLING_CACHE_TTL_MS) {
    return { value: hit.value, generation: hit.generation };
  }
  let value;
  try {
    value = await fetchOpenAiAdminBilling(route.id, resolved);
  } catch {
    value = { status: null, error: "Organization billing unavailable." };
  }
  billingCacheGeneration += 1;
  const generation = billingCacheGeneration;
  billingCache.set(key, { lastAttemptMs: Date.now(), generation, value });
  return { value, generation };
}

function currentStartOfTodaySec() {
  const now = new Date();
  return Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000);
}

function hashSecrets(secrets) {
  if (!secrets || secrets.length === 0) return "";
  return crypto.createHash("sha256").update(secrets.join("\0")).digest("hex").slice(0, 16);
}

function readPreviewCached(outputPath, secrets, secretsHash) {
  const s = statOf(outputPath);
  if (s.size < 0) {
    previewCache.delete(outputPath);
    return "";
  }
  const key = statKey(s);
  const hit = previewCache.get(outputPath);
  if (hit && hit.key === key && hit.secretsHash === secretsHash) {
    return hit.preview;
  }
  const preview = redactSecrets(readHeadText(outputPath, 4096), secrets).trim().slice(0, 600);
  previewCache.set(outputPath, { key, secretsHash, preview });
  return preview;
}

let cachedSqliteMod = undefined;
async function getSqliteModule() {
  if (cachedSqliteMod !== undefined) return cachedSqliteMod;
  try {
    cachedSqliteMod = await import("node:sqlite");
  } catch {
    cachedSqliteMod = null;
  }
  return cachedSqliteMod;
}

function rateCachePath(ctx) {
  return path.join(pluginStoreDir(ctx), "rate_limits_cache.json");
}

function remoteCachePath(ctx) {
  return path.join(pluginStoreDir(ctx), "remote_usage_cache.json");
}

/**
 * Safely extract non-secret display metadata from `<codexHome>/auth.json` id_token payload.
 */
export function readLocalAuthProfile(ctx) {
  const resolved = resolveRuntimeContext(ctx);
  const p = path.join(resolved.codexHome, "auth.json");
  const fallback = {
    authMode: "unknown",
    displayName: null,
    email: null,
    planType: null,
    subscriptionUntil: null
  };
  try {
    if (!fs.existsSync(p)) return fallback;
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    fallback.authMode = raw.auth_mode || (raw.OPENAI_API_KEY ? "apikey" : "chatgpt");
    const idToken = raw?.tokens?.id_token;
    if (typeof idToken === "string" && idToken.includes(".")) {
      const payload = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
      const authClaim = payload["https://api.openai.com/auth"] || {};
      const email = payload.email || null;
      const name = payload.name || (email ? email.split("@")[0] : null);
      return {
        authMode: fallback.authMode,
        displayName: name,
        email,
        planType: authClaim.chatgpt_plan_type || null,
        subscriptionUntil: authClaim.chatgpt_subscription_active_until || null
      };
    }
  } catch {}
  return fallback;
}

export function formatWindowLabel(mins) {
  const m = Number(mins || 0);
  if (!m) return "配额";
  if (m === 300) return "5h";
  if (m === 10080) return "7d";
  if (m === 1440) return "24h";
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440}d`;
  if (m >= 60 && m % 60 === 0) return `${m / 60}h`;
  if (m >= 60) return `${(m / 60).toFixed(1)}h`;
  return `${m}m`;
}

function normalizeSingleWindow(win, slot) {
  if (!win || typeof win !== "object") return null;
  const usedRaw = win.usedPercent ?? win.used_percent;
  if (typeof usedRaw !== "number" && (typeof usedRaw !== "string" || !usedRaw.trim())) return null;
  const parsedUsed = typeof usedRaw === "number" ? usedRaw : Number(usedRaw);
  if (!Number.isFinite(parsedUsed)) return null;
  const usedPercent = Math.min(100, Math.max(0, Math.round(parsedUsed)));
  const windowMins = Number(win.windowDurationMins ?? win.window_minutes ?? 0);
  const resetsAtSec = Number(win.resetsAt ?? win.resets_at ?? 0) || null;
  return {
    slot,
    label: formatWindowLabel(windowMins),
    windowMins,
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    resetsAt: resetsAtSec ? new Date(resetsAtSec * 1000).toISOString() : null,
    resetsAtSec
  };
}

/**
 * Dynamically normalize rate-limit windows + extract nearest reset voucher expiration.
 */
export function normalizeRateLimits(rawRateLimits, resetCreditsInfo = null) {
  if (!rawRateLimits || typeof rawRateLimits !== "object") {
    return {
      planType: null,
      windows: [],
      hasShortWindow: false,
      shortWindow: null,
      longWindow: null,
      credits: { hasCredits: false, unlimited: false, balance: "0" },
      resetVouchers: 0,
      nextResetVoucherExpiresAt: null,
      ordinaryUsageAllowed: true
    };
  }

  const candidates = [
    normalizeSingleWindow(rawRateLimits.primary, "primary"),
    normalizeSingleWindow(rawRateLimits.secondary, "secondary")
  ].filter(Boolean);

  candidates.sort((a, b) => (a.windowMins || 999999) - (b.windowMins || 999999));

  const shortWindow = candidates.find((w) => w.windowMins > 0 && w.windowMins <= 720) || null;
  const longWindow =
    candidates.find((w) => w !== shortWindow && w.windowMins > 720) ||
    (!shortWindow && candidates[0] ? candidates[0] : null);

  const rawCredits = rawRateLimits.credits || {};
  const credits = {
    hasCredits: Boolean(rawCredits.hasCredits ?? rawCredits.has_credits),
    unlimited: Boolean(rawCredits.unlimited),
    balance: String(rawCredits.balance ?? "0")
  };

  const resetVouchers = Number(resetCreditsInfo?.availableCount ?? 0);
  let nextResetVoucherExpiresAt = null;
  if (Array.isArray(resetCreditsInfo?.credits)) {
    const availExpiries = resetCreditsInfo.credits
      .filter((c) => (!c.status || c.status === "available") && Number(c.expiresAt) > 0)
      .map((c) => Number(c.expiresAt))
      .sort((a, b) => a - b);
    if (availExpiries.length > 0) {
      nextResetVoucherExpiresAt = new Date(availExpiries[0] * 1000).toISOString();
    }
  }

  return {
    planType: rawRateLimits.planType ?? rawRateLimits.plan_type ?? null,
    windows: candidates,
    hasShortWindow: Boolean(shortWindow),
    shortWindow,
    longWindow,
    credits,
    resetVouchers,
    nextResetVoucherExpiresAt,
    spendControlReached: Boolean(rawRateLimits.spendControlReached ?? rawRateLimits.spend_control_reached)
  };
}

function sanitizeCachedWindow(w) {
  if (
    !w ||
    typeof w !== "object" ||
    typeof w.remainingPercent !== "number" ||
    !Number.isFinite(w.remainingPercent) ||
    w.remainingPercent < 0 ||
    w.remainingPercent > 100 ||
    typeof w.usedPercent !== "number" ||
    !Number.isFinite(w.usedPercent) ||
    w.usedPercent < 0 ||
    w.usedPercent > 100
  ) {
    return null;
  }
  const slot = typeof w.slot === "string" ? w.slot.toWellFormed() : null;
  const label = typeof w.label === "string" ? w.label.toWellFormed() : "";
  const windowMins =
    typeof w.windowMins === "number" && Number.isFinite(w.windowMins) && w.windowMins > 0
      ? w.windowMins
      : null;
  return { ...w, slot, label, windowMins };
}

function sanitizeCachedRatePayload(cached) {
  if (!cached || typeof cached !== "object") return null;
  if (!cached.normalized || typeof cached.normalized !== "object") return cached;
  const rawWindows = Array.isArray(cached.normalized.windows) ? cached.normalized.windows : [];
  const windows = rawWindows.map(sanitizeCachedWindow).filter(Boolean);
  const shortWindow = sanitizeCachedWindow(cached.normalized.shortWindow);
  const longWindow = sanitizeCachedWindow(cached.normalized.longWindow);
  return {
    ...cached,
    normalized: {
      ...cached.normalized,
      windows,
      shortWindow,
      longWindow,
      hasShortWindow: Boolean(shortWindow)
    }
  };
}

/**
 * Query live account + rateLimits via `codex app-server` (zero tokens spent).
 */
export async function fetchLiveRateLimits({ forceRefresh = false, timeoutMs = 4000, ctx } = {}) {
  const resolved = resolveRuntimeContext(ctx);
  const cacheFile = rateCachePath(resolved);
  if (!forceRefresh && fs.existsSync(cacheFile)) {
    try {
      const cached = sanitizeCachedRatePayload(JSON.parse(fs.readFileSync(cacheFile, "utf8")));
      if (cached && cached.fetchedAtMs && Date.now() - cached.fetchedAtMs < 45_000) {
        return { ...cached, fromCache: true };
      }
    } catch {}
  }

  lastRateAttemptMs = Date.now();
  const chatgptProvider = resolveProvider("chatgpt", resolved);
  const live = await queryAppServer(
    chatgptProvider,
    providerEnv(undefined, resolved),
    [
      ["account/read", { refreshToken: false }],
      ["account/rateLimits/read", {}]
    ],
    timeoutMs
  ).catch(() => null);

  if (live) {
    const [{ account }, rate] = live;
    const payload = {
      fetchedAtMs: Date.now(),
      fetchedAt: new Date().toISOString(),
      source: "app-server",
      account: account && { email: account.email, planType: account.planType },
      ordinaryUsageAllowed: rate.ordinaryUsageAllowed !== false,
      normalized: normalizeRateLimits(rate.rateLimits, rate.rateLimitResetCredits)
    };
    try {
      fs.mkdirSync(resolved.storeDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(cacheFile, safeJson(payload, activeSecrets(resolved)), { mode: 0o600 });
    } catch {}
    return payload;
  }

  if (fs.existsSync(cacheFile)) {
    try {
      const stale = sanitizeCachedRatePayload(JSON.parse(fs.readFileSync(cacheFile, "utf8")));
      if (stale) return { ...stale, fromCache: true, stale: true };
    } catch {}
  }

  return null;
}

function recoverSessionIdFromLog(logPath) {
  if (!logPath) return null;
  const s = statOf(logPath);
  const key = statKey(s);
  const hit = sessionIdCache.get(logPath);
  if (hit) {
    if (hit.key === key) return hit.sessionId;
    if (hit.sessionId && s.size >= hit.size && s.ino === hit.ino) {
      sessionIdCache.set(logPath, { key, size: s.size, ino: s.ino, sessionId: hit.sessionId });
      return hit.sessionId;
    }
  }
  if (s.size <= 0) {
    sessionIdCache.set(logPath, { key, size: s.size, ino: s.ino, sessionId: null });
    return null;
  }
  let sessionId = null;
  const head = readHeadText(logPath, 4096);
  for (const line of head.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes("thread_id")) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev.thread_id) {
        sessionId = ev.thread_id;
        break;
      }
    } catch {}
  }
  sessionIdCache.set(logPath, { key, size: s.size, ino: s.ino, sessionId });
  return sessionId;
}

async function lookupRolloutPathsById(provider, ids, ctx) {
  const out = new Map();
  const uniqueIds = [...new Set(ids.filter(Boolean))].sort();
  if (!uniqueIds.length) return out;
  const resolved = resolveRuntimeContext(ctx);
  const dbPath = path.join(resolved.codexHome, "state_5.sqlite");
  const dbStat = statOf(dbPath);
  if (dbStat.size < 0) return out;
  const walStat = statOf(dbPath + "-wal");
  const cacheKey = `${dbPath}|${provider}|${statKey(dbStat)}|${statKey(walStat)}|${uniqueIds.join(",")}`;
  const cached = rolloutLookupCache.get(cacheKey);
  if (cached) return new Map(cached);

  const sqliteMod = await getSqliteModule();
  if (sqliteMod?.DatabaseSync) {
    const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const columns = db.prepare("PRAGMA table_info(threads)").all();
      if (!columns.length) return out;
      const scoped = columns.some((c) => c.name === "model_provider");
      const placeholders = uniqueIds.map(() => "?").join(",");
      const sql = `SELECT id, rollout_path FROM threads WHERE ${scoped ? SCOPE : "COALESCE(NULL, 'openai') = ?"} AND id IN (${placeholders})`;
      for (const row of db.prepare(sql).all(provider, ...uniqueIds)) {
        if (row.id && row.rollout_path) out.set(row.id, row.rollout_path);
      }
      rolloutLookupCache.set(cacheKey, new Map(out));
      return out;
    } finally {
      db.close();
    }
  }
  const py = [
    "import sqlite3, json, sys",
    "db = sqlite3.connect(sys.argv[1]); db.row_factory = sqlite3.Row",
    "provider = sys.argv[2]; ids = json.loads(sys.argv[3])",
    "scoped = 'model_provider' in [r['name'] for r in db.execute('pragma table_info(threads)')]",
    "scope = \"COALESCE(model_provider, 'openai') = ?\" if scoped else \"COALESCE(NULL, 'openai') = ?\"",
    "q = f\"SELECT id, rollout_path FROM threads WHERE {scope} AND id IN ({','.join('?' for _ in ids)})\"",
    "print(json.dumps({r['id']: r['rollout_path'] for r in db.execute(q, [provider, *ids]) if r['rollout_path']}))"
  ].join("\n");
  const res = spawnSync("python3", ["-c", py, dbPath, provider, JSON.stringify(uniqueIds)], {
    encoding: "utf8",
    timeout: 3000
  });
  if (res.status === 0 && res.stdout.trim()) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(res.stdout))) out.set(k, v);
      rolloutLookupCache.set(cacheKey, new Map(out));
    } catch {}
  }
  return out;
}

function classifySourceBadges(rawSource, kindHint = "") {
  const s = String(rawSource || "").trim();
  if (kindHint === "review" || kindHint === "adversarial-review") {
    return { modeBadge: "审查", categoryText: kindHint === "adversarial-review" ? "对抗审查" : "代码审查" };
  }
  if (kindHint === "task") {
    return { modeBadge: "子代理", categoryText: "任务委派" };
  }
  if (s === "exec") {
    return { modeBadge: "子代理", categoryText: "命令行调用" };
  }
  if (s === "vscode") {
    return { modeBadge: "全量", categoryText: "对话" };
  }
  if (s === "cli") {
    return { modeBadge: "CLI", categoryText: "终端会话" };
  }
  if (s.startsWith("{")) {
    return { modeBadge: "子代理", categoryText: "内部子代理" };
  }
  return { modeBadge: "全量", categoryText: "对话" };
}

const EMPTY_STATS = { todayTokens: 0, todaySessions: 0, weekTokens: 0, totalTokens: 0, totalSessions: 0 };
const THREAD_COLUMNS =
  "id, rollout_path, title, model, reasoning_effort, tokens_used, created_at, updated_at, cwd, source";
const SCOPE = "COALESCE(model_provider, 'openai') = ?";
const USAGE_SQL = {
  stats: `SELECT COUNT(*) AS totalSessions, COALESCE(SUM(tokens_used),0) AS totalTokens,
    COUNT(CASE WHEN updated_at >= ? THEN 1 END) AS todaySessions,
    COALESCE(SUM(CASE WHEN updated_at >= ? THEN tokens_used END),0) AS todayTokens,
    COALESCE(SUM(CASE WHEN updated_at >= ? THEN tokens_used END),0) AS weekTokens FROM threads WHERE ${SCOPE}`,
  ids: "SELECT id FROM threads WHERE " + SCOPE,
  threads: `SELECT ${THREAD_COLUMNS} FROM threads WHERE ${SCOPE}
    AND (model IS NULL OR model != 'codex-auto-review') ORDER BY updated_at DESC LIMIT 20`
};

const PY_READ_THREADS = `
def read_threads(db, provider, today, week):
    db.row_factory = sqlite3.Row
    sql = ${JSON.stringify(USAGE_SQL)}
    if "model_provider" not in [r["name"] for r in db.execute("pragma table_info(threads)")]:
        sql = {k:v.replace("model_provider", "NULL") for k,v in sql.items()}
    return {"stats":dict(db.execute(sql["stats"], (today,today,week,provider)).fetchone()),
            "ids":[r["id"] for r in db.execute(sql["ids"], (provider,))],
            "threads":[dict(r) for r in db.execute(sql["threads"], (provider,))]}
`;

export async function readLocalSqliteData(provider, today, week, ctx) {
  const resolved = resolveRuntimeContext(ctx);
  const dbPath = path.join(resolved.codexHome, "state_5.sqlite");
  const empty = { stats: { ...EMPTY_STATS }, ids: [], threads: [] };
  const dbStat = statOf(dbPath);
  if (dbStat.size < 0) return empty;
  const walStat = statOf(dbPath + "-wal");
  const cacheKey = `${dbPath}|${provider}|${today}|${week}|${statKey(dbStat)}|${statKey(walStat)}`;
  const hit = sqliteCache.get(cacheKey);
  if (hit) return hit;

  const sqliteMod = await getSqliteModule();
  if (sqliteMod?.DatabaseSync) {
    const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const columns = db.prepare("PRAGMA table_info(threads)").all();
      if (!columns.length) return empty;
      const scoped = columns.some((c) => c.name === "model_provider");
      const prepare = (key) => db.prepare(scoped ? USAGE_SQL[key] : USAGE_SQL[key].replace("model_provider", "NULL"));
      const data = {
        stats: prepare("stats").get(today, today, week, provider),
        ids: prepare("ids").all(provider).map((r) => r.id),
        threads: prepare("threads").all(provider)
      };
      sqliteCache.set(cacheKey, data);
      return data;
    } finally {
      db.close();
    }
  }
  const py =
    "import sqlite3, json, sys\n" +
    PY_READ_THREADS +
    "\nprint(json.dumps(read_threads(sqlite3.connect(sys.argv[1]), sys.argv[2], int(sys.argv[3]), int(sys.argv[4]))))";
  const res = spawnSync("python3", ["-c", py, dbPath, provider, String(today), String(week)], {
    encoding: "utf8",
    timeout: 3000
  });
  if (res.status === 0) {
    const data = JSON.parse(res.stdout);
    sqliteCache.set(cacheKey, data);
    return data;
  }
  return empty;
}

async function fetchRemoteUsageData({
  remoteHost,
  providerId,
  sqlProvider,
  startOfTodaySec,
  startOfWeekSec,
  forceRefresh = false,
  ctx
}) {
  if (!remoteHost || process.platform !== "win32") return null;
  const resolved = resolveRuntimeContext(ctx);
  const cacheFile = remoteCachePath(resolved);
  if (!forceRefresh && fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (
        cached.fetchedAtMs &&
        Date.now() - cached.fetchedAtMs < 30_000 &&
        cached.remoteHost === remoteHost &&
        cached.providerId === providerId
      ) {
        return cached.data;
      }
    } catch {}
  }

  const pyScript = [
    "import os, json, sqlite3, re, datetime",
    PY_READ_THREADS,
    `provider = ${JSON.stringify(providerId)}`,
    `sql_provider = ${JSON.stringify(sqlProvider)}`,
    "home = os.path.expanduser('~/.codex')",
    `t_today, t_week = ${startOfTodaySec}, ${startOfWeekSec}`,
    "out = {'stats':{'todayTokens':0,'todaySessions':0,'weekTokens':0,'totalTokens':0,'totalSessions':0},'items':[]}",
    "credfile = os.path.join(home, 'antigravity-plugin', 'credentials.json')",
    "keys = [v for row in json.load(open(credfile)).values() for v in row.values() if v] if os.path.isfile(credfile) else []",
    "def clean(obj):",
    "  if isinstance(obj, dict): return {k:clean(v) for k,v in obj.items()}",
    "  if isinstance(obj, list): return [clean(v) for v in obj]",
    "  if isinstance(obj, str):",
    "    for key in keys: obj = obj.replace(key, '[REDACTED]')",
    "    obj = re.sub(r'(?i)\\\\bBearer[ \\\\t]+[^\\\\s,;]+', 'Bearer [REDACTED]', obj)",
    "  return obj",
    "def read_rollout_tail(rp):",
    "  if not rp or not os.path.isfile(rp): return None",
    "  try:",
    "    sz = os.path.getsize(rp)",
    "    with open(rp, 'rb') as f:",
    "      for win in (32768, 262144, 1048576):",
    "        start = max(0, sz - win)",
    "        f.seek(start)",
    "        chunk = f.read(sz - start).decode('utf8', 'ignore')",
    "        lines = chunk.splitlines()",
    "        if start > 0 and lines: lines = lines[1:]",
    "        for ln in reversed(lines):",
    "          if 'token_count' in ln and ln.strip().startswith('{'):",
    "            try: ev = json.loads(ln)",
    "            except Exception: continue",
    "            u = ((ev.get('payload') or {}).get('info') or {}).get('total_token_usage')",
    "            if u:",
    "              def _num(k):",
    "                v = u.get(k)",
    "                return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None",
    "              return (sz, _num('input_tokens'), _num('output_tokens'), _num('cache_write_input_tokens'), _num('cached_input_tokens'), True)",
    "        if start == 0: break",
    "    return (sz, None, None, None, None, False)",
    "  except Exception: return None",
    "def recover_sid(lp):",
    "  if not lp or not os.path.isfile(lp): return None",
    "  try:",
    "    with open(lp, 'rb') as f: chunk = f.read(4096).decode('utf8', 'ignore')",
    "    for ln in chunk.splitlines():",
    "      if 'thread_id' in ln and ln.strip().startswith('{'):",
    "        try: tid = json.loads(ln).get('thread_id')",
    "        except Exception: tid = None",
    "        if tid: return tid",
    "  except Exception: pass",
    "  return None",
    "def pid_alive(pid):",
    "  if not pid: return False",
    "  try: os.kill(int(pid), 0); return True",
    "  except ProcessLookupError: return False",
    "  except PermissionError: return True",
    "  except Exception: return False",
    "def mtime_iso(p):",
    "  try: return datetime.datetime.fromtimestamp(os.path.getmtime(p), datetime.timezone.utc).isoformat().replace('+00:00', 'Z')",
    "  except Exception: return None",
    "seen = set()",
    "plugin_items = []",
    "jobs_root = os.path.join(home, 'antigravity-plugin', 'jobs')",
    "if os.path.isdir(jobs_root):",
    "  for name in os.listdir(jobs_root):",
    "    mp = os.path.join(jobs_root, name, 'meta.json')",
    "    if not os.path.isfile(mp): continue",
    "    try:",
    "      m = json.load(open(mp))",
    "      if m.get('providerId', 'chatgpt') != provider: continue",
    "      lp = os.path.join(jobs_root, name, 'codex.log')",
    "      op = os.path.join(jobs_root, name, 'output.txt')",
    "      sz = os.path.getsize(lp) if os.path.isfile(lp) else 0",
    "      prev = clean(open(op, encoding='utf8', errors='ignore').read(4096))[:500].strip() if os.path.isfile(op) else ''",
    "      status = m.get('status', 'completed')",
    "      if status in ('running', 'starting') and m.get('pid') and not pid_alive(m.get('pid')):",
    "        status = 'failed'",
    "      fin = m.get('finishedAt')",
    "      log_iso = mtime_iso(lp) if sz > 0 else None",
    "      upd = max([x for x in (m.get('updatedAt'), log_iso, mtime_iso(mp)) if x], default=None)",
    "      if not fin and status not in ('running', 'starting'):",
    "        fin = upd",
    "      sid = m.get('sessionId') or recover_sid(lp)",
    "      if sid: seen.add(sid)",
    "      tok = m.get('tokens')",
    "      def _tnum(d, k):",
    "        if not isinstance(d, dict): return None",
    "        v = d.get(k)",
    "        return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None",
    "      tok_total, tok_in, tok_out, tok_cw, tok_cr = _tnum(tok,'total'), _tnum(tok,'input'), _tnum(tok,'output'), _tnum(tok,'cacheWrite'), _tnum(tok,'cachedInput')",
    "      if tok_total is None and tok_in is not None and tok_out is not None: tok_total = tok_in + tok_out",
    "      tok_known = bool(tok['tokensKnown']) if (isinstance(tok, dict) and 'tokensKnown' in tok) else any(v is not None and v > 0 for v in (tok_total, tok_in, tok_out))",
    "      if not tok_known: tok_total = tok_in = tok_out = tok_cw = tok_cr = None",
    "      item = {'id':m.get('id',name),'source':'plugin','providerLabel':m.get('providerLabel'),'engine':m.get('engine'),'rawKind':m.get('kind','task'),'model':m.get('model','gpt-6.3-astra'),'effort':m.get('effort','high'),'status':status,'createdAt':m.get('createdAt'),'updatedAt':upd,'finishedAt':fin,'isResume':bool(m.get('isResume')),'cwd':m.get('cwd',''),'sessionId':sid,'summary':m.get('summary',''),'preview':prev,'tokens':tok_total,'tokensKnown':tok_known,'inputTokens':tok_in,'outputTokens':tok_out,'cacheWriteTokens':tok_cw,'cacheReadTokens':tok_cr,'tokensBreakdownKnown':(tok_in is not None or tok_out is not None),'sizeBytes':sz}",
    "      if 'wireEffort' in m: item['wireEffort'] = m['wireEffort']",
    `      item.update({k: m[k] for k in ${JSON.stringify(JOB_TRANSPORT_FIELDS)} if k in m})`,
    "      plugin_items.append(item)",
    "    except Exception: pass",
    "dbp = os.path.join(home, 'state_5.sqlite')",
    "rollout_by_sid = {}",
    "if os.path.isfile(dbp):",
    "  c = sqlite3.connect(dbp); c.row_factory = sqlite3.Row",
    "  rows = read_threads(c, sql_provider, t_today, t_week)",
    "  out['stats'] = rows['stats']",
    "  out['ids'] = rows['ids']",
    "  for r in rows['threads']:",
    "    if r['id'] and r['rollout_path']: rollout_by_sid[r['id']] = r['rollout_path']",
    "  need_sids = list({it['sessionId'] for it in plugin_items if it['sessionId'] and not it['isResume'] and (not it['tokensKnown'] or it['tokens'] is None or it['tokens'] == 0 or it['status'] in ('running','failed','cancelled')) and it['sessionId'] not in rollout_by_sid})",
    "  if need_sids:",
    "    scoped = 'model_provider' in [r['name'] for r in c.execute('pragma table_info(threads)')]",
    "    sc = \"COALESCE(model_provider, 'openai') = ?\" if scoped else \"COALESCE(NULL, 'openai') = ?\"",
    "    for i in range(0, len(need_sids), 400):",
    "      batch = need_sids[i:i+400]",
    "      q = f\"SELECT id, rollout_path FROM threads WHERE {sc} AND id IN ({','.join('?' for _ in batch)})\"",
    "      for r in c.execute(q, [sql_provider, *batch]):",
    "        if r['id'] and r['rollout_path']: rollout_by_sid[r['id']] = r['rollout_path']",
    "  for it in plugin_items:",
    "    if it['sessionId'] and not it['isResume'] and (not it['tokensKnown'] or it['tokens'] is None or it['tokens'] == 0 or it['status'] in ('running','failed','cancelled')):",
    "      rt = read_rollout_tail(rollout_by_sid.get(it['sessionId']))",
    "      if rt and rt[5]:",
    "        it['sizeBytes'] = max(it['sizeBytes'], rt[0])",
    "        it['inputTokens'], it['outputTokens'], it['cacheReadTokens'] = rt[1], rt[2], rt[4]",
    "        if it['cacheWriteTokens'] is None: it['cacheWriteTokens'] = rt[3]",
    "        if rt[1] is not None and rt[2] is not None: it['tokens'] = rt[1] + rt[2]",
    "        it['tokensKnown'] = True",
    "        it['tokensBreakdownKnown'] = (rt[1] is not None or rt[2] is not None)",
    "  out['items'].extend(plugin_items)",
    "  for r in rows['threads']:",
    "    if r['id'] in seen: continue",
    "    rt = read_rollout_tail(r['rollout_path'] or '')",
    "    sz = rt[0] if rt else 0",
    "    has_rt = bool(rt and rt[5])",
    "    inp = rt[1] if has_rt else None",
    "    outp = rt[2] if has_rt else None",
    "    cw = rt[3] if has_rt else None",
    "    cr = rt[4] if has_rt else None",
    "    row_tok = int(r['tokens_used']) if isinstance(r['tokens_used'], (int, float)) and not isinstance(r['tokens_used'], bool) else None",
    "    if row_tok is None and inp is not None and outp is not None: row_tok = inp + outp",
    "    bk = (inp is not None or outp is not None)",
    "    out['items'].append({'id':r['id'],'source':'codex-cli','rawSource':r['source'],'model':r['model'] or '—','effort':r['reasoning_effort'] or '—','status':'completed','createdAtSec':r['created_at'],'updatedAtSec':r['updated_at'],'cwd':r['cwd'] or '','sessionId':r['id'],'title':r['title'] or '','tokens':row_tok,'tokensKnown':(row_tok is not None or bk),'inputTokens':inp,'outputTokens':outp,'cacheWriteTokens':cw,'cacheReadTokens':cr,'tokensBreakdownKnown':bk,'sizeBytes':sz})",
    "else:",
    "  out['items'].extend(plugin_items)",
    "print(json.dumps(clean(out)))"
  ].join("\n");

  const b64 = Buffer.from(pyScript, "utf8").toString("base64");
  lastRemoteAttemptMs = Date.now();

  const remoteJson = await new Promise((resolve) => {
    let stdout = "";
    const child = spawn(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=2", "--", remoteHost, `echo '${b64}' | base64 -d | python3`],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      resolve(null);
    }, 3200);
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.trim()) {
        try {
          resolve(JSON.parse(stdout.trim()));
          return;
        } catch {}
      }
      resolve(null);
    });
  });

  if (remoteJson) {
    try {
      fs.mkdirSync(resolved.storeDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        cacheFile,
        safeJson({ fetchedAtMs: Date.now(), remoteHost, providerId, data: remoteJson }, activeSecrets(resolved)),
        { mode: 0o600 }
      );
    } catch {}
    return remoteJson;
  }

  return null;
}

function jobTransport(job) {
  return Object.fromEntries(JOB_TRANSPORT_FIELDS.map((key) => [key, job[key]]));
}

function cleanPromptTitle(raw) {
  return String(raw || "")
    .replace(/# Files mentioned[\s\S]*?## My request:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatDurationSec(secs) {
  const s = Math.max(0, Math.round(Number(secs || 0)));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 && m < 10 ? `${m}m${rem}s` : `${m}m`;
}

function formatPlanBadge(planType) {
  if (!planType) return "ChatGPT";
  const map = {
    prolite: "Pro",
    pro: "Pro",
    plus: "Plus",
    team: "Team",
    enterprise: "Enterprise",
    edu: "Edu",
    free: "Free"
  };
  return map[String(planType).toLowerCase()] || String(planType);
}

function captureDbAndJobEtagParts(ctx) {
  const resolved = resolveRuntimeContext(ctx);
  const parts = [
    `auth:${statKey(statOf(path.join(resolved.codexHome, "auth.json")))}`,
    `sqlite:${statKey(statOf(path.join(resolved.codexHome, "state_5.sqlite")))}`,
    `sqliteWal:${statKey(statOf(path.join(resolved.codexHome, "state_5.sqlite-wal")))}`
  ];

  const jobsDir = jobsRoot(resolved);
  parts.push(`jobsDir:${statKey(statOf(jobsDir))}`);
  let entries = [];
  try {
    entries = fs.readdirSync(jobsDir).filter((name) => JOB_ID_RE.test(name)).sort();
  } catch {}
  let hasActive = false;
  for (const id of entries) {
    const p = jobPaths(id, resolved);
    const metaStat = statOf(p.meta);
    if (metaStat.size < 0) continue;
    parts.push(`jm:${id}:${statKey(metaStat)}`);
    const meta = readMeta(id, resolved);
    if (meta && (meta.status === "running" || meta.status === "starting")) {
      hasActive = true;
      const alive = meta.pid ? (pidAlive(meta.pid) ? 1 : 0) : 1;
      parts.push(`ja:${id}:${alive}:${statKey(statOf(p.log))}:${statKey(statOf(p.output))}`);
    }
  }
  if (hasActive) {
    parts.push(`activeTick:${Math.floor(Date.now() / 5000)}`);
  }
  return parts;
}

/**
 * Compute a fast 32-char sha256 hex digest representing all local snapshot inputs
 * including storeDir, providerId, baseUrl, providers.json, credentials.json, and settings.json.
 */
export function computeSnapshotEtag(
  {
    provider,
    viewedProvider = provider,
    dbJobParts = null,
    credentialsStatKey: preCredKey = null,
    billingGeneration: preBillingGen = null,
    ctx
  } = {},
  ctxOverride
) {
  const resolved = resolveRuntimeContext(ctxOverride || ctx);
  const registry = readProvidersSnapshotSync(resolved);
  const route = resolveProvider(viewedProvider, registry);
  const oauth = route.auth === "chatgpt_oauth";
  const settings = loadSettings(resolved);
  const storeDir = resolved.storeDir;
  const startOfTodaySec = currentStartOfTodaySec();
  const nowMs = Date.now();
  const rateStat = statOf(rateCachePath(resolved));
  const remoteStat = statOf(remoteCachePath(resolved));
  const rateLastMs = Math.max(rateStat.size >= 0 ? rateStat.mtime : 0, lastRateAttemptMs);
  const remoteLastMs = Math.max(remoteStat.size >= 0 ? remoteStat.mtime : 0, lastRemoteAttemptMs);
  const rateExpired = oauth && (rateLastMs === 0 || nowMs - rateLastMs >= 45_000) ? 1 : 0;
  const remoteExpired =
    settings.mergeRemote && settings.remoteHost && (remoteLastMs === 0 || nowMs - remoteLastMs >= 30_000) ? 1 : 0;

  const credentialsStatKey = preCredKey ?? statKey(statOf(path.join(storeDir, "credentials.json")));
  const billingKey = `${storeDir}|${route.id}|${route.baseUrl ?? ""}|${credentialsStatKey}`;
  const billingHit = oauth ? null : billingCache.get(billingKey);
  const billingExpired =
    !oauth && (!billingHit || nowMs - billingHit.lastAttemptMs >= BILLING_CACHE_TTL_MS) ? 1 : 0;

  const parts = [
    `storeDir:${storeDir}`,
    `codexHome:${resolved.codexHome}`,
    `provider:${route.id}`,
    `baseUrl:${route.baseUrl ?? ""}`,
    `wireApi:${route.wireApi ?? ""}`,
    `engine:${route.engine}`,
    `default:${registry.defaultProvider}`,
    `today:${startOfTodaySec}`,
    `providers:${statKey(statOf(path.join(storeDir, "providers.json")))}`,
    `credentials:${credentialsStatKey}`,
    `billingGen:${preBillingGen ?? billingHit?.generation ?? 0}`,
    `billingExpired:${billingExpired}`,
    `tx:${statKey(statOf(path.join(storeDir, "provider.tx.json")))}`,
    `settings:${statKey(statOf(runtimeSettingsPath(resolved)))}`,
    `workflowSettings:${statKey(statOf(resolved.workflowSettingsPath))}`,
    `rateCache:${statKey(rateStat)}:exp=${rateExpired}`,
    `remoteCache:${statKey(remoteStat)}:exp=${remoteExpired}`,
    ...(dbJobParts || captureDbAndJobEtagParts(resolved))
  ];

  return crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 32);
}

/**
 * Build the complete dashboard snapshot consumed by the MCP App UI and status tools.
 */
export async function buildDashboardSnapshot(
  { provider, viewedProvider = provider, forceRefresh = false, ctx } = {},
  ctxOverride
) {
  const resolved = resolveRuntimeContext(ctxOverride || ctx);
  const registry = await loadProviders(resolved);
  const route = resolveProvider(viewedProvider, registry);
  const engine = resolveProviderEngine(route);
  const oauth = route.auth === "chatgpt_oauth";
  const sqlProvider = oauth ? "openai" : "ag_" + route.id;
  const secrets = activeSecrets(resolved);
  const secretsHash = hashSecrets(secrets);
  const settings = loadSettings(resolved);
  const startOfTodaySec = currentStartOfTodaySec();
  const startOfWeekSec = startOfTodaySec - 6 * 86400;
  const preReadDbJobParts = captureDbAndJobEtagParts(resolved);

  const credentialsStatKey = statKey(statOf(path.join(resolved.storeDir, "credentials.json")));
  const [authProfile, liveRate, localSql, remoteData, billingResult] = await Promise.all([
    oauth ? readLocalAuthProfile(resolved) : {},
    oauth ? fetchLiveRateLimits({ forceRefresh, ctx: resolved }) : null,
    readLocalSqliteData(sqlProvider, startOfTodaySec, startOfWeekSec, resolved),
    settings.mergeRemote
      ? fetchRemoteUsageData({
          remoteHost: settings.remoteHost,
          providerId: route.id,
          sqlProvider,
          startOfTodaySec,
          startOfWeekSec,
          forceRefresh,
          ctx: resolved
        })
      : null,
    oauth ? null : fetchBillingCached({ route, resolved, credentialsStatKey, forceRefresh })
  ]);
  const rawBilling = billingResult?.value ?? null;
  const billingGeneration = billingResult?.generation ?? null;

  let billing = null;
  let metricsStatus;
  if (oauth) {
    metricsStatus = liveRate && !liveRate.stale ? "live" : "cached";
  } else if (rawBilling && rawBilling.spend != null) {
    billing = { ...rawBilling, available: true };
    metricsStatus = "openai_admin";
  } else {
    billing = {
      spend: null,
      currency: null,
      available: false,
      error: rawBilling?.error ?? null
    };
    metricsStatus = "local_only";
  }

  // 1. Aggregate local + plugin + optional remote token stats
  const tokenStats = { ...localSql.stats };
  const localPluginJobs = listJobs({ all: true, ctx: resolved }).filter(
    (j) => (j.providerId ?? "chatgpt") === route.id
  );
  function addJob(tokens, createdAt, isTokensKnown) {
    const time = Date.parse(createdAt) / 1000;
    if (isTokensKnown) {
      tokenStats.totalTokens += tokens;
    }
    tokenStats.totalSessions++;
    if (time >= startOfTodaySec) {
      if (isTokensKnown) tokenStats.todayTokens += tokens;
      tokenStats.todaySessions++;
    }
    if (isTokensKnown && time >= startOfWeekSec) {
      tokenStats.weekTokens += tokens;
    }
  }
  const localIds = new Set(localSql.ids);
  const resolvedAll = localPluginJobs.map((j) => {
    const p = jobPaths(j.id, resolved);
    const sid = j.sessionId || recoverSessionIdFromLog(p.log);
    const tokensKnown =
      j.tokens?.tokensKnown !== undefined
        ? Boolean(j.tokens.tokensKnown)
        : Boolean(j.tokens && (j.tokens.total > 0 || j.tokens.input > 0 || j.tokens.output > 0));
    return { job: j, paths: p, sessionId: sid, tokensKnown };
  });
  const resolvedJobs = resolvedAll.slice(0, 20);

  const rolloutBySession = new Map();
  for (const r of localSql.threads) {
    if (r.id && r.rollout_path) rolloutBySession.set(r.id, r.rollout_path);
  }
  const missingRolloutIds = resolvedJobs
    .map((x) => x.sessionId)
    .filter((sid) => sid && !rolloutBySession.has(sid));
  if (missingRolloutIds.length) {
    for (const [sid, rp] of await lookupRolloutPathsById(sqlProvider, missingRolloutIds, resolved)) {
      rolloutBySession.set(sid, rp);
    }
  }

  for (const { job: j, sessionId: sid, tokensKnown } of resolvedAll) {
    if (!localIds.has(sid)) {
      const inVal = nullableCount(j.tokens?.input);
      const outVal = nullableCount(j.tokens?.output);
      const totalVal = nullableCount(j.tokens?.total) ?? (inVal !== null && outVal !== null ? inVal + outVal : null);
      addJob(totalVal ?? 0, j.createdAt, tokensKnown && totalVal !== null);
    }
  }

  const hasKnownJobTokens = resolvedAll.length === 0 || resolvedAll.some((x) => x.tokensKnown) || localSql.ids.length > 0;
  tokenStats.tokensKnown = hasKnownJobTokens;

  const remoteConnected = Boolean(remoteData);
  if (remoteData) {
    for (const key of Object.keys(EMPTY_STATS)) {
      tokenStats[key] += Number(remoteData.stats[key] || 0);
    }
    const remoteIds = new Set(remoteData.ids);
    for (const item of remoteData.items) {
      if (item.source === "plugin" && !remoteIds.has(item.sessionId)) {
        const itemTotal = nullableCount(item.tokens);
        const itemKnown =
          item.tokensKnown !== undefined ? Boolean(item.tokensKnown) : itemTotal !== null && itemTotal > 0;
        addJob(itemTotal ?? 0, item.createdAt, itemKnown && itemTotal !== null);
      }
    }
  }

  // 2. Build unified recent requests list
  const unified = [];
  const localSeenSessionIds = new Set(resolvedAll.map((x) => x.sessionId).filter(Boolean));

  for (const { job: j, paths: p, sessionId, tokensKnown: initialTokensKnown } of resolvedJobs) {
    const logStat = statOf(p.log);
    let sizeBytes = logStat.size > 0 ? logStat.size : 0;
    const preview = readPreviewCached(p.output, secrets, secretsHash);
    const hasRawTokensObj = Boolean(j?.tokens && typeof j.tokens === "object");
    let tokensKnown = initialTokensKnown;
    let inputTokens = hasRawTokensObj && tokensKnown ? nullableCount(j.tokens.input) : null;
    let outputTokens = hasRawTokensObj && tokensKnown ? nullableCount(j.tokens.output) : null;
    let cacheWriteTokens = hasRawTokensObj && tokensKnown ? nullableCount(j.tokens.cacheWrite) : null;
    let cacheReadTokens = hasRawTokensObj && tokensKnown ? nullableCount(j.tokens.cachedInput) : null;
    let tokens = hasRawTokensObj && tokensKnown ? nullableCount(j.tokens.total) : null;
    if (tokens === null && inputTokens !== null && outputTokens !== null) {
      tokens = inputTokens + outputTokens;
    }
    const needsFallback =
      !tokensKnown || tokens === null || tokens === 0 || ["running", "failed", "cancelled"].includes(j.status);
    if (needsFallback && !j.isResume && sessionId && rolloutBySession.has(sessionId)) {
      const tail = readRolloutTailMetricsCached(rolloutBySession.get(sessionId));
      if (tail.found) {
        inputTokens = nullableCount(tail.inputTokens);
        outputTokens = nullableCount(tail.outputTokens);
        cacheWriteTokens =
          hasRawTokensObj && j.tokens.cacheWrite !== undefined && j.tokens.cacheWrite !== null
            ? nullableCount(j.tokens.cacheWrite)
            : nullableCount(tail.cacheWriteTokens);
        cacheReadTokens = nullableCount(tail.cacheReadTokens);
        if (inputTokens !== null && outputTokens !== null) {
          tokens = inputTokens + outputTokens;
        }
        sizeBytes = Math.max(sizeBytes, tail.sizeBytes);
        tokensKnown = true;
      }
    }
    const tokensBreakdownKnown = Boolean(inputTokens !== null || outputTokens !== null);
    const { modeBadge, categoryText } = classifySourceBadges("plugin", j.kind);
    unified.push({
      id: j.id,
      providerLabel: j.providerLabel ?? route.label,
      engine: j.engine || engine,
      hostBadge: "本地",
      modeBadge,
      categoryText,
      source: "plugin",
      ...jobTransport(j),
      model: j.model || "gpt-6.3-astra",
      effort: j.effort || "high",
      ...(Object.prototype.hasOwnProperty.call(j, "wireEffort") ? { wireEffort: j.wireEffort } : {}),
      status: j.status || "completed",
      elapsed: elapsed(j),
      timestamp: j.finishedAt || j.createdAt,
      sortMs: Date.parse(j.finishedAt || j.createdAt || "") || 0,
      tokens,
      tokensKnown,
      tokensBreakdownKnown,
      inputTokens,
      outputTokens,
      cacheWriteTokens,
      cacheReadTokens,
      sizeBytes,
      cwd: j.cwd || "",
      sessionId: sessionId || null,
      summary: j.summary || categoryText,
      preview
    });
  }

  for (const r of localSql.threads) {
    if (localSeenSessionIds.has(r.id)) continue;
    const tail = readRolloutTailMetricsCached(r.rollout_path);
    const { modeBadge, categoryText } = classifySourceBadges(r.source);
    const durSec = Math.max(0, Number(r.updated_at || 0) - Number(r.created_at || 0));
    const tsIso = new Date(Number(r.updated_at || 0) * 1000).toISOString();
    const rowTokens = nullableCount(r.tokens_used);
    const inputTokens = tail.found ? nullableCount(tail.inputTokens) : null;
    const outputTokens = tail.found ? nullableCount(tail.outputTokens) : null;
    const cacheWriteTokens = tail.found ? nullableCount(tail.cacheWriteTokens) : null;
    const cacheReadTokens = tail.found ? nullableCount(tail.cacheReadTokens) : null;
    const tokensBreakdownKnown = Boolean(inputTokens !== null || outputTokens !== null);
    const tokens =
      rowTokens !== null
        ? rowTokens
        : inputTokens !== null && outputTokens !== null
          ? inputTokens + outputTokens
          : null;
    unified.push({
      id: r.id,
      hostBadge: "WS",
      modeBadge,
      categoryText,
      source: "codex-cli",
      engine: "codex_cli",
      model: r.model || "—",
      effort: r.reasoning_effort || "—",
      status: "completed",
      elapsed: formatDurationSec(durSec),
      timestamp: tsIso,
      sortMs: Number(r.updated_at || 0) * 1000,
      tokens,
      tokensKnown: Boolean(tokens !== null || tokensBreakdownKnown),
      tokensBreakdownKnown,
      inputTokens,
      outputTokens,
      cacheWriteTokens,
      cacheReadTokens,
      sizeBytes: tail.sizeBytes,
      cwd: r.cwd || "",
      sessionId: r.id,
      summary: cleanPromptTitle(redactSecrets(r.title || "", secrets)).slice(0, 90) || categoryText,
      preview: ""
    });
  }

  if (Array.isArray(remoteData?.items)) {
    for (const item of remoteData.items) {
      if (item.source === "plugin") {
        const { modeBadge, categoryText } = classifySourceBadges("plugin", item.rawKind);
        const isActive = item.status === "running" || item.status === "starting";
        const ts = item.finishedAt || item.updatedAt || item.createdAt;
        const startMs = Date.parse(item.createdAt || "") || 0;
        const tsMs = Date.parse(ts || "") || startMs;
        const endMs = item.finishedAt
          ? Date.parse(item.finishedAt) || tsMs
          : isActive
            ? Date.now()
            : Date.parse(item.updatedAt || "") || startMs;
        const hasElapsed = startMs > 0 && endMs >= startMs && Boolean(item.finishedAt || item.updatedAt || isActive);
        const inputTokens = nullableCount(item.inputTokens);
        const outputTokens = nullableCount(item.outputTokens);
        const cacheWriteTokens = nullableCount(item.cacheWriteTokens);
        const cacheReadTokens = nullableCount(item.cacheReadTokens);
        const tokens = nullableCount(item.tokens);
        const tokensBreakdownKnown =
          item.tokensBreakdownKnown !== undefined
            ? Boolean(item.tokensBreakdownKnown)
            : Boolean(inputTokens !== null || outputTokens !== null);
        const tokensKnown =
          item.tokensKnown !== undefined
            ? Boolean(item.tokensKnown)
            : Boolean(tokens !== null && tokens > 0) || tokensBreakdownKnown;
        unified.push({
          id: `remote:${item.id}`,
          hostBadge: "远端",
          modeBadge,
          categoryText,
          source: "remote-plugin",
          engine: item.engine ?? null,
          ...jobTransport(item),
          providerLabel: item.providerLabel ?? route.label,
          model: item.model,
          effort: item.effort,
          ...(Object.prototype.hasOwnProperty.call(item, "wireEffort") ? { wireEffort: item.wireEffort } : {}),
          status: item.status,
          elapsed: hasElapsed ? formatDurationSec((endMs - startMs) / 1000) : "",
          timestamp: ts,
          sortMs: isActive ? Math.max(tsMs, startMs) : tsMs,
          tokens,
          tokensKnown,
          tokensBreakdownKnown,
          inputTokens,
          outputTokens,
          cacheWriteTokens,
          cacheReadTokens,
          sizeBytes: item.sizeBytes,
          cwd: item.cwd,
          sessionId: item.sessionId,
          summary: item.summary || categoryText,
          preview: item.preview || ""
        });
      } else {
        const { modeBadge, categoryText } = classifySourceBadges(item.rawSource);
        const durSec = Math.max(0, Number(item.updatedAtSec || 0) - Number(item.createdAtSec || 0));
        const tsIso = new Date(Number(item.updatedAtSec || 0) * 1000).toISOString();
        const inputTokens = nullableCount(item.inputTokens);
        const outputTokens = nullableCount(item.outputTokens);
        const cacheWriteTokens = nullableCount(item.cacheWriteTokens);
        const cacheReadTokens = nullableCount(item.cacheReadTokens);
        const tokens = nullableCount(item.tokens);
        const tokensBreakdownKnown =
          item.tokensBreakdownKnown !== undefined
            ? Boolean(item.tokensBreakdownKnown)
            : Boolean(inputTokens !== null || outputTokens !== null);
        const tokensKnown =
          item.tokensKnown !== undefined ? Boolean(item.tokensKnown) : Boolean(tokens !== null || tokensBreakdownKnown);
        unified.push({
          id: `remote:${item.id}`,
          hostBadge: "远端",
          modeBadge,
          categoryText,
          source: "remote-cli",
          engine: "codex_cli",
          model: item.model,
          effort: item.effort,
          status: "completed",
          elapsed: formatDurationSec(durSec),
          timestamp: tsIso,
          sortMs: Number(item.updatedAtSec || 0) * 1000,
          tokens,
          tokensKnown,
          tokensBreakdownKnown,
          inputTokens,
          outputTokens,
          cacheWriteTokens,
          cacheReadTokens,
          sizeBytes: item.sizeBytes,
          cwd: item.cwd,
          sessionId: item.sessionId,
          summary: cleanPromptTitle(redactSecrets(item.title || "", secrets)).slice(0, 90) || categoryText,
          preview: ""
        });
      }
    }
  }

  unified.sort((a, b) => b.sortMs - a.sortMs);
  const recentRequests = unified
    .slice(0, 20)
    .map((r) => ({ providerId: route.id, providerLabel: route.label, ...r }));

  const planRaw = liveRate?.normalized?.planType || liveRate?.account?.planType || authProfile.planType;
  const email = liveRate?.account?.email || authProfile.email;
  const accountLabel = authProfile.displayName || (email ? email.split("@")[0] : "Codex User");
  const etag = computeSnapshotEtag({
    viewedProvider: route.id,
    dbJobParts: preReadDbJobParts,
    credentialsStatKey,
    billingGeneration,
    ctx: resolved
  });

  return JSON.parse(
    safeJson(
      {
        etag,
        providers: publicProviders(registry, resolved),
        defaultProvider: registry.defaultProvider,
        viewedProvider: route.id,
        viewedRoute: {
          id: route.id,
          label: route.label,
          baseUrl: route.baseUrl ?? null,
          wireApi: route.wireApi,
          engine
        },
        metricsStatus,
        billing,
        fetchedAt: liveRate?.fetchedAt || new Date().toISOString(),
        fromCache: Boolean(liveRate?.fromCache),
        stale: Boolean(liveRate?.stale),
        remoteConnected,
        account: {
          label: accountLabel,
          email,
          authMode: authProfile.authMode,
          planRaw,
          planDisplay: formatPlanBadge(planRaw),
          subscriptionUntil: authProfile.subscriptionUntil,
          ordinaryUsageAllowed: liveRate?.ordinaryUsageAllowed !== false
        },
        rateLimits: liveRate?.normalized || {
          planType: planRaw,
          windows: [],
          hasShortWindow: false,
          shortWindow: null,
          longWindow: null,
          credits: { hasCredits: false, unlimited: false, balance: "0" },
          resetVouchers: 0,
          nextResetVoucherExpiresAt: null
        },
        tokenStats,
        settings,
        allowedModels: runtimeSettings.ALLOWED_MODELS,
        allowedEfforts: runtimeSettings.ALLOWED_EFFORTS,
        allowedTransportModes: runtimeSettings.ALLOWED_TRANSPORT_MODES,
        recentRequests
      },
      secrets
    )
  );
}
