// GitHub Release auto-check (remote-only TTL cache) and transactional updater
// supporting Mode A (verified tarball via applySyncBundle) and Mode B (single
// lock-owning git-update-worker.mjs fast-forward merge).
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listActiveJobIdsReadOnly } from "./jobs.mjs";
import {
  applySyncBundle,
  assertNoActiveJobsUnderAdmissionLock,
  buildPluginBundle,
  recoverInterruptedTransaction,
  resolvePluginTxPaths,
  withCanonicalLocks,
  writeFileAtomic
} from "./remote-sync-core.mjs";
import { resolveRuntimeContext } from "./runtime-settings.mjs";

export const DEFAULT_UPDATE_REPO = "AaronWu77/My-Workflow";
export const UPDATE_CACHE_FILE = "update_cache.json";
export const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_TARBALL_BYTES = 25 * 1024 * 1024;
const MAX_CHECKSUMS_BYTES = 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_TAG_PEEL_HOPS = 5;
const SHA1_HEX_RE = /^[0-9a-f]{40}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
export const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com"
]);
const GIT_UPDATE_RESULT_PREFIX = "__MW_GIT_UPDATE_RESULT__";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_GIT_WORKER_PATH = path.join(__dirname, "git-update-worker.mjs");

function makeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function parseSemverStrict(raw) {
  if (typeof raw !== "string") return null;
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] !== undefined ? Number(m[3]) : 0,
    prerelease: m[4] ? m[4].split(".") : []
  };
}

export function compareSemver(a, b) {
  const pa = parseSemverStrict(a);
  const pb = parseSemverStrict(b);
  if (!pa || !pb) {
    throw makeError("INVALID_VERSION", `Cannot compare invalid semver values: "${String(a)}" vs "${String(b)}".`);
  }
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function validateAllowedHttpsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw makeError("DISALLOWED_DOWNLOAD_HOST", `Invalid URL: "${String(rawUrl)}".`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw makeError("DISALLOWED_DOWNLOAD_HOST", `Only credential-free HTTPS URLs are allowed: "${parsed.href}".`);
  }
  if (!ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw makeError("DISALLOWED_DOWNLOAD_HOST", `Disallowed GitHub download host "${parsed.hostname}".`);
  }
  return parsed.href;
}

async function readResponseBytesWithCap(res, maxBytes, code = "TARBALL_TOO_LARGE") {
  const lenHeader = res.headers?.get?.("content-length");
  if (lenHeader !== null && lenHeader !== undefined && lenHeader !== "") {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw makeError(code, `Download exceeds maximum allowed size (${declared} > ${maxBytes} bytes).`);
    }
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel();
          throw makeError(code, `Download exceeded maximum allowed size (${maxBytes} bytes).`);
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    throw makeError(code, `Download exceeded maximum allowed size (${maxBytes} bytes).`);
  }
  return buf;
}

async function fetchBytesWithHostAllowlist(
  url,
  { fetchImpl, timeoutMs, headers = {}, maxBytes, maxBytesErrorCode = "TARBALL_TOO_LARGE", maxRedirects = MAX_REDIRECTS }
) {
  let currentUrl = validateAllowedHttpsUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms.`)), timeoutMs);
  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const res = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers,
        signal: controller.signal
      });
      if (res.url) {
        validateAllowedHttpsUrl(res.url);
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.("location");
        if (!location) {
          throw makeError("UPDATE_CHECK_FAILED", `Redirect response (${res.status}) missing Location header.`);
        }
        if (hop === maxRedirects) {
          throw makeError("UPDATE_CHECK_FAILED", `Too many redirects fetching ${currentUrl}.`);
        }
        currentUrl = validateAllowedHttpsUrl(new URL(location, currentUrl).href);
        continue;
      }
      if (!res.ok) {
        throw makeError("UPDATE_HTTP_ERROR", `GitHub request failed (HTTP ${res.status}) for ${currentUrl}.`, {
          status: res.status
        });
      }
      return await readResponseBytesWithCap(res, maxBytes, maxBytesErrorCode);
    }
    throw makeError("UPDATE_CHECK_FAILED", `Too many redirects fetching ${url}.`);
  } finally {
    clearTimeout(timer);
  }
}

export function canonicalizeGitHubRepo(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;

  // SCP-style SSH: git@github.com:owner/repo(.git)
  const scpMatch = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpMatch) return scpMatch[1];

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.hostname.toLowerCase() !== "github.com") return null;
  if (parsed.search || parsed.hash) return null;
  if (parsed.protocol === "https:") {
    if (parsed.username || parsed.password) return null;
  } else if (parsed.protocol === "ssh:") {
    if (parsed.username !== "git" || parsed.password) return null;
  } else {
    return null;
  }
  const cleanPath = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return REPO_RE.test(cleanPath) ? cleanPath : null;
}

export function resolveUpdateTarget({ configDir } = {}) {
  const resolvedConfigDir = path.resolve(configDir || path.join(os.homedir(), ".gemini", "config"));
  const txPaths = resolvePluginTxPaths(resolvedConfigDir);
  return {
    configDir: txPaths.configDir,
    txPaths,
    targetDir: txPaths.livePluginDir
  };
}

export function readPluginVersionSafe(pluginDir) {
  const pluginJsonPath = path.join(pluginDir, "plugin.json");
  let st;
  try {
    st = fs.lstatSync(pluginJsonPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  const meta = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
  return typeof meta?.version === "string" && meta.version.trim() ? meta.version.trim() : null;
}

export function defaultGitRunner(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

export function inspectGitInstall(targetDir, gitRunner = defaultGitRunner) {
  const gitEntry = path.join(targetDir, ".git");
  if (!fs.existsSync(gitEntry)) {
    return {
      isGit: false,
      branch: null,
      clean: null,
      remoteUrl: null,
      canonicalRepo: null,
      headSha: null
    };
  }
  const branchRes = gitRunner(["rev-parse", "--abbrev-ref", "HEAD"], targetDir);
  const headRes = gitRunner(["rev-parse", "HEAD"], targetDir);
  const statusRes = gitRunner(["status", "--porcelain"], targetDir);
  const remoteRes = gitRunner(["remote", "get-url", "origin"], targetDir);
  const branch = branchRes.status === 0 ? String(branchRes.stdout || "").trim() : null;
  const headSha = headRes.status === 0 ? String(headRes.stdout || "").trim().toLowerCase() : null;
  const clean = statusRes.status === 0 ? String(statusRes.stdout || "").trim() === "" : false;
  const remoteUrl = remoteRes.status === 0 ? String(remoteRes.stdout || "").trim() : null;
  return {
    isGit: true,
    branch,
    clean,
    remoteUrl,
    canonicalRepo: canonicalizeGitHubRepo(remoteUrl),
    headSha
  };
}

export function parseChecksumsFile(text) {
  const map = new Map();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const hash = m[1].toLowerCase();
    const fileName = path.posix.basename(m[2].trim().replace(/\\/g, "/"));
    map.set(fileName, hash);
  }
  return map;
}

export function verifyTarballChecksum(bytes, expectedHex) {
  if (typeof expectedHex !== "string" || !SHA256_HEX_RE.test(expectedHex)) {
    throw makeError("CHECKSUM_MISMATCH", "Expected SHA-256 checksum must be a 64-character hex string.");
  }
  const actualBuf = crypto.createHash("sha256").update(bytes).digest();
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw makeError(
      "CHECKSUM_MISMATCH",
      `SHA-256 checksum mismatch: expected ${expectedHex.toLowerCase()}, got ${actualBuf.toString("hex")}.`
    );
  }
}

export function auditTarListing(verboseOutput, namesOutput) {
  for (const rawLine of String(verboseOutput || "").split(/\r?\n/)) {
    const line = rawLine.trimStart();
    if (!line) continue;
    const typeChar = line[0];
    if (typeChar !== "-" && typeChar !== "d") {
      throw makeError("UNSAFE_TAR_ENTRY", `Rejected non-file/non-directory tar entry: ${line.slice(0, 120)}`);
    }
  }
  const names = String(namesOutput || "")
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
  if (names.length === 0) {
    throw makeError("UNSAFE_TAR_ENTRY", "Release tarball is empty.");
  }
  for (const entry of names) {
    if (entry.includes("\0") || entry.includes("\\")) {
      throw makeError("UNSAFE_TAR_ENTRY", `Rejected invalid characters in tar path: "${entry}".`);
    }
    if (entry.startsWith("/") || /^[A-Za-z]:/.test(entry)) {
      throw makeError("UNSAFE_TAR_ENTRY", `Rejected absolute tar path: "${entry}".`);
    }
    const parts = entry.split("/");
    for (const part of parts) {
      if (part === "..") {
        throw makeError("UNSAFE_TAR_ENTRY", `Rejected path traversal tar entry: "${entry}".`);
      }
    }
  }
}

export function assertNoSymlinksInTree(rootDir) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw makeError("UNSAFE_TAR_ENTRY", `Rejected symlink in extracted tarball: ${abs}`);
      }
      if (st.isDirectory()) {
        stack.push(abs);
      } else if (!st.isFile()) {
        throw makeError("UNSAFE_TAR_ENTRY", `Rejected non-regular file in extracted tarball: ${abs}`);
      }
    }
  }
}

function readUpdateCache(storeDir) {
  const cachePath = path.join(storeDir, UPDATE_CACHE_FILE);
  if (!fs.existsSync(cachePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.checkedAt !== "string" ||
    typeof parsed.repo !== "string" ||
    typeof parsed.latestVersion !== "string" ||
    typeof parsed.tagName !== "string" ||
    !SHA1_HEX_RE.test(parsed.releaseCommitSha || "")
  ) {
    return null;
  }
  return parsed;
}

function writeUpdateCache(storeDir, remoteMeta) {
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const cachePath = path.join(storeDir, UPDATE_CACHE_FILE);
  writeFileAtomic(cachePath, JSON.stringify(remoteMeta, null, 2) + "\n", 0o600);
}

async function fetchJsonAllowed(url, { fetchImpl, timeoutMs, headers }) {
  const bytes = await fetchBytesWithHostAllowlist(url, {
    fetchImpl,
    timeoutMs,
    headers,
    maxBytes: MAX_JSON_BYTES,
    maxBytesErrorCode: "UPDATE_CHECK_FAILED"
  });
  return JSON.parse(bytes.toString("utf8"));
}

async function peelTagCommitSha({ repo, tagName, fetchImpl, timeoutMs, headers }) {
  const refUrl = `https://api.github.com/repos/${repo}/git/ref/tags/${encodeURIComponent(tagName)}`;
  const refData = await fetchJsonAllowed(refUrl, { fetchImpl, timeoutMs, headers });
  let obj = refData?.object;
  for (let hop = 0; hop < MAX_TAG_PEEL_HOPS; hop += 1) {
    if (!obj || typeof obj.type !== "string" || !SHA1_HEX_RE.test(obj.sha || "")) {
      throw makeError("GIT_RELEASE_COMMIT_MISMATCH", `Tag ref "${tagName}" returned invalid object metadata.`);
    }
    if (obj.type === "commit") {
      return obj.sha.toLowerCase();
    }
    if (obj.type !== "tag") {
      throw makeError("GIT_RELEASE_COMMIT_MISMATCH", `Tag ref "${tagName}" points to unexpected object type "${obj.type}".`);
    }
    const nextUrl =
      typeof obj.url === "string" && obj.url
        ? obj.url
        : `https://api.github.com/repos/${repo}/git/tags/${obj.sha}`;
    const tagData = await fetchJsonAllowed(nextUrl, { fetchImpl, timeoutMs, headers });
    obj = tagData?.object;
  }
  throw makeError("GIT_RELEASE_COMMIT_MISMATCH", `Exceeded annotated tag peel limit for "${tagName}".`);
}

async function fetchRemoteReleaseMetadata({ repo, fetchImpl, timeoutMs, nowMs }) {
  if (!REPO_RE.test(repo)) {
    throw makeError("INVALID_REPO", `Invalid GitHub repository "${String(repo)}".`);
  }
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "my-workflow-updater"
  };
  const release = await fetchJsonAllowed(`https://api.github.com/repos/${repo}/releases/latest`, {
    fetchImpl,
    timeoutMs,
    headers
  });
  const tagName = typeof release?.tag_name === "string" ? release.tag_name.trim() : "";
  if (!tagName || !parseSemverStrict(tagName)) {
    throw makeError("UPDATE_CHECK_FAILED", `Latest release returned invalid tag_name "${String(release?.tag_name)}".`);
  }
  const latestVersion = tagName.replace(/^v/, "");
  const releaseCommitSha = await peelTagCommitSha({ repo, tagName, fetchImpl, timeoutMs, headers });
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const expectedTarballName = `my-workflow-v${latestVersion}.tar.gz`;
  const tarballAsset = assets.find((a) => a?.name === expectedTarballName) || null;
  const checksumsAsset = assets.find((a) => a?.name === "SHA256SUMS.txt") || null;

  const tarballUrl = tarballAsset?.browser_download_url
    ? validateAllowedHttpsUrl(tarballAsset.browser_download_url)
    : null;
  const checksumsUrl = checksumsAsset?.browser_download_url
    ? validateAllowedHttpsUrl(checksumsAsset.browser_download_url)
    : null;
  const releaseUrl =
    typeof release.html_url === "string" && release.html_url
      ? validateAllowedHttpsUrl(release.html_url)
      : `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`;

  return {
    checkedAt: new Date(nowMs).toISOString(),
    repo,
    latestVersion,
    tagName,
    releaseCommitSha,
    releaseUrl,
    publishedAt: typeof release.published_at === "string" ? release.published_at : null,
    notesSummary: typeof release.body === "string" ? release.body.trim().slice(0, 500) : "",
    tarballName: expectedTarballName,
    tarballUrl,
    checksumsUrl
  };
}

function evaluateLocalState({ targetDir, txPaths, ctx, repo, remote, aliveOpts, gitRunner }) {
  const installed = fs.existsSync(targetDir) && fs.existsSync(path.join(targetDir, "plugin.json"));
  const currentVersion = installed ? readPluginVersionSafe(targetDir) : null;
  const pendingTransaction = fs.existsSync(txPaths.txPath);
  const gitInfo = installed
    ? inspectGitInstall(targetDir, gitRunner)
    : { isGit: false, branch: null, clean: null, remoteUrl: null, canonicalRepo: null, headSha: null };
  const installMode = !installed ? "not_installed" : gitInfo.isGit ? "git" : "tarball";
  const activeJobIds = listActiveJobIdsReadOnly(ctx, { ...aliveOpts });
  const updateAvailable = Boolean(
    installed &&
      currentVersion &&
      remote?.latestVersion &&
      parseSemverStrict(currentVersion) &&
      compareSemver(remote.latestVersion, currentVersion) > 0
  );

  let blockCode = null;
  let blockMessage = null;
  if (!installed) {
    blockCode = "NOT_INSTALLED";
    blockMessage = `Plugin is not installed at ${targetDir}.`;
  } else if (pendingTransaction) {
    blockCode = "PENDING_TRANSACTION";
    blockMessage = "An interrupted update/sync transaction must be recovered before updating.";
  } else if (activeJobIds.length > 0) {
    blockCode = "ACTIVE_JOBS_RUNNING";
    blockMessage = `Active job(s) running: ${activeJobIds.join(", ")}.`;
  } else if (gitInfo.isGit && !gitInfo.clean) {
    blockCode = "DIRTY_GIT_WORKTREE";
    blockMessage = "Git checkout has uncommitted changes.";
  } else if (gitInfo.isGit && (!gitInfo.canonicalRepo || gitInfo.canonicalRepo.toLowerCase() !== repo.toLowerCase())) {
    blockCode = "GIT_REMOTE_MISMATCH";
    blockMessage = `Git origin remote (${gitInfo.remoteUrl || "none"}) does not match ${repo}.`;
  } else if (gitInfo.isGit && gitInfo.branch !== "main") {
    blockCode = "GIT_WORKTREE_NOT_FF_SAFE";
    blockMessage = `Git checkout must be on branch "main" (currently "${gitInfo.branch || "detached"}").`;
  } else if (remote && !updateAvailable) {
    blockCode = "ALREADY_UP_TO_DATE";
    blockMessage = `Current version ${currentVersion} is already up to date (latest ${remote.latestVersion}).`;
  } else if (installMode === "tarball" && remote && (!remote.tarballUrl || !remote.checksumsUrl)) {
    blockCode = "RELEASE_ASSET_MISSING";
    blockMessage = `Release ${remote.tagName} is missing ${remote.tarballName} or SHA256SUMS.txt.`;
  }

  return {
    installed,
    currentVersion,
    pendingTransaction,
    installMode,
    gitInfo,
    activeJobIds,
    updateAvailable,
    canRecover: Boolean(installed && pendingTransaction && activeJobIds.length === 0),
    canApply: Boolean(updateAvailable && !blockCode),
    blockCode,
    blockMessage
  };
}

function resolveTargetRuntimeContext(ctx, targetDir) {
  const hasExplicitSettingsPath =
    Boolean(ctx && typeof ctx.workflowSettingsPath === "string" && ctx.workflowSettingsPath.trim()) ||
    Boolean(process.env.MY_WORKFLOW_SETTINGS_PATH && process.env.MY_WORKFLOW_SETTINGS_PATH.trim());
  return resolveRuntimeContext({
    ...(ctx || {}),
    ...(hasExplicitSettingsPath ? {} : { workflowSettingsPath: path.join(targetDir, "data", "settings.json") })
  });
}

export async function checkForUpdate({
  ctx,
  configDir,
  force = false,
  repo = DEFAULT_UPDATE_REPO,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now(),
  timeoutMs = 8000,
  aliveOpts = {},
  gitRunner = defaultGitRunner
} = {}) {
  const target = resolveUpdateTarget({ configDir });
  const resolvedCtx = resolveTargetRuntimeContext(ctx, target.targetDir);
  const cache = readUpdateCache(resolvedCtx.storeDir);
  const cacheFresh = Boolean(
    !force &&
      cache &&
      cache.repo === repo &&
      Number.isFinite(Date.parse(cache.checkedAt)) &&
      nowMs - Date.parse(cache.checkedAt) < UPDATE_CACHE_TTL_MS
  );

  let remote = null;
  let fromCache = false;
  if (cacheFresh) {
    remote = cache;
    fromCache = true;
  } else {
    try {
      remote = await fetchRemoteReleaseMetadata({ repo, fetchImpl, timeoutMs, nowMs });
      writeUpdateCache(resolvedCtx.storeDir, remote);
    } catch (err) {
      const cachedRemote = cache?.repo === repo ? cache : null;
      const local = evaluateLocalState({
        targetDir: target.targetDir,
        txPaths: target.txPaths,
        ctx: resolvedCtx,
        repo,
        remote: cachedRemote,
        aliveOpts,
        gitRunner
      });
      const offline =
        err?.code !== "DISALLOWED_DOWNLOAD_HOST" &&
        err?.code !== "INVALID_REPO" &&
        err?.code !== "GIT_RELEASE_COMMIT_MISMATCH" &&
        err?.code !== "UPDATE_CHECK_FAILED" &&
        err?.status === undefined;
      return {
        ok: false,
        offline,
        error: err?.message || String(err),
        errorCode: err?.code || (offline ? "OFFLINE" : "UPDATE_CHECK_FAILED"),
        repo,
        targetDir: target.targetDir,
        currentVersion: local.currentVersion,
        installed: local.installed,
        pendingTransaction: local.pendingTransaction,
        installMode: local.installMode,
        activeJobIds: local.activeJobIds,
        cachedRemote,
        updateAvailable: false,
        canRecover: local.canRecover,
        canApply: false,
        blockCode: local.blockCode,
        blockMessage: local.blockMessage
      };
    }
  }

  const local = evaluateLocalState({
    targetDir: target.targetDir,
    txPaths: target.txPaths,
    ctx: resolvedCtx,
    repo,
    remote,
    aliveOpts,
    gitRunner
  });
  return {
    ok: true,
    fromCache,
    ...remote,
    targetDir: target.targetDir,
    currentVersion: local.currentVersion,
    installed: local.installed,
    pendingTransaction: local.pendingTransaction,
    installMode: local.installMode,
    activeJobIds: local.activeJobIds,
    updateAvailable: local.updateAvailable,
    canRecover: local.canRecover,
    canApply: local.canApply,
    blockCode: local.blockCode,
    blockMessage: local.blockMessage
  };
}

function findExtractedPluginRoot(extractDir) {
  if (fs.existsSync(path.join(extractDir, "plugin.json"))) {
    return extractDir;
  }
  const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => !e.name.startsWith("."));
  if (entries.length === 1 && entries[0].isDirectory()) {
    const nested = path.join(extractDir, entries[0].name);
    if (fs.existsSync(path.join(nested, "plugin.json"))) {
      return nested;
    }
  }
  throw makeError("UNSAFE_TAR_ENTRY", "Extracted release archive does not contain a valid plugin.json root.");
}

function runGitUpdateWorkerSubprocess({ workerScriptPath, payload, resolvedCtx }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const env = {
      ...process.env,
      CODEX_HOME: resolvedCtx.codexHome,
      MY_WORKFLOW_STORE_DIR: resolvedCtx.storeDir,
      MY_WORKFLOW_SETTINGS_PATH: resolvedCtx.workflowSettingsPath,
      MY_WORKFLOW_BRAIN_ROOT: resolvedCtx.brainRoot
    };
    const child = spawn(process.execPath, [workerScriptPath], {
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      finishReject(makeError("GIT_UPDATE_FAILED", err?.message || "Failed to spawn git-update-worker."));
    });
    child.stdin.on("error", (err) => {
      if (err?.code === "EPIPE") return;
      finishReject(makeError("GIT_UPDATE_FAILED", err?.message || "git-update-worker stdin error."));
    });
    child.on("close", (code) => {
      const lines = stdout
        .split(/\r?\n/)
        .filter((l) => l.startsWith(GIT_UPDATE_RESULT_PREFIX));
      if (lines.length === 1) {
        let parsed;
        try {
          parsed = JSON.parse(lines[0].slice(GIT_UPDATE_RESULT_PREFIX.length));
        } catch (parseErr) {
          finishReject(
            makeError(
              "GIT_UPDATE_FAILED",
              `git-update-worker returned malformed JSON result (exit ${code}): ${parseErr?.message || String(parseErr)}`
            )
          );
          return;
        }
        if (code === 0 && parsed?.ok === true) {
          finishResolve(parsed);
          return;
        }
        const err = makeError(
          parsed?.code || "GIT_UPDATE_FAILED",
          parsed?.error || stderr.trim() || `git-update-worker exited with code ${code}.`,
          {
            activeJobIds: parsed?.activeJobIds,
            conflictDir: parsed?.conflictDir,
            conflicts: parsed?.conflicts,
            gitConflict: parsed?.gitConflict
          }
        );
        finishReject(err);
        return;
      }
      finishReject(
        makeError(
          "GIT_UPDATE_FAILED",
          stderr.trim() || `git-update-worker exited with code ${code} without structured result.`
        )
      );
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function recoverPendingUpdate({
  ctx,
  configDir,
  aliveOpts = {},
  gitRunner = defaultGitRunner
} = {}) {
  const target = resolveUpdateTarget({ configDir });
  const resolvedCtx = resolveTargetRuntimeContext(ctx, target.targetDir);
  if (!fs.existsSync(target.txPaths.txPath)) {
    return {
      ok: true,
      recovered: false,
      targetDir: target.targetDir,
      currentVersion: readPluginVersionSafe(target.targetDir)
    };
  }
  await withCanonicalLocks(
    target.txPaths,
    async (initialPaths) => {
      await recoverInterruptedTransaction({
        configDir: target.configDir,
        txDir: target.txPaths.txDir,
        configPath: target.txPaths.configPath,
        livePluginDir: target.targetDir,
        backupDir: target.txPaths.backupDir,
        extBackupDir: target.txPaths.extBackupDir,
        txPath: target.txPaths.txPath,
        storeDir: initialPaths.storeDir,
        aliveOpts,
        gitRunner
      });
    },
    {
      storeDirOverride: resolvedCtx.storeDir,
      workflowSettingsPathOverride: resolvedCtx.workflowSettingsPath
    }
  );
  return {
    ok: true,
    recovered: true,
    targetDir: target.targetDir,
    currentVersion: readPluginVersionSafe(target.targetDir)
  };
}

export async function applyReleaseUpdate({
  ctx,
  configDir,
  targetVersion = null,
  repo = DEFAULT_UPDATE_REPO,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now(),
  timeoutMs = 8000,
  aliveOpts = {},
  runTests = false,
  runNpmCi = null,
  verifyMcpHandshake = true,
  verifySidecar = true,
  gitWorkerPath = DEFAULT_GIT_WORKER_PATH,
  gitRunner = defaultGitRunner,
  tarCmd = "tar"
} = {}) {
  const target = resolveUpdateTarget({ configDir });
  const resolvedCtx = resolveTargetRuntimeContext(ctx, target.targetDir);

  // Step 0: Pre-preflight pending transaction recovery under canonical locks 1->2->3->4->5.
  if (fs.existsSync(target.txPaths.txPath)) {
    await recoverPendingUpdate({
      ctx: resolvedCtx,
      configDir: target.configDir,
      aliveOpts,
      gitRunner
    });
  }

  // Step 1: Fast unlocked preflight with fresh remote release metadata.
  const check = await checkForUpdate({
    ctx: resolvedCtx,
    configDir: target.configDir,
    force: true,
    repo,
    fetchImpl,
    nowMs,
    timeoutMs,
    aliveOpts,
    gitRunner
  });
  if (!check.ok) {
    throw makeError(check.offline ? "OFFLINE" : check.errorCode || "UPDATE_CHECK_FAILED", check.error);
  }
  if (!check.installed) {
    throw makeError("NOT_INSTALLED", `Plugin is not installed at ${target.targetDir}.`);
  }
  if (check.activeJobIds.length > 0) {
    throw makeError("ACTIVE_JOBS_RUNNING", `Active job(s) running: ${check.activeJobIds.join(", ")}.`, {
      activeJobIds: check.activeJobIds
    });
  }
  if (compareSemver(check.latestVersion, check.currentVersion) <= 0) {
    throw makeError(
      "ALREADY_UP_TO_DATE",
      `Current version ${check.currentVersion} is already up to date (latest ${check.latestVersion}).`
    );
  }
  if (targetVersion !== null && targetVersion !== undefined) {
    const requested = String(targetVersion).trim().replace(/^v/, "");
    if (requested !== check.latestVersion) {
      throw makeError(
        "VERSION_MISMATCH",
        `Requested targetVersion ${requested} does not match latest release ${check.latestVersion}.`
      );
    }
  }

  if (check.installMode === "git") {
    if (check.blockCode) {
      throw makeError(check.blockCode, check.blockMessage || `Update blocked: ${check.blockCode}.`);
    }
    // Mode B: Parent holds ZERO locks; spawn single lock-owning git-update-worker.mjs.
    return await runGitUpdateWorkerSubprocess({
      workerScriptPath: gitWorkerPath,
      resolvedCtx,
      payload: {
        configDir: target.configDir,
        repo,
        tagName: check.tagName,
        latestVersion: check.latestVersion,
        releaseCommitSha: check.releaseCommitSha,
        storeDir: resolvedCtx.storeDir,
        workflowSettingsPath: resolvedCtx.workflowSettingsPath,
        codexHome: resolvedCtx.codexHome,
        brainRoot: resolvedCtx.brainRoot
      }
    });
  }

  // Mode A: Tarball install with strict host allowlist, SHA-256 verification, tar audit, and applySyncBundle.
  if (!check.tarballUrl || !check.checksumsUrl) {
    throw makeError(
      "RELEASE_ASSET_MISSING",
      `Release ${check.tagName} is missing ${check.tarballName} or SHA256SUMS.txt.`
    );
  }

  const updateStageDir = path.join(target.txPaths.txDir, `update-stage-${crypto.randomUUID()}`);
  fs.mkdirSync(updateStageDir, { recursive: true, mode: 0o700 });
  try {
    const checksumBytes = await fetchBytesWithHostAllowlist(check.checksumsUrl, {
      fetchImpl,
      timeoutMs,
      headers: { "User-Agent": "my-workflow-updater" },
      maxBytes: MAX_CHECKSUMS_BYTES,
      maxBytesErrorCode: "UPDATE_CHECK_FAILED"
    });
    const checksums = parseChecksumsFile(checksumBytes.toString("utf8"));
    const expectedHash = checksums.get(check.tarballName);
    if (!expectedHash) {
      throw makeError("CHECKSUM_MISSING", `SHA256SUMS.txt does not contain an entry for ${check.tarballName}.`);
    }

    const tarballBytes = await fetchBytesWithHostAllowlist(check.tarballUrl, {
      fetchImpl,
      timeoutMs,
      headers: { "User-Agent": "my-workflow-updater" },
      maxBytes: MAX_TARBALL_BYTES,
      maxBytesErrorCode: "TARBALL_TOO_LARGE"
    });
    verifyTarballChecksum(tarballBytes, expectedHash);

    const tarballPath = path.join(updateStageDir, check.tarballName);
    const extractDir = path.join(updateStageDir, "extracted");
    fs.writeFileSync(tarballPath, tarballBytes, { mode: 0o600 });
    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });

    const verboseRes = spawnSync(tarCmd, ["-tvzf", tarballPath], { encoding: "utf8", windowsHide: true });
    if (verboseRes.error || verboseRes.status !== 0) {
      throw makeError("UNSAFE_TAR_ENTRY", `Failed to inspect release tarball: ${verboseRes.stderr || verboseRes.error?.message}`);
    }
    const namesRes = spawnSync(tarCmd, ["-tzf", tarballPath], { encoding: "utf8", windowsHide: true });
    if (namesRes.error || namesRes.status !== 0) {
      throw makeError("UNSAFE_TAR_ENTRY", `Failed to list release tarball: ${namesRes.stderr || namesRes.error?.message}`);
    }
    auditTarListing(verboseRes.stdout, namesRes.stdout);

    const extractRes = spawnSync(tarCmd, ["-xzf", tarballPath, "-C", extractDir], {
      encoding: "utf8",
      windowsHide: true
    });
    if (extractRes.error || extractRes.status !== 0) {
      throw makeError("UNSAFE_TAR_ENTRY", `Failed to extract release tarball: ${extractRes.stderr || extractRes.error?.message}`);
    }
    assertNoSymlinksInTree(extractDir);

    const extractedRoot = findExtractedPluginRoot(extractDir);
    const extractedVersion = readPluginVersionSafe(extractedRoot);
    if (extractedVersion !== check.latestVersion) {
      throw makeError(
        "VERSION_MISMATCH",
        `Extracted tarball plugin.json version (${String(extractedVersion)}) does not match ${check.latestVersion}.`
      );
    }

    const bundle = buildPluginBundle(extractedRoot, { checkFreshMtime: false });
    const syncRes = await applySyncBundle({
      bundle,
      remoteConfigDir: target.configDir,
      configAction: "preserve",
      disableLegacyCodex: false,
      runTests,
      verifySidecar,
      verifyMcpHandshake,
      expectedToolCount: "from_staged",
      runNpmCi,
      storeDirOverride: resolvedCtx.storeDir,
      workflowSettingsPathOverride: resolvedCtx.workflowSettingsPath,
      codexHomeOverride: resolvedCtx.codexHome,
      brainRootOverride: resolvedCtx.brainRoot,
      aliveOpts,
      gitRunner,
      validateBeforeSwap: async ({ decodedBundle, storeDir }) => {
        await assertNoActiveJobsUnderAdmissionLock({ storeDir, aliveOpts });
        if (!fs.existsSync(target.targetDir) || !fs.existsSync(path.join(target.targetDir, "plugin.json"))) {
          throw makeError("NOT_INSTALLED", `Plugin is no longer installed at ${target.targetDir}.`);
        }
        if (fs.existsSync(path.join(target.targetDir, ".git"))) {
          throw makeError("INSTALL_MODE_CHANGED", "Target installation changed to a Git checkout; re-run update.");
        }
        const liveVersion = readPluginVersionSafe(target.targetDir);
        if (liveVersion && compareSemver(decodedBundle.version, liveVersion) <= 0) {
          throw makeError(
            "ALREADY_UP_TO_DATE",
            `Target is already at version ${liveVersion} (>= ${decodedBundle.version}).`
          );
        }
      }
    });
    return {
      ...syncRes,
      mode: "tarball",
      previousVersion: check.currentVersion,
      version: check.latestVersion
    };
  } finally {
    fs.rmSync(updateStageDir, { recursive: true, force: true });
  }
}
