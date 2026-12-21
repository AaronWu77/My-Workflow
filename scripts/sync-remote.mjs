// Local collector and SSH bootstrap runner for syncing my-workflow to a remote host.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  buildPluginBundle,
  collectPluginFiles
} from "./lib/remote-sync-core.mjs";
import { DEFAULT_WORKFLOW_SETTINGS } from "./lib/settings.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");

const SYNC_TARGET_RE = /^[a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._-]+)?$/;
const RESULT_PREFIX = "__MW_SYNC_RESULT__";

export function validateSyncTarget(target) {
  if (typeof target !== "string" || !target || target.startsWith("-") || !SYNC_TARGET_RE.test(target)) {
    throw new Error(`Invalid sync target "${target}". Expected <host> or <user@host>.`);
  }
  return target;
}

function readSyncLocalConfig(pluginRoot) {
  const localPath = path.join(pluginRoot, "data", "sync.local.json");
  if (!fs.existsSync(localPath)) return null;
  const raw = JSON.parse(fs.readFileSync(localPath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("data/sync.local.json must be a JSON object.");
  }
  return raw;
}

export function parseSyncArgs(argv, opts = {}) {
  if (!Array.isArray(argv)) {
    throw new Error("argv must be an array.");
  }
  const pluginRoot = opts.pluginRoot || PLUGIN_ROOT;
  const env = opts.env || process.env;

  let cliTarget = null;
  let cliRemoteConfigDir = null;
  let dryRun = false;
  let skipRemoteTest = false;
  let enablePlugin = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target") {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        throw new Error("Missing value for --target.");
      }
      cliTarget = argv[++i];
    } else if (arg === "--remote-config-dir") {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        throw new Error("Missing value for --remote-config-dir.");
      }
      cliRemoteConfigDir = argv[++i];
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--skip-remote-test") {
      skipRemoteTest = true;
    } else if (arg === "--no-enable") {
      enablePlugin = false;
    } else {
      throw new Error(`Unknown or unsupported argument "${arg}".`);
    }
  }

  const syncLocal = readSyncLocalConfig(pluginRoot);
  const envTarget = typeof env.MY_WORKFLOW_SYNC_TARGET === "string" && env.MY_WORKFLOW_SYNC_TARGET.trim()
    ? env.MY_WORKFLOW_SYNC_TARGET.trim()
    : null;
  const localTarget = typeof syncLocal?.target === "string" && syncLocal.target.trim()
    ? syncLocal.target.trim()
    : null;

  let target = null;
  let targetSource = null;
  if (cliTarget !== null) {
    target = cliTarget;
    targetSource = "cli";
  } else if (envTarget !== null) {
    target = envTarget;
    targetSource = "env";
  } else if (localTarget !== null) {
    target = localTarget;
    targetSource = "local";
  }

  if (!target) {
    throw new Error(
      "Missing sync target. Pass --target <user@host>, set MY_WORKFLOW_SYNC_TARGET, or configure data/sync.local.json."
    );
  }
  validateSyncTarget(target);

  const envRemoteConfigDir =
    typeof env.MY_WORKFLOW_REMOTE_CONFIG_DIR === "string" && env.MY_WORKFLOW_REMOTE_CONFIG_DIR.trim()
      ? env.MY_WORKFLOW_REMOTE_CONFIG_DIR.trim()
      : null;
  const localRemoteConfigDir =
    typeof syncLocal?.remoteConfigDir === "string" && syncLocal.remoteConfigDir.trim()
      ? syncLocal.remoteConfigDir.trim()
      : null;

  let remoteConfigDir;
  if (cliRemoteConfigDir !== null) {
    remoteConfigDir = cliRemoteConfigDir;
  } else if (envRemoteConfigDir !== null) {
    remoteConfigDir = envRemoteConfigDir;
  } else if (targetSource === "local" && localRemoteConfigDir !== null) {
    remoteConfigDir = localRemoteConfigDir;
  } else {
    remoteConfigDir = "~/.gemini/config";
  }

  if (typeof remoteConfigDir !== "string" || /[\r\n\0]/.test(remoteConfigDir) || !remoteConfigDir.trim()) {
    throw new Error("remoteConfigDir must be a non-empty single-line string.");
  }

  return { target, remoteConfigDir, dryRun, skipRemoteTest, enablePlugin };
}

export function collectSyncFiles(pluginRoot = PLUGIN_ROOT) {
  return collectPluginFiles(pluginRoot, { checkFreshMtime: true });
}

export function buildSyncPayload(pluginRoot = PLUGIN_ROOT) {
  return buildPluginBundle(pluginRoot, { checkFreshMtime: true });
}

export function buildRemoteBootstrapScript({ fileLockSource, syncCoreSource, applyArgs }) {
  const lockUrl = `data:text/javascript;base64,${Buffer.from(fileLockSource, "utf8").toString("base64")}`;
  const coreUrl = `data:text/javascript;base64,${Buffer.from(syncCoreSource, "utf8").toString("base64")}`;
  return [
    `const lockUrl = ${JSON.stringify(lockUrl)};`,
    `const coreUrl = ${JSON.stringify(coreUrl)};`,
    `const applyArgs = ${JSON.stringify(applyArgs)};`,
    `try {`,
    `  const { applySyncBundle } = await import(coreUrl);`,
    `  const result = await applySyncBundle({ ...applyArgs, lockModuleUrl: lockUrl });`,
    `  process.stdout.write(${JSON.stringify(RESULT_PREFIX)} + JSON.stringify(result) + "\\n");`,
    `} catch (err) {`,
    `  const clean = String(err?.stack || err?.message || err).replace(/data:text\\/javascript;base64,[A-Za-z0-9+/=]+/g, "<remote-sync-core>");`,
    `  process.stderr.write(clean + "\\n");`,
    `  process.exitCode = 1;`,
    `}`
  ].join("\n");
}

export async function runSyncCli(argv = process.argv.slice(2), deps = {}) {
  const pluginRoot = deps.pluginRoot || PLUGIN_ROOT;
  const opts = parseSyncArgs(argv, { pluginRoot, env: deps.env || process.env });
  const payload = buildSyncPayload(pluginRoot);

  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      target: opts.target,
      remoteConfigDir: opts.remoteConfigDir,
      enablePlugin: opts.enablePlugin,
      runTests: !opts.skipRemoteTest,
      version: payload.version,
      filesCount: payload.files.length,
      payloadBytes: payload.payloadBytes,
      files: payload.files.map((f) => f.path)
    };
  }

  const fileLockSource = fs.readFileSync(path.join(pluginRoot, "scripts", "lib", "file-lock.mjs"), "utf8");
  const syncCoreSource = fs.readFileSync(
    path.join(pluginRoot, "scripts", "lib", "remote-sync-core.mjs"),
    "utf8"
  );
  const bootstrapScript = buildRemoteBootstrapScript({
    fileLockSource,
    syncCoreSource,
    applyArgs: {
      payloadGzBase64: payload.payloadGzBase64,
      remoteConfigDir: opts.remoteConfigDir,
      defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
      enablePlugin: opts.enablePlugin,
      disableLegacyCodex: opts.enablePlugin,
      runTests: !opts.skipRemoteTest
    }
  });

  const spawn = deps.spawnSyncImpl || spawnSync;
  const res = spawn(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", opts.target, "node --input-type=module"],
    {
      input: bootstrapScript,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024
    }
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const details = [res.stderr, res.stdout].filter(Boolean).join("\n").trim();
    throw new Error(`Remote sync SSH failed (exit ${res.status})${details ? `:\n${details}` : "."}`);
  }

  const resultLines = String(res.stdout || "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith(RESULT_PREFIX));
  if (resultLines.length !== 1) {
    throw new Error(
      `Expected exactly 1 ${RESULT_PREFIX} line from remote sync, got ${resultLines.length}.`
    );
  }

  const parsed = JSON.parse(resultLines[0].slice(RESULT_PREFIX.length));
  if (!parsed || parsed.ok !== true) {
    throw new Error("Remote sync returned non-ok result.");
  }
  return parsed;
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;

if (isEntrypoint) {
  runSyncCli()
    .then((result) => {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      const hasMcp = Array.isArray(result.runningMcpPids) && result.runningMcpPids.length > 0;
      const hasSidecar = Array.isArray(result.runningSidecarPids) && result.runningSidecarPids.length > 0;
      const checkFailed = result.processCheckFailed === true || result.runningMcpPids === null || result.runningSidecarPids === null;
      if (hasMcp || hasSidecar || checkFailed || result.reloadRequired === true) {
        const parts = [];
        if (hasMcp) parts.push(`MCP PID: ${result.runningMcpPids.join(", ")}`);
        if (hasSidecar) parts.push(`Sidecar PID: ${result.runningSidecarPids.join(", ")}`);
        if (checkFailed) parts.push("process enumeration failed");
        const detail = parts.length > 0 ? ` (${parts.join("; ")})` : "";
        process.stderr.write(
          `Warning: Reload pending — running my-workflow host process(es) detected or unverified${detail}. Restart Antigravity / reload MCP to load v${result.version}.\n`
        );
      }
    })
    .catch((err) => {
      process.stderr.write(`${err?.stack || err?.message || String(err)}\n`);
      process.exitCode = 1;
    });
}
