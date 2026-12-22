// Transactional staging, dependency linking, verification, and rollback core for remote sync.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

export const ALLOWLIST_ROOTS = Object.freeze([
  "plugin.json",
  "package.json",
  "package-lock.json",
  "mcp_config.json",
  "THIRD_PARTY_NOTICES.md",
  "agents",
  "assets",
  "mcp",
  "rules",
  "scripts",
  "sidecars",
  "skills",
  "tests"
]);
export const REQUIRED_RUNTIME_DEPS = Object.freeze([
  "@modelcontextprotocol/sdk",
  "@modelcontextprotocol/ext-apps",
  "zod"
]);

const TRANSIENT_SUFFIX_RE = /\.(?:tmp|part|lock)$/;
const LOCAL_FILE_RE = /^.*\.local\..+$/;
const CONFIG_TMP_RE = /^\.config\.json\..+\.tmp$/;
const TX_TMP_RE = /^\.\.my-workflow\.tx\.json\..+\.tmp$/;
const LOCAL_TX_TMP_RE = /^\.\.my-workflow\.local\.tx\.json\..+\.tmp$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SEMVER_PART_RE = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const EXCLUDED_BASENAMES = new Set([".gitignore", ".DS_Store", "Thumbs.db"]);
const SYNC_LOCK_TIMEOUT_MS = 10000;
const STAGED_TEST_TIMEOUT_MS = 120000;
const NPM_INSTALL_TIMEOUT_MS = 120000;
const MCP_HANDSHAKE_TIMEOUT_MS = 15000;
export const EXPECTED_MCP_TOOL_COUNT = 14;
export const TX_DIR_NAME = ".my-workflow-tx";
const ACTIVE_JOB_STATUSES = new Set(["queued", "starting", "running", "cancelling"]);
const JOB_ENTRY_ID_RE = /^[a-zA-Z0-9_-]+$/;

export function resolvePluginTxPaths(configDir) {
  const pluginsDir = path.join(configDir, "plugins");
  const txDir = path.join(configDir, TX_DIR_NAME);
  const livePluginDir = path.join(pluginsDir, "my-workflow");
  return {
    configDir,
    pluginsDir,
    txDir,
    livePluginDir,
    configPath: path.join(configDir, "config.json"),
    stagingDir: path.join(txDir, ".my-workflow.staging"),
    backupDir: path.join(txDir, ".my-workflow.backup"),
    extBackupDir: path.join(txDir, ".my-workflow.ext-backup"),
    txPath: path.join(txDir, ".my-workflow.tx.json"),
    npmStagingDir: path.join(txDir, ".my-workflow.npm-staging"),
    npmBackupDir: path.join(txDir, ".my-workflow.npm-backup")
  };
}
const EXPECTED_SIDECAR_ID = "my-workflow/workflow_panel";
const EXPECTED_SIDECAR_ENTRYPOINT = "SIDECAR_UI_ENTRYPOINT_AUX_PANE";

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

/**
 * Shared exclusion policy for local collection and remote bundle validation.
 */
export function isExcludedRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath) return true;
  const normalized = relPath.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (parts[0] === "data") return true;
  for (const part of parts) {
    if (
      part === ".git" ||
      part === "node_modules" ||
      TRANSIENT_SUFFIX_RE.test(part) ||
      EXCLUDED_BASENAMES.has(part) ||
      LOCAL_FILE_RE.test(part)
    ) {
      return true;
    }
  }
  return false;
}

function resolveRemoteConfigDir(remoteConfigDir) {
  if (typeof remoteConfigDir !== "string" || /[\r\n\0]/.test(remoteConfigDir)) {
    throw new Error("remoteConfigDir must be a non-empty single-line string.");
  }
  const trimmed = remoteConfigDir.trim();
  if (!trimmed) {
    throw new Error("remoteConfigDir must be a non-empty single-line string.");
  }
  if (trimmed === "~") return path.resolve(os.homedir());
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  if (trimmed.startsWith("~")) {
    throw new Error(`Unsupported home shorthand in remoteConfigDir: "${remoteConfigDir}".`);
  }
  return path.resolve(trimmed);
}

export function writeFileAtomic(filePath, content, mode) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, mode === undefined ? { encoding: "utf8" } : { encoding: "utf8", mode });
    if (mode !== undefined) {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function copyTreeForInPlaceBackup(srcDir, dstDir, { skipNodeModules = true } = {}, relPrefix = "") {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir).sort()) {
    if (TRANSIENT_SUFFIX_RE.test(name)) continue;
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    if (skipNodeModules && relPath === "node_modules") continue;
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    if (relPath === "node_modules") {
      fs.cpSync(srcPath, dstPath, { recursive: true, dereference: true });
      continue;
    }
    const st = fs.lstatSync(srcPath);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyTreeForInPlaceBackup(srcPath, dstPath, { skipNodeModules }, relPath);
    } else if (st.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(dstPath, st.mode & 0o777);
      fs.utimesSync(dstPath, st.atime, st.mtime);
    }
  }
}

function writeFileCopyAtomic(srcPath, dstPath, st) {
  const dir = path.dirname(dstPath);
  const base = path.basename(dstPath);
  const tmpPath = path.join(dir, `.${base}.${crypto.randomUUID()}.tmp`);
  try {
    fs.copyFileSync(srcPath, tmpPath);
    fs.chmodSync(tmpPath, st.mode & 0o777);
    fs.utimesSync(tmpPath, st.atime, st.mtime);
    fs.renameSync(tmpPath, dstPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function syncTreeInPlace(srcDir, dstDir, { skipNodeModules = true } = {}, relPrefix = "") {
  fs.mkdirSync(dstDir, { recursive: true });
  const srcNames = new Set();
  for (const name of fs.readdirSync(srcDir).sort()) {
    if (TRANSIENT_SUFFIX_RE.test(name)) continue;
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    if (skipNodeModules && relPath === "node_modules") continue;
    srcNames.add(name);
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    const st = fs.lstatSync(srcPath);
    if (relPath === "node_modules") {
      fs.rmSync(dstPath, { recursive: true, force: true });
      fs.cpSync(srcPath, dstPath, { recursive: true, dereference: true });
      continue;
    }
    const dstExists = fs.existsSync(dstPath);
    if (st.isDirectory()) {
      if (dstExists && !fs.lstatSync(dstPath).isDirectory()) {
        fs.rmSync(dstPath, { recursive: true, force: true });
      }
      syncTreeInPlace(srcPath, dstPath, { skipNodeModules }, relPath);
    } else if (st.isFile()) {
      if (dstExists && fs.lstatSync(dstPath).isDirectory()) {
        fs.rmSync(dstPath, { recursive: true, force: true });
      }
      writeFileCopyAtomic(srcPath, dstPath, st);
    }
  }
  for (const existing of fs.readdirSync(dstDir)) {
    const relPath = relPrefix ? `${relPrefix}/${existing}` : existing;
    if (skipNodeModules && relPath === "node_modules") continue;
    if (TRANSIENT_SUFFIX_RE.test(existing)) continue;
    if (!srcNames.has(existing)) {
      fs.rmSync(path.join(dstDir, existing), { recursive: true, force: true });
    }
  }
}

function restoreSingleExternalFile(targetPath, backupPath, existed) {
  if (!targetPath) return;
  if (existed === true) {
    if (!backupPath || !fs.existsSync(backupPath)) {
      throw new Error(`Missing external backup file for rollback: ${backupPath}`);
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    const tmpPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${crypto.randomUUID()}.tmp`);
    try {
      fs.copyFileSync(backupPath, tmpPath);
      fs.chmodSync(tmpPath, 0o600);
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      throw err;
    }
  } else if (existed === false) {
    fs.rmSync(targetPath, { force: true });
  }
}

export function hashFileState(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { existed: false, sha256: null };
  }
  const st = fs.lstatSync(filePath);
  if (!st.isFile()) {
    return { existed: true, sha256: null };
  }
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  return { existed: true, sha256 };
}

export function hashExternalState({ workflowSettingsPath, storeDir }) {
  return {
    workflowSettings: hashFileState(workflowSettingsPath),
    providers: hashFileState(path.join(storeDir, "providers.json")),
    runtimeSettings: hashFileState(path.join(storeDir, "settings.json"))
  };
}

function hashMatches(actual, expected) {
  if (!isPlainObject(expected) || typeof expected.existed !== "boolean") return false;
  if (actual.existed !== expected.existed) return false;
  if (!actual.existed) return true;
  return typeof expected.sha256 === "string" && actual.sha256 === expected.sha256;
}

export function snapshotExternalState(extBackupDir, { workflowSettingsPath, storeDir }) {
  fs.rmSync(extBackupDir, { recursive: true, force: true });
  fs.mkdirSync(extBackupDir, { recursive: true, mode: 0o700 });

  const entries = [
    ["workflow-settings.json", workflowSettingsPath, "existedWorkflowSettings"],
    ["providers.json", path.join(storeDir, "providers.json"), "existedProviders"],
    ["runtime-settings.json", path.join(storeDir, "settings.json"), "existedRuntimeSettings"],
    ["provider.tx.json", path.join(storeDir, "provider.tx.json"), "existedProviderTx"]
  ];
  const flags = {};
  for (const [backupName, srcPath, flagKey] of entries) {
    const exists = Boolean(srcPath && fs.existsSync(srcPath));
    flags[flagKey] = exists;
    if (exists) {
      const dstPath = path.join(extBackupDir, backupName);
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(dstPath, 0o600);
    }
  }
  return flags;
}

export function rollbackTransaction({ configPath, livePluginDir, backupDir, extBackupDir = null, txPath, tx }) {
  if (tx.hadLive) {
    if (fs.existsSync(backupDir)) {
      if (tx.swapMode === "inplace") {
        syncTreeInPlace(backupDir, livePluginDir, { skipNodeModules: Boolean(tx.reuseLiveNm) });
      } else {
        fs.rmSync(livePluginDir, { recursive: true, force: true });
        fs.renameSync(backupDir, livePluginDir);
      }
    }
  } else {
    fs.rmSync(livePluginDir, { recursive: true, force: true });
  }

  const resolvedExtBackup = tx.extBackupDir || extBackupDir;
  if (resolvedExtBackup && tx.storeDir && tx.workflowSettingsPath) {
    restoreSingleExternalFile(
      tx.workflowSettingsPath,
      path.join(resolvedExtBackup, "workflow-settings.json"),
      tx.existedWorkflowSettings
    );
    restoreSingleExternalFile(
      path.join(tx.storeDir, "providers.json"),
      path.join(resolvedExtBackup, "providers.json"),
      tx.existedProviders
    );
    restoreSingleExternalFile(
      path.join(tx.storeDir, "settings.json"),
      path.join(resolvedExtBackup, "runtime-settings.json"),
      tx.existedRuntimeSettings
    );
    restoreSingleExternalFile(
      path.join(tx.storeDir, "provider.tx.json"),
      path.join(resolvedExtBackup, "provider.tx.json"),
      tx.existedProviderTx
    );
  }

  if (tx.enablePlugin && configPath) {
    if (tx.configExisted) {
      writeFileAtomic(configPath, tx.prevConfigRaw, tx.configMode);
    } else {
      fs.rmSync(configPath, { force: true });
    }
  }

  // Delete txPath FIRST so if cleanup is interrupted, recovery does not re-run rollback against deleted backups.
  fs.rmSync(txPath, { force: true });
  fs.rmSync(backupDir, { recursive: true, force: true });
  if (resolvedExtBackup) {
    fs.rmSync(resolvedExtBackup, { recursive: true, force: true });
  }
}

function maxMtimeInTree(absPath) {
  const st = fs.lstatSync(absPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Symlink not allowed in UI sources: ${absPath}`);
  }
  if (st.isFile()) return st.mtimeMs;
  if (!st.isDirectory()) return 0;
  let max = 0;
  for (const name of fs.readdirSync(absPath)) {
    const childMax = maxMtimeInTree(path.join(absPath, name));
    if (childMax > max) max = childMax;
  }
  return max;
}

function assertUiBundles(pluginRoot, { checkFreshMtime = true } = {}) {
  const distPaths = ["sidecars/workflow_panel/dist/panel.html", "mcp/dist/settings.html"];
  const distStats = distPaths.map((rel) => {
    const abs = path.join(pluginRoot, rel);
    let lst;
    try {
      lst = fs.lstatSync(abs);
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw new Error(`Missing built UI bundle ${rel}. Run "npm run build:ui" first.`);
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`Symlinks are not allowed in sync payload: ${rel}`);
    }
    if (!lst.isFile() || lst.size <= 0) {
      throw new Error(`Built UI bundle ${rel} is empty. Run "npm run build:ui" first.`);
    }
    return { rel, mtimeMs: lst.mtimeMs };
  });

  if (!checkFreshMtime) return;

  const uiDir = path.join(pluginRoot, "mcp", "ui");
  const buildScript = path.join(pluginRoot, "mcp", "build-ui.mjs");
  const sidecarServerCore = path.join(pluginRoot, "sidecars", "workflow_panel", "server-core.mjs");
  const sidecarMain = path.join(pluginRoot, "sidecars", "workflow_panel", "main.mjs");
  const sidecarJson = path.join(pluginRoot, "sidecars", "workflow_panel", "sidecar.json");
  const sharedCaps = path.join(pluginRoot, "scripts", "lib", "model-capabilities.mjs");
  const maxSourceMtime = Math.max(
    maxMtimeInTree(uiDir),
    maxMtimeInTree(buildScript),
    maxMtimeInTree(sidecarServerCore),
    maxMtimeInTree(sidecarMain),
    maxMtimeInTree(sidecarJson),
    fs.existsSync(sharedCaps) ? maxMtimeInTree(sharedCaps) : 0
  );

  for (const dist of distStats) {
    if (dist.mtimeMs < maxSourceMtime) {
      throw new Error(`Stale UI bundle ${dist.rel}. Run "npm run build:ui" before syncing.`);
    }
  }
}

function walkCollect(absPath, relPath, out) {
  const st = fs.lstatSync(absPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Symlinks are not allowed in sync payload: ${relPath}`);
  }
  if (isExcludedRelPath(relPath)) return;

  if (st.isDirectory()) {
    for (const name of fs.readdirSync(absPath).sort()) {
      walkCollect(path.join(absPath, name), `${relPath}/${name}`, out);
    }
    return;
  }

  if (st.isFile()) {
    out.push({
      path: relPath,
      base64: fs.readFileSync(absPath).toString("base64"),
      executable: (st.mode & 0o111) !== 0,
      mtimeMs: st.mtimeMs
    });
  }
}

export function collectPluginFiles(pluginRoot, { checkFreshMtime = true } = {}) {
  assertUiBundles(pluginRoot, { checkFreshMtime });

  const files = [];
  for (const root of ALLOWLIST_ROOTS) {
    walkCollect(path.join(pluginRoot, root), root, files);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

export function buildPluginBundle(pluginRoot, { checkFreshMtime = true } = {}) {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"));
  const version = pluginJson?.version;
  if (typeof version !== "string" || !version.trim()) {
    throw new Error("plugin.json must define a non-empty version.");
  }

  const files = collectPluginFiles(pluginRoot, { checkFreshMtime });
  const payloadGz = gzipSync(Buffer.from(JSON.stringify({ version, files }), "utf8"));
  return {
    version,
    files,
    payloadGzBase64: payloadGz.toString("base64"),
    payloadBytes: payloadGz.length
  };
}

function validateNpmSwapJournal(tx) {
  if (!isPlainObject(tx)) {
    throw new Error("Invalid npm_swap transaction journal: expected plain object.");
  }
  const phase = tx.phase;
  const reqString = (key) => {
    if (typeof tx[key] !== "string" || !tx[key].trim()) {
      throw new Error(`Invalid npm_swap transaction journal: missing or invalid "${key}".`);
    }
  };
  if (phase === "committed") {
    reqString("liveModulesDir");
    reqString("backupModulesDir");
    reqString("stagingModulesDir");
    return;
  }
  if (phase !== "swapping" && phase !== "verifying" && phase !== "activating") {
    throw new Error(`Unknown interrupted transaction phase "${phase}".`);
  }
  reqString("liveModulesDir");
  reqString("backupModulesDir");
  reqString("stagingModulesDir");
  reqString("configPath");
  if (typeof tx.hadLiveModules !== "boolean") {
    throw new Error('Invalid npm_swap transaction journal: "hadLiveModules" must be boolean.');
  }
  if (typeof tx.configExisted !== "boolean") {
    throw new Error('Invalid npm_swap transaction journal: "configExisted" must be boolean.');
  }
  if (typeof tx.configMode !== "number" || !Number.isInteger(tx.configMode)) {
    throw new Error('Invalid npm_swap transaction journal: "configMode" must be an integer.');
  }
  if (tx.configExisted && typeof tx.prevConfigRaw !== "string") {
    throw new Error('Invalid npm_swap transaction journal: "prevConfigRaw" must be a string when configExisted is true.');
  }
}

export function rollbackNpmSwapTransaction({ txPath, tx }) {
  if (tx.configExisted) {
    writeFileAtomic(tx.configPath, tx.prevConfigRaw, tx.configMode);
  } else {
    fs.rmSync(tx.configPath, { force: true });
  }

  if (tx.hadLiveModules) {
    if (fs.existsSync(tx.backupModulesDir)) {
      fs.rmSync(tx.liveModulesDir, { recursive: true, force: true });
      fs.renameSync(tx.backupModulesDir, tx.liveModulesDir);
    }
  } else {
    fs.rmSync(tx.liveModulesDir, { recursive: true, force: true });
  }

  fs.rmSync(txPath, { force: true });
  fs.rmSync(tx.backupModulesDir, { recursive: true, force: true });
  fs.rmSync(tx.stagingModulesDir, { recursive: true, force: true });
}

function defaultGitRunner(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

function resolveJobsModulePath(repoDir) {
  const siblingPath = fileURLToPath(new URL("./jobs.mjs", import.meta.url));
  if (fs.existsSync(siblingPath)) return siblingPath;
  if (repoDir) {
    const repoJobsPath = path.join(repoDir, "scripts", "lib", "jobs.mjs");
    if (fs.existsSync(repoJobsPath)) return repoJobsPath;
  }
  throw new Error("Unable to locate scripts/lib/jobs.mjs for active-job guard.");
}

export async function assertNoActiveJobsUnderAdmissionLock({
  storeDir,
  repoDir = null,
  jobsModuleUrl = null,
  jobsRoot = null,
  aliveOpts = {},
  timeoutMs = 5000
} = {}) {
  if (!storeDir) throw new Error("assertNoActiveJobsUnderAdmissionLock requires storeDir.");
  const resolvedStoreDir = path.resolve(storeDir);
  const root = jobsRoot ? path.resolve(jobsRoot) : path.join(resolvedStoreDir, "jobs");
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return { activeJobIds: [] };
    throw err;
  }
  const targetUrl =
    jobsModuleUrl ||
    `${pathToFileURL(resolveJobsModulePath(repoDir)).href}?t=${process.hrtime.bigint()}`;
  const jobsMod = await import(targetUrl);
  const ctx = { storeDir: resolvedStoreDir };
  const activeJobIds = [];
  for (const id of entries.sort()) {
    if (!jobsMod.JOB_ID_RE.test(id)) continue;
    let st;
    try {
      st = fs.lstatSync(path.join(root, id));
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const meta = jobsMod.readMetaUncached(id, ctx, root);
    if (!meta || !jobsMod.isActiveStatus(meta.status)) continue;
    const reconciled = jobsMod.withJobLockSync(
      id,
      ctx,
      (p) => jobsMod.reconcileLocked(meta, p, ctx, { ...aliveOpts, jobsRoot: root }),
      { timeoutMs, jobsRoot: root }
    );
    if (reconciled && jobsMod.isActiveStatus(reconciled.status)) {
      activeJobIds.push(id);
    }
  }
  if (activeJobIds.length > 0) {
    const err = new Error(
      `ACTIVE_JOBS_RUNNING: Cannot perform update/recovery while job(s) are active: ${activeJobIds.join(", ")}.`
    );
    err.code = "ACTIVE_JOBS_RUNNING";
    err.activeJobIds = activeJobIds;
    throw err;
  }
  return { activeJobIds: [] };
}

export function validateGitUpdateJournal(tx) {
  if (!isPlainObject(tx)) {
    throw new Error("Invalid git_update transaction journal: expected plain object.");
  }
  const reqString = (key) => {
    if (typeof tx[key] !== "string" || !tx[key].trim()) {
      throw new Error(`Invalid git_update transaction journal: missing or invalid "${key}".`);
    }
  };
  reqString("txId");
  reqString("liveModulesDir");
  reqString("stagingModulesDir");
  reqString("backupModulesDir");
  reqString("extBackupDir");
  if (tx.phase === "committed") return;
  if (tx.phase !== "merging" && tx.phase !== "npm_swapping" && tx.phase !== "verifying") {
    throw new Error(`Unknown interrupted git_update transaction phase "${tx.phase}".`);
  }
  reqString("repoDir");
  reqString("prevSha");
  reqString("targetSha");
  reqString("targetVersion");
  reqString("storeDir");
  reqString("workflowSettingsPath");
  for (const key of ["hadLiveModules", "externalMutated", "configMutated"]) {
    if (typeof tx[key] !== "boolean") {
      throw new Error(`Invalid git_update transaction journal: "${key}" must be boolean.`);
    }
  }
  if (!isPlainObject(tx.preHashes)) {
    throw new Error('Invalid git_update transaction journal: "preHashes" must be a plain object.');
  }
}

function copyConflictFile(srcPath, dstPath) {
  if (!srcPath || !fs.existsSync(srcPath)) return false;
  const st = fs.lstatSync(srcPath);
  if (st.isSymbolicLink() || !st.isFile()) return false;
  fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
  fs.copyFileSync(srcPath, dstPath);
  if (process.platform !== "win32") fs.chmodSync(dstPath, 0o600);
  return true;
}

function parsePorcelainZ(rawStdout) {
  const entries = [];
  if (typeof rawStdout !== "string" || rawStdout.length === 0) return entries;
  const tokens = rawStdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const relPath = token.slice(3);
    let origPath = null;
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      origPath = tokens[i + 1] ?? null;
      i += 1;
    }
    entries.push({ xy, relPath, origPath });
  }
  return entries;
}

export function rollbackGitUpdateTransaction({
  txPath,
  tx,
  configDir = null,
  txDir = null,
  gitRunner = null
}) {
  validateGitUpdateJournal(tx);
  const runGit = gitRunner || defaultGitRunner;
  const resolvedTxDir = txDir || (configDir ? path.join(configDir, TX_DIR_NAME) : path.dirname(txPath));

  // 1. Conflict-safe Git check (BEFORE any mutation).
  let gitConflict = null;
  let currentHead = null;
  const headRes = runGit(["rev-parse", "HEAD"], tx.repoDir);
  const statusRes = runGit(["status", "--porcelain=v1", "-z", "-uall"], tx.repoDir);
  if (headRes.error || headRes.status !== 0 || statusRes.error || statusRes.status !== 0) {
    gitConflict = {
      reason: "Unable to inspect git HEAD/status for safe rollback.",
      headStatus: headRes.status ?? null,
      headError: headRes.stderr?.trim() || headRes.error?.message || null,
      porcelainStatus: statusRes.status ?? null,
      porcelainError: statusRes.stderr?.trim() || statusRes.error?.message || null
    };
  } else {
    currentHead = String(headRes.stdout || "").trim();
    const rawPorcelainZ = String(statusRes.stdout || "");
    const porcelainEntries = parsePorcelainZ(rawPorcelainZ);
    if (rawPorcelainZ.length > 0 || (currentHead !== tx.prevSha && currentHead !== tx.targetSha)) {
      const porcelain = porcelainEntries
        .map((e) => (e.origPath ? `${e.xy} ${e.origPath} -> ${e.relPath}` : `${e.xy} ${e.relPath}`))
        .join("\n");
      gitConflict = {
        reason:
          rawPorcelainZ.length > 0
            ? "Worktree has uncommitted tracked or untracked changes."
            : `Git HEAD (${currentHead}) matches neither prevSha (${tx.prevSha}) nor targetSha (${tx.targetSha}).`,
        currentHead,
        prevSha: tx.prevSha,
        targetSha: tx.targetSha,
        porcelain,
        porcelainEntries
      };
    }
  }

  // 2. Conflict-safe external-state & provider.tx.json check (ONLY when tx.externalMutated === true).
  const conflicts = [];
  const filesToRestore = [];
  let ownedProviderTxToRemove = false;
  const providerTxPath = path.join(tx.storeDir, "provider.tx.json");

  if (tx.externalMutated === true) {
    if (fs.existsSync(providerTxPath)) {
      let parsedTx = null;
      try {
        parsedTx = JSON.parse(fs.readFileSync(providerTxPath, "utf8"));
      } catch {
        parsedTx = null;
      }
      if (isPlainObject(parsedTx) && parsedTx.ownerTxId === tx.txId) {
        ownedProviderTxToRemove = true;
      } else {
        conflicts.push({
          kind: "provider_tx",
          name: "provider.tx.json",
          path: providerTxPath,
          backupPath: null,
          reason: "provider.tx.json has missing or different ownerTxId."
        });
      }
    }

    const externalSpecs = [
      ["workflowSettings", "workflow-settings.json", tx.workflowSettingsPath],
      ["providers", "providers.json", path.join(tx.storeDir, "providers.json")],
      ["runtimeSettings", "runtime-settings.json", path.join(tx.storeDir, "settings.json")]
    ];
    for (const [key, backupName, targetPath] of externalSpecs) {
      const actual = hashFileState(targetPath);
      const pre = tx.preHashes?.[key];
      const post = tx.expectedPostHashes?.[key];
      if (hashMatches(actual, pre)) {
        continue;
      }
      if (post && hashMatches(actual, post)) {
        const backupPath = path.join(tx.extBackupDir, backupName);
        if (pre.existed && !fs.existsSync(backupPath)) {
          conflicts.push({
            kind: key,
            name: backupName,
            path: targetPath,
            backupPath,
            reason: "Missing pre-update backup file required for restore."
          });
        } else {
          filesToRestore.push({ targetPath, backupPath, existed: pre.existed });
        }
      } else {
        conflicts.push({
          kind: key,
          name: backupName,
          path: targetPath,
          backupPath: pre?.existed ? path.join(tx.extBackupDir, backupName) : null,
          reason: "Current file matches neither preHashes nor expectedPostHashes."
        });
      }
    }
  }

  // 3. Preserve both copies on ANY conflict without overwriting user data.
  if (gitConflict || conflicts.length > 0) {
    const conflictDir = path.join(resolvedTxDir, "recovery-conflicts", tx.txId);
    fs.mkdirSync(conflictDir, { recursive: true, mode: 0o700 });
    const isPathOutsideBase = (rel) => rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    const preservedLiveGit = [];
    if (gitConflict && Array.isArray(gitConflict.porcelainEntries) && gitConflict.porcelainEntries.length > 0) {
      const realRepoDir = fs.existsSync(tx.repoDir) ? fs.realpathSync(tx.repoDir) : tx.repoDir;
      for (const entry of gitConflict.porcelainEntries) {
        const rel = entry?.relPath;
        if (typeof rel !== "string" || !rel || rel.includes("\0") || path.isAbsolute(rel)) continue;
        const abs = path.resolve(tx.repoDir, rel);
        const relCheck = path.relative(realRepoDir, abs);
        if (!relCheck || isPathOutsideBase(relCheck)) continue;
        const parentDir = path.dirname(abs);
        if (!fs.existsSync(parentDir)) continue;
        const realParent = fs.realpathSync(parentDir);
        const parentRelCheck = path.relative(realRepoDir, realParent);
        if (isPathOutsideBase(parentRelCheck)) continue;
        const safeRel = relCheck.split(path.sep).join("/");
        if (copyConflictFile(abs, path.join(conflictDir, "live-git", safeRel))) {
          preservedLiveGit.push(safeRel);
        }
      }
    }
    const externalPreserveSpecs = [
      ["workflow-settings.json", tx.workflowSettingsPath],
      ["providers.json", path.join(tx.storeDir, "providers.json")],
      ["runtime-settings.json", path.join(tx.storeDir, "settings.json")]
    ];
    for (const [backupName, livePath] of externalPreserveSpecs) {
      copyConflictFile(livePath, path.join(conflictDir, "live", backupName));
      copyConflictFile(path.join(tx.extBackupDir, backupName), path.join(conflictDir, "backup", backupName));
    }
    for (const item of conflicts) {
      copyConflictFile(item.path, path.join(conflictDir, "live", item.name));
      if (item.backupPath) {
        copyConflictFile(item.backupPath, path.join(conflictDir, "backup", item.name));
      }
    }
    writeFileAtomic(
      path.join(conflictDir, "conflict.json"),
      JSON.stringify(
        {
          txId: tx.txId,
          repoDir: tx.repoDir,
          gitConflict,
          preservedLiveGit,
          conflicts
        },
        null,
        2
      ) + "\n",
      0o600
    );
    const details = [
      gitConflict ? `git: ${gitConflict.reason}` : null,
      ...conflicts.map((c) => `${c.kind} (${c.path}): ${c.reason}`)
    ]
      .filter(Boolean)
      .join("; ");
    const err = new Error(
      `GIT_RECOVERY_CONFLICT: Preserved conflicting live/backup copies in ${conflictDir}. ${details}`
    );
    err.code = "GIT_RECOVERY_CONFLICT";
    err.conflictDir = conflictDir;
    err.conflicts = conflicts;
    err.gitConflict = gitConflict;
    throw err;
  }

  // 4. All conflict checks passed — safe to restore. Never touch config.json when !tx.configMutated.
  if (tx.externalMutated === true) {
    if (ownedProviderTxToRemove) {
      fs.rmSync(providerTxPath, { force: true });
    }
    for (const item of filesToRestore) {
      restoreSingleExternalFile(item.targetPath, item.backupPath, item.existed);
    }
  }

  if (tx.phase !== "merging") {
    if (tx.hadLiveModules) {
      if (fs.existsSync(tx.backupModulesDir)) {
        fs.rmSync(tx.liveModulesDir, { recursive: true, force: true });
        fs.renameSync(tx.backupModulesDir, tx.liveModulesDir);
      }
    } else {
      fs.rmSync(tx.liveModulesDir, { recursive: true, force: true });
    }
  }

  if (currentHead === tx.targetSha && currentHead !== tx.prevSha) {
    const resetRes = runGit(["reset", "--hard", tx.prevSha], tx.repoDir);
    if (resetRes.error || resetRes.status !== 0) {
      throw new Error(
        `Git rollback reset failed (exit ${resetRes.status}): ${(resetRes.stderr || resetRes.error?.message || "").trim()}`
      );
    }
  }

  fs.rmSync(txPath, { force: true });
  fs.rmSync(tx.backupModulesDir, { recursive: true, force: true });
  fs.rmSync(tx.stagingModulesDir, { recursive: true, force: true });
  fs.rmSync(tx.extBackupDir, { recursive: true, force: true });
  if (tx.isolatedModDir) {
    fs.rmSync(tx.isolatedModDir, { recursive: true, force: true });
  }
}

export async function recoverInterruptedTransaction({
  configDir = null,
  txDir = null,
  pluginsDir = null,
  configPath = null,
  livePluginDir,
  backupDir,
  extBackupDir = null,
  txPath,
  stagingPrefix = ".my-workflow.staging",
  txTmpRe = TX_TMP_RE,
  storeDir = null,
  aliveOpts = {},
  gitRunner = null
}) {
  const resolvedTxDir = txDir || pluginsDir;
  const isMainPluginTx = stagingPrefix === ".my-workflow.staging";

  // Handle git_update journal BEFORE wiping staging/tmp dirs so ACTIVE_JOBS_RUNNING and GIT_RECOVERY_CONFLICT leave disk untouched.
  if (fs.existsSync(txPath)) {
    const tx = JSON.parse(fs.readFileSync(txPath, "utf8"));
    const kind = tx.kind || "plugin_swap";
    if (kind === "git_update") {
      validateGitUpdateJournal(tx);
      if (tx.phase === "committed") {
        fs.rmSync(tx.backupModulesDir, { recursive: true, force: true });
        fs.rmSync(tx.stagingModulesDir, { recursive: true, force: true });
        fs.rmSync(tx.extBackupDir, { recursive: true, force: true });
        if (tx.isolatedModDir) {
          fs.rmSync(tx.isolatedModDir, { recursive: true, force: true });
        }
        fs.rmSync(txPath, { force: true });
      } else {
        const guardStoreDir = tx.storeDir || storeDir;
        await assertNoActiveJobsUnderAdmissionLock({
          storeDir: guardStoreDir,
          repoDir: tx.repoDir,
          aliveOpts
        });
        rollbackGitUpdateTransaction({ txPath, tx, configDir, txDir: resolvedTxDir, gitRunner });
      }
      if (resolvedTxDir && fs.existsSync(resolvedTxDir)) {
        for (const name of fs.readdirSync(resolvedTxDir)) {
          if (
            name.startsWith(stagingPrefix) ||
            (isMainPluginTx &&
              (name === ".my-workflow.npm-staging" || name.startsWith("git-mod-") || name.startsWith("staged-mod-"))) ||
            txTmpRe.test(name)
          ) {
            fs.rmSync(path.join(resolvedTxDir, name), { recursive: true, force: true });
          }
        }
      }
      return;
    }
  }

  if (resolvedTxDir && fs.existsSync(resolvedTxDir)) {
    for (const name of fs.readdirSync(resolvedTxDir)) {
      if (
        name.startsWith(stagingPrefix) ||
        (isMainPluginTx &&
          (name === ".my-workflow.npm-staging" || name.startsWith("git-mod-") || name.startsWith("staged-mod-"))) ||
        txTmpRe.test(name)
      ) {
        fs.rmSync(path.join(resolvedTxDir, name), { recursive: true, force: true });
      }
    }
  }
  if (configDir && fs.existsSync(configDir)) {
    for (const name of fs.readdirSync(configDir)) {
      if (CONFIG_TMP_RE.test(name)) {
        fs.rmSync(path.join(configDir, name), { force: true });
      }
    }
  }

  const defaultNpmBackupDir = resolvedTxDir ? path.join(resolvedTxDir, ".my-workflow.npm-backup") : null;
  if (fs.existsSync(txPath)) {
    const tx = JSON.parse(fs.readFileSync(txPath, "utf8"));
    const kind = tx.kind || "plugin_swap";
    if (kind === "npm_swap") {
      validateNpmSwapJournal(tx);
      if (tx.phase === "committed") {
        fs.rmSync(tx.backupModulesDir, { recursive: true, force: true });
        fs.rmSync(tx.stagingModulesDir, { recursive: true, force: true });
        fs.rmSync(txPath, { force: true });
      } else {
        rollbackNpmSwapTransaction({ txPath, tx });
      }
      return;
    }
    if (kind !== "plugin_swap") {
      throw new Error(`Unknown interrupted transaction kind "${kind}".`);
    }
    if (tx.phase === "committed") {
      fs.rmSync(backupDir, { recursive: true, force: true });
      const resolvedExtBackup = tx.extBackupDir || extBackupDir;
      if (resolvedExtBackup) {
        fs.rmSync(resolvedExtBackup, { recursive: true, force: true });
      }
      fs.rmSync(txPath, { force: true });
    } else if (tx.phase === "swapping" || tx.phase === "activating" || tx.phase === "verifying") {
      rollbackTransaction({ configPath, livePluginDir, backupDir, extBackupDir, txPath, tx });
    } else {
      throw new Error(`Unknown interrupted transaction phase "${tx.phase}".`);
    }
    return;
  }

  if (!fs.existsSync(livePluginDir) && fs.existsSync(backupDir)) {
    fs.renameSync(backupDir, livePluginDir);
  } else if (fs.existsSync(livePluginDir) && fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
  if (isMainPluginTx && defaultNpmBackupDir && fs.existsSync(defaultNpmBackupDir)) {
    const liveModulesDir = path.join(livePluginDir, "node_modules");
    if (fs.existsSync(livePluginDir) && !fs.existsSync(liveModulesDir)) {
      fs.renameSync(defaultNpmBackupDir, liveModulesDir);
    } else {
      fs.rmSync(defaultNpmBackupDir, { recursive: true, force: true });
    }
  }
  if (extBackupDir) {
    fs.rmSync(extBackupDir, { recursive: true, force: true });
  }
}

function decodeAndStageBundle(payloadGzBase64, stagingDir) {
  if (typeof payloadGzBase64 !== "string" || !payloadGzBase64) {
    throw new Error("payloadGzBase64 must be a non-empty base64 string.");
  }
  const bundle = JSON.parse(gunzipSync(Buffer.from(payloadGzBase64, "base64")).toString("utf8"));
  if (!isPlainObject(bundle) || typeof bundle.version !== "string" || !bundle.version.trim()) {
    throw new Error("Invalid sync bundle: missing version.");
  }
  if (!Array.isArray(bundle.files) || bundle.files.length === 0) {
    throw new Error("Invalid sync bundle: files must be a non-empty array.");
  }

  const stagingRoot = path.resolve(stagingDir);
  const seenFiles = new Set();
  const seenDirs = new Set();
  const validated = [];

  for (const entry of bundle.files) {
    if (
      !isPlainObject(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.base64 !== "string" ||
      typeof entry.executable !== "boolean" ||
      (entry.mtimeMs !== undefined &&
        (typeof entry.mtimeMs !== "number" || !Number.isFinite(entry.mtimeMs) || entry.mtimeMs < 0))
    ) {
      throw new Error("Invalid sync bundle file entry.");
    }
    if (!BASE64_RE.test(entry.base64)) {
      throw new Error(`Invalid base64 payload for "${entry.path}".`);
    }
    const relPath = entry.path;
    if (!relPath || relPath.includes("\0") || relPath.includes("\\") || relPath.startsWith("/")) {
      throw new Error(`Invalid bundle relative path "${relPath}".`);
    }
    const parts = relPath.split("/");
    for (const part of parts) {
      if (!part || part === "." || part === "..") {
        throw new Error(`Invalid bundle path segment in "${relPath}".`);
      }
    }
    if (isExcludedRelPath(relPath)) {
      throw new Error(`Excluded path not allowed in sync bundle: "${relPath}".`);
    }
    if (seenFiles.has(relPath) || seenDirs.has(relPath)) {
      throw new Error(`Duplicate or colliding bundle path "${relPath}".`);
    }
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      if (seenFiles.has(prefix)) {
        throw new Error(`File/directory collision between "${prefix}" and "${relPath}".`);
      }
      seenDirs.add(prefix);
    }
    seenFiles.add(relPath);

    const destPath = path.resolve(stagingRoot, relPath);
    if (!destPath.startsWith(stagingRoot + path.sep)) {
      throw new Error(`Path escapes staging directory: "${relPath}".`);
    }
    validated.push({
      destPath,
      base64: entry.base64,
      executable: entry.executable,
      mtimeMs: entry.mtimeMs
    });
  }

  fs.mkdirSync(stagingRoot, { recursive: true });
  for (const item of validated) {
    fs.mkdirSync(path.dirname(item.destPath), { recursive: true });
    fs.writeFileSync(item.destPath, Buffer.from(item.base64, "base64"));
    fs.chmodSync(item.destPath, item.executable ? 0o755 : 0o644);
    if (item.mtimeMs !== undefined) {
      const sec = item.mtimeMs / 1000;
      fs.utimesSync(item.destPath, sec, sec);
    }
  }
  return bundle;
}

function parseSemver(version) {
  if (typeof version !== "string") return null;
  const m = SEMVER_PART_RE.exec(version.trim());
  if (!m) return null;
  return {
    tuple: [Number(m[1]), Number(m[2]), m[3] !== undefined ? Number(m[3]) : 0],
    prerelease: m[4] || null
  };
}

function cmpSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function satisfiesDepRange(installedVersion, rangeSpec) {
  const inst = parseSemver(installedVersion);
  if (!inst || typeof rangeSpec !== "string") return false;
  const spec = rangeSpec.trim();
  let mode = "exact";
  let rawMin = spec;
  if (spec.startsWith("^")) {
    mode = "caret";
    rawMin = spec.slice(1);
  } else if (spec.startsWith("~")) {
    mode = "tilde";
    rawMin = spec.slice(1);
  }
  const min = parseSemver(rawMin);
  if (!min) return false;
  if (inst.prerelease !== null) {
    if (min.prerelease === null || cmpSemver(inst.tuple, min.tuple) !== 0) {
      return false;
    }
    return inst.prerelease >= min.prerelease;
  }
  if (cmpSemver(inst.tuple, min.tuple) < 0) return false;
  if (mode === "exact") {
    return cmpSemver(inst.tuple, min.tuple) === 0;
  }
  if (mode === "tilde") {
    return inst.tuple[0] === min.tuple[0] && inst.tuple[1] === min.tuple[1];
  }
  if (min.tuple[0] > 0) return inst.tuple[0] === min.tuple[0];
  if (min.tuple[1] > 0) return inst.tuple[0] === 0 && inst.tuple[1] === min.tuple[1];
  return inst.tuple[0] === 0 && inst.tuple[1] === 0 && inst.tuple[2] === min.tuple[2];
}

function collectExportTargets(node, out) {
  if (typeof node === "string") {
    if (node && !node.includes("*")) out.push(node);
    return;
  }
  if (!isPlainObject(node)) return;
  for (const [k, v] of Object.entries(node)) {
    if (k === "types" || k === "./package.json") continue;
    collectExportTargets(v, out);
  }
}

function verifyDepEntrypoint(depDir, depPkg) {
  const candidates = [];
  if (typeof depPkg.main === "string" && depPkg.main) candidates.push(depPkg.main);
  if (typeof depPkg.module === "string" && depPkg.module) candidates.push(depPkg.module);
  if (depPkg.exports !== undefined) collectExportTargets(depPkg.exports, candidates);
  if (candidates.length === 0) return false;
  const resolvedRoot = path.resolve(depDir);
  return candidates.some((rel) => {
    const target = path.resolve(resolvedRoot, rel);
    return (
      target.startsWith(resolvedRoot + path.sep) &&
      fs.existsSync(target) &&
      fs.statSync(target).isFile()
    );
  });
}

export function parseLockfile(lockPath) {
  if (!fs.existsSync(lockPath)) return null;
  const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  if (!isPlainObject(raw)) {
    throw new Error("package-lock.json must be a JSON object.");
  }
  return raw;
}

function getPinnedDepVersion(lockData, dep) {
  if (!lockData) return null;
  if (isPlainObject(lockData.packages)) {
    const entry = lockData.packages[`node_modules/${dep}`];
    if (isPlainObject(entry) && typeof entry.version === "string") {
      return entry.version;
    }
  }
  if (isPlainObject(lockData.dependencies)) {
    const entry = lockData.dependencies[dep];
    if (isPlainObject(entry) && typeof entry.version === "string") {
      return entry.version;
    }
  }
  return null;
}

export function verifyLockedDeps(nodeModulesDir, { depEntries, lockData = null }) {
  if (!fs.existsSync(nodeModulesDir)) {
    return { ok: false, reason: `Missing dependency directory: ${nodeModulesDir}` };
  }
  const st = fs.lstatSync(nodeModulesDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, reason: `Dependency directory must be a real directory (not symlink): ${nodeModulesDir}` };
  }

  for (const [dep, rangeSpec] of depEntries) {
    const depDir = path.join(nodeModulesDir, ...dep.split("/"));
    const depPkgPath = path.join(depDir, "package.json");
    if (!fs.existsSync(depPkgPath)) {
      return { ok: false, reason: `Missing required dependency "${dep}" in ${nodeModulesDir}` };
    }
    const depPkg = JSON.parse(fs.readFileSync(depPkgPath, "utf8"));
    if (depPkg.name !== dep || !satisfiesDepRange(depPkg.version, rangeSpec)) {
      return {
        ok: false,
        reason: `Incompatible dependency "${dep}": installed ${depPkg.version}, requires ${rangeSpec}.`
      };
    }
    if (lockData) {
      const pinnedVersion = getPinnedDepVersion(lockData, dep);
      if (!pinnedVersion) {
        return { ok: false, reason: `Missing pinned version for "${dep}" in package-lock.json.` };
      }
      if (depPkg.version !== pinnedVersion) {
        return {
          ok: false,
          reason: `Pinned lockfile mismatch for "${dep}": installed ${depPkg.version}, lockfile pins ${pinnedVersion}.`
        };
      }
    }
    if (!verifyDepEntrypoint(depDir, depPkg)) {
      return { ok: false, reason: `Dependency "${dep}" has missing or broken entrypoint files.` };
    }
  }

  if (lockData && isPlainObject(lockData.packages)) {
    for (const [pkgKey, entry] of Object.entries(lockData.packages)) {
      if (!pkgKey.startsWith("node_modules/") || !isPlainObject(entry)) continue;
      if (entry.dev === true || entry.optional === true || typeof entry.version !== "string") continue;
      const relParts = pkgKey.slice("node_modules/".length).split("/");
      const pkgDir = path.join(nodeModulesDir, ...relParts);
      const pkgJsonPath = path.join(pkgDir, "package.json");
      if (!fs.existsSync(pkgJsonPath)) {
        return { ok: false, reason: `Missing locked runtime package at ${pkgKey}.` };
      }
      const installed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      if (installed.version !== entry.version) {
        return {
          ok: false,
          reason: `Locked package version mismatch at ${pkgKey}: installed ${installed.version}, lockfile pins ${entry.version}.`
        };
      }
    }
  }

  return { ok: true, reason: null };
}

export function defaultRunNpmCi({ stagingDir, args }) {
  const res =
    process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm", ...args], {
          cwd: stagingDir,
          encoding: "utf8",
          shell: false,
          timeout: NPM_INSTALL_TIMEOUT_MS
        })
      : spawnSync("npm", args, {
          cwd: stagingDir,
          encoding: "utf8",
          shell: false,
          timeout: NPM_INSTALL_TIMEOUT_MS
        });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`npm ${args[0]} failed (exit ${res.status})${output ? `:\n${output}` : "."}`);
  }
}

export function provisionStagedNodeModules({
  pluginsDir,
  livePluginDir,
  stagingDir,
  runNpmCi = null,
  skipNpmInstall = false,
  forceNpmInstall = false
}) {
  const pkgPath = path.join(stagingDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (pkg.dependencies !== undefined && !isPlainObject(pkg.dependencies)) {
    throw new Error("package.json dependencies must be an object when present.");
  }
  const depEntries = Object.entries(pkg.dependencies || {});
  const lockPath = path.join(stagingDir, "package-lock.json");
  const lockData = parseLockfile(lockPath);

  if (depEntries.length === 0 && !lockData) {
    return { source: "none" };
  }

  const targetNodeModules = path.join(stagingDir, "node_modules");
  if (!forceNpmInstall) {
    const candidates = [];
    if (livePluginDir) {
      candidates.push({ source: "live", dir: path.join(livePluginDir, "node_modules") });
    }
    if (pluginsDir) {
      candidates.push({ source: "codex", dir: path.join(pluginsDir, "codex", "node_modules") });
    }

    for (const candidate of candidates) {
      const check = verifyLockedDeps(candidate.dir, { depEntries, lockData });
      if (!check.ok) continue;
      fs.rmSync(targetNodeModules, { recursive: true, force: true });
      fs.cpSync(candidate.dir, targetNodeModules, { recursive: true, dereference: true });
      const postCopyCheck = verifyLockedDeps(targetNodeModules, { depEntries, lockData });
      if (!postCopyCheck.ok) {
        throw new Error(`Copied node_modules failed verification: ${postCopyCheck.reason}`);
      }
      return { source: candidate.source };
    }
  }

  if (skipNpmInstall) {
    return { source: "missing" };
  }

  const hasLockfile = Boolean(lockData);
  const args = hasLockfile
    ? ["ci", "--omit=dev", "--no-audit", "--no-fund"]
    : ["install", "--omit=dev", "--no-audit", "--no-fund"];
  const runner = runNpmCi || defaultRunNpmCi;
  runner({ stagingDir, args, hasLockfile });

  const postInstallCheck = verifyLockedDeps(targetNodeModules, { depEntries, lockData });
  if (!postInstallCheck.ok) {
    throw new Error(`Provisioned node_modules failed verification: ${postInstallCheck.reason}`);
  }
  return { source: hasLockfile ? "npm-ci" : "npm-install" };
}

function runStagedTests(stagingDir, testFiles) {
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mw-staged-tests-"));
  try {
    const codexHome = path.join(sandboxRoot, "codex-home");
    const storeDir = path.join(codexHome, "antigravity-plugin");
    const workflowSettingsPath = path.join(sandboxRoot, "data", "settings.json");
    const appDataDir = path.join(sandboxRoot, "appData");
    const brainRoot = path.join(appDataDir, "brain");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(storeDir, { recursive: true });
    fs.mkdirSync(path.dirname(workflowSettingsPath), { recursive: true });
    fs.mkdirSync(brainRoot, { recursive: true });

    const env = {
      ...process.env,
      CODEX_HOME: codexHome,
      MY_WORKFLOW_SETTINGS_PATH: workflowSettingsPath,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir
    };
    delete env.MY_WORKFLOW_STORE_DIR;
    delete env.MY_WORKFLOW_BRAIN_ROOT;
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    delete env.MY_WORKFLOW_HTML_PATH;
    delete env.MY_WORKFLOW_SETTINGS_HTML_PATH;
    delete env.MY_WORKFLOW_RUNNER_PATH;
    delete env.NODE_TEST_CONTEXT;
    const res = spawnSync(process.execPath, ["--test", ...testFiles], {
      cwd: stagingDir,
      env,
      encoding: "utf8",
      timeout: STAGED_TEST_TIMEOUT_MS
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      throw new Error(`Staged tests failed (exit ${res.status})${output ? `:\n${output}` : "."}`);
    }
  } finally {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

export function readConfigSnapshot(configPath) {
  if (!fs.existsSync(configPath)) {
    return { configExisted: false, configMode: 0o600, prevConfigRaw: null, parsedConfig: {} };
  }
  const st = fs.statSync(configPath);
  const configMode = st.mode & 0o777;
  const prevConfigRaw = fs.readFileSync(configPath, "utf8");
  const parsedConfig = JSON.parse(prevConfigRaw);
  if (!isPlainObject(parsedConfig)) {
    throw new Error("config.json root must be a plain JSON object.");
  }
  if (parsedConfig.plugins !== undefined && !isPlainObject(parsedConfig.plugins)) {
    throw new Error("config.json plugins must be a plain JSON object.");
  }
  if (
    parsedConfig.plugins?.["my-workflow"] !== undefined &&
    !isPlainObject(parsedConfig.plugins["my-workflow"])
  ) {
    throw new Error('config.json plugins["my-workflow"] must be a plain JSON object.');
  }
  if (parsedConfig.plugins?.codex !== undefined && !isPlainObject(parsedConfig.plugins.codex)) {
    throw new Error("config.json plugins.codex must be a plain JSON object.");
  }
  return { configExisted: true, configMode, prevConfigRaw, parsedConfig };
}

function copyNonTransientDataTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir)) {
    if (TRANSIENT_SUFFIX_RE.test(name)) continue;
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    const st = fs.lstatSync(srcPath);
    if (st.isDirectory()) {
      copyNonTransientDataTree(srcPath, dstPath);
    } else if (st.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(dstPath, st.mode & 0o777);
    }
  }
}

async function preserveDataAndLocalRules({
  livePluginDir,
  stagingDir,
  defaultSettings,
  workflowSettingsPath = null,
  acquireLock,
  releaseDirLockIfOwned,
  settingsLockHeld = false
}) {
  if (!isPlainObject(defaultSettings) || defaultSettings.version !== 1) {
    throw new Error("defaultSettings must be an object with version === 1.");
  }

  const liveDataDir = path.join(livePluginDir, "data");
  const stagedDataDir = path.join(stagingDir, "data");
  fs.mkdirSync(stagedDataDir, { recursive: true });

  if (fs.existsSync(liveDataDir)) {
    const settingsLock = settingsLockHeld
      ? null
      : await acquireLock({
          dir: liveDataDir,
          lockName: "settings.lock",
          timeoutMs: SYNC_LOCK_TIMEOUT_MS
        });
    try {
      copyNonTransientDataTree(liveDataDir, stagedDataDir);
    } finally {
      if (settingsLock) {
        releaseDirLockIfOwned(settingsLock);
      }
    }
  }

  const stagedSettingsPath = path.join(stagedDataDir, "settings.json");
  const hadSettings = fs.existsSync(stagedSettingsPath);
  if (!hadSettings) {
    const stagedSettingsModPath = path.join(stagingDir, "scripts", "lib", "settings.mjs");
    if (!fs.existsSync(stagedSettingsModPath)) {
      throw new Error(`Incomplete staging directory: missing ${stagedSettingsModPath}`);
    }
    const stagedSettingsMod = await import(
      `${pathToFileURL(stagedSettingsModPath).href}?t=${process.hrtime.bigint()}`
    );
    if (typeof stagedSettingsMod.serializeWorkflowSettingsForDisk !== "function") {
      throw new Error("Staged settings.mjs is missing serializeWorkflowSettingsForDisk.");
    }
    const serialized = stagedSettingsMod.serializeWorkflowSettingsForDisk(defaultSettings);
    writeFileAtomic(stagedSettingsPath, JSON.stringify(serialized, null, 2) + "\n");
  }

  const liveRulesDir = path.join(livePluginDir, "rules");
  if (fs.existsSync(liveRulesDir)) {
    const stagedRulesDir = path.join(stagingDir, "rules");
    for (const name of fs.readdirSync(liveRulesDir)) {
      if (!LOCAL_FILE_RE.test(name)) continue;
      const srcPath = path.join(liveRulesDir, name);
      const st = fs.lstatSync(srcPath);
      if (!st.isFile()) continue;
      fs.mkdirSync(stagedRulesDir, { recursive: true });
      const dstPath = path.join(stagedRulesDir, name);
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(dstPath, st.mode & 0o777);
    }
  }

  // Also preserve a custom MY_WORKFLOW_SETTINGS_PATH located inside livePluginDir outside data/.
  if (workflowSettingsPath) {
    const absLive = path.resolve(livePluginDir);
    const absWf = path.resolve(workflowSettingsPath);
    const rel = path.relative(absLive, absWf);
    if (
      rel &&
      !rel.startsWith("..") &&
      !path.isAbsolute(rel) &&
      !rel.startsWith(`data${path.sep}`) &&
      fs.existsSync(absWf)
    ) {
      const dstWf = path.join(stagingDir, rel);
      fs.mkdirSync(path.dirname(dstWf), { recursive: true });
      fs.copyFileSync(absWf, dstWf);
      fs.chmodSync(dstWf, fs.statSync(absWf).mode & 0o777);
    }
  }

  return hadSettings;
}

async function validateStagedSettingsIsolated(stagingDir) {
  const stagedSettingsPath = path.join(stagingDir, "data", "settings.json");
  const stagedSettingsModPath = path.join(stagingDir, "scripts", "lib", "settings.mjs");
  if (!fs.existsSync(stagedSettingsModPath)) {
    throw new Error(`Incomplete staging directory: missing ${stagedSettingsModPath}`);
  }
  if (!fs.existsSync(stagedSettingsPath)) {
    throw new Error(`Incomplete staging directory: missing ${stagedSettingsPath}`);
  }
  const stagedSettingsMod = await import(
    `${pathToFileURL(stagedSettingsModPath).href}?t=${process.hrtime.bigint()}`
  );
  if (typeof stagedSettingsMod.normalizeWorkflowSettings !== "function") {
    throw new Error("Staged settings.mjs is missing normalizeWorkflowSettings.");
  }
  const raw = JSON.parse(fs.readFileSync(stagedSettingsPath, "utf8"));
  stagedSettingsMod.normalizeWorkflowSettings(raw);
}

async function loadStagedModules(stagingDir, isolatedModDir = null) {
  let loadRoot = stagingDir;
  if (isolatedModDir) {
    const srcLib = path.join(stagingDir, "scripts", "lib");
    const dstLib = path.join(isolatedModDir, "scripts", "lib");
    fs.mkdirSync(dstLib, { recursive: true, mode: 0o700 });
    fs.cpSync(srcLib, dstLib, { recursive: true });
    const srcPkg = path.join(stagingDir, "package.json");
    if (fs.existsSync(srcPkg)) {
      fs.copyFileSync(srcPkg, path.join(isolatedModDir, "package.json"));
    }
    loadRoot = isolatedModDir;
  }
  const stagedRuntimePath = path.join(loadRoot, "scripts", "lib", "runtime-settings.mjs");
  const stagedProvidersPath = path.join(loadRoot, "scripts", "lib", "providers.mjs");
  const stagedSettingsPath = path.join(loadRoot, "scripts", "lib", "settings.mjs");
  for (const p of [stagedRuntimePath, stagedProvidersPath, stagedSettingsPath]) {
    if (!fs.existsSync(p)) {
      throw new Error(`Incomplete staging directory: missing ${p}`);
    }
  }
  const suffix = isolatedModDir ? "" : `?t=${process.hrtime.bigint()}`;
  const [runtimeMod, providersMod, settingsMod] = await Promise.all([
    import(`${pathToFileURL(stagedRuntimePath).href}${suffix}`),
    import(`${pathToFileURL(stagedProvidersPath).href}${suffix}`),
    import(`${pathToFileURL(stagedSettingsPath).href}${suffix}`)
  ]);
  return { runtimeMod, providersMod, settingsMod, loadRoot };
}

export function assertRoutesValid({ settingsMod, providersMod, ctx, label }) {
  const workflowSettings = settingsMod.readWorkflowSettings(ctx);
  const codexCatalog = settingsMod.readCodexCatalog(ctx);
  settingsMod.normalizeWorkflowSettings(workflowSettings);

  const providersFile = path.join(ctx.storeDir, "providers.json");
  if (fs.existsSync(providersFile)) {
    const rawProv = JSON.parse(fs.readFileSync(providersFile, "utf8"));
    if (rawProv?.version !== 2) {
      throw new Error(`${label}: expected providers.json version 2, got ${String(rawProv?.version)}.`);
    }
  }

  const coding = settingsMod.resolveEffectiveCodingRoute({ workflowSettings, codexCatalog, ctx });
  if (!coding.ok) {
    throw new Error(`${label}: coding route invalid (${coding.errorCode}): ${coding.warning}`);
  }
  const plan = settingsMod.resolveEffectiveCodexRoute({ mode: "plan", workflowSettings, codexCatalog, ctx });
  if (!plan.ok) {
    throw new Error(`${label}: plan route invalid (${plan.errorCode}): ${plan.warning}`);
  }
  const code = settingsMod.resolveEffectiveCodexRoute({ mode: "code", workflowSettings, codexCatalog, ctx });
  if (!code.ok) {
    throw new Error(`${label}: code route invalid (${code.errorCode}): ${code.warning}`);
  }
  return { coding, plan, code, providersMod };
}

export function resolveInitialExternalPaths(livePluginDir, txPath, overrides = {}) {
  if (fs.existsSync(txPath)) {
    const tx = JSON.parse(fs.readFileSync(txPath, "utf8"));
    if (isPlainObject(tx) && typeof tx.storeDir === "string" && typeof tx.workflowSettingsPath === "string") {
      return {
        storeDir: path.resolve(tx.storeDir),
        workflowSettingsPath: path.resolve(tx.workflowSettingsPath)
      };
    }
  }
  const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const storeDir = path.resolve(
    overrides.storeDir || process.env.MY_WORKFLOW_STORE_DIR || path.join(codexHome, "antigravity-plugin")
  );
  const workflowSettingsPath = path.resolve(
    overrides.workflowSettingsPath ||
      process.env.MY_WORKFLOW_SETTINGS_PATH ||
      path.join(livePluginDir, "data", "settings.json")
  );
  return { storeDir, workflowSettingsPath };
}

/** Acquire canonical transaction locks 1->2->3->4->5 directly under current PID and release 5->4->3->2->1. */
export async function withCanonicalLocks(
  paths,
  fn,
  {
    lockModuleUrl = null,
    storeDirOverride = null,
    workflowSettingsPathOverride = null,
    timeoutMs = SYNC_LOCK_TIMEOUT_MS
  } = {}
) {
  const { acquireLock, releaseDirLockIfOwned } = await import(lockModuleUrl || "./file-lock.mjs");
  fs.mkdirSync(paths.pluginsDir, { recursive: true });
  fs.mkdirSync(paths.txDir, { recursive: true });
  const syncLock = await acquireLock({
    dir: paths.txDir,
    lockName: ".my-workflow-sync.lock",
    timeoutMs
  });
  let providersLock = null;
  let dataGuardLock = null;
  let settingsLock = null;
  let admissionLock = null;
  try {
    const initialPaths = resolveInitialExternalPaths(paths.livePluginDir, paths.txPath, {
      storeDir: storeDirOverride,
      workflowSettingsPath: workflowSettingsPathOverride
    });
    fs.mkdirSync(initialPaths.storeDir, { recursive: true, mode: 0o700 });
    providersLock = await acquireLock({
      dir: initialPaths.storeDir,
      lockName: "providers.lock",
      timeoutMs
    });
    dataGuardLock = await acquireLock({
      dir: paths.txDir,
      lockName: `.${path.basename(paths.livePluginDir)}-data.lock`,
      timeoutMs
    });
    const initSettingsDir = path.dirname(initialPaths.workflowSettingsPath);
    if (fs.existsSync(initSettingsDir)) {
      settingsLock = await acquireLock({
        dir: initSettingsDir,
        lockName: "settings.lock",
        timeoutMs
      });
    }
    admissionLock = await acquireLock({
      dir: initialPaths.storeDir,
      lockName: "update-admission.lock",
      timeoutMs
    });
    return await fn(initialPaths, { settingsLockHeld: Boolean(settingsLock) });
  } finally {
    try {
      if (admissionLock) releaseDirLockIfOwned(admissionLock);
    } finally {
      try {
        if (settingsLock) releaseDirLockIfOwned(settingsLock);
      } finally {
        try {
          if (dataGuardLock) releaseDirLockIfOwned(dataGuardLock);
        } finally {
          try {
            if (providersLock) releaseDirLockIfOwned(providersLock);
          } finally {
            releaseDirLockIfOwned(syncLock);
          }
        }
      }
    }
  }
}

export async function runMcpStdioHandshake({
  serverScriptPath,
  env = process.env,
  expectedVersion,
  expectedToolCount = EXPECTED_MCP_TOOL_COUNT,
  timeoutMs = MCP_HANDSHAKE_TIMEOUT_MS
}) {
  if (!fs.existsSync(serverScriptPath)) {
    throw new Error(`Missing MCP server script: ${serverScriptPath}`);
  }
  const child = spawn(process.execPath, [serverScriptPath], {
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const rl = readline.createInterface({ input: child.stdout });
  const closePromise =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => child.once("close", resolve));
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      let version = null;
      const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
      timer = setTimeout(() => reject(new Error(`MCP stdio handshake timed out after ${timeoutMs}ms.`)), timeoutMs);
      child.on("error", reject);
      child.stdin.on("error", reject);
      child.on("close", (code) => {
        reject(new Error(stderr.trim() || `MCP server exited prematurely (code ${code}).`));
      });
      rl.on("line", (line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.id === undefined || msg.id === null) return;
        if (msg.error) {
          reject(new Error(`MCP error: ${msg.error.message || JSON.stringify(msg.error)}`));
          return;
        }
        if (msg.id === 1) {
          version = msg.result?.serverInfo?.version ?? null;
          send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          const tools = Array.isArray(msg.result?.tools) ? msg.result.tools : [];
          const toolCount = tools.length;
          if (expectedVersion && version !== expectedVersion) {
            reject(new Error(`MCP version mismatch: expected ${expectedVersion}, got ${String(version)}.`));
            return;
          }
          if (expectedToolCount !== null && toolCount !== expectedToolCount) {
            reject(new Error(`MCP tool count mismatch: expected ${expectedToolCount}, got ${toolCount}.`));
            return;
          }
          resolve({ version, toolCount });
        }
      });
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "my-workflow-sync-probe", version: expectedVersion || "2.0.0" }
        }
      });
    });
  } finally {
    clearTimeout(timer);
    rl.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    await closePromise;
  }
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Post-swap verification for the My Workflow Sidecar panel manifest, files, bundle, and handler exports.
 */
export async function verifySidecarBundle(livePluginDir, expectedVersion) {
  if (typeof expectedVersion !== "string" || !expectedVersion.trim()) {
    throw new Error("verifySidecarBundle requires a non-empty expectedVersion string.");
  }
  const targetVersion = expectedVersion.trim();
  const sidecarDir = path.join(livePluginDir, "sidecars", "workflow_panel");
  const sidecarJsonPath = path.join(sidecarDir, "sidecar.json");
  const mainPath = path.join(sidecarDir, "main.mjs");
  const serverCorePath = path.join(sidecarDir, "server-core.mjs");
  const panelHtmlPath = path.join(sidecarDir, "dist", "panel.html");

  for (const requiredPath of [sidecarJsonPath, mainPath, serverCorePath, panelHtmlPath]) {
    if (!fs.existsSync(requiredPath) || !fs.statSync(requiredPath).isFile()) {
      throw new Error(`Missing required sidecar file: ${requiredPath}`);
    }
  }

  const sidecarMeta = JSON.parse(fs.readFileSync(sidecarJsonPath, "utf8"));
  if (!isPlainObject(sidecarMeta) || sidecarMeta.has_web_ui !== true) {
    throw new Error("sidecars/workflow_panel/sidecar.json must set has_web_ui: true.");
  }
  const views = sidecarMeta.ui_config?.views;
  const hasAuxPaneView =
    Array.isArray(views) && views.some((v) => isPlainObject(v) && v.entrypoint === EXPECTED_SIDECAR_ENTRYPOINT);
  if (!hasAuxPaneView) {
    throw new Error(
      `sidecars/workflow_panel/sidecar.json ui_config.views must include entrypoint ${EXPECTED_SIDECAR_ENTRYPOINT}.`
    );
  }

  const html = fs.readFileSync(panelHtmlPath, "utf8");
  if (!html.trim() || !html.includes('<script src="/preload.js"></script>')) {
    throw new Error(
      'sidecars/workflow_panel/dist/panel.html must be non-empty and include <script src="/preload.js"></script>.'
    );
  }
  if (!html.includes(targetVersion)) {
    throw new Error(
      `sidecars/workflow_panel/dist/panel.html must contain compiled client version "${targetVersion}".`
    );
  }

  // Verify Sidecar server-core exports in an isolated fresh subprocess so transitive ESM imports never mix with parent process modules.
  const verifyScript = [
    `const mod = await import(process.env.MW_SIDECAR_CORE_URL);`,
    `if (typeof mod.createSidecarHandlers !== "function" || typeof mod.resolveSidecarAppDataDir !== "function") {`,
    `  throw new Error("sidecars/workflow_panel/server-core.mjs must export createSidecarHandlers and resolveSidecarAppDataDir.");`,
    `}`,
    `if (mod.PANEL_VERSION !== process.env.MW_SIDECAR_EXPECTED_VERSION) {`,
    `  throw new Error(\`sidecars/workflow_panel/server-core.mjs PANEL_VERSION mismatch: expected \${process.env.MW_SIDECAR_EXPECTED_VERSION}, got \${String(mod.PANEL_VERSION)}.\`);`,
    `}`,
    `const handlers = mod.createSidecarHandlers({ brainRoot: process.env.MW_SIDECAR_LIVE_DIR, htmlPath: process.env.MW_SIDECAR_HTML_PATH });`,
    `if (!handlers || typeof handlers.handleSnapshot !== "function" || typeof handlers.handleAgentDetail !== "function" || typeof handlers.handleCancelAudit !== "function") {`,
    `  throw new Error("sidecars/workflow_panel/server-core.mjs createSidecarHandlers must return handleSnapshot, handleAgentDetail, and handleCancelAudit.");`,
    `}`
  ].join("\n");
  const probeRes = spawnSync(process.execPath, ["--input-type=module", "-e", verifyScript], {
    env: {
      ...process.env,
      MW_SIDECAR_CORE_URL: pathToFileURL(serverCorePath).href,
      MW_SIDECAR_EXPECTED_VERSION: targetVersion,
      MW_SIDECAR_LIVE_DIR: livePluginDir,
      MW_SIDECAR_HTML_PATH: panelHtmlPath
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000
  });
  if (probeRes.error) {
    throw probeRes.error;
  }
  if (probeRes.status !== 0) {
    throw new Error(
      (probeRes.stderr || probeRes.stdout || `Sidecar module verification failed (exit ${probeRes.status}).`).trim()
    );
  }

  return {
    ok: true,
    id: EXPECTED_SIDECAR_ID,
    entrypoint: EXPECTED_SIDECAR_ENTRYPOINT,
    version: targetVersion
  };
}

function normalizeCompareDir(p, dirPath) {
  const resolved = p.resolve(dirPath);
  const sep = p === path.posix ? "/" : p.sep;
  return resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

function isPidStillAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readProcessCwd(pid, { platform, readlinkSyncFn, execSyncFn }) {
  if (platform === "linux") {
    try {
      return { ok: true, cwd: readlinkSyncFn(`/proc/${pid}/cwd`) };
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ESRCH") {
        return { ok: true, cwd: null };
      }
      return { ok: false, cwd: null };
    }
  }
  const lsof = execSyncFn("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
    encoding: "utf8",
    timeout: 2000
  });
  if (!lsof || lsof.error || lsof.status !== 0 || typeof lsof.stdout !== "string") {
    return { ok: false, cwd: null };
  }
  const line = lsof.stdout.split(/\r?\n/).find((l) => l.startsWith("n"));
  return { ok: true, cwd: line ? line.slice(1) : null };
}

function detectRunningScriptPids(
  livePluginDir,
  relSegments,
  {
    currentPid = process.pid,
    platform = process.platform,
    execSyncFn = spawnSync,
    readlinkSyncFn = fs.readlinkSync,
    realpathSyncFn = fs.realpathSync,
    existsSyncFn = fs.existsSync
  } = {}
) {
  if (platform === "win32" || !livePluginDir) return [];
  const p = livePluginDir.startsWith("/") && !livePluginDir.includes("\\") ? path.posix : path;
  const resolvedPluginDir = p.resolve(livePluginDir);
  const targetPath = p.join(resolvedPluginDir, ...relSegments);
  const expectedDir = p.dirname(targetPath);
  const normExpectedDirs = new Set([normalizeCompareDir(p, expectedDir)]);
  const pluginsDir = p.dirname(resolvedPluginDir);
  const txDir = p.join(p.dirname(pluginsDir), TX_DIR_NAME);
  const normBackupParents = new Set([normalizeCompareDir(p, pluginsDir), normalizeCompareDir(p, txDir)]);
  try {
    if (existsSyncFn(expectedDir)) {
      normExpectedDirs.add(normalizeCompareDir(p, realpathSyncFn(expectedDir)));
    }
    if (existsSyncFn(pluginsDir)) {
      normBackupParents.add(normalizeCompareDir(p, realpathSyncFn(pluginsDir)));
    }
    if (existsSyncFn(txDir)) {
      normBackupParents.add(normalizeCompareDir(p, realpathSyncFn(txDir)));
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return null;
    }
  }
  const relDirSegments = relSegments.slice(0, -1);
  const relSubSuffix = relDirSegments.length > 0 ? p.join(...relDirSegments) : "";
  const backupCwdRes = [...normBackupParents].map((dir) => {
    const sep = p === path.posix ? "/" : p.sep;
    const suffixPattern = relSubSuffix ? `${escapeRegex(sep)}${escapeRegex(relSubSuffix)}` : "";
    return new RegExp(
      `^${escapeRegex(dir)}${escapeRegex(sep)}\\.my-workflow\\.backup(?:-[^${escapeRegex(sep)}]+)?${suffixPattern}$`
    );
  });
  const matchesExpectedCwd = (rawCwd) => {
    const cleaned = String(rawCwd || "").replace(/\s+\(deleted\)$/, "");
    if (!cleaned) return false;
    const norm = normalizeCompareDir(p, cleaned);
    if (normExpectedDirs.has(norm)) return true;
    return backupCwdRes.some((re) => re.test(norm));
  };
  const scriptBase = p.basename(targetPath);
  const targetRe = new RegExp(`(?:^|[\\s"'=])${escapeRegex(targetPath)}(?:$|[\\s"'])`);
  const relativeRe = new RegExp(`(?:^|[\\s"'=])(?:\\.\\/)?${escapeRegex(scriptBase)}(?:$|[\\s"'])`);
  const res = execSyncFn("ps", ["-eo", "pid=,args="], {
    encoding: "utf8",
    timeout: 3000
  });
  if (!res || res.error || res.status !== 0 || typeof res.stdout !== "string") {
    return null;
  }
  const pids = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === currentPid) continue;
    const args = match[2];
    if (targetRe.test(args)) {
      pids.push(pid);
      continue;
    }
    if (relativeRe.test(args)) {
      const cwdRes = readProcessCwd(pid, { platform, readlinkSyncFn, execSyncFn });
      if (!cwdRes.ok) {
        return null;
      }
      if (cwdRes.cwd && matchesExpectedCwd(cwdRes.cwd)) {
        pids.push(pid);
      }
    }
  }
  return pids;
}

/**
 * Read-only detector for already-running MCP server processes pointing at `<livePluginDir>/mcp/server.mjs`.
 */
export function detectRunningMcpPids(livePluginDir, opts = {}) {
  return detectRunningScriptPids(livePluginDir, ["mcp", "server.mjs"], opts);
}

/**
 * Read-only detector for already-running Sidecar processes pointing at `<livePluginDir>/sidecars/workflow_panel/main.mjs`.
 */
export function detectRunningSidecarPids(livePluginDir, opts = {}) {
  return detectRunningScriptPids(livePluginDir, ["sidecars", "workflow_panel", "main.mjs"], opts);
}

/**
 * Stages a gzipped JSON bundle, verifies dependencies and tests, preserves & dry-migrates live state,
 * swaps atomically under canonical global lock order, verifies routes & live MCP handshake, and rolls back on failure.
 */
export async function applySyncBundle({
  payloadGzBase64 = null,
  bundle = null,
  remoteConfigDir,
  defaultSettings = null,
  lockModuleUrl,
  enablePlugin = true,
  configAction = null,
  disableOnMissingDeps = false,
  disableLegacyCodex = true,
  skipNpmInstall = false,
  forceNpmInstall = false,
  runTests = true,
  verifyMcpHandshake = true,
  verifySidecar = verifyMcpHandshake,
  expectedToolCount = EXPECTED_MCP_TOOL_COUNT,
  validateBeforeSwap = null,
  processCheckOpts = {},
  runNpmCi = null,
  storeDirOverride = null,
  workflowSettingsPathOverride = null,
  codexHomeOverride = null,
  brainRootOverride = null,
  aliveOpts = {},
  gitRunner = null,
  testFiles = [
    "tests/panel.test.mjs",
    "tests/frontend.test.mjs",
    "tests/sync.test.mjs",
    "tests/runtime.test.mjs"
  ]
}) {
  const requestedConfigAction =
    configAction === null ? (enablePlugin ? "enable" : "preserve") : configAction;
  if (
    requestedConfigAction !== "preserve" &&
    requestedConfigAction !== "enable" &&
    requestedConfigAction !== "disable"
  ) {
    throw new Error(
      `Invalid configAction "${String(configAction)}". Expected "preserve", "enable", or "disable".`
    );
  }
  const effectivePayloadGzBase64 = payloadGzBase64 ?? bundle?.payloadGzBase64;
  const configDir = resolveRemoteConfigDir(remoteConfigDir);
  const { pluginsDir, txDir, livePluginDir, stagingDir, backupDir, extBackupDir, txPath, configPath } =
    resolvePluginTxPaths(configDir);

  const { acquireLock, releaseDirLockIfOwned } = await import(lockModuleUrl || "./file-lock.mjs");
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(txDir, { recursive: true });

  const syncLock = await acquireLock({
    dir: txDir,
    lockName: ".my-workflow-sync.lock",
    timeoutMs: SYNC_LOCK_TIMEOUT_MS
  });

  let providersLock = null;
  let dataGuardLock = null;
  let settingsLock = null;
  let admissionLock = null;
  let isolatedStagedModDir = null;
  try {
    const initialPaths = resolveInitialExternalPaths(livePluginDir, txPath, {
      storeDir: storeDirOverride,
      workflowSettingsPath: workflowSettingsPathOverride
    });
    fs.mkdirSync(initialPaths.storeDir, { recursive: true, mode: 0o700 });

    // Canonical global lock order BEFORE recovery: 2 providers.lock -> 3 dataGuardLock -> 4 settings.lock -> 5 update-admission.lock
    providersLock = await acquireLock({
      dir: initialPaths.storeDir,
      lockName: "providers.lock",
      timeoutMs: SYNC_LOCK_TIMEOUT_MS
    });
    dataGuardLock = await acquireLock({
      dir: txDir,
      lockName: `.${path.basename(livePluginDir)}-data.lock`,
      timeoutMs: SYNC_LOCK_TIMEOUT_MS
    });
    const initSettingsDir = path.dirname(initialPaths.workflowSettingsPath);
    if (fs.existsSync(initSettingsDir)) {
      settingsLock = await acquireLock({
        dir: initSettingsDir,
        lockName: "settings.lock",
        timeoutMs: SYNC_LOCK_TIMEOUT_MS
      });
    }
    admissionLock = await acquireLock({
      dir: initialPaths.storeDir,
      lockName: "update-admission.lock",
      timeoutMs: SYNC_LOCK_TIMEOUT_MS
    });

    await recoverInterruptedTransaction({
      configDir,
      txDir,
      configPath,
      livePluginDir,
      backupDir,
      extBackupDir,
      txPath,
      storeDir: initialPaths.storeDir,
      aliveOpts,
      gitRunner
    });

    const decodedBundle = decodeAndStageBundle(effectivePayloadGzBase64, stagingDir);
    if (typeof validateBeforeSwap === "function") {
      await validateBeforeSwap({
        livePluginDir,
        stagingDir,
        decodedBundle,
        storeDir: initialPaths.storeDir,
        ctx: {
          storeDir: initialPaths.storeDir,
          workflowSettingsPath: initialPaths.workflowSettingsPath
        }
      });
    }
    const depsProvision = provisionStagedNodeModules({
      pluginsDir,
      livePluginDir,
      stagingDir,
      runNpmCi,
      skipNpmInstall,
      forceNpmInstall
    });
    const missingDepsFallback = Boolean(disableOnMissingDeps && depsProvision.source === "missing");
    const effectiveConfigAction = missingDepsFallback ? "disable" : requestedConfigAction;
    const mutatesConfig = effectiveConfigAction !== "preserve";
    const effectiveVerifyMcpHandshake = missingDepsFallback ? false : verifyMcpHandshake;

    const testsPassed = Boolean(runTests && testFiles.length > 0);
    if (testsPassed) {
      runStagedTests(stagingDir, testFiles);
    }

    isolatedStagedModDir = path.join(txDir, `staged-mod-${crypto.randomUUID()}`);
    const { runtimeMod, providersMod, settingsMod, loadRoot } = await loadStagedModules(
      stagingDir,
      isolatedStagedModDir
    );
    let effectiveExpectedToolCount = expectedToolCount;
    if (expectedToolCount === "from_staged") {
      const stagedSyncCorePath = path.join(loadRoot, "scripts", "lib", "remote-sync-core.mjs");
      if (!fs.existsSync(stagedSyncCorePath)) {
        throw new Error(`Incomplete staging directory: missing ${stagedSyncCorePath}`);
      }
      const stagedSyncCoreMod = await import(pathToFileURL(stagedSyncCorePath).href);
      if (!Number.isInteger(stagedSyncCoreMod.EXPECTED_MCP_TOOL_COUNT)) {
        throw new Error("Staged remote-sync-core.mjs is missing integer EXPECTED_MCP_TOOL_COUNT.");
      }
      effectiveExpectedToolCount = stagedSyncCoreMod.EXPECTED_MCP_TOOL_COUNT;
    }
    const effectiveDefaultSettings = defaultSettings || settingsMod.DEFAULT_WORKFLOW_SETTINGS;
    const stagedCtx = runtimeMod.resolveRuntimeContext({
      ...(codexHomeOverride ? { codexHome: codexHomeOverride } : {}),
      ...(brainRootOverride ? { brainRoot: brainRootOverride } : {}),
      storeDir: initialPaths.storeDir,
      workflowSettingsPath: initialPaths.workflowSettingsPath
    });

    if (
      stagedCtx.storeDir !== initialPaths.storeDir ||
      stagedCtx.workflowSettingsPath !== initialPaths.workflowSettingsPath
    ) {
      throw new Error(
        `Resolved external paths changed during sync (${initialPaths.storeDir} vs ${stagedCtx.storeDir}).`
      );
    }

    // Recover any pre-upgrade provider.tx.json directly under already-held canonical locks (zero re-lock!).
    if (typeof providersMod.recoverPendingProviderTxLocked !== "function") {
      throw new Error("Staged providers.mjs is missing required export recoverPendingProviderTxLocked.");
    }
    providersMod.recoverPendingProviderTxLocked(stagedCtx);

    const configSnap = mutatesConfig
      ? readConfigSnapshot(configPath)
      : { configExisted: false, configMode: 0o600, prevConfigRaw: null, parsedConfig: null };

    let legacyCodexDisabled = false;
    let hadSettings = false;
    let mcpHandshake = null;
    let sidecarCheck = null;

    hadSettings = await preserveDataAndLocalRules({
      livePluginDir,
      stagingDir,
      defaultSettings: effectiveDefaultSettings,
      workflowSettingsPath: stagedCtx.workflowSettingsPath,
      acquireLock,
      releaseDirLockIfOwned,
      settingsLockHeld: Boolean(settingsLock)
    });

    // Validate staged data/settings.json strictly against the isolated target settings module BEFORE swapping.
    const stagedSettingsFile = path.join(stagingDir, "data", "settings.json");
    if (!fs.existsSync(stagedSettingsFile)) {
      throw new Error(`Missing staged workflow settings at ${stagedSettingsFile}.`);
    }
    if (typeof settingsMod.normalizeWorkflowSettings !== "function") {
      throw new Error("Staged settings.mjs is missing normalizeWorkflowSettings.");
    }
    settingsMod.normalizeWorkflowSettings(JSON.parse(fs.readFileSync(stagedSettingsFile, "utf8")));

    // Snapshot external state (excluding credentials.json) with explicit existed* flags BEFORE swap.
    const existedFlags = snapshotExternalState(extBackupDir, {
      workflowSettingsPath: stagedCtx.workflowSettingsPath,
      storeDir: stagedCtx.storeDir
    });

    // Pre-swap dry migration against an isolated temp copy of external state.
    if (typeof providersMod.migrateLegacyProvidersAndSettingsLocked !== "function") {
      throw new Error("Staged providers.mjs is missing required export migrateLegacyProvidersAndSettingsLocked.");
    }
    const dryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mw-dry-migrate-"));
    try {
      const dryStoreDir = path.join(dryRoot, "store");
      const dryWfPath = path.join(dryRoot, "data", "settings.json");
      fs.mkdirSync(dryStoreDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.dirname(dryWfPath), { recursive: true, mode: 0o700 });

      if (existedFlags.existedWorkflowSettings) {
        fs.copyFileSync(path.join(extBackupDir, "workflow-settings.json"), dryWfPath);
      } else if (fs.existsSync(path.join(stagingDir, "data", "settings.json"))) {
        fs.copyFileSync(path.join(stagingDir, "data", "settings.json"), dryWfPath);
      }
      if (existedFlags.existedProviders) {
        fs.copyFileSync(path.join(extBackupDir, "providers.json"), path.join(dryStoreDir, "providers.json"));
      }
      if (existedFlags.existedRuntimeSettings) {
        fs.copyFileSync(path.join(extBackupDir, "runtime-settings.json"), path.join(dryStoreDir, "settings.json"));
      }
      const dryCtx = runtimeMod.resolveRuntimeContext({
        codexHome: stagedCtx.codexHome,
        storeDir: dryStoreDir,
        workflowSettingsPath: dryWfPath,
        brainRoot: path.join(dryRoot, "brain")
      });
      providersMod.migrateLegacyProvidersAndSettingsLocked(dryCtx);
      assertRoutesValid({ settingsMod, providersMod, ctx: dryCtx, label: "Pre-swap dry migration" });
    } finally {
      fs.rmSync(dryRoot, { recursive: true, force: true });
    }

    const hadLive = fs.existsSync(livePluginDir);
    const preSwapMcpPids = hadLive ? detectRunningMcpPids(livePluginDir, processCheckOpts) : [];
    const preSwapSidecarPids = hadLive ? detectRunningSidecarPids(livePluginDir, processCheckOpts) : [];
    const tx = {
      kind: "plugin_swap",
      phase: "swapping",
      hadLive,
      enablePlugin: mutatesConfig,
      configAction: effectiveConfigAction,
      configExisted: configSnap.configExisted,
      configMode: configSnap.configMode,
      prevConfigRaw: configSnap.prevConfigRaw,
      extBackupDir,
      storeDir: stagedCtx.storeDir,
      workflowSettingsPath: stagedCtx.workflowSettingsPath,
      ...existedFlags
    };
    writeFileAtomic(txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);

    try {
      if (hadLive) {
        fs.renameSync(livePluginDir, backupDir);
      }
      fs.renameSync(stagingDir, livePluginDir);

      // Post-swap live migration while holding all 3 canonical locks (zero re-lock!).
      providersMod.migrateLegacyProvidersAndSettingsLocked(stagedCtx);
      assertRoutesValid({ settingsMod, providersMod, ctx: stagedCtx, label: "Post-swap live migration" });

      // Post-swap sidecar verification and live MCP stdio handshake BEFORE marking journal committed & deleting backups!
      if (verifySidecar) {
        tx.phase = "verifying";
        writeFileAtomic(txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);
        sidecarCheck = await verifySidecarBundle(livePluginDir, decodedBundle.version);
      }
      const serverScriptPath = path.join(livePluginDir, "mcp", "server.mjs");
      if (effectiveVerifyMcpHandshake) {
        if (!fs.existsSync(serverScriptPath)) {
          throw new Error(`Missing MCP server entrypoint for post-swap handshake: ${serverScriptPath}`);
        }
        tx.phase = "verifying";
        writeFileAtomic(txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);
        mcpHandshake = await runMcpStdioHandshake({
          serverScriptPath,
          env: {
            ...process.env,
            CODEX_HOME: stagedCtx.codexHome,
            MY_WORKFLOW_STORE_DIR: stagedCtx.storeDir,
            MY_WORKFLOW_SETTINGS_PATH: stagedCtx.workflowSettingsPath
          },
          expectedVersion: decodedBundle.version,
          expectedToolCount: effectiveExpectedToolCount
        });
      }

      if (mutatesConfig) {
        tx.phase = "activating";
        writeFileAtomic(txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);

        const prevPlugins = configSnap.parsedConfig.plugins || {};
        const prevEntry = prevPlugins["my-workflow"] || {};
        const nextPlugins = {
          ...prevPlugins,
          "my-workflow": {
            ...prevEntry,
            enabled: effectiveConfigAction === "enable"
          }
        };
        const hasCodexPlugin =
          fs.existsSync(path.join(pluginsDir, "codex")) || prevPlugins.codex !== undefined;
        if (effectiveConfigAction === "enable" && disableLegacyCodex && hasCodexPlugin) {
          nextPlugins.codex = {
            ...(prevPlugins.codex || {}),
            enabled: false
          };
          legacyCodexDisabled = true;
        }
        const nextConfig = {
          ...configSnap.parsedConfig,
          plugins: nextPlugins
        };
        writeFileAtomic(configPath, JSON.stringify(nextConfig, null, 2) + "\n", configSnap.configMode);
      }

      writeFileAtomic(
        txPath,
        JSON.stringify({ kind: "plugin_swap", phase: "committed", extBackupDir }, null, 2) + "\n",
        0o600
      );
    } catch (err) {
      rollbackTransaction({ configPath, livePluginDir, backupDir, extBackupDir, txPath, tx });
      throw err;
    }

    fs.rmSync(backupDir, { recursive: true, force: true });
    fs.rmSync(extBackupDir, { recursive: true, force: true });
    fs.rmSync(txPath, { force: true });

    const postSwapMcpPids = detectRunningMcpPids(livePluginDir, processCheckOpts);
    const postSwapSidecarPids = detectRunningSidecarPids(livePluginDir, processCheckOpts);
    const processCheckFailed =
      preSwapMcpPids === null ||
      preSwapSidecarPids === null ||
      postSwapMcpPids === null ||
      postSwapSidecarPids === null;
    const pidAliveCheck = processCheckOpts.isPidAliveFn || isPidStillAlive;
    const mergeSurvivingPids = (pre, post) => {
      if (pre === null || post === null) return null;
      const merged = new Set(post);
      for (const pid of pre) {
        if (pidAliveCheck(pid)) merged.add(pid);
      }
      return [...merged].sort((a, b) => a - b);
    };
    const runningMcpPids = mergeSurvivingPids(preSwapMcpPids, postSwapMcpPids);
    const runningSidecarPids = mergeSurvivingPids(preSwapSidecarPids, postSwapSidecarPids);
    const reloadRequired =
      processCheckFailed ||
      runningMcpPids.length > 0 ||
      runningSidecarPids.length > 0;
    return {
      ok: true,
      version: decodedBundle.version,
      host: os.hostname(),
      platform: process.platform,
      nodeVersion: process.version,
      targetDir: livePluginDir,
      filesSynced: decodedBundle.files.length,
      depsSource: depsProvision.source,
      settingsAction: hadSettings ? "preserved" : "initialized",
      configAction: effectiveConfigAction,
      pluginEnabled: effectiveConfigAction === "enable",
      ...(missingDepsFallback ? { reason: "dependencies_missing" } : {}),
      legacyCodexDisabled,
      testsPassed,
      sidecarCheck,
      mcpHandshake,
      runningMcpPids,
      runningSidecarPids,
      processCheckFailed,
      reloadRequired
    };
  } finally {
    try {
      if (admissionLock) releaseDirLockIfOwned(admissionLock);
    } finally {
      try {
        if (settingsLock) releaseDirLockIfOwned(settingsLock);
      } finally {
        try {
          if (dataGuardLock) releaseDirLockIfOwned(dataGuardLock);
        } finally {
          try {
            if (providersLock) releaseDirLockIfOwned(providersLock);
          } finally {
            try {
              fs.rmSync(stagingDir, { recursive: true, force: true });
              if (isolatedStagedModDir) {
                fs.rmSync(isolatedStagedModDir, { recursive: true, force: true });
              }
            } finally {
              releaseDirLockIfOwned(syncLock);
            }
          }
        }
      }
    }
  }
}

function copyStagedDirClean(srcDir, dstDir, relPrefix = "") {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir).sort()) {
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    if (relPath === "node_modules") {
      fs.cpSync(srcPath, dstPath, { recursive: true, dereference: true });
      continue;
    }
    if (isExcludedRelPath(relPath)) continue;
    const st = fs.lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlinks are not allowed in local activation source: ${relPath}`);
    }
    if (st.isDirectory()) {
      copyStagedDirClean(srcPath, dstPath, relPath);
    } else if (st.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(dstPath, st.mode & 0o777);
      fs.utimesSync(dstPath, st.atime, st.mtime);
    }
  }
}

/**
 * Atomically swaps a verified staging plugin directory into the live plugin directory
 * using the shared backup/tx rollback engine, preserving data/ and rules/*.local.*.
 */
export async function applyLocalActivation({
  stagingDir,
  livePluginDir,
  txRoot = null,
  testFiles = [],
  verifyFn = null,
  defaultSettings = null,
  lockModuleUrl = null
}) {
  const resolvedStaging = path.resolve(stagingDir);
  const resolvedLive = path.resolve(livePluginDir);
  const liveParent = path.dirname(resolvedLive);
  const defaultTxRoot =
    path.basename(liveParent) === "plugins" ? path.join(path.dirname(liveParent), TX_DIR_NAME) : liveParent;
  const resolvedTxRoot = path.resolve(txRoot || defaultTxRoot);
  const stagedCopyDir = path.join(resolvedTxRoot, ".my-workflow.local-staging");
  const backupDir = path.join(resolvedTxRoot, ".my-workflow.local-backup");
  const txPath = path.join(resolvedTxRoot, ".my-workflow.local.tx.json");

  if (!fs.existsSync(resolvedStaging)) {
    throw new Error(`Missing staging plugin directory: ${resolvedStaging}`);
  }

  const { acquireLock, releaseDirLockIfOwned } = await import(lockModuleUrl || "./file-lock.mjs");
  const effectiveDefaultSettings =
    defaultSettings || (await import("./settings.mjs")).DEFAULT_WORKFLOW_SETTINGS;
  fs.mkdirSync(resolvedTxRoot, { recursive: true });

  const lock = await acquireLock({
    dir: resolvedTxRoot,
    lockName: ".my-workflow-local-activate.lock",
    timeoutMs: SYNC_LOCK_TIMEOUT_MS
  });

  let dataGuardLock = null;
  let settingsLock = null;
  try {
    await recoverInterruptedTransaction({
      txDir: resolvedTxRoot,
      livePluginDir: resolvedLive,
      backupDir,
      txPath,
      stagingPrefix: ".my-workflow.local-staging",
      txTmpRe: LOCAL_TX_TMP_RE
    });

    copyStagedDirClean(resolvedStaging, stagedCopyDir);

    dataGuardLock = await acquireLock({
      dir: resolvedTxRoot,
      lockName: `.${path.basename(resolvedLive)}-data.lock`,
      timeoutMs: SYNC_LOCK_TIMEOUT_MS
    });

    const liveDataDir = path.join(resolvedLive, "data");
    if (fs.existsSync(liveDataDir)) {
      settingsLock = await acquireLock({
        dir: liveDataDir,
        lockName: "settings.lock",
        timeoutMs: SYNC_LOCK_TIMEOUT_MS
      });
    }

    const hadSettings = await preserveDataAndLocalRules({
      livePluginDir: resolvedLive,
      stagingDir: stagedCopyDir,
      defaultSettings: effectiveDefaultSettings,
      acquireLock,
      releaseDirLockIfOwned,
      settingsLockHeld: Boolean(settingsLock)
    });

    await validateStagedSettingsIsolated(stagedCopyDir);

    const hadLive = fs.existsSync(resolvedLive);
    const tx = {
      phase: "swapping",
      hadLive,
      enablePlugin: false,
      configExisted: false,
      configMode: 0o600,
      prevConfigRaw: null
    };
    writeFileAtomic(txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);

    const testsPassed = Boolean(Array.isArray(testFiles) && testFiles.length > 0);
    if (!settingsLock) {
      const stagedDataDir = path.join(stagedCopyDir, "data");
      fs.mkdirSync(stagedDataDir, { recursive: true });
      const acquiredOnStaged = await acquireLock({
        dir: stagedDataDir,
        lockName: "settings.lock",
        timeoutMs: SYNC_LOCK_TIMEOUT_MS
      });
      settingsLock = {
        ...acquiredOnStaged,
        lockDir: path.join(liveDataDir, "settings.lock"),
        ownerPath: path.join(liveDataDir, "settings.lock", "owner.json")
      };
    } else {
      fs.cpSync(settingsLock.lockDir, path.join(stagedCopyDir, "data", "settings.lock"), { recursive: true });
    }
    try {
      if (hadLive) {
        try {
          fs.renameSync(resolvedLive, backupDir);
          fs.renameSync(stagedCopyDir, resolvedLive);
        } catch (renameErr) {
          if (renameErr?.code !== "EBUSY" && renameErr?.code !== "EPERM") {
            throw renameErr;
          }
          fs.rmSync(path.join(stagedCopyDir, "data", "settings.lock"), { recursive: true, force: true });
          const stagedPkg = JSON.parse(fs.readFileSync(path.join(stagedCopyDir, "package.json"), "utf8"));
          const stagedLock = parseLockfile(path.join(stagedCopyDir, "package-lock.json"));
          const liveNm = path.join(resolvedLive, "node_modules");
          const reuseLiveNm =
            (!stagedPkg.dependencies && !stagedLock) ||
            (fs.existsSync(liveNm) &&
              !fs.lstatSync(liveNm).isSymbolicLink() &&
              verifyLockedDeps(liveNm, {
                depEntries: Object.entries(stagedPkg.dependencies || {}),
                lockData: stagedLock
              }).ok);
          copyTreeForInPlaceBackup(resolvedLive, backupDir, { skipNodeModules: reuseLiveNm });
          tx.swapMode = "inplace";
          tx.reuseLiveNm = reuseLiveNm;
          writeFileAtomic(txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);
          syncTreeInPlace(stagedCopyDir, resolvedLive, { skipNodeModules: reuseLiveNm });
        }
      } else {
        fs.renameSync(stagedCopyDir, resolvedLive);
      }

      tx.phase = "verifying";
      writeFileAtomic(txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);

      if (testsPassed) {
        runStagedTests(resolvedLive, testFiles);
      }
      if (typeof verifyFn === "function") {
        await verifyFn(resolvedLive);
      }

      writeFileAtomic(txPath, JSON.stringify({ phase: "committed" }, null, 2) + "\n", 0o600);
    } catch (err) {
      rollbackTransaction({
        configPath: null,
        livePluginDir: resolvedLive,
        backupDir,
        txPath,
        tx
      });
      throw err;
    }

    fs.rmSync(backupDir, { recursive: true, force: true });
    fs.rmSync(txPath, { force: true });

    return {
      ok: true,
      targetDir: resolvedLive,
      settingsAction: hadSettings ? "preserved" : "initialized",
      testsPassed
    };
  } finally {
    try {
      if (settingsLock) {
        releaseDirLockIfOwned(settingsLock);
      }
    } finally {
      try {
        if (dataGuardLock) {
          releaseDirLockIfOwned(dataGuardLock);
        }
      } finally {
        try {
          fs.rmSync(stagedCopyDir, { recursive: true, force: true });
        } finally {
          releaseDirLockIfOwned(lock);
        }
      }
    }
  }
}
