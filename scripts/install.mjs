// Transactional zero-dependency cross-platform installer for My Workflow.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  EXPECTED_MCP_TOOL_COUNT,
  REQUIRED_RUNTIME_DEPS,
  applySyncBundle,
  assertNoActiveJobsUnderAdmissionLock,
  buildPluginBundle,
  defaultRunNpmCi,
  parseLockfile,
  readConfigSnapshot,
  recoverInterruptedTransaction,
  resolvePluginTxPaths,
  rollbackNpmSwapTransaction,
  runMcpStdioHandshake,
  verifyLockedDeps,
  verifySidecarBundle,
  withCanonicalLocks as acquireCanonicalLocks,
  writeFileAtomic
} from "./lib/remote-sync-core.mjs";
import { cleanStorage, scanStorage } from "./lib/storage.mjs";
import { applyReleaseUpdate, checkForUpdate, recoverPendingUpdate } from "./lib/updater.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
const LOCK_MODULE_URL = pathToFileURL(path.join(__dirname, "lib", "file-lock.mjs")).href;
const SYNC_LOCK_TIMEOUT_MS = 10000;
const PLUGIN_DIR_NAME = "my-workflow";
const UI_BUNDLE_REL_PATHS = Object.freeze([
  "mcp/dist/settings.html",
  "sidecars/workflow_panel/dist/panel.html"
]);

const USAGE = [
  "Usage: node scripts/install.mjs [install|status|uninstall|update|storage] [options]",
  "",
  "Commands:",
  "  install        Install or update my-workflow into <config-dir>/plugins/my-workflow (default)",
  "  status         Inspect installation state, bundles, dependencies, and config.json",
  "  uninstall      Disable my-workflow in config.json (add --purge to remove plugin directory)",
  "  update         Check or apply the latest GitHub release update",
  "  storage        Scan or clean disposable jobs, archives, and cache files",
  "",
  "Options:",
  "  --config-dir <path>          Antigravity config directory (default: ~/.gemini/config)",
  "  --dry-run                    Validate and print planned actions without modifying disk",
  "  --skip-npm                   Skip npm ci; disable plugin if runtime dependencies are missing",
  "  --purge                      With uninstall, also delete <config-dir>/plugins/my-workflow",
  "  --check                      With update, check remote release without applying",
  "  --force                      With update --check, bypass the 6h remote metadata cache",
  "  --recover                    With update, recover an interrupted update transaction safely",
  "  --clean                      With storage, run cleanup policy (default is read-only scan)",
  "  --jobs-older-than <days>     With storage --clean, select jobs older than N days",
  "  --keep-latest-jobs <n>       With storage --clean, keep N newest unprotected jobs",
  "  --prune-archives             With storage --clean, delete all committed archives",
  "  --archives-older-than <days> With storage --clean, delete archives older than N days",
  "  --clear-caches               With storage --clean, delete disposable cache files",
  "  --json                       Print structured JSON output",
  "  --help, -h                   Show this help text"
].join("\n");

function expandHomeDir(rawPath) {
  if (typeof rawPath !== "string" || /[\r\n\0]/.test(rawPath)) {
    throw new Error("--config-dir must be a non-empty single-line string.");
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("--config-dir must be a non-empty single-line string.");
  }
  if (trimmed === "~") return path.resolve(os.homedir());
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  if (trimmed.startsWith("~")) {
    throw new Error(`Unsupported home shorthand in --config-dir: "${rawPath}".`);
  }
  return path.resolve(trimmed);
}

function sameRealPath(a, b) {
  if (!fs.existsSync(a) || !fs.existsSync(b)) return false;
  const realA = fs.realpathSync(a);
  const realB = fs.realpathSync(b);
  return process.platform === "win32"
    ? realA.toLowerCase() === realB.toLowerCase()
    : realA === realB;
}

function readPluginVersion(pluginRoot) {
  const pkgPath = path.join(pluginRoot, "plugin.json");
  const meta = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (typeof meta?.version !== "string" || !meta.version.trim()) {
    throw new Error(`Invalid or missing version in ${pkgPath}.`);
  }
  return meta.version.trim();
}

function inspectBundleFile(pluginRoot, relPath) {
  const absPath = path.join(pluginRoot, relPath);
  let lst;
  try {
    lst = fs.lstatSync(absPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { path: relPath, exists: false, isFile: false, isSymlink: false, size: 0 };
    }
    throw err;
  }
  return {
    path: relPath,
    exists: true,
    isFile: lst.isFile(),
    isSymlink: lst.isSymbolicLink(),
    size: lst.size
  };
}

function assertBundlesValidNoMtime(pluginRoot) {
  for (const relPath of UI_BUNDLE_REL_PATHS) {
    const info = inspectBundleFile(pluginRoot, relPath);
    if (!info.exists) {
      throw new Error(`Missing built UI bundle ${relPath}. Run "npm run build:ui" first.`);
    }
    if (info.isSymlink) {
      throw new Error(`Built UI bundle ${relPath} must not be a symlink.`);
    }
    if (!info.isFile || info.size <= 0) {
      throw new Error(`Built UI bundle ${relPath} is empty. Run "npm run build:ui" first.`);
    }
  }
}

function inspectRuntimeDeps(specRoot, nodeModulesDir) {
  const pkgPath = path.join(specRoot, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const depsObj = pkg.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {};
  const missingRequired = REQUIRED_RUNTIME_DEPS.filter((dep) => !Object.hasOwn(depsObj, dep));
  if (missingRequired.length > 0) {
    return {
      ok: false,
      reason: `package.json is missing required runtime dependency declaration(s): ${missingRequired.join(", ")}`,
      checked: [...REQUIRED_RUNTIME_DEPS]
    };
  }
  const lockData = parseLockfile(path.join(specRoot, "package-lock.json"));
  const check = verifyLockedDeps(nodeModulesDir, {
    depEntries: Object.entries(depsObj),
    lockData
  });
  return { ok: check.ok, reason: check.reason, checked: [...REQUIRED_RUNTIME_DEPS] };
}

function hasValidTargetRuntimeDeps(sourceRoot, pluginsDir, livePluginDir) {
  const liveCheck = inspectRuntimeDeps(sourceRoot, path.join(livePluginDir, "node_modules"));
  if (liveCheck.ok) return { ok: true, source: "live", reason: null };
  const codexCheck = inspectRuntimeDeps(sourceRoot, path.join(pluginsDir, "codex", "node_modules"));
  if (codexCheck.ok) return { ok: true, source: "codex", reason: null };
  return { ok: false, source: "missing", reason: liveCheck.reason };
}

function buildUpdatedConfig(configSnap, enabled) {
  const prevPlugins = configSnap.parsedConfig.plugins || {};
  const prevEntry = prevPlugins[PLUGIN_DIR_NAME] || {};
  return {
    ...configSnap.parsedConfig,
    plugins: {
      ...prevPlugins,
      [PLUGIN_DIR_NAME]: {
        ...prevEntry,
        enabled: Boolean(enabled)
      }
    }
  };
}

function resolveTxPaths(configDir) {
  return resolvePluginTxPaths(configDir);
}

export async function withCanonicalLocks(paths, fn, opts = {}) {
  return acquireCanonicalLocks(paths, fn, {
    lockModuleUrl: LOCK_MODULE_URL,
    timeoutMs: SYNC_LOCK_TIMEOUT_MS,
    ...opts
  });
}

async function recoverUnderCanonicalLocks(paths, initialPaths) {
  await recoverInterruptedTransaction({
    configDir: paths.configDir,
    txDir: paths.txDir,
    configPath: paths.configPath,
    livePluginDir: paths.livePluginDir,
    backupDir: paths.backupDir,
    extBackupDir: paths.extBackupDir,
    txPath: paths.txPath,
    storeDir: initialPaths.storeDir
  });
}

function buildIsolatedMcpEnv(initialPaths) {
  const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  return {
    ...process.env,
    CODEX_HOME: codexHome,
    MY_WORKFLOW_STORE_DIR: initialPaths.storeDir,
    MY_WORKFLOW_SETTINGS_PATH: initialPaths.workflowSettingsPath
  };
}

function parseNonNegativeNumberFlag(raw, flagName, { integer = false } = {}) {
  const num = Number(raw);
  if (raw === "" || !Number.isFinite(num) || num < 0 || (integer && !Number.isInteger(num))) {
    throw new Error(`${flagName} must be a non-negative ${integer ? "integer" : "number"}.`);
  }
  return num;
}

export function parseInstallArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error("argv must be an array.");
  }
  let command = null;
  let configDir = path.join(os.homedir(), ".gemini", "config");
  let dryRun = false;
  let skipNpm = false;
  let purge = false;
  let json = false;
  let help = false;
  let check = false;
  let force = false;
  let recover = false;
  let clean = false;
  let jobsOlderThanDays;
  let keepLatestJobs;
  let pruneAllArchives = false;
  let archivesOlderThanDays;
  let clearCaches = false;

  const takeValue = (arg, idx, flagName) => {
    if (arg.startsWith(`${flagName}=`)) {
      const val = arg.slice(flagName.length + 1);
      if (val === "") throw new Error(`Missing value for ${flagName}.`);
      return { val, nextIdx: idx };
    }
    if (idx + 1 >= argv.length || argv[idx + 1] === "") {
      throw new Error(`Missing value for ${flagName}.`);
    }
    return { val: argv[idx + 1], nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--config-dir" || arg.startsWith("--config-dir=")) {
      const { val, nextIdx } = takeValue(arg, i, "--config-dir");
      configDir = expandHomeDir(val);
      i = nextIdx;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--skip-npm") {
      skipNpm = true;
    } else if (arg === "--purge") {
      purge = true;
    } else if (arg === "--check") {
      check = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--recover") {
      recover = true;
    } else if (arg === "--clean") {
      clean = true;
    } else if (arg === "--jobs-older-than" || arg.startsWith("--jobs-older-than=")) {
      const { val, nextIdx } = takeValue(arg, i, "--jobs-older-than");
      jobsOlderThanDays = parseNonNegativeNumberFlag(val, "--jobs-older-than");
      i = nextIdx;
    } else if (arg === "--keep-latest-jobs" || arg.startsWith("--keep-latest-jobs=")) {
      const { val, nextIdx } = takeValue(arg, i, "--keep-latest-jobs");
      keepLatestJobs = parseNonNegativeNumberFlag(val, "--keep-latest-jobs", { integer: true });
      i = nextIdx;
    } else if (arg === "--prune-archives") {
      pruneAllArchives = true;
    } else if (arg === "--archives-older-than" || arg.startsWith("--archives-older-than=")) {
      const { val, nextIdx } = takeValue(arg, i, "--archives-older-than");
      archivesOlderThanDays = parseNonNegativeNumberFlag(val, "--archives-older-than");
      i = nextIdx;
    } else if (arg === "--clear-caches") {
      clearCaches = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option "${arg}".`);
    } else if (command === null) {
      if (
        arg !== "install" &&
        arg !== "status" &&
        arg !== "uninstall" &&
        arg !== "update" &&
        arg !== "storage"
      ) {
        throw new Error(`Unknown command "${arg}". Expected install, status, uninstall, update, or storage.`);
      }
      command = arg;
    } else {
      throw new Error(`Unexpected extra argument "${arg}".`);
    }
  }

  const resolvedCommand = command || "install";
  if (purge && resolvedCommand !== "uninstall") {
    throw new Error("--purge is only valid with the uninstall command.");
  }
  if (skipNpm && resolvedCommand !== "install") {
    throw new Error("--skip-npm is only valid with the install command.");
  }
  if ((check || force || recover) && resolvedCommand !== "update") {
    throw new Error("--check, --force, and --recover are only valid with the update command.");
  }
  if (recover && (check || dryRun || force)) {
    throw new Error("--recover cannot be combined with --check, --dry-run, or --force.");
  }
  const hasStorageCleanFlags =
    clean ||
    jobsOlderThanDays !== undefined ||
    keepLatestJobs !== undefined ||
    pruneAllArchives ||
    archivesOlderThanDays !== undefined ||
    clearCaches;
  if (hasStorageCleanFlags && resolvedCommand !== "storage") {
    throw new Error("Storage cleanup flags are only valid with the storage command.");
  }

  return {
    command: resolvedCommand,
    configDir,
    dryRun,
    skipNpm,
    purge,
    json,
    help,
    check,
    force,
    recover,
    clean,
    jobsOlderThanDays,
    keepLatestJobs,
    pruneAllArchives,
    archivesOlderThanDays,
    clearCaches
  };
}

function runStatus({ sourceRoot, paths }) {
  const sourceVersion = readPluginVersion(sourceRoot);
  const installed = fs.existsSync(paths.livePluginDir);
  const mode = sameRealPath(sourceRoot, paths.livePluginDir) ? "inplace" : "independent";
  const installedVersion =
    installed && fs.existsSync(path.join(paths.livePluginDir, "plugin.json"))
      ? readPluginVersion(paths.livePluginDir)
      : null;
  const bundleRoot = installed ? paths.livePluginDir : sourceRoot;
  const bundles = {
    settingsHtml: inspectBundleFile(bundleRoot, "mcp/dist/settings.html"),
    panelHtml: inspectBundleFile(bundleRoot, "sidecars/workflow_panel/dist/panel.html")
  };
  const deps = installed
    ? inspectRuntimeDeps(paths.livePluginDir, path.join(paths.livePluginDir, "node_modules"))
    : { ok: false, reason: "Plugin is not installed.", checked: [...REQUIRED_RUNTIME_DEPS] };

  let config;
  try {
    const snap = readConfigSnapshot(paths.configPath);
    config = {
      exists: snap.configExisted,
      enabled: snap.parsedConfig.plugins?.[PLUGIN_DIR_NAME]?.enabled ?? null,
      error: null
    };
  } catch (err) {
    config = {
      exists: fs.existsSync(paths.configPath),
      enabled: null,
      error: err?.message || String(err)
    };
  }

  return {
    ok: true,
    command: "status",
    version: installedVersion || sourceVersion,
    sourceVersion,
    installedVersion,
    installed,
    mode,
    configDir: paths.configDir,
    targetDir: paths.livePluginDir,
    bundles,
    dependencies: deps,
    config,
    pendingTransaction: fs.existsSync(paths.txPath)
  };
}

async function runInPlaceInstall({ sourceRoot, paths, opts, deps }) {
  const version = readPluginVersion(sourceRoot);
  assertBundlesValidNoMtime(sourceRoot);

  if (opts.dryRun) {
    const configSnap = readConfigSnapshot(paths.configPath);
    const depsCheck = inspectRuntimeDeps(sourceRoot, path.join(sourceRoot, "node_modules"));
    return {
      ok: true,
      dryRun: true,
      command: "install",
      mode: "inplace",
      version,
      configDir: paths.configDir,
      targetDir: paths.livePluginDir,
      skipNpm: opts.skipNpm,
      configExisted: configSnap.configExisted,
      dependenciesPresent: depsCheck.ok
    };
  }

  return withCanonicalLocks(paths, async (initialPaths) => {
    await recoverUnderCanonicalLocks(paths, initialPaths);

    const configSnap = readConfigSnapshot(paths.configPath);
    const liveModulesDir = path.join(paths.livePluginDir, "node_modules");
    const serverScriptPath = path.join(paths.livePluginDir, "mcp", "server.mjs");
    const mcpEnv = buildIsolatedMcpEnv(initialPaths);
    const runHandshake = deps.runMcpStdioHandshakeImpl || runMcpStdioHandshake;
    const verifySidecar = deps.verifySidecarBundleImpl || verifySidecarBundle;

    if (opts.skipNpm) {
      const depsCheck = inspectRuntimeDeps(paths.livePluginDir, liveModulesDir);
      const sidecarCheck = await verifySidecar(paths.livePluginDir, version);
      if (!depsCheck.ok) {
        const nextConfig = buildUpdatedConfig(configSnap, false);
        writeFileAtomic(paths.configPath, JSON.stringify(nextConfig, null, 2) + "\n", configSnap.configMode);
        return {
          ok: true,
          command: "install",
          mode: "inplace",
          version,
          targetDir: paths.livePluginDir,
          skipNpm: true,
          configAction: "disable",
          pluginEnabled: false,
          reason: "dependencies_missing",
          sidecarCheck,
          mcpHandshake: null
        };
      }
      const mcpHandshake = await runHandshake({
        serverScriptPath,
        env: mcpEnv,
        expectedVersion: version,
        expectedToolCount: EXPECTED_MCP_TOOL_COUNT
      });
      const nextConfig = buildUpdatedConfig(configSnap, true);
      writeFileAtomic(paths.configPath, JSON.stringify(nextConfig, null, 2) + "\n", configSnap.configMode);
      return {
        ok: true,
        command: "install",
        mode: "inplace",
        version,
        targetDir: paths.livePluginDir,
        skipNpm: true,
        configAction: "enable",
        pluginEnabled: true,
        sidecarCheck,
        mcpHandshake
      };
    }

    fs.rmSync(paths.npmStagingDir, { recursive: true, force: true });
    fs.mkdirSync(paths.npmStagingDir, { recursive: true });
    fs.copyFileSync(path.join(paths.livePluginDir, "package.json"), path.join(paths.npmStagingDir, "package.json"));
    const lockSrc = path.join(paths.livePluginDir, "package-lock.json");
    const hasLockfile = fs.existsSync(lockSrc);
    if (hasLockfile) {
      fs.copyFileSync(lockSrc, path.join(paths.npmStagingDir, "package-lock.json"));
    }

    const args = hasLockfile
      ? ["ci", "--omit=dev", "--no-audit", "--no-fund"]
      : ["install", "--omit=dev", "--no-audit", "--no-fund"];
    const runNpm = deps.runNpmCiImpl || defaultRunNpmCi;
    let sidecarCheck = null;
    let mcpHandshake = null;
    let tx = null;
    try {
      runNpm({ stagingDir: paths.npmStagingDir, args, hasLockfile });
      const stagedModulesDir = path.join(paths.npmStagingDir, "node_modules");
      const postInstallCheck = inspectRuntimeDeps(paths.npmStagingDir, stagedModulesDir);
      if (!postInstallCheck.ok) {
        throw new Error(`Staged node_modules failed verification: ${postInstallCheck.reason}`);
      }

      const hadLiveModules = fs.existsSync(liveModulesDir);
      tx = {
        kind: "npm_swap",
        phase: "swapping",
        liveModulesDir,
        stagingModulesDir: paths.npmStagingDir,
        backupModulesDir: paths.npmBackupDir,
        hadLiveModules,
        configPath: paths.configPath,
        configExisted: configSnap.configExisted,
        prevConfigRaw: configSnap.prevConfigRaw,
        configMode: configSnap.configMode
      };
      writeFileAtomic(paths.txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);

      if (hadLiveModules) {
        fs.renameSync(liveModulesDir, paths.npmBackupDir);
      }
      fs.renameSync(stagedModulesDir, liveModulesDir);

      tx.phase = "verifying";
      writeFileAtomic(paths.txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);
      sidecarCheck = await verifySidecar(paths.livePluginDir, version);
      mcpHandshake = await runHandshake({
        serverScriptPath,
        env: mcpEnv,
        expectedVersion: version,
        expectedToolCount: EXPECTED_MCP_TOOL_COUNT
      });

      tx.phase = "activating";
      writeFileAtomic(paths.txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);
      const nextConfig = buildUpdatedConfig(configSnap, true);
      writeFileAtomic(paths.configPath, JSON.stringify(nextConfig, null, 2) + "\n", configSnap.configMode);

      writeFileAtomic(
        paths.txPath,
        JSON.stringify(
          {
            kind: "npm_swap",
            phase: "committed",
            liveModulesDir,
            stagingModulesDir: paths.npmStagingDir,
            backupModulesDir: paths.npmBackupDir
          },
          null,
          2
        ) + "\n",
        0o600
      );
      tx = null;
    } catch (err) {
      if (tx) {
        rollbackNpmSwapTransaction({ txPath: paths.txPath, tx });
      } else {
        fs.rmSync(paths.npmStagingDir, { recursive: true, force: true });
      }
      throw err;
    }

    fs.rmSync(paths.npmBackupDir, { recursive: true, force: true });
    fs.rmSync(paths.npmStagingDir, { recursive: true, force: true });
    fs.rmSync(paths.txPath, { force: true });

    return {
      ok: true,
      command: "install",
      mode: "inplace",
      version,
      targetDir: paths.livePluginDir,
      skipNpm: false,
      configAction: "enable",
      pluginEnabled: true,
      sidecarCheck,
      mcpHandshake
    };
  });
}

async function runIndependentInstall({ sourceRoot, paths, opts, deps }) {
  const bundle = buildPluginBundle(sourceRoot, { checkFreshMtime: false });

  if (opts.dryRun) {
    const configSnap = readConfigSnapshot(paths.configPath);
    const depsCheck = opts.skipNpm
      ? hasValidTargetRuntimeDeps(sourceRoot, paths.pluginsDir, paths.livePluginDir)
      : { ok: true, source: "npm-ci", reason: null };
    return {
      ok: true,
      dryRun: true,
      command: "install",
      mode: "independent",
      version: bundle.version,
      configDir: paths.configDir,
      targetDir: paths.livePluginDir,
      filesCount: bundle.files.length,
      skipNpm: opts.skipNpm,
      configExisted: configSnap.configExisted,
      dependenciesPresent: depsCheck.ok,
      plannedConfigAction: opts.skipNpm && !depsCheck.ok ? "disable" : "enable"
    };
  }

  const res = await applySyncBundle({
    bundle,
    remoteConfigDir: paths.configDir,
    lockModuleUrl: LOCK_MODULE_URL,
    configAction: "enable",
    disableOnMissingDeps: opts.skipNpm,
    disableLegacyCodex: false,
    skipNpmInstall: opts.skipNpm,
    forceNpmInstall: !opts.skipNpm,
    runTests: false,
    verifySidecar: true,
    verifyMcpHandshake: true,
    expectedToolCount: EXPECTED_MCP_TOOL_COUNT,
    runNpmCi: deps.runNpmCiImpl || null
  });

  return {
    ...res,
    command: "install",
    mode: "independent",
    skipNpm: opts.skipNpm
  };
}

async function runUninstall({ sourceRoot, paths, opts }) {
  const sourceVersion = readPluginVersion(sourceRoot);
  if (opts.dryRun) {
    const configSnap = readConfigSnapshot(paths.configPath);
    return {
      ok: true,
      dryRun: true,
      command: "uninstall",
      version: sourceVersion,
      configDir: paths.configDir,
      targetDir: paths.livePluginDir,
      purge: opts.purge,
      installed: fs.existsSync(paths.livePluginDir),
      configExisted: configSnap.configExisted
    };
  }

  return withCanonicalLocks(paths, async (initialPaths) => {
    await recoverUnderCanonicalLocks(paths, initialPaths);

    const configSnap = readConfigSnapshot(paths.configPath);
    const hadLive = fs.existsSync(paths.livePluginDir);
    const nextConfig = buildUpdatedConfig(configSnap, false);
    writeFileAtomic(paths.configPath, JSON.stringify(nextConfig, null, 2) + "\n", configSnap.configMode);

    let purged = false;
    if (opts.purge && hadLive) {
      fs.rmSync(paths.livePluginDir, { recursive: true, force: true });
      purged = true;
    }

    return {
      ok: true,
      command: "uninstall",
      version: sourceVersion,
      targetDir: paths.livePluginDir,
      configAction: "disable",
      pluginEnabled: false,
      hadLive,
      purged
    };
  });
}

function formatTextOutput(result) {
  if (result.command === "status") {
    const lines = [
      `My Workflow v${result.version}`,
      `Target: ${result.targetDir}`,
      `Installed: ${result.installed ? "yes" : "no"} (${result.mode})`,
      `Enabled: ${result.config.error ? `error (${result.config.error})` : String(result.config.enabled)}`,
      `Dependencies: ${result.dependencies.ok ? "ok" : `missing (${result.dependencies.reason})`}`,
      `Pending transaction: ${result.pendingTransaction ? "yes" : "no"}`
    ];
    return lines.join("\n") + "\n";
  }
  if (result.command === "update") {
    if (result.action === "recover") {
      return `Recovered interrupted my-workflow update transaction: ${result.targetDir || "ok"}\n`;
    }
    if (result.action === "check") {
      return [
        `Update check (${result.repo || "unknown"}): ${result.ok ? "ok" : `error (${result.error})`}`,
        `Current: ${result.currentVersion || "not installed"} (${result.installMode})`,
        `Latest: ${result.latestVersion || result.cachedRemote?.latestVersion || "unknown"}`,
        `Available: ${result.updateAvailable ? "yes" : "no"} | Can apply: ${result.canApply ? "yes" : "no"}`,
        ...(result.blockMessage ? [`Note: ${result.blockMessage}`] : [])
      ].join("\n") + "\n";
    }
    return `Updated my-workflow (${result.mode}) from v${result.previousVersion} to v${result.version}: ${result.targetDir}\n`;
  }
  if (result.command === "storage") {
    if (result.action === "scan") {
      const t = result.totals;
      return [
        `My Workflow Storage Scan`,
        `Jobs: ${t.jobsCount} (${t.protectedJobsCount} protected, ${t.staleActiveJobsCount} stale active) — ${t.jobsBytes} bytes`,
        `Archives: ${t.archivesCount} — ${t.archivesBytes} bytes`,
        `Caches: ${t.cachesCount} — ${t.cachesBytes} bytes`,
        `Total: ${t.totalBytes} bytes`
      ].join("\n") + "\n";
    }
    if (result.dryRun) {
      return `Storage dry run: jobs=${result.plannedJobs.length}, archives=${result.plannedArchives.length}, caches=${result.plannedCaches.length}, estimatedFreedBytes=${result.estimatedFreedBytes}\n`;
    }
    return `Storage cleaned: deletedJobs=${result.deletedJobs.length}, deletedArchives=${result.deletedArchives.length}, deletedCaches=${result.deletedCaches.length}, freedBytes=${result.freedBytes}\n`;
  }
  if (result.dryRun) {
    return `Dry run (${result.command}): target=${result.targetDir} version=${result.version}\n`;
  }
  if (result.command === "uninstall") {
    return `Uninstalled my-workflow (disabled in config.json${result.purged ? ", removed plugin directory" : ""}): ${result.targetDir}\n`;
  }
  if (result.reason === "dependencies_missing") {
    return `Installed my-workflow v${result.version} (${result.mode}) in disabled state (dependencies_missing): ${result.targetDir}\n`;
  }
  return `Installed and enabled my-workflow v${result.version} (${result.mode}): ${result.targetDir}\n`;
}

export async function runInstallCli(argv = process.argv.slice(2), deps = {}) {
  const sourceRoot = deps.sourceRoot || REPO_ROOT;
  const opts = parseInstallArgs(argv);
  if (opts.help) {
    return { ok: true, help: true, text: USAGE + "\n" };
  }
  const paths = resolveTxPaths(opts.configDir);

  if (opts.command === "status") {
    return runStatus({ sourceRoot, paths });
  }
  if (opts.command === "uninstall") {
    return runUninstall({ sourceRoot, paths, opts });
  }
  if (opts.command === "update") {
    const checkImpl = deps.checkForUpdateImpl || checkForUpdate;
    const applyImpl = deps.applyReleaseUpdateImpl || applyReleaseUpdate;
    const recoverImpl = deps.recoverPendingUpdateImpl || recoverPendingUpdate;
    if (opts.recover) {
      const res = await recoverImpl({ configDir: opts.configDir });
      return { ...res, command: "update", action: "recover" };
    }
    if (opts.check || opts.dryRun) {
      const res = await checkImpl({ configDir: opts.configDir, force: opts.force });
      return { ...res, command: "update", action: "check" };
    }
    const res = await applyImpl({ configDir: opts.configDir });
    return { ...res, command: "update", action: "apply" };
  }
  if (opts.command === "storage") {
    const scanImpl = deps.scanStorageImpl || scanStorage;
    const cleanImpl = deps.cleanStorageImpl || cleanStorage;
    if (!opts.clean) {
      const res = scanImpl();
      return { ok: true, ...res, command: "storage", action: "scan" };
    }
    const policy = {};
    if (opts.jobsOlderThanDays !== undefined) policy.jobsOlderThanDays = opts.jobsOlderThanDays;
    if (opts.keepLatestJobs !== undefined) policy.keepLatestJobs = opts.keepLatestJobs;
    if (opts.pruneAllArchives) policy.pruneAllArchives = true;
    if (opts.archivesOlderThanDays !== undefined) policy.archivesOlderThanDays = opts.archivesOlderThanDays;
    if (opts.clearCaches) policy.clearCaches = true;
    const res = await cleanImpl({ policy, dryRun: opts.dryRun });
    return { ...res, command: "storage", action: "clean" };
  }
  if (sameRealPath(sourceRoot, paths.livePluginDir)) {
    return runInPlaceInstall({ sourceRoot, paths, opts, deps });
  }
  return runIndependentInstall({ sourceRoot, paths, opts, deps });
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;

if (isEntrypoint) {
  const useJson = process.argv.includes("--json");
  runInstallCli()
    .then((result) => {
      if (result.help) {
        process.stdout.write(result.text);
        return;
      }
      if (useJson) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(formatTextOutput(result));
      }
    })
    .catch((err) => {
      process.stderr.write(`${err?.message || String(err)}\n`);
      process.exitCode = 1;
    });
}
