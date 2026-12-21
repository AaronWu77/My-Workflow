// Transactional zero-dependency cross-platform installer for My Workflow.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { acquireLock, releaseDirLockIfOwned } from "./lib/file-lock.mjs";
import {
  EXPECTED_MCP_TOOL_COUNT,
  REQUIRED_RUNTIME_DEPS,
  applySyncBundle,
  buildPluginBundle,
  defaultRunNpmCi,
  parseLockfile,
  readConfigSnapshot,
  recoverInterruptedTransaction,
  resolveInitialExternalPaths,
  rollbackNpmSwapTransaction,
  runMcpStdioHandshake,
  verifyLockedDeps,
  verifySidecarBundle,
  writeFileAtomic
} from "./lib/remote-sync-core.mjs";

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
  "Usage: node scripts/install.mjs [install|status|uninstall] [options]",
  "",
  "Commands:",
  "  install        Install or update my-workflow into <config-dir>/plugins/my-workflow (default)",
  "  status         Inspect installation state, bundles, dependencies, and config.json",
  "  uninstall      Disable my-workflow in config.json (add --purge to remove plugin directory)",
  "",
  "Options:",
  "  --config-dir <path>  Antigravity config directory (default: ~/.gemini/config)",
  "  --dry-run            Validate and print planned actions without modifying disk",
  "  --skip-npm           Skip npm ci; disable plugin if runtime dependencies are missing",
  "  --purge              With uninstall, also delete <config-dir>/plugins/my-workflow",
  "  --json               Print structured JSON output",
  "  --help, -h           Show this help text"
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
  const pluginsDir = path.join(configDir, "plugins");
  const livePluginDir = path.join(pluginsDir, PLUGIN_DIR_NAME);
  return {
    configDir,
    pluginsDir,
    livePluginDir,
    configPath: path.join(configDir, "config.json"),
    backupDir: path.join(pluginsDir, ".my-workflow.backup"),
    extBackupDir: path.join(pluginsDir, ".my-workflow.ext-backup"),
    txPath: path.join(pluginsDir, ".my-workflow.tx.json"),
    npmStagingDir: path.join(pluginsDir, ".my-workflow.npm-staging"),
    npmBackupDir: path.join(pluginsDir, ".my-workflow.npm-backup")
  };
}

async function withCanonicalLocks(paths, fn) {
  fs.mkdirSync(paths.pluginsDir, { recursive: true });
  const syncLock = await acquireLock({
    dir: paths.pluginsDir,
    lockName: ".my-workflow-sync.lock",
    timeoutMs: SYNC_LOCK_TIMEOUT_MS
  });
  let providersLock = null;
  let dataGuardLock = null;
  let settingsLock = null;
  try {
    const initialPaths = resolveInitialExternalPaths(paths.livePluginDir, paths.txPath);
    fs.mkdirSync(initialPaths.storeDir, { recursive: true, mode: 0o700 });
    providersLock = await acquireLock({
      dir: initialPaths.storeDir,
      lockName: "providers.lock",
      timeoutMs: SYNC_LOCK_TIMEOUT_MS
    });
    dataGuardLock = await acquireLock({
      dir: paths.pluginsDir,
      lockName: `.${PLUGIN_DIR_NAME}-data.lock`,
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
    return await fn(initialPaths);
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

function buildIsolatedMcpEnv(initialPaths) {
  const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  return {
    ...process.env,
    CODEX_HOME: codexHome,
    MY_WORKFLOW_STORE_DIR: initialPaths.storeDir,
    MY_WORKFLOW_SETTINGS_PATH: initialPaths.workflowSettingsPath
  };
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

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--config-dir") {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        throw new Error("Missing value for --config-dir.");
      }
      configDir = expandHomeDir(argv[++i]);
    } else if (arg.startsWith("--config-dir=")) {
      const val = arg.slice("--config-dir=".length);
      if (!val) throw new Error("Missing value for --config-dir.");
      configDir = expandHomeDir(val);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--skip-npm") {
      skipNpm = true;
    } else if (arg === "--purge") {
      purge = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option "${arg}".`);
    } else if (command === null) {
      if (arg !== "install" && arg !== "status" && arg !== "uninstall") {
        throw new Error(`Unknown command "${arg}". Expected install, status, or uninstall.`);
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

  return { command: resolvedCommand, configDir, dryRun, skipNpm, purge, json, help };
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
    recoverInterruptedTransaction({
      configDir: paths.configDir,
      pluginsDir: paths.pluginsDir,
      configPath: paths.configPath,
      livePluginDir: paths.livePluginDir,
      backupDir: paths.backupDir,
      extBackupDir: paths.extBackupDir,
      txPath: paths.txPath
    });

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

  return withCanonicalLocks(paths, async () => {
    recoverInterruptedTransaction({
      configDir: paths.configDir,
      pluginsDir: paths.pluginsDir,
      configPath: paths.configPath,
      livePluginDir: paths.livePluginDir,
      backupDir: paths.backupDir,
      extBackupDir: paths.extBackupDir,
      txPath: paths.txPath
    });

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
