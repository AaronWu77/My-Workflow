import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import {
  EXPECTED_MCP_TOOL_COUNT,
  applyLocalActivation,
  applySyncBundle,
  assertNoActiveJobsUnderAdmissionLock,
  buildPluginBundle,
  collectPluginFiles,
  detectRunningMcpPids,
  detectRunningSidecarPids,
  hashExternalState,
  hashFileState,
  isExcludedRelPath,
  provisionStagedNodeModules,
  readConfigSnapshot,
  recoverInterruptedTransaction,
  resolvePluginTxPaths,
  rollbackGitUpdateTransaction,
  rollbackTransaction,
  snapshotExternalState,
  verifySidecarBundle,
  withCanonicalLocks
} from "../scripts/lib/remote-sync-core.mjs";
import { acquireLock, releaseDirLockIfOwned } from "../scripts/lib/file-lock.mjs";
import { runGitUpdateWorker } from "../scripts/lib/git-update-worker.mjs";
import { createJob, paths as jobPaths } from "../scripts/lib/jobs.mjs";
import {
  UPDATE_CACHE_FILE,
  UPDATE_CACHE_TTL_MS,
  applyReleaseUpdate,
  assertNoSymlinksInTree,
  auditTarListing,
  canonicalizeGitHubRepo,
  checkForUpdate,
  parseChecksumsFile,
  resolveUpdateTarget,
  validateAllowedHttpsUrl,
  verifyTarballChecksum
} from "../scripts/lib/updater.mjs";
import {
  parsePrivacyArgs,
  scanDirectory,
  scanGitTracked,
  scanTextForPrivacyIssues
} from "../scripts/check-privacy.mjs";
import { parseInstallArgs, runInstallCli } from "../scripts/install.mjs";
import { DEFAULT_WORKFLOW_SETTINGS } from "../scripts/lib/settings.mjs";
import {
  buildRemoteBootstrapScript,
  buildSyncPayload,
  collectSyncFiles,
  parseSyncArgs,
  runSyncCli,
  validateSyncTarget
} from "../scripts/sync-remote.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const LOCK_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, "scripts", "lib", "file-lock.mjs")).href;

function makeTempDir(prefix = "mw-sync-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const STUB_SETTINGS_MOD = [
  'import fs from "node:fs";',
  'export const DEFAULT_WORKFLOW_SETTINGS = { version: 1, reviewPolicies: { plan: "converge_5", code: "converge_5" }, swarm: { workerModel: "inherit", workerEffort: "follow" }, codexOverrides: { plan: { provider: "follow", model: "follow", effort: "follow" }, code: { provider: "follow", model: "follow", effort: "follow" } }, updatedAt: null };',
  'const DEF = DEFAULT_WORKFLOW_SETTINGS;',
  'export function normalizeWorkflowSettings(raw) { if (!raw || typeof raw !== "object" || raw.version !== 1) throw new Error("Invalid workflow settings"); return raw; }',
  'export function serializeWorkflowSettingsForDisk(s) { return s; }',
  'export function readWorkflowSettings(ctx) { return fs.existsSync(ctx.workflowSettingsPath) ? JSON.parse(fs.readFileSync(ctx.workflowSettingsPath, "utf8")) : structuredClone(DEF); }',
  'export function readCodexCatalog() { return { defaultProvider: "chatgpt", providers: [] }; }',
  'export function resolveEffectiveCodingRoute() { return { ok: true }; }',
  'export function resolveEffectiveCodexRoute() { return { ok: true }; }'
].join("\n") + "\n";
const STUB_RUNTIME_MOD =
  'import os from "node:os"; import path from "node:path"; export function resolveRuntimeContext(o = {}) { const codexHome = path.resolve(o.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex")); const storeDir = path.resolve(o.storeDir || process.env.MY_WORKFLOW_STORE_DIR || path.join(codexHome, "antigravity-plugin")); const workflowSettingsPath = path.resolve(o.workflowSettingsPath || process.env.MY_WORKFLOW_SETTINGS_PATH || path.join(process.cwd(), "data", "settings.json")); return { codexHome, storeDir, workflowSettingsPath }; }\n';
const STUB_PROVIDERS_MOD = [
  'export async function recoverPendingProviderTx() { return false; }',
  'export function recoverPendingProviderTxLocked() { return false; }',
  'export function migrateLegacyProvidersAndSettingsLocked() { return { migrated: false }; }'
].join("\n") + "\n";

function writeRequiredStagedStubs(stagingDir) {
  const libDir = path.join(stagingDir, "scripts", "lib");
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(libDir, "settings.mjs"), STUB_SETTINGS_MOD, "utf8");
  fs.writeFileSync(path.join(libDir, "runtime-settings.mjs"), STUB_RUNTIME_MOD, "utf8");
  fs.writeFileSync(path.join(libDir, "providers.mjs"), STUB_PROVIDERS_MOD, "utf8");
}

function makeBundleBase64({ version = "0.4.1", files }) {
  const defaultFiles = files || [
    {
      path: "package.json",
      base64: Buffer.from(
        JSON.stringify({ name: "my-workflow-plugin", version, type: "module", dependencies: { zod: "^4.2.0" } })
      ).toString("base64"),
      executable: false
    },
    {
      path: "plugin.json",
      base64: Buffer.from(JSON.stringify({ name: "my-workflow", version })).toString("base64"),
      executable: false
    },
    {
      path: "scripts/lib/settings.mjs",
      base64: Buffer.from(STUB_SETTINGS_MOD).toString("base64"),
      executable: false
    },
    {
      path: "scripts/lib/runtime-settings.mjs",
      base64: Buffer.from(STUB_RUNTIME_MOD).toString("base64"),
      executable: false
    },
    {
      path: "scripts/lib/providers.mjs",
      base64: Buffer.from(STUB_PROVIDERS_MOD).toString("base64"),
      executable: false
    },
    {
      path: "tests/stub.test.mjs",
      base64: Buffer.from(
        'import test from "node:test"; import assert from "node:assert/strict"; import { z } from "zod"; test("stub", () => { assert.equal(z.string().parse("ok"), "ok"); });\n'
      ).toString("base64"),
      executable: false
    }
  ];
  return gzipSync(Buffer.from(JSON.stringify({ version, files: defaultFiles }), "utf8")).toString("base64");
}

function setupCodexModules(configDir, deps = ["zod"]) {
  const nm = path.join(configDir, "plugins", "codex", "node_modules");
  for (const dep of deps) {
    const depDir = path.join(nm, ...dep.split("/"));
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(
      path.join(depDir, "package.json"),
      JSON.stringify({ name: dep, version: "4.2.0", type: "module", main: "index.js" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(depDir, "index.js"),
      "export const z = { string: () => ({ parse: (v) => v }) };\n",
      "utf8"
    );
  }
}

function createPluginFixture(root, { staleUi = false, staleSidecarFile = null, version = "0.4.1" } = {}) {
  fs.mkdirSync(path.join(root, "agents"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.mkdirSync(path.join(root, "skills", "my-workflow"), { recursive: true });
  fs.mkdirSync(path.join(root, "mcp", "dist"), { recursive: true });
  fs.mkdirSync(path.join(root, "mcp", "ui"), { recursive: true });
  fs.mkdirSync(path.join(root, "sidecars", "workflow_panel", "dist"), { recursive: true });
  fs.mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "rules"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "zod"), { recursive: true });

  fs.writeFileSync(path.join(root, "agents", "codex-reviewer.md"), "# reviewer\n");
  writeRequiredStagedStubs(root);
  fs.writeFileSync(path.join(root, "assets", "logo.svg"), "<svg></svg>\n");
  fs.writeFileSync(path.join(root, "skills", "my-workflow", "SKILL.md"), "# skill\n");

  fs.writeFileSync(path.join(root, "plugin.json"), JSON.stringify({ name: "my-workflow", version }));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "my-workflow-plugin", version, type: "module", dependencies: { zod: "^4.2.0" } })
  );
  fs.writeFileSync(
    path.join(root, "package-lock.json"),
    JSON.stringify({
      name: "my-workflow-plugin",
      version,
      lockfileVersion: 3,
      packages: {
        "": { name: "my-workflow-plugin", version, dependencies: { zod: "^4.2.0" } },
        "node_modules/zod": { version: "4.2.0" }
      }
    })
  );
  fs.writeFileSync(path.join(root, "mcp_config.json"), "{}");
  fs.writeFileSync(
    path.join(root, "THIRD_PARTY_NOTICES.md"),
    "# Third-Party Notices\n\n@lobehub/icons-static-svg@1.107.0\nCopyright (c) 2023 LobeHub\n"
  );
  fs.writeFileSync(path.join(root, "rules", "AGENTS.md"), "# base rule\n");
  fs.writeFileSync(path.join(root, "rules", "AGENTS.local.md"), "# local secret\n");
  fs.writeFileSync(path.join(root, "data", "settings.json"), "{}");
  fs.writeFileSync(path.join(root, ".git", "config"), "[core]\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(root, "node_modules", "zod", "index.js"), "");
  fs.writeFileSync(
    path.join(root, "tests", "stub.test.mjs"),
    'import test from "node:test"; test("ok", () => {});\n'
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "scripts", "lib", "file-lock.mjs"),
    path.join(root, "scripts", "lib", "file-lock.mjs")
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "scripts", "lib", "remote-sync-core.mjs"),
    path.join(root, "scripts", "lib", "remote-sync-core.mjs")
  );

  const now = new Date();
  const earlier = new Date(now.getTime() - 10000);
  const later = new Date(now.getTime() + 10000);

  fs.writeFileSync(path.join(root, "mcp", "build-ui.mjs"), "// build\n");
  fs.writeFileSync(path.join(root, "mcp", "ui", "app.js"), "// ui\n");
  fs.writeFileSync(path.join(root, "mcp", "dist", "settings.html"), "<html>settings</html>");
  const sidecarDir = path.join(root, "sidecars", "workflow_panel");
  fs.writeFileSync(
    path.join(sidecarDir, "sidecar.json"),
    JSON.stringify({
      command: "node",
      args: ["main.mjs"],
      has_web_ui: true,
      ui_config: { views: [{ path: "/", entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE", title: "My Workflow" }] }
    })
  );
  fs.writeFileSync(path.join(sidecarDir, "main.mjs"), "// sidecar main\n");
  fs.writeFileSync(
    path.join(sidecarDir, "server-core.mjs"),
    [
      `export const PANEL_VERSION = ${JSON.stringify(version)};`,
      "export function resolveSidecarAppDataDir() { return null; }",
      "export function createSidecarHandlers() { return { handleSnapshot() {}, handleAgentDetail() {}, handleCancelAudit() {} }; }"
    ].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(sidecarDir, "dist", "panel.html"),
    `<!DOCTYPE html><html><head><script src="/preload.js"></script></head><body>panel ${version}</body></html>`
  );

  if (staleUi) {
    fs.utimesSync(path.join(sidecarDir, "dist", "panel.html"), earlier, earlier);
    fs.utimesSync(path.join(root, "mcp", "dist", "settings.html"), earlier, earlier);
    fs.utimesSync(path.join(root, "mcp", "ui", "app.js"), later, later);
  } else {
    fs.utimesSync(path.join(root, "mcp", "ui", "app.js"), earlier, earlier);
    fs.utimesSync(path.join(root, "mcp", "build-ui.mjs"), earlier, earlier);
    fs.utimesSync(path.join(sidecarDir, "sidecar.json"), earlier, earlier);
    fs.utimesSync(path.join(sidecarDir, "main.mjs"), earlier, earlier);
    fs.utimesSync(path.join(sidecarDir, "server-core.mjs"), earlier, earlier);
    fs.utimesSync(path.join(sidecarDir, "dist", "panel.html"), later, later);
    fs.utimesSync(path.join(root, "mcp", "dist", "settings.html"), later, later);
    if (staleSidecarFile) {
      const evenLater = new Date(now.getTime() + 20000);
      fs.utimesSync(path.join(sidecarDir, staleSidecarFile), evenLater, evenLater);
    }
  }
}

test("isExcludedRelPath applies shared exclusion policy", () => {
  for (const excluded of [
    ".git",
    ".git/config",
    ".gitignore",
    "node_modules",
    "node_modules/zod/package.json",
    "data",
    "data/settings.json",
    "rules/AGENTS.local.md",
    "rules/sub.local.dir/nested.md",
    "scripts/foo.local.mjs",
    "state.tmp",
    "chunk.part",
    "state.lock",
    ".DS_Store",
    "Thumbs.db"
  ]) {
    assert.equal(isExcludedRelPath(excluded), true, `Expected excluded: ${excluded}`);
  }

  for (const included of [
    "plugin.json",
    "package.json",
    "rules/AGENTS.md",
    "mcp/dist/settings.html",
    "sidecars/workflow_panel/sidecar.json",
    "sidecars/workflow_panel/dist/panel.html",
    "scripts/lib/remote-sync-core.mjs",
    "tests/sync.test.mjs"
  ]) {
    assert.equal(isExcludedRelPath(included), false, `Expected included: ${included}`);
  }
});

test("validateSyncTarget and parseSyncArgs enforce strict CLI inputs", (t) => {
  assert.equal(validateSyncTarget("user@192.0.2.10"), "user@192.0.2.10");
  assert.equal(validateSyncTarget("build-box.internal"), "build-box.internal");

  for (const bad of ["", "-oProxyCommand=evil", "user@host;rm", "user@host name", "a/b"]) {
    assert.throws(() => validateSyncTarget(bad), /Invalid sync target/);
  }

  assert.deepEqual(
    parseSyncArgs(["--target", "ops@box", "--dry-run", "--skip-remote-test", "--no-enable"], { env: {} }),
    {
      target: "ops@box",
      remoteConfigDir: "~/.gemini/config",
      dryRun: true,
      skipRemoteTest: true,
      enablePlugin: false
    }
  );

  // Precedence: --target > env > data/sync.local.json > throw; remoteConfigDir follows targetSource for local fallback
  const cfgRoot = makeTempDir("mw-sync-args-");
  t.after(() => fs.rmSync(cfgRoot, { recursive: true, force: true }));
  assert.throws(() => parseSyncArgs([], { pluginRoot: cfgRoot, env: {} }), /Missing sync target/);

  fs.mkdirSync(path.join(cfgRoot, "data"), { recursive: true });
  fs.writeFileSync(
    path.join(cfgRoot, "data", "sync.local.json"),
    JSON.stringify({ target: "user@192.0.2.10", remoteConfigDir: "/opt/local-cfg" })
  );
  const fromLocal = parseSyncArgs([], { pluginRoot: cfgRoot, env: {} });
  assert.equal(fromLocal.target, "user@192.0.2.10");
  assert.equal(fromLocal.remoteConfigDir, "/opt/local-cfg");

  const fromEnvTarget = parseSyncArgs([], {
    pluginRoot: cfgRoot,
    env: { MY_WORKFLOW_SYNC_TARGET: "env@192.0.2.11" }
  });
  assert.equal(fromEnvTarget.target, "env@192.0.2.11");
  assert.equal(fromEnvTarget.remoteConfigDir, "~/.gemini/config");

  const fromEnvBoth = parseSyncArgs([], {
    pluginRoot: cfgRoot,
    env: { MY_WORKFLOW_SYNC_TARGET: "env@192.0.2.11", MY_WORKFLOW_REMOTE_CONFIG_DIR: "/opt/env-cfg" }
  });
  assert.equal(fromEnvBoth.target, "env@192.0.2.11");
  assert.equal(fromEnvBoth.remoteConfigDir, "/opt/env-cfg");

  const fromCli = parseSyncArgs(["--target", "cli@192.0.2.12", "--remote-config-dir", "/opt/cli-cfg"], {
    pluginRoot: cfgRoot,
    env: { MY_WORKFLOW_SYNC_TARGET: "env@192.0.2.11", MY_WORKFLOW_REMOTE_CONFIG_DIR: "/opt/env-cfg" }
  });
  assert.equal(fromCli.target, "cli@192.0.2.12");
  assert.equal(fromCli.remoteConfigDir, "/opt/cli-cfg");

  assert.throws(() => parseSyncArgs(["--target"], { env: {} }), /Missing value/);
  assert.throws(() => parseSyncArgs(["--remote-config-dir"], { env: {} }), /Missing value/);
  assert.throws(() => parseSyncArgs(["--unknown"], { env: {} }), /Unknown or unsupported/);
  assert.throws(() => parseSyncArgs(["extra-positional"], { env: {} }), /Unknown or unsupported/);
});

test("collectSyncFiles excludes sensitive files, rejects stale UI bundles, and rejects symlinks", (t) => {
  const realPayload = buildSyncPayload(REPO_ROOT);
  const blockedWinUserRe = new RegExp("30" + "413");
  for (const f of realPayload.files) {
    const text = Buffer.from(f.base64, "base64").toString("utf8");
    assert.equal(blockedWinUserRe.test(text), false, `Hardcoded Windows user path found in ${f.path}`);
  }
  assert.equal(realPayload.files.some((f) => f.path === "rules/AGENTS.local.md"), false);
  assert.equal(realPayload.files.some((f) => f.path === "scripts/lib/severity.mjs"), true);
  const noticesFile = realPayload.files.find((f) => f.path === "THIRD_PARTY_NOTICES.md");
  assert.ok(noticesFile, "Expected THIRD_PARTY_NOTICES.md in sync payload");
  const noticesText = Buffer.from(noticesFile.base64, "base64").toString("utf8");
  assert.ok(noticesText.includes("@lobehub/icons-static-svg@1.107.0"));
  assert.ok(noticesText.includes("Copyright (c) 2023 LobeHub"));
  assert.equal(realPayload.version, "3.2.0");
  assert.equal(realPayload.files.some((f) => f.path === "sidecars/workflow_panel/sidecar.json"), true);
  assert.equal(realPayload.files.some((f) => f.path === "sidecars/workflow_panel/main.mjs"), true);
  assert.equal(realPayload.files.some((f) => f.path === "sidecars/workflow_panel/server-core.mjs"), true);
  assert.equal(realPayload.files.some((f) => f.path === "sidecars/workflow_panel/dist/panel.html"), true);
  assert.equal(realPayload.files.some((f) => f.path === "mcp/dist/settings.html"), true);
  assert.equal(realPayload.files.some((f) => f.path === "mcp/dist/panel.html"), false);

  const missingRootDir = makeTempDir();
  t.after(() => fs.rmSync(missingRootDir, { recursive: true, force: true }));
  createPluginFixture(missingRootDir, { staleUi: false });
  fs.rmSync(path.join(missingRootDir, "skills"), { recursive: true, force: true });
  assert.throws(() => collectSyncFiles(missingRootDir), /ENOENT/);

  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  createPluginFixture(dir, { staleUi: false });
  fs.mkdirSync(path.join(dir, "rules", "sub.local.dir"), { recursive: true });
  fs.writeFileSync(path.join(dir, "rules", "sub.local.dir", "nested.md"), "hidden");

  const files = collectSyncFiles(dir);
  const paths = files.map((f) => f.path);
  assert.ok(paths.includes("plugin.json"));
  assert.ok(paths.includes("rules/AGENTS.md"));
  assert.ok(paths.includes("sidecars/workflow_panel/dist/panel.html"));
  assert.ok(paths.includes("sidecars/workflow_panel/sidecar.json"));
  assert.ok(paths.includes("mcp/dist/settings.html"));
  assert.equal(paths.includes("rules/AGENTS.local.md"), false);
  assert.equal(paths.includes("rules/sub.local.dir/nested.md"), false);
  assert.equal(paths.includes(".git/config"), false);
  assert.equal(paths.includes("data/settings.json"), false);
  assert.equal(paths.includes("node_modules/zod/index.js"), false);
  assert.deepEqual([...paths], [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

  const staleDir = makeTempDir();
  t.after(() => fs.rmSync(staleDir, { recursive: true, force: true }));
  createPluginFixture(staleDir, { staleUi: true });
  assert.throws(() => collectSyncFiles(staleDir), /npm run build:ui/);

  const staleSidecarDir = makeTempDir();
  t.after(() => fs.rmSync(staleSidecarDir, { recursive: true, force: true }));
  createPluginFixture(staleSidecarDir, { staleSidecarFile: "server-core.mjs" });
  assert.throws(() => collectSyncFiles(staleSidecarDir), /Stale UI bundle sidecars\/workflow_panel\/dist\/panel\.html/);

  const symlinkDir = makeTempDir();
  t.after(() => fs.rmSync(symlinkDir, { recursive: true, force: true }));
  createPluginFixture(symlinkDir, { staleUi: false });
  fs.rmSync(path.join(symlinkDir, "assets"), { recursive: true, force: true });
  try {
    fs.symlinkSync(path.join(symlinkDir, "nonexistent-target.md"), path.join(symlinkDir, "assets"));
  } catch (err) {
    if (err?.code === "EPERM") return;
    throw err;
  }
  assert.throws(() => collectSyncFiles(symlinkDir), /Symlinks are not allowed/);
});

test("runSyncCli --dry-run and mocked SSH bootstrap execution", async (t) => {
  const fixture = makeTempDir();
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  createPluginFixture(fixture);

  let sshCalled = false;
  const dry = await runSyncCli(["--dry-run", "--target", "user@192.0.2.10"], {
    pluginRoot: fixture,
    spawnSyncImpl: () => {
      sshCalled = true;
      return { status: 0, stdout: "" };
    }
  });
  assert.equal(sshCalled, false);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.version, "0.4.1");
  assert.ok(dry.filesCount > 0);

  await assert.rejects(
    () =>
      runSyncCli(["--target", "user@192.0.2.10"], {
        pluginRoot: fixture,
        spawnSyncImpl: () => ({ status: 0, stdout: "no result line\n", stderr: "" })
      }),
    /Expected exactly 1 __MW_SYNC_RESULT__/
  );

  await assert.rejects(
    () =>
      runSyncCli(["--target", "user@192.0.2.10"], {
        pluginRoot: fixture,
        spawnSyncImpl: () => ({
          status: 0,
          stdout: '__MW_SYNC_RESULT__{"ok":true}\n__MW_SYNC_RESULT__{"ok":true}\n',
          stderr: ""
        })
      }),
    /Expected exactly 1 __MW_SYNC_RESULT__/
  );

  let capturedArgs = null;
  const okRes = await runSyncCli(["--target", "user@192.0.2.10"], {
    pluginRoot: fixture,
    spawnSyncImpl: (cmd, args) => {
      capturedArgs = [cmd, ...args];
      return { status: 0, stdout: '__MW_SYNC_RESULT__{"ok":true,"version":"0.4.1"}\n', stderr: "" };
    }
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(capturedArgs, [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "--",
    "user@192.0.2.10",
    "node --input-type=module"
  ]);
});

test("buildRemoteBootstrapScript executes end-to-end via node --input-type=module", (t) => {
  const fixture = makeTempDir();
  const remoteConfigDir = makeTempDir();
  t.after(() => {
    fs.rmSync(fixture, { recursive: true, force: true });
    fs.rmSync(remoteConfigDir, { recursive: true, force: true });
  });

  createPluginFixture(fixture);
  setupCodexModules(remoteConfigDir);

  const payload = buildSyncPayload(fixture);
  const script = buildRemoteBootstrapScript({
    fileLockSource: fs.readFileSync(path.join(REPO_ROOT, "scripts", "lib", "file-lock.mjs"), "utf8"),
    syncCoreSource: fs.readFileSync(path.join(REPO_ROOT, "scripts", "lib", "remote-sync-core.mjs"), "utf8"),
    applyArgs: {
      payloadGzBase64: payload.payloadGzBase64,
      remoteConfigDir,
      defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
      enablePlugin: true,
      runTests: true,
      testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
    }
  });

  const res = spawnSync(process.execPath, ["--input-type=module"], {
    input: script,
    encoding: "utf8",
    timeout: 30000
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith("__MW_SYNC_RESULT__"));
  assert.ok(line, "Expected __MW_SYNC_RESULT__ line");
  const parsed = JSON.parse(line.slice("__MW_SYNC_RESULT__".length));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.version, "0.4.1");
  assert.equal(parsed.testsPassed, true);
});

test("applySyncBundle rejects duplicate paths, file/dir collisions, and missing codex deps", async (t) => {
  const configDir = makeTempDir();
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  setupCodexModules(configDir);

  const b64 = (s) => Buffer.from(s).toString("base64");
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({
          files: [
            { path: "a.txt", base64: b64("1"), executable: false },
            { path: "a.txt", base64: b64("2"), executable: false }
          ]
        }),
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false
      }),
    /Duplicate or colliding/
  );

  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({
          files: [
            { path: "a", base64: b64("1"), executable: false },
            { path: "a/b", base64: b64("2"), executable: false }
          ]
        }),
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false
      }),
    /collision/
  );

  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({
          files: [
            { path: "a/b", base64: b64("2"), executable: false },
            { path: "a", base64: b64("1"), executable: false }
          ]
        }),
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false
      }),
    /Duplicate or colliding/
  );

  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({
          version: "0.4.1",
          files: [{ path: "plugin.json", base64: "not-valid-base64!!!", executable: false }]
        }),
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false
      }),
    /Invalid base64/
  );

  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({
          version: "0.4.1",
          files: [{ path: "plugin.json", base64: "e30=", executable: "no" }]
        }),
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false
      }),
    /Invalid sync bundle file entry/
  );

  // Incompatible or missing candidate node_modules falls back to npm ci / npm install and validates deps
  const badDepDir = makeTempDir();
  t.after(() => fs.rmSync(badDepDir, { recursive: true, force: true }));
  setupCodexModules(badDepDir, ["zod"]);
  fs.writeFileSync(
    path.join(badDepDir, "plugins", "codex", "node_modules", "zod", "package.json"),
    JSON.stringify({ name: "zod", version: "3.22.0", main: "index.js" })
  );
  const npmCalls = [];
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({ version: "0.4.1" }),
        remoteConfigDir: badDepDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false,
        runNpmCi: ({ args }) => {
          npmCalls.push(args);
          // Simulate broken install leaving bad version
        }
      }),
    /Provisioned node_modules failed verification/
  );
  assert.deepEqual(npmCalls[0], ["install", "--omit=dev", "--no-audit", "--no-fund"]);

  // Prerelease installed version must NOT satisfy stable ^4.2.0 range
  const preDepDir = makeTempDir();
  t.after(() => fs.rmSync(preDepDir, { recursive: true, force: true }));
  setupCodexModules(preDepDir, ["zod"]);
  fs.writeFileSync(
    path.join(preDepDir, "plugins", "codex", "node_modules", "zod", "package.json"),
    JSON.stringify({ name: "zod", version: "4.3.0-alpha.1", main: "index.js" })
  );
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({ version: "0.4.1" }),
        remoteConfigDir: preDepDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false,
        runNpmCi: () => {
          throw new Error("NPM_FALLBACK_TRIGGERED");
        }
      }),
    /NPM_FALLBACK_TRIGGERED/
  );

  // Missing entrypoint file on disk rejects candidate and triggers fallback
  const brokenEntryDir = makeTempDir();
  t.after(() => fs.rmSync(brokenEntryDir, { recursive: true, force: true }));
  setupCodexModules(brokenEntryDir, ["zod"]);
  fs.rmSync(path.join(brokenEntryDir, "plugins", "codex", "node_modules", "zod", "index.js"));
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({ version: "0.4.1" }),
        remoteConfigDir: brokenEntryDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false,
        runNpmCi: () => {
          throw new Error("NPM_FALLBACK_BROKEN_ENTRY");
        }
      }),
    /NPM_FALLBACK_BROKEN_ENTRY/
  );

  const emptyConfigDir = makeTempDir();
  t.after(() => fs.rmSync(emptyConfigDir, { recursive: true, force: true }));
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({}),
        remoteConfigDir: emptyConfigDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false,
        runNpmCi: () => {
          throw new Error("NPM_FALLBACK_EMPTY");
        }
      }),
    /NPM_FALLBACK_EMPTY/
  );
});

test("applySyncBundle handles first-install, preserves non-settings data and local rules", async (t) => {
  const prevWfEnv = process.env.MY_WORKFLOW_SETTINGS_PATH;
  delete process.env.MY_WORKFLOW_SETTINGS_PATH;
  t.after(() => {
    if (prevWfEnv === undefined) delete process.env.MY_WORKFLOW_SETTINGS_PATH;
    else process.env.MY_WORKFLOW_SETTINGS_PATH = prevWfEnv;
  });
  const configDir = makeTempDir();
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  setupCodexModules(configDir);

  const first = await applySyncBundle({
    payloadGzBase64: makeBundleBase64({ version: "0.4.1" }),
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
  });

  assert.equal(first.ok, true);
  assert.equal(first.settingsAction, "initialized");
  assert.equal(first.pluginEnabled, true);
  assert.equal(first.testsPassed, true);

  const cfgPath = path.join(configDir, "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(cfg.plugins["my-workflow"].enabled, true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
  }

  const liveDir = path.join(configDir, "plugins", "my-workflow");
  const dataDir = path.join(liveDir, "data");
  // Remove settings.json and leave custom data + transient files + local rule to verify preservation
  fs.rmSync(path.join(dataDir, "settings.json"));
  fs.mkdirSync(path.join(dataDir, "workflows"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "workflows", "conv-1.json"), '{"id":"conv-1"}\n');
  fs.chmodSync(path.join(dataDir, "workflows", "conv-1.json"), 0o600);
  fs.writeFileSync(path.join(dataDir, "stale.tmp"), "junk");
  fs.mkdirSync(path.join(dataDir, "stale.lock"), { recursive: true });
  fs.mkdirSync(path.join(liveDir, "rules"), { recursive: true });
  fs.writeFileSync(path.join(liveDir, "rules", "AGENTS.local.md"), "# keep me\n");

  const second = await applySyncBundle({
    payloadGzBase64: makeBundleBase64({ version: "0.4.2" }),
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
  });
  assert.equal(second.settingsAction, "initialized");
  const convFile = path.join(liveDir, "data", "workflows", "conv-1.json");
  assert.equal(fs.readFileSync(convFile, "utf8"), '{"id":"conv-1"}\n');
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(convFile).mode & 0o777, 0o600);
  }
  assert.equal(fs.existsSync(path.join(liveDir, "data", "stale.tmp")), false);
  assert.equal(fs.existsSync(path.join(liveDir, "data", "stale.lock")), false);
  assert.equal(fs.readFileSync(path.join(liveDir, "rules", "AGENTS.local.md"), "utf8"), "# keep me\n");

  const heldLockDir = path.join(liveDir, "data", "settings.lock");
  fs.mkdirSync(heldLockDir, { recursive: true });
  fs.writeFileSync(
    path.join(heldLockDir, "owner.json"),
    JSON.stringify({ pid: process.pid, token: "active-writer", acquiredAt: new Date().toISOString() })
  );
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({ version: "0.4.2-locked" }),
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false
      }),
    /Timed out/
  );
  fs.rmSync(heldLockDir, { recursive: true, force: true });

  // Customize settings.json and ensure third sync preserves it
  const customSettings = { ...DEFAULT_WORKFLOW_SETTINGS, updatedAt: "2026-12-18T00:00:00.000Z" };
  fs.writeFileSync(path.join(liveDir, "data", "settings.json"), JSON.stringify(customSettings, null, 2));
  const third = await applySyncBundle({
    payloadGzBase64: makeBundleBase64({ version: "0.4.3" }),
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
  });
  assert.equal(third.settingsAction, "preserved");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
  }
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(liveDir, "data", "settings.json"), "utf8")).updatedAt,
    "2026-12-18T00:00:00.000Z"
  );

  // Extracting a real collected fixture preserves UI dist mtime >= ui source mtime cleanly
  const srcFixture = makeTempDir();
  const extractTarget = makeTempDir();
  t.after(() => {
    fs.rmSync(srcFixture, { recursive: true, force: true });
    fs.rmSync(extractTarget, { recursive: true, force: true });
  });
  createPluginFixture(srcFixture, { staleUi: false });
  setupCodexModules(extractTarget, ["zod"]);
  const srcPayload = buildSyncPayload(srcFixture);
  const extracted = await applySyncBundle({
    payloadGzBase64: srcPayload.payloadGzBase64,
    remoteConfigDir: extractTarget,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
  });
  assert.equal(extracted.testsPassed, true);
  assert.ok(collectSyncFiles(path.join(extractTarget, "plugins", "my-workflow")).length > 0);
});

test("applySyncBundle serializes concurrent runs via sync lock", async (t) => {
  const configDir = makeTempDir();
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  setupCodexModules(configDir);

  const [r1, r2] = await Promise.all([
    applySyncBundle({
      payloadGzBase64: makeBundleBase64({ version: "0.4.1" }),
      remoteConfigDir: configDir,
      defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
      lockModuleUrl: LOCK_MODULE_URL,
      testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
    }),
    applySyncBundle({
      payloadGzBase64: makeBundleBase64({ version: "0.4.2" }),
      remoteConfigDir: configDir,
      defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
      lockModuleUrl: LOCK_MODULE_URL,
      testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
    })
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(fs.existsSync(path.join(configDir, "plugins", ".my-workflow.staging")), false);
  assert.equal(fs.existsSync(path.join(configDir, "plugins", ".my-workflow.tx.json")), false);
});

test("applySyncBundle recovers interrupted swapping, activating, and committed transactions", async (t) => {
  // 1. Interrupted swapping on first-install (hadLive: false)
  {
    const configDir = makeTempDir();
    t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
    setupCodexModules(configDir);

    const pluginsDir = path.join(configDir, "plugins");
    const txDir = path.join(configDir, ".my-workflow-tx");
    const liveDir = path.join(pluginsDir, "my-workflow");
    fs.mkdirSync(liveDir, { recursive: true });
    fs.mkdirSync(txDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, "partial.txt"), "broken");
    fs.writeFileSync(path.join(configDir, "config.json"), '{"plugins":{"my-workflow":{"enabled":true}}}');
    fs.writeFileSync(path.join(configDir, ".config.json.deadbeef.tmp"), "stale");
    fs.mkdirSync(path.join(txDir, ".my-workflow.staging"), { recursive: true });
    fs.writeFileSync(
      path.join(txDir, ".my-workflow.tx.json"),
      JSON.stringify({
        phase: "swapping",
        hadLive: false,
        enablePlugin: true,
        configExisted: false,
        configMode: 0o600,
        prevConfigRaw: null
      })
    );

    const res = await applySyncBundle({
      payloadGzBase64: makeBundleBase64({ version: "0.4.1" }),
      remoteConfigDir: configDir,
      defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
      lockModuleUrl: LOCK_MODULE_URL,
      enablePlugin: false,
      testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
    });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(liveDir, "partial.txt")), false);
    assert.equal(fs.existsSync(path.join(configDir, "config.json")), false);
    assert.equal(fs.existsSync(path.join(configDir, ".config.json.deadbeef.tmp")), false);
  }

  // 2. Interrupted swapping on upgrade (hadLive: true) & activating
  for (const phase of ["swapping", "activating"]) {
    const configDir = makeTempDir();
    t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
    setupCodexModules(configDir);

    const pluginsDir = path.join(configDir, "plugins");
    const txDir = path.join(configDir, ".my-workflow-tx");
    const liveDir = path.join(pluginsDir, "my-workflow");
    const backupDir = path.join(txDir, ".my-workflow.backup");
    fs.mkdirSync(path.join(backupDir, "data"), { recursive: true });
    fs.writeFileSync(path.join(backupDir, "data", "settings.json"), '{"version":1,"updatedAt":"restored"}\n');
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, "uncommitted.txt"), "bad");
    const prevCfg = '{"plugins":{"other":{"enabled":true}}}\n';
    fs.writeFileSync(path.join(configDir, "config.json"), '{"plugins":{"my-workflow":{"enabled":true}}}');
    fs.writeFileSync(
      path.join(txDir, ".my-workflow.tx.json"),
      JSON.stringify({
        phase,
        hadLive: true,
        enablePlugin: true,
        configExisted: true,
        configMode: 0o600,
        prevConfigRaw: prevCfg
      })
    );

    const res = await applySyncBundle({
      payloadGzBase64: makeBundleBase64({ version: "0.4.5" }),
      remoteConfigDir: configDir,
      defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
      lockModuleUrl: LOCK_MODULE_URL,
      enablePlugin: false,
      testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
    });
    assert.equal(res.ok, true);
    assert.equal(res.settingsAction, "preserved");
    assert.equal(fs.existsSync(path.join(liveDir, "uncommitted.txt")), false);
    assert.equal(fs.readFileSync(path.join(configDir, "config.json"), "utf8"), prevCfg);
  }

  // 2b. Interrupted swapping BEFORE renameSync(livePluginDir, backupDir) (no backupDir): preserves liveDir!
  {
    const configDir = makeTempDir();
    t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
    setupCodexModules(configDir);

    const pluginsDir = path.join(configDir, "plugins");
    const txDir = path.join(configDir, ".my-workflow-tx");
    const liveDir = path.join(pluginsDir, "my-workflow");
    fs.mkdirSync(path.join(liveDir, "data"), { recursive: true });
    fs.mkdirSync(txDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, "data", "settings.json"), '{"version":1,"updatedAt":"never-moved"}\n');
    fs.writeFileSync(
      path.join(txDir, ".my-workflow.tx.json"),
      JSON.stringify({
        phase: "swapping",
        hadLive: true,
        enablePlugin: false,
        configExisted: false,
        configMode: 0o600,
        prevConfigRaw: null
      })
    );
    fs.writeFileSync(path.join(txDir, "..my-workflow.tx.json.dead.tmp"), "junk");

    const res = await applySyncBundle({
      payloadGzBase64: makeBundleBase64({ version: "0.4.5-pre" }),
      remoteConfigDir: configDir,
      defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
      lockModuleUrl: LOCK_MODULE_URL,
      enablePlugin: false,
      testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
    });
    assert.equal(res.ok, true);
    assert.equal(res.settingsAction, "preserved");
    assert.equal(fs.existsSync(path.join(txDir, "..my-workflow.tx.json.dead.tmp")), false);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(liveDir, "data", "settings.json"), "utf8")).updatedAt,
      "never-moved"
    );
  }

  // 3. Interrupted committed phase keeps livePluginDir and cleans leftover staging, backup, + tx
  {
    const configDir = makeTempDir();
    t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
    setupCodexModules(configDir);

    const pluginsDir = path.join(configDir, "plugins");
    const txDir = path.join(configDir, ".my-workflow-tx");
    const liveDir = path.join(pluginsDir, "my-workflow");
    const backupDir = path.join(txDir, ".my-workflow.backup");
    const abandonedStaging = path.join(txDir, ".my-workflow.staging");
    fs.mkdirSync(path.join(liveDir, "data"), { recursive: true });
    fs.writeFileSync(path.join(liveDir, "data", "settings.json"), '{"version":1,"updatedAt":"keep-live"}\n');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, "stale-backup.txt"), "old");
    fs.mkdirSync(abandonedStaging, { recursive: true });
    fs.writeFileSync(path.join(abandonedStaging, "stale-staging.txt"), "old-stage");
    fs.writeFileSync(path.join(txDir, ".my-workflow.tx.json"), JSON.stringify({ phase: "committed" }));

    const res = await applySyncBundle({
      payloadGzBase64: makeBundleBase64({ version: "0.4.6" }),
      remoteConfigDir: configDir,
      defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
      lockModuleUrl: LOCK_MODULE_URL,
      testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
    });
    assert.equal(res.settingsAction, "preserved");
    assert.equal(fs.existsSync(abandonedStaging), false);
    assert.equal(fs.existsSync(backupDir), false);
    assert.equal(fs.existsSync(path.join(txDir, ".my-workflow.tx.json")), false);
    // pluginsDir never receives any transient .my-workflow.* staging/backup/tx/lock entries
    assert.deepEqual(fs.readdirSync(pluginsDir).sort(), ["codex", "my-workflow"]);
  }
});

test("applySyncBundle rolls back cleanly on failing staged test and config.json write error", async (t) => {
  const configDir = makeTempDir();
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
  setupCodexModules(configDir);

  await applySyncBundle({
    payloadGzBase64: makeBundleBase64({ version: "0.4.0" }),
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
  });

  const liveDir = path.join(configDir, "plugins", "my-workflow");
  const cfgPath = path.join(configDir, "config.json");
  const origCfgRaw = fs.readFileSync(cfgPath, "utf8");

  // Failing staged test leaves v0.4.0 live untouched
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({
          version: "0.4.9",
          files: [
            {
              path: "package.json",
              base64: Buffer.from(JSON.stringify({ name: "my-workflow-plugin", version: "0.4.9", type: "module" })).toString(
                "base64"
              ),
              executable: false
            },
            {
              path: "tests/stub.test.mjs",
              base64: Buffer.from('import test from "node:test"; test("fail", () => { throw new Error("boom"); });\n').toString(
                "base64"
              ),
              executable: false
            }
          ]
        }),
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
      }),
    /Staged tests failed/
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "plugin.json"), "utf8")).version, "0.4.0");
  assert.equal(fs.existsSync(path.join(configDir, "plugins", ".my-workflow.staging")), false);

  // config.json write failure during activation rolls back livePluginDir and config.json
  const origRename = fs.renameSync.bind(fs);
  let failedOnce = false;
  const renameMock = mock.method(fs, "renameSync", (src, dst) => {
    if (!failedOnce && path.resolve(dst) === path.resolve(cfgPath)) {
      failedOnce = true;
      throw Object.assign(new Error("EACCES: simulated config write failure"), { code: "EACCES" });
    }
    return origRename(src, dst);
  });

  try {
    await assert.rejects(
      () =>
        applySyncBundle({
          payloadGzBase64: makeBundleBase64({ version: "0.4.9" }),
          remoteConfigDir: configDir,
          defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
          lockModuleUrl: LOCK_MODULE_URL,
          testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
        }),
      /simulated config write failure/
    );
  } finally {
    renameMock.mock.restore();
  }

  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "plugin.json"), "utf8")).version, "0.4.0");
  assert.equal(fs.readFileSync(cfgPath, "utf8"), origCfgRaw);
  assert.equal(fs.existsSync(path.join(configDir, "plugins", ".my-workflow.backup")), false);
  assert.equal(fs.existsSync(path.join(configDir, "plugins", ".my-workflow.tx.json")), false);
  assert.equal(
    fs.readdirSync(configDir).some((name) => name.startsWith(".config.json.") && name.endsWith(".tmp")),
    false
  );
});

test("v1.0.0 sync: pinned package-lock verification, npm ci fallback, real non-symlink node_modules, legacyCodexDisabled & rollback", async (t) => {
  const root = makeTempDir("mw-v1-sync-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pluginsDir = path.join(root, "plugins");
  const livePluginDir = path.join(pluginsDir, "my-workflow");
  const codexNmDir = path.join(pluginsDir, "codex", "node_modules");
  const stagingDir = path.join(root, "staging");
  fs.mkdirSync(livePluginDir, { recursive: true });
  fs.mkdirSync(codexNmDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  const writeModule = (nmRoot, name, version) => {
    const dir = path.join(nmRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, type: "module", main: "index.js" }));
    fs.writeFileSync(path.join(dir, "index.js"), "export const ok = true;\n");
  };

  fs.writeFileSync(
    path.join(stagingDir, "package.json"),
    JSON.stringify({ name: "my-workflow-plugin", version: "1.0.0", type: "module", dependencies: { zod: "^4.2.0" } })
  );
  fs.writeFileSync(
    path.join(stagingDir, "package-lock.json"),
    JSON.stringify({
      name: "my-workflow-plugin",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "my-workflow-plugin", version: "1.0.0", dependencies: { zod: "^4.2.0" } },
        "node_modules/zod": { version: "4.2.0" }
      }
    })
  );

  // 1. Compatible codex/node_modules with matching pinned version copies into real directory without npm ci
  writeModule(codexNmDir, "zod", "4.2.0");
  let ciRan = false;
  const reuseRes = provisionStagedNodeModules({
    pluginsDir,
    livePluginDir,
    stagingDir,
    runNpmCi: () => {
      ciRan = true;
    }
  });
  assert.equal(reuseRes.source, "codex");
  assert.equal(ciRan, false);
  assert.equal(fs.lstatSync(path.join(stagingDir, "node_modules")).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(path.join(stagingDir, "node_modules")).isDirectory(), true);

  // 2. Pinned lockfile mismatch (4.3.0 satisfies ^4.2.0, but lockfile pins 4.2.0!) triggers npm ci --omit=dev --no-audit --no-fund
  fs.rmSync(path.join(stagingDir, "node_modules"), { recursive: true, force: true });
  writeModule(codexNmDir, "zod", "4.3.0");
  let ciArgs = null;
  const ciRes = provisionStagedNodeModules({
    pluginsDir,
    livePluginDir,
    stagingDir,
    runNpmCi: ({ stagingDir: sDir, args }) => {
      ciArgs = args;
      writeModule(path.join(sDir, "node_modules"), "zod", "4.2.0");
    }
  });
  assert.equal(ciRes.source, "npm-ci");
  assert.deepEqual(ciArgs, ["ci", "--omit=dev", "--no-audit", "--no-fund"]);

  // 3. Matching livePluginDir/node_modules (non-symlink) takes priority over mismatched codex
  fs.rmSync(path.join(stagingDir, "node_modules"), { recursive: true, force: true });
  writeModule(path.join(livePluginDir, "node_modules"), "zod", "4.2.0");
  const liveReuseRes = provisionStagedNodeModules({
    pluginsDir,
    livePluginDir,
    stagingDir,
    runNpmCi: () => {
      throw new Error("Should not run npm ci when live node_modules matches");
    }
  });
  assert.equal(liveReuseRes.source, "live");

  // 4. disableLegacyCodex sets plugins.codex.enabled = false and rolls back cleanly on config failure
  const cfgDir = makeTempDir();
  t.after(() => fs.rmSync(cfgDir, { recursive: true, force: true }));
  setupCodexModules(cfgDir);
  const cfgPath = path.join(cfgDir, "config.json");
  const initialCfg = JSON.stringify({ plugins: { codex: { enabled: true }, other: { enabled: true } } }, null, 2) + "\n";
  fs.writeFileSync(cfgPath, initialCfg);

  const lockFileB64 = Buffer.from(
    JSON.stringify({
      name: "my-workflow-plugin",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "my-workflow-plugin", version: "1.0.0", dependencies: { zod: "^4.2.0" } },
        "node_modules/zod": { version: "4.2.0" }
      }
    })
  ).toString("base64");
  const bundleV1 = makeBundleBase64({
    version: "1.0.0",
    files: [
      {
        path: "package.json",
        base64: Buffer.from(
          JSON.stringify({ name: "my-workflow-plugin", version: "1.0.0", type: "module", dependencies: { zod: "^4.2.0" } })
        ).toString("base64"),
        executable: false
      },
      { path: "package-lock.json", base64: lockFileB64, executable: false },
      { path: "plugin.json", base64: Buffer.from(JSON.stringify({ name: "my-workflow", version: "1.0.0" })).toString("base64"), executable: false },
      { path: "scripts/lib/settings.mjs", base64: Buffer.from(STUB_SETTINGS_MOD).toString("base64"), executable: false },
      { path: "scripts/lib/runtime-settings.mjs", base64: Buffer.from(STUB_RUNTIME_MOD).toString("base64"), executable: false },
      { path: "scripts/lib/providers.mjs", base64: Buffer.from(STUB_PROVIDERS_MOD).toString("base64"), executable: false },
      {
        path: "tests/stub.test.mjs",
        base64: Buffer.from('import test from "node:test"; test("ok", () => {});\n').toString("base64"),
        executable: false
      }
    ]
  });

  const syncRes = await applySyncBundle({
    payloadGzBase64: bundleV1,
    remoteConfigDir: cfgDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
  });
  assert.equal(syncRes.legacyCodexDisabled, true);
  assert.equal(fs.lstatSync(path.join(cfgDir, "plugins", "my-workflow", "node_modules")).isSymbolicLink(), false);
  const updatedCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(updatedCfg.plugins["my-workflow"].enabled, true);
  assert.equal(updatedCfg.plugins.codex.enabled, false);
  assert.equal(updatedCfg.plugins.other.enabled, true);

  // Simulated failure during config.json write restores codex.enabled: true
  fs.writeFileSync(cfgPath, initialCfg);
  const origRename = fs.renameSync.bind(fs);
  let tripped = false;
  const renameMock = mock.method(fs, "renameSync", (src, dst) => {
    if (!tripped && path.resolve(dst) === path.resolve(cfgPath)) {
      tripped = true;
      throw Object.assign(new Error("EACCES: config rollback check"), { code: "EACCES" });
    }
    return origRename(src, dst);
  });
  try {
    await assert.rejects(
      () =>
        applySyncBundle({
          payloadGzBase64: bundleV1,
          remoteConfigDir: cfgDir,
          defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
          lockModuleUrl: LOCK_MODULE_URL,
          testFiles: ["tests/stub.test.mjs"],
      verifyMcpHandshake: false
        }),
      /config rollback check/
    );
  } finally {
    renameMock.mock.restore();
  }
  assert.equal(fs.readFileSync(cfgPath, "utf8"), initialCfg);
});

test("v1.0.0 applyLocalActivation preserves data & local rules, converts node_modules to real dir, and rolls back on verification failure", async (t) => {
  const root = makeTempDir("mw-local-act-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stagingDir = path.join(root, "staging");
  const pluginsDir = path.join(root, "plugins");
  const liveDir = path.join(pluginsDir, "my-workflow");

  fs.mkdirSync(path.join(stagingDir, "node_modules", "zod"), { recursive: true });
  fs.mkdirSync(path.join(stagingDir, "rules"), { recursive: true });
  fs.writeFileSync(path.join(stagingDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "1.0.0" }));
  fs.writeFileSync(path.join(stagingDir, "rules", "AGENTS.md"), "# v1.0.0 rule\n");
  fs.writeFileSync(path.join(stagingDir, "node_modules", "zod", "index.js"), "export const z = 1;\n");
  writeRequiredStagedStubs(stagingDir);

  fs.mkdirSync(path.join(liveDir, "data"), { recursive: true });
  fs.mkdirSync(path.join(liveDir, "rules"), { recursive: true });
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "0.4.1" }));
  fs.writeFileSync(path.join(liveDir, "data", "settings.json"), JSON.stringify({ ...DEFAULT_WORKFLOW_SETTINGS, updatedAt: "keep-local" }));
  fs.writeFileSync(path.join(liveDir, "data", "junk.tmp"), "remove");
  fs.writeFileSync(path.join(liveDir, "rules", "AGENTS.local.md"), "# keep local\n");

  // 1. Verification failure rolls back liveDir cleanly to 0.4.1
  await assert.rejects(
    () =>
      applyLocalActivation({
        stagingDir,
        livePluginDir: liveDir,
        txRoot: pluginsDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        verifyFn: async () => {
          throw new Error("LIVE_PROBE_FAILED");
        }
      }),
    /LIVE_PROBE_FAILED/
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "plugin.json"), "utf8")).version, "0.4.1");
  assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow.local-backup")), false);
  assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow.local.tx.json")), false);

  // 2. Successful activation preserves data & local rules and runs verifyFn against liveDir
  let verifiedPath = null;
  const actRes = await applyLocalActivation({
    stagingDir,
    livePluginDir: liveDir,
    txRoot: pluginsDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    verifyFn: async (target) => {
      verifiedPath = target;
      assert.equal(JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8")).version, "1.0.0");
      assert.equal(fs.existsSync(path.join(target, "data", "settings.lock", "owner.json")), true);
      assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow-data.lock", "owner.json")), true);
      const { acquireLock } = await import(LOCK_MODULE_URL);
      await assert.rejects(
        () => acquireLock({ dir: pluginsDir, lockName: ".my-workflow-data.lock", timeoutMs: 80 }),
        /Timed out/
      );
      await assert.rejects(
        () => acquireLock({ dir: path.join(target, "data"), lockName: "settings.lock", timeoutMs: 80 }),
        /Timed out/
      );
    }
  });
  assert.equal(actRes.ok, true);
  assert.equal(actRes.settingsAction, "preserved");
  assert.equal(verifiedPath, path.resolve(liveDir));
  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "data", "settings.json"), "utf8")).updatedAt, "keep-local");
  assert.equal(fs.existsSync(path.join(liveDir, "data", "junk.tmp")), false);
  assert.equal(fs.readFileSync(path.join(liveDir, "rules", "AGENTS.local.md"), "utf8"), "# keep local\n");
  assert.equal(fs.lstatSync(path.join(liveDir, "node_modules")).isSymbolicLink(), false);

  // 3. EBUSY/EPERM on directory rename falls back cleanly to transactional in-place backup/sync & rollback
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "0.4.1" }));
  fs.writeFileSync(path.join(liveDir, "obsolete.txt"), "remove me\n");
  fs.writeFileSync(
    path.join(liveDir, "package.json"),
    JSON.stringify({ name: "my-workflow-plugin", version: "0.4.1" })
  );
  fs.writeFileSync(
    path.join(stagingDir, "package.json"),
    JSON.stringify({ name: "my-workflow-plugin", version: "1.0.0" })
  );
  fs.writeFileSync(path.join(stagingDir, "new-only.txt"), "v1 feature\n");

  const origRename = fs.renameSync;
  const ebusyMock = test.mock.method(fs, "renameSync", (oldPath, newPath) => {
    if (path.resolve(String(oldPath)) === path.resolve(liveDir)) {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return origRename(oldPath, newPath);
  });
  try {
    await assert.rejects(
      () =>
        applyLocalActivation({
          stagingDir,
          livePluginDir: liveDir,
          txRoot: pluginsDir,
          defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
          lockModuleUrl: LOCK_MODULE_URL,
          verifyFn: async () => {
            throw new Error("INPLACE_PROBE_FAILED");
          }
        }),
      /INPLACE_PROBE_FAILED/
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "plugin.json"), "utf8")).version, "0.4.1");
    assert.equal(fs.existsSync(path.join(liveDir, "new-only.txt")), false);
    assert.equal(fs.readFileSync(path.join(liveDir, "obsolete.txt"), "utf8"), "remove me\n");
    assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow.local-backup")), false);
    assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow.local.tx.json")), false);

    const inplaceOk = await applyLocalActivation({
      stagingDir,
      livePluginDir: liveDir,
      txRoot: pluginsDir,
      defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
      lockModuleUrl: LOCK_MODULE_URL,
      verifyFn: async (target) => {
        assert.equal(JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8")).version, "1.0.0");
      }
    });
    assert.equal(inplaceOk.ok, true);
    assert.equal(inplaceOk.settingsAction, "preserved");
    assert.equal(fs.readFileSync(path.join(liveDir, "new-only.txt"), "utf8"), "v1 feature\n");
    assert.equal(fs.existsSync(path.join(liveDir, "obsolete.txt")), false);
    assert.equal(fs.readFileSync(path.join(liveDir, "rules", "AGENTS.local.md"), "utf8"), "# keep local\n");
    assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "data", "settings.json"), "utf8")).updatedAt, "keep-local");
    assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow.local-backup")), false);
    assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow.local.tx.json")), false);
  } finally {
    ebusyMock.mock.restore();
  }
});

test("applyLocalActivation rolls back cleanly on failing runStagedTests, preserves settings.json byte-for-byte, and cleans mw-staged-tests-*", async (t) => {
  const root = makeTempDir("mw-local-staged-fail-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stagingDir = path.join(root, "staging");
  const pluginsDir = path.join(root, "plugins");
  const liveDir = path.join(pluginsDir, "my-workflow");

  fs.mkdirSync(path.join(stagingDir, "rules"), { recursive: true });
  fs.mkdirSync(path.join(stagingDir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(stagingDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "1.0.1" }));
  fs.writeFileSync(
    path.join(stagingDir, "package.json"),
    JSON.stringify({ name: "my-workflow-plugin", version: "1.0.1", type: "module" })
  );
  fs.writeFileSync(path.join(stagingDir, "rules", "AGENTS.md"), "# v1.0.1 rule\n");
  writeRequiredStagedStubs(stagingDir);
  fs.writeFileSync(
    path.join(stagingDir, "tests", "fail.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import test from "node:test";',
      'test("staged fail", () => {',
      '  assert.equal(process.env.MY_WORKFLOW_BRAIN_ROOT, undefined);',
      '  assert.equal(process.env.MY_WORKFLOW_STORE_DIR, undefined);',
      '  assert.ok(path.basename(path.dirname(process.env.ANTIGRAVITY_APP_DATA_DIR)).startsWith("mw-staged-tests-"));',
      '  assert.ok(path.basename(path.dirname(path.dirname(process.env.MY_WORKFLOW_SETTINGS_PATH))).startsWith("mw-staged-tests-"));',
      '  fs.writeFileSync(process.env.MY_WORKFLOW_SETTINGS_PATH, "MUTATED_IN_SANDBOX");',
      '  throw new Error("staged test boom");',
      "});",
      ""
    ].join("\n")
  );

  fs.mkdirSync(path.join(liveDir, "data"), { recursive: true });
  fs.mkdirSync(path.join(liveDir, "rules"), { recursive: true });
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "1.0.0" }));
  fs.writeFileSync(path.join(liveDir, "rules", "AGENTS.md"), "# live rule\n");
  const settingsBytes = Buffer.from(
    JSON.stringify({ ...DEFAULT_WORKFLOW_SETTINGS, updatedAt: "2026-12-18T12:34:56.789Z" }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(liveDir, "data", "settings.json"), settingsBytes);

  const beforeStagedTmp = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("mw-staged-tests-")));
  await assert.rejects(
    () =>
      applyLocalActivation({
        stagingDir,
        livePluginDir: liveDir,
        txRoot: pluginsDir,
        testFiles: ["tests/fail.test.mjs"],
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL
      }),
    /Staged tests failed/
  );

  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "plugin.json"), "utf8")).version, "1.0.0");
  assert.equal(fs.readFileSync(path.join(liveDir, "rules", "AGENTS.md"), "utf8"), "# live rule\n");
  assert.equal(Buffer.compare(fs.readFileSync(path.join(liveDir, "data", "settings.json")), settingsBytes), 0);
  assert.equal(fs.existsSync(path.join(liveDir, "data", "settings.lock")), false);
  assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow.local-backup")), false);
  assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow.local.tx.json")), false);
  const leakedTmp = fs
    .readdirSync(os.tmpdir())
    .filter((n) => n.startsWith("mw-staged-tests-") && !beforeStagedTmp.has(n));
  assert.deepEqual(leakedTmp, []);
});

test("v1.3.0 applyLocalActivation rejects corrupt staged settings.json before swap without modifying live dir", async (t) => {
  const root = makeTempDir("mw-v13-local-val-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stagingDir = path.join(root, "staging");
  const pluginsDir = path.join(root, "plugins");
  const liveDir = path.join(pluginsDir, "my-workflow");

  fs.mkdirSync(path.join(stagingDir, "scripts", "lib"), { recursive: true });
  for (const f of ["settings.mjs", "providers.mjs", "transport.mjs", "model-capabilities.mjs", "runtime-settings.mjs", "file-lock.mjs", "win-job.mjs", "codex.mjs"]) {
    fs.copyFileSync(
      path.join(REPO_ROOT, "scripts", "lib", f),
      path.join(stagingDir, "scripts", "lib", f)
    );
  }
  fs.writeFileSync(path.join(stagingDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "1.3.0" }));
  fs.writeFileSync(path.join(stagingDir, "package.json"), JSON.stringify({ name: "my-workflow-plugin", version: "1.3.0", type: "module" }));

  fs.mkdirSync(path.join(liveDir, "data"), { recursive: true });
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "1.2.0" }));
  const invalidSettings = JSON.stringify({
    version: 1,
    reviewPolicies: { plan: "converge_5", code: "converge_5" },
    swarm: { workerModel: "inherit", workerEffort: "bogus" },
    codexOverrides: {
      plan: { provider: "follow", model: "follow", effort: "follow" },
      code: { provider: "follow", model: "follow", effort: "follow" }
    }
  });
  fs.writeFileSync(path.join(liveDir, "data", "settings.json"), invalidSettings);

  await assert.rejects(
    () =>
      applyLocalActivation({
        stagingDir,
        livePluginDir: liveDir,
        txRoot: pluginsDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL
      }),
    /swarm\.workerEffort/
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "plugin.json"), "utf8")).version, "1.2.0");
  assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow-data.lock")), false);
  assert.equal(fs.existsSync(path.join(liveDir, "data", "settings.lock")), false);
});

test("v1.3.0 applySyncBundle recovers pending provider.tx.json before dataGuardLock and isolates settings validation", async (t) => {
  const root = makeTempDir("mw-v13-sync-tx-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, "config");
  const pluginsDir = path.join(configDir, "plugins");
  const liveDir = path.join(pluginsDir, "my-workflow");
  const storeDir = path.join(root, "store");
  const prevStoreEnv = process.env.MY_WORKFLOW_STORE_DIR;
  const prevWfEnv = process.env.MY_WORKFLOW_SETTINGS_PATH;
  process.env.MY_WORKFLOW_STORE_DIR = storeDir;
  delete process.env.MY_WORKFLOW_SETTINGS_PATH;
  t.after(() => {
    if (prevStoreEnv === undefined) delete process.env.MY_WORKFLOW_STORE_DIR;
    else process.env.MY_WORKFLOW_STORE_DIR = prevStoreEnv;
    if (prevWfEnv === undefined) delete process.env.MY_WORKFLOW_SETTINGS_PATH;
    else process.env.MY_WORKFLOW_SETTINGS_PATH = prevWfEnv;
  });

  setupCodexModules(configDir);
  fs.mkdirSync(path.join(liveDir, "data"), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "1.2.0" }));
  fs.writeFileSync(path.join(liveDir, "data", "settings.json"), JSON.stringify(DEFAULT_WORKFLOW_SETTINGS));

  const txSettings = {
    ...DEFAULT_WORKFLOW_SETTINGS,
    updatedAt: "2026-12-19T12:00:00.000Z"
  };
  fs.writeFileSync(
    path.join(storeDir, "provider.tx.json"),
    JSON.stringify({
      version: 1,
      phase: "applying",
      targetId: "test-prov",
      nextSettings: txSettings,
      nextProviders: {
        version: 1,
        defaultProvider: "chatgpt",
        providers: [
          {
            id: "chatgpt",
            label: "ChatGPT",
            aliases: ["pro"],
            auth: "chatgpt_oauth",
            baseUrl: null,
            wireApi: null,
            models: [{ alias: "sol", id: "gpt-6.2-sol", effort: "high" }]
          }
        ]
      },
      nextCredentials: {}
    })
  );

  const libFiles = ["settings.mjs", "providers.mjs", "transport.mjs", "model-capabilities.mjs", "runtime-settings.mjs", "file-lock.mjs", "win-job.mjs", "codex.mjs"].map(
    (name) => ({
      path: `scripts/lib/${name}`,
      base64: fs.readFileSync(path.join(REPO_ROOT, "scripts", "lib", name)).toString("base64"),
      executable: false
    })
  );
  const res = await applySyncBundle({
    payloadGzBase64: makeBundleBase64({
      version: "1.3.0",
      files: [
        {
          path: "package.json",
          base64: Buffer.from(
            JSON.stringify({ name: "my-workflow-plugin", version: "1.3.0", type: "module", dependencies: { zod: "^4.2.0" } })
          ).toString("base64"),
          executable: false
        },
        {
          path: "plugin.json",
          base64: Buffer.from(JSON.stringify({ name: "my-workflow", version: "1.3.0" })).toString("base64"),
          executable: false
        },
        ...libFiles
      ]
    }),
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    runTests: false,
    verifyMcpHandshake: false
  });
  assert.equal(res.ok, true);
  assert.equal(res.version, "1.3.0");
  assert.equal(fs.existsSync(path.join(storeDir, "provider.tx.json")), false);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(liveDir, "data", "settings.json"), "utf8")).updatedAt,
    "2026-12-19T12:00:00.000Z"
  );
  assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow-data.lock")), false);
});

test("v2.0.0 rollbackTransaction restores contents AND file absence (removes newly created providers.json & post-upgrade provider.tx.json) and fails deploy on invalid route", async (t) => {
  const root = makeTempDir("mw-v20-sync-rb-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, "config");
  const pluginsDir = path.join(configDir, "plugins");
  const liveDir = path.join(pluginsDir, "my-workflow");
  const backupDir = path.join(pluginsDir, ".my-workflow.backup");
  const extBackupDir = path.join(pluginsDir, ".my-workflow.ext-backup");
  const txPath = path.join(pluginsDir, ".my-workflow.tx.json");
  const storeDir = path.join(root, "store");
  const wfSettingsPath = path.join(liveDir, "data", "settings.json");

  fs.mkdirSync(path.dirname(wfSettingsPath), { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(extBackupDir, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  // Original live plugin + workflow settings existed; providers.json, runtime settings.json, and provider.tx.json did NOT exist
  fs.writeFileSync(path.join(backupDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "1.3.0" }));
  fs.writeFileSync(path.join(extBackupDir, "workflow-settings.json"), JSON.stringify({ version: 1, marker: "orig" }));

  // Simulate post-swap state with mutated workflow settings + newly created providers.json + runtime settings.json + post-upgrade provider.tx.json
  fs.mkdirSync(liveDir, { recursive: true });
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "2.0.0" }));
  fs.writeFileSync(wfSettingsPath, JSON.stringify({ version: 1, marker: "mutated" }));
  fs.writeFileSync(path.join(storeDir, "providers.json"), JSON.stringify({ version: 2 }));
  fs.writeFileSync(path.join(storeDir, "settings.json"), JSON.stringify({ defaultEffort: "low" }));
  fs.writeFileSync(path.join(storeDir, "provider.tx.json"), JSON.stringify({ version: 1, phase: "applying" }));

  const tx = {
    phase: "verifying",
    hadLive: true,
    enablePlugin: false,
    extBackupDir,
    storeDir,
    workflowSettingsPath: wfSettingsPath,
    existedWorkflowSettings: true,
    existedProviders: false,
    existedRuntimeSettings: false,
    existedProviderTx: false
  };
  fs.writeFileSync(txPath, JSON.stringify(tx));

  rollbackTransaction({ configPath: null, livePluginDir: liveDir, backupDir, extBackupDir, txPath, tx });

  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "plugin.json"), "utf8")).version, "1.3.0");
  assert.equal(JSON.parse(fs.readFileSync(wfSettingsPath, "utf8")).marker, "orig");
  assert.equal(fs.existsSync(path.join(storeDir, "providers.json")), false);
  assert.equal(fs.existsSync(path.join(storeDir, "settings.json")), false);
  assert.equal(fs.existsSync(path.join(storeDir, "provider.tx.json")), false);
  assert.equal(fs.existsSync(extBackupDir), false);
  assert.equal(fs.existsSync(backupDir), false);
  assert.equal(fs.existsSync(txPath), false);

  // Deployment MUST fail cleanly pre-swap when an existing route returns ok: false after dry migration
  const prevStoreEnv = process.env.MY_WORKFLOW_STORE_DIR;
  const prevWfEnv = process.env.MY_WORKFLOW_SETTINGS_PATH;
  process.env.MY_WORKFLOW_STORE_DIR = storeDir;
  delete process.env.MY_WORKFLOW_SETTINGS_PATH;
  t.after(() => {
    if (prevStoreEnv === undefined) delete process.env.MY_WORKFLOW_STORE_DIR;
    else process.env.MY_WORKFLOW_STORE_DIR = prevStoreEnv;
    if (prevWfEnv === undefined) delete process.env.MY_WORKFLOW_SETTINGS_PATH;
    else process.env.MY_WORKFLOW_SETTINGS_PATH = prevWfEnv;
  });
  setupCodexModules(configDir);
  fs.mkdirSync(path.join(liveDir, "data"), { recursive: true });
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "1.3.0" }));
  fs.writeFileSync(
    wfSettingsPath,
    JSON.stringify({
      version: 1,
      reviewPolicies: { plan: "converge_5", code: "converge_5" },
      swarm: { workerModel: "provider:ghost/m1" },
      codexOverrides: {
        plan: { provider: "follow", model: "follow", effort: "follow" },
        code: { provider: "follow", model: "follow", effort: "follow" }
      },
      updatedAt: null
    })
  );
  const libFiles = ["settings.mjs", "providers.mjs", "transport.mjs", "model-capabilities.mjs", "runtime-settings.mjs", "file-lock.mjs", "win-job.mjs", "codex.mjs"].map(
    (name) => ({
      path: `scripts/lib/${name}`,
      base64: fs.readFileSync(path.join(REPO_ROOT, "scripts", "lib", name)).toString("base64"),
      executable: false
    })
  );
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({
          version: "2.0.0",
          files: [
            {
              path: "package.json",
              base64: Buffer.from(
                JSON.stringify({ name: "my-workflow-plugin", version: "2.0.0", type: "module", dependencies: { zod: "^4.2.0" } })
              ).toString("base64"),
              executable: false
            },
            {
              path: "plugin.json",
              base64: Buffer.from(JSON.stringify({ name: "my-workflow", version: "2.0.0" })).toString("base64"),
              executable: false
            },
            ...libFiles
          ]
        }),
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false,
        verifyMcpHandshake: false
      }),
    /coding route invalid/
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "plugin.json"), "utf8")).version, "1.3.0");
  assert.equal(fs.existsSync(path.join(storeDir, "providers.lock")), false);
  assert.equal(fs.existsSync(path.join(pluginsDir, ".my-workflow-data.lock")), false);
});

test("v2.1.0 detectRunningMcpPids (read-only) and sync-remote stderr restart notice with pure JSON stdout", async (t) => {
  const prevWfEnv = process.env.MY_WORKFLOW_SETTINGS_PATH;
  t.after(() => {
    if (prevWfEnv === undefined) delete process.env.MY_WORKFLOW_SETTINGS_PATH;
    else process.env.MY_WORKFLOW_SETTINGS_PATH = prevWfEnv;
  });

  const liveDir = "/opt/config/plugins/my-workflow";
  const serverPath = `${liveDir}/mcp/server.mjs`;

  // win32 returns [] without calling ps
  let psCalled = false;
  assert.deepEqual(
    detectRunningMcpPids(liveDir, {
      platform: "win32",
      execSyncFn: () => {
        psCalled = true;
        return { status: 0, stdout: "" };
      }
    }),
    []
  );
  assert.equal(psCalled, false);

  // POSIX filters currentPid, partial-path siblings, suffixes, and unrelated processes
  const samplePs = [
    `1001 node ${serverPath}`,
    `4242 node ${serverPath}`,
    `4243 node "${serverPath}" --flag`,
    `4244 node /opt/config/plugins/my-workflow-other/mcp/server.mjs`,
    `4245 node ${serverPath}.bak`,
    `4246 grep server.mjs`
  ].join("\n");
  assert.deepEqual(
    detectRunningMcpPids(liveDir, {
      currentPid: 1001,
      platform: "linux",
      execSyncFn: () => ({ status: 0, stdout: samplePs })
    }),
    [4242, 4243]
  );

  // ps error returns null explicitly so caller knows enumeration failed
  assert.equal(
    detectRunningMcpPids(liveDir, {
      platform: "linux",
      execSyncFn: () => ({ status: 1, stdout: "" })
    }),
    null
  );

  // applySyncBundle returns runningMcpPids array
  const fixture = makeTempDir("mw-v21-sync-fix-");
  const configDir = makeTempDir("mw-v21-sync-cfg-");
  t.after(() => {
    fs.rmSync(fixture, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  createPluginFixture(fixture);
  setupCodexModules(configDir);
  delete process.env.MY_WORKFLOW_SETTINGS_PATH;
  const payload = buildSyncPayload(fixture);
  const syncRes = await applySyncBundle({
    payloadGzBase64: payload.payloadGzBase64,
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    runTests: false,
    verifyMcpHandshake: false
  });
  assert.ok(Array.isArray(syncRes.runningMcpPids));
  assert.ok(Array.isArray(syncRes.runningSidecarPids));
  assert.equal(typeof syncRes.reloadRequired, "boolean");

  // sync-remote.mjs CLI emits pure JSON on stdout and restart warning on stderr when runningMcpPids is non-empty
  const preloadPath = path.join(fixture, "mock-ssh-preload.mjs");
  fs.writeFileSync(
    preloadPath,
    [
      'import cp from "node:child_process";',
      'import { syncBuiltinESMExports } from "node:module";',
      'const orig = cp.spawnSync;',
      'cp.spawnSync = (cmd, args, opts) => {',
      '  if (cmd === "ssh") {',
      '    return { status: 0, stdout: \'__MW_SYNC_RESULT__{"ok":true,"version":"2.5.0","runningMcpPids":[4242,4243],"runningSidecarPids":[5151],"reloadRequired":true}\\n\', stderr: "" };',
      '  }',
      '  return orig(cmd, args, opts);',
      '};',
      'syncBuiltinESMExports();'
    ].join("\n"),
    "utf8"
  );
  const cli = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(preloadPath).href, path.join(REPO_ROOT, "scripts", "sync-remote.mjs"), "--target", "user@192.0.2.10"],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000
    }
  );
  assert.equal(cli.status, 0, cli.stderr);
  const parsedStdout = JSON.parse(cli.stdout);
  assert.equal(parsedStdout.ok, true);
  assert.deepEqual(parsedStdout.runningMcpPids, [4242, 4243]);
  assert.deepEqual(parsedStdout.runningSidecarPids, [5151]);
  assert.equal(parsedStdout.reloadRequired, true);
  assert.match(cli.stderr, /4242, 4243/);
  assert.match(cli.stderr, /5151/);
  assert.match(cli.stderr, /Reload pending/i);
  assert.match(cli.stderr, /Restart Antigravity/i);
});

test("v3.0.0 sync: EXPECTED_MCP_TOOL_COUNT=14, sidecar post-swap verification & rollback, detectRunningSidecarPids, and reloadRequired", async (t) => {
  assert.equal(EXPECTED_MCP_TOOL_COUNT, 14);

  // 1. detectRunningSidecarPids matches absolute AND manifest-relative ("node main.mjs") sidecar processes on POSIX,
  // returns [] on win32, and returns null explicitly when ps enumeration fails
  const liveDir = "/opt/config/plugins/my-workflow";
  const mockSidecarDir = "/opt/config/plugins/my-workflow/sidecars/workflow_panel";
  const sidecarMain = `${mockSidecarDir}/main.mjs`;
  let psCalled = false;
  assert.deepEqual(
    detectRunningSidecarPids(liveDir, {
      platform: "win32",
      execSyncFn: () => {
        psCalled = true;
        return { status: 0, stdout: "" };
      }
    }),
    []
  );
  assert.equal(psCalled, false);

  const samplePs = [
    `1001 node ${sidecarMain}`,
    `5201 node ${sidecarMain}`,
    `5202 node "${sidecarMain}" --port=0`,
    `5203 node /opt/config/plugins/my-workflow-other/sidecars/workflow_panel/main.mjs`,
    `5204 node ${sidecarMain}.bak`,
    `5205 grep main.mjs`,
    `5206 node main.mjs`,
    `5207 node ./main.mjs`,
    `5208 node main.mjs`
  ].join("\n");
  const cwdByPid = {
    5206: mockSidecarDir,
    5207: mockSidecarDir,
    5208: "/opt/config/plugins/other-plugin/sidecars/other"
  };
  assert.deepEqual(
    detectRunningSidecarPids(liveDir, {
      currentPid: 1001,
      platform: "linux",
      execSyncFn: () => ({ status: 0, stdout: samplePs }),
      readlinkSyncFn: (p) => {
        const m = /^\/proc\/(\d+)\/cwd$/.exec(p);
        const cwd = m ? cwdByPid[Number(m[1])] : null;
        if (!cwd) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return cwd;
      }
    }),
    [5201, 5202, 5206, 5207]
  );
  assert.equal(
    detectRunningSidecarPids(liveDir, {
      platform: "linux",
      execSyncFn: () => ({ status: 1, stdout: "" })
    }),
    null
  );

  // EACCES on /proc/<pid>/cwd propagates inspection failure as null (never silently discarded as [])
  assert.equal(
    detectRunningSidecarPids(liveDir, {
      currentPid: 1001,
      platform: "linux",
      execSyncFn: () => ({ status: 0, stdout: "6101 node main.mjs\n" }),
      readlinkSyncFn: () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
    }),
    null
  );

  // 1b. Pre-swap relative Sidecar surviving directory rename/removal is still caught via pre-swap PID + liveness check
  const swapFixture = makeTempDir("mw-v24-swap-pid-fix-");
  const swapCfg = makeTempDir("mw-v24-swap-pid-cfg-");
  t.after(() => {
    fs.rmSync(swapFixture, { recursive: true, force: true });
    fs.rmSync(swapCfg, { recursive: true, force: true });
  });
  createPluginFixture(swapFixture);
  setupCodexModules(swapCfg);
  const swapPayload = buildSyncPayload(swapFixture);
  // Seed existing live plugin directory so hadLive === true
  await applySyncBundle({
    payloadGzBase64: swapPayload.payloadGzBase64,
    remoteConfigDir: swapCfg,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    runTests: false,
    verifyMcpHandshake: false,
    verifySidecar: false
  });
  const liveSwapSidecarDir = path.join(swapCfg, "plugins", "my-workflow", "sidecars", "workflow_panel");
  let swapCwdCalls = 0;
  const survivorRes = await applySyncBundle({
    payloadGzBase64: swapPayload.payloadGzBase64,
    remoteConfigDir: swapCfg,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    runTests: false,
    verifyMcpHandshake: false,
    verifySidecar: true,
    processCheckOpts: {
      platform: "linux",
      currentPid: 1001,
      execSyncFn: () => ({ status: 0, stdout: "7777 node main.mjs\n" }),
      readlinkSyncFn: () => {
        swapCwdCalls += 1;
        // Pre-swap scan sees live dir; post-swap scan sees deleted backup inode (missed by post-swap alone!)
        return swapCwdCalls <= 1 ? liveSwapSidecarDir : `${liveSwapSidecarDir}.backup (deleted)`;
      },
      isPidAliveFn: (pid) => pid === 7777
    }
  });
  assert.deepEqual(survivorRes.runningSidecarPids, [7777]);
  assert.equal(survivorRes.processCheckFailed, false);
  assert.equal(survivorRes.reloadRequired, true);

  // 1c. Repeated sync detects Sidecar still running out of a PREVIOUS deleted .my-workflow.backup-* directory
  const deletedBackupCwd = path.join(
    swapCfg,
    "plugins",
    ".my-workflow.backup-20261220-999",
    "sidecars",
    "workflow_panel"
  );
  const repeatedRes = await applySyncBundle({
    payloadGzBase64: swapPayload.payloadGzBase64,
    remoteConfigDir: swapCfg,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    runTests: false,
    verifyMcpHandshake: false,
    verifySidecar: true,
    processCheckOpts: {
      platform: "linux",
      currentPid: 1001,
      execSyncFn: () => ({ status: 0, stdout: "8888 node main.mjs\n" }),
      readlinkSyncFn: () => `${deletedBackupCwd} (deleted)`,
      isPidAliveFn: (pid) => pid === 8888
    }
  });
  assert.deepEqual(repeatedRes.runningSidecarPids, [8888]);
  assert.equal(repeatedRes.processCheckFailed, false);
  assert.equal(repeatedRes.reloadRequired, true);

  // 1d. Post-commit realpathSync I/O failure returns ok:true with processCheckFailed:true (never aborts committed result)
  const ioFailRes = await applySyncBundle({
    payloadGzBase64: swapPayload.payloadGzBase64,
    remoteConfigDir: swapCfg,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    runTests: false,
    verifyMcpHandshake: false,
    verifySidecar: true,
    processCheckOpts: {
      platform: "linux",
      currentPid: 1001,
      existsSyncFn: () => true,
      realpathSyncFn: () => {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
    }
  });
  assert.equal(ioFailRes.ok, true);
  assert.equal(ioFailRes.processCheckFailed, true);
  assert.equal(ioFailRes.reloadRequired, true);

  // 2. applySyncBundle verifies sidecar post-swap and returns sidecarCheck + reloadRequired
  const fixture = makeTempDir("mw-v24-sync-fix-");
  const configDir = makeTempDir("mw-v24-sync-cfg-");
  t.after(() => {
    fs.rmSync(fixture, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  createPluginFixture(fixture);
  setupCodexModules(configDir);
  const prevWfEnv = process.env.MY_WORKFLOW_SETTINGS_PATH;
  delete process.env.MY_WORKFLOW_SETTINGS_PATH;
  t.after(() => {
    if (prevWfEnv === undefined) delete process.env.MY_WORKFLOW_SETTINGS_PATH;
    else process.env.MY_WORKFLOW_SETTINGS_PATH = prevWfEnv;
  });

  const payload = buildSyncPayload(fixture);
  const okRes = await applySyncBundle({
    payloadGzBase64: payload.payloadGzBase64,
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    runTests: false,
    verifyMcpHandshake: false,
    verifySidecar: true
  });
  assert.deepEqual(okRes.sidecarCheck, {
    ok: true,
    id: "my-workflow/workflow_panel",
    entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
    version: "0.4.1"
  });
  assert.equal(okRes.reloadRequired, okRes.runningMcpPids.length > 0 || okRes.runningSidecarPids.length > 0);

  // 3. verifySidecarBundle catches missing /preload.js, bad entrypoint, and missing exports; applySyncBundle rolls back
  const sidecarDir = path.join(fixture, "sidecars", "workflow_panel");
  const livePluginDir = path.join(configDir, "plugins", "my-workflow");
  assert.deepEqual(await verifySidecarBundle(livePluginDir, "0.4.1"), {
    ok: true,
    id: "my-workflow/workflow_panel",
    entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
    version: "0.4.1"
  });

  // Corrupt sidecar bundle HTML (drop /preload.js) and assert rollback preserves prior version
  fs.writeFileSync(path.join(fixture, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "0.4.9" }));
  fs.writeFileSync(path.join(sidecarDir, "dist", "panel.html"), "<html><body>missing preload</body></html>");
  const badHtmlPayload = buildSyncPayload(fixture);
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: badHtmlPayload.payloadGzBase64,
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false,
        verifyMcpHandshake: false,
        verifySidecar: true
      }),
    /preload\.js/
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(livePluginDir, "plugin.json"), "utf8")).version, "0.4.1");

  // Bad entrypoint & missing export checks directly against verifySidecarBundle
  const badEntryDir = makeTempDir("mw-v24-bad-entry-");
  t.after(() => fs.rmSync(badEntryDir, { recursive: true, force: true }));
  createPluginFixture(badEntryDir);
  fs.writeFileSync(
    path.join(badEntryDir, "sidecars", "workflow_panel", "sidecar.json"),
    JSON.stringify({ has_web_ui: true, ui_config: { views: [{ path: "/", entrypoint: "SIDECAR_UI_ENTRYPOINT_GLOBAL" }] } })
  );
  await assert.rejects(() => verifySidecarBundle(badEntryDir, "0.4.1"), /SIDECAR_UI_ENTRYPOINT_AUX_PANE/);

  createPluginFixture(badEntryDir);
  fs.writeFileSync(
    path.join(badEntryDir, "sidecars", "workflow_panel", "server-core.mjs"),
    "export function wrongExport() {}\n"
  );
  await assert.rejects(() => verifySidecarBundle(badEntryDir, "0.4.1"), /createSidecarHandlers/);
});

test("v2.5.0 verifySidecarBundle enforces expectedVersion, panel.html version literal, PANEL_VERSION, and handleCancelAudit", async (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"));
  const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  assert.equal(pkg.version, "3.2.0");
  assert.equal(lock.version, "3.2.0");
  assert.equal(lock.packages[""].version, "3.2.0");
  assert.equal(plugin.version, "3.2.0");

  const validDir = makeTempDir("mw-v25-verify-");
  t.after(() => fs.rmSync(validDir, { recursive: true, force: true }));
  createPluginFixture(validDir, { version: "2.5.0" });

  // Missing / empty expectedVersion must throw
  await assert.rejects(() => verifySidecarBundle(validDir), /expectedVersion/);
  await assert.rejects(() => verifySidecarBundle(validDir, ""), /expectedVersion/);
  await assert.rejects(() => verifySidecarBundle(validDir, "   "), /expectedVersion/);

  // Valid v2.5.0 passes
  assert.deepEqual(await verifySidecarBundle(validDir, "2.5.0"), {
    ok: true,
    id: "my-workflow/workflow_panel",
    entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
    version: "2.5.0"
  });

  // Missing compiled version string in panel.html fails
  const sidecarDir = path.join(validDir, "sidecars", "workflow_panel");
  fs.writeFileSync(
    path.join(sidecarDir, "dist", "panel.html"),
    '<!DOCTYPE html><html><head><script src="/preload.js"></script></head><body>panel 2.4.0</body></html>'
  );
  await assert.rejects(() => verifySidecarBundle(validDir, "2.5.0"), /compiled client version "2\.5\.0"/);

  // PANEL_VERSION mismatch fails
  createPluginFixture(validDir, { version: "2.5.0" });
  fs.writeFileSync(
    path.join(sidecarDir, "server-core.mjs"),
    [
      'export const PANEL_VERSION = "2.4.0";',
      "export function resolveSidecarAppDataDir() { return null; }",
      "export function createSidecarHandlers() { return { handleSnapshot() {}, handleAgentDetail() {}, handleCancelAudit() {} }; }"
    ].join("\n") + "\n"
  );
  await assert.rejects(() => verifySidecarBundle(validDir, "2.5.0"), /PANEL_VERSION mismatch/);

  // Missing handleCancelAudit on instantiated handlers fails
  createPluginFixture(validDir, { version: "2.5.0" });
  fs.writeFileSync(
    path.join(sidecarDir, "server-core.mjs"),
    [
      'export const PANEL_VERSION = "2.5.0";',
      "export function resolveSidecarAppDataDir() { return null; }",
      "export function createSidecarHandlers() { return { handleSnapshot() {}, handleAgentDetail() {} }; }"
    ].join("\n") + "\n"
  );
  await assert.rejects(() => verifySidecarBundle(validDir, "2.5.0"), /handleCancelAudit/);

  // applySyncBundle passes bundle.version and rolls back on PANEL_VERSION mismatch
  const cfgDir = makeTempDir("mw-v25-rb-cfg-");
  const prevFixture = makeTempDir("mw-v25-rb-prev-");
  const badFixture = makeTempDir("mw-v25-rb-bad-");
  t.after(() => {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(prevFixture, { recursive: true, force: true });
    fs.rmSync(badFixture, { recursive: true, force: true });
  });
  setupCodexModules(cfgDir);
  createPluginFixture(prevFixture, { version: "2.4.0" });
  createPluginFixture(badFixture, { version: "2.5.0" });
  fs.writeFileSync(
    path.join(badFixture, "sidecars", "workflow_panel", "server-core.mjs"),
    [
      'export const PANEL_VERSION = "2.4.0";',
      "export function resolveSidecarAppDataDir() { return null; }",
      "export function createSidecarHandlers() { return { handleSnapshot() {}, handleAgentDetail() {}, handleCancelAudit() {} }; }"
    ].join("\n") + "\n"
  );
  const prevWfEnv = process.env.MY_WORKFLOW_SETTINGS_PATH;
  delete process.env.MY_WORKFLOW_SETTINGS_PATH;
  t.after(() => {
    if (prevWfEnv === undefined) delete process.env.MY_WORKFLOW_SETTINGS_PATH;
    else process.env.MY_WORKFLOW_SETTINGS_PATH = prevWfEnv;
  });

  await applySyncBundle({
    payloadGzBase64: buildSyncPayload(prevFixture).payloadGzBase64,
    remoteConfigDir: cfgDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    runTests: false,
    verifyMcpHandshake: false,
    verifySidecar: true
  });
  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: buildSyncPayload(badFixture).payloadGzBase64,
        remoteConfigDir: cfgDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        runTests: false,
        verifyMcpHandshake: false,
        verifySidecar: true
      }),
    /PANEL_VERSION mismatch/
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(cfgDir, "plugins", "my-workflow", "plugin.json"), "utf8")).version,
    "2.4.0"
  );
});

test("v2.5.0 sidecar server-core: 304 vs 200 negotiation, version headers, archiveId errors, and handleCancelAudit 200/400/404/409/504", async (t) => {
  const { PANEL_VERSION, createSidecarHandlers } = await import(
    pathToFileURL(path.join(REPO_ROOT, "sidecars", "workflow_panel", "server-core.mjs")).href
  );
  assert.equal(PANEL_VERSION, "3.2.0");

  const brainRoot = makeTempDir("mw-v25-sc-brain-");
  const jobsRoot = makeTempDir("mw-v25-sc-jobs-");
  t.after(() => {
    fs.rmSync(brainRoot, { recursive: true, force: true });
    fs.rmSync(jobsRoot, { recursive: true, force: true });
  });

  const convId = "11111111-2222-4333-8444-555555555555";
  const wfDir = path.join(brainRoot, convId, "workflow");
  fs.mkdirSync(wfDir, { recursive: true });
  fs.writeFileSync(path.join(wfDir, "state.json"), "{}\n", "utf8");

  let lastSnapArgs = null;
  let nextSnapFn = () => ({ conversationId: convId, hasWorkflow: true, etag: "abc123" });
  const handlers = createSidecarHandlers({
    brainRoot,
    jobsRoot,
    buildSnapshotImpl: (args) => {
      lastSnapArgs = args;
      return nextSnapFn(args);
    },
    buildAgentDetailImpl: ({ agentId }) => {
      if (agentId === "missing-agent") {
        throw Object.assign(new Error("Agent missing"), { code: "AGENT_NOT_FOUND" });
      }
      return { agentId, ok: true };
    }
  });

  const assertBaseHeaders = (res) => {
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(res.headers["X-My-Workflow-Version"], "3.2.0");
  };

  // No conversationId
  const emptyRes = handlers.handleSnapshot({});
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.body.serverVersion, "3.2.0");
  assertBaseHeaders(emptyRes);

  // Weak/quoted ETag stripped + unchanged + notModified=1 -> 304 empty body
  nextSnapFn = () => ({ unchanged: true, etag: "abc123" });
  const notModRes = handlers.handleSnapshot({
    conversationId: convId,
    etag: 'W/"abc123"',
    notModified: "1"
  });
  assert.equal(lastSnapArgs.etag, "abc123");
  assert.equal(lastSnapArgs.versionTag, "3.2.0");
  assert.equal(notModRes.status, 304);
  assert.equal(notModRes.body, null);
  assert.equal(notModRes.headers.ETag, '"abc123"');
  assertBaseHeaders(notModRes);

  // Backward-compatible v2.4.0 client (no notModified) -> 200 { unchanged: true }
  const compatRes = handlers.handleSnapshot({
    conversationId: convId,
    etag: '"abc123"'
  });
  assert.equal(lastSnapArgs.etag, "abc123");
  assert.equal(compatRes.status, 200);
  assert.equal(compatRes.body.unchanged, true);
  assert.equal(compatRes.body.serverVersion, "3.2.0");
  assert.equal(compatRes.headers.ETag, '"abc123"');
  assertBaseHeaders(compatRes);

  // archiveId validation and error mapping
  const badArchiveRes = handlers.handleSnapshot({ conversationId: convId, archiveId: "../escape" });
  assert.equal(badArchiveRes.status, 400);
  assertBaseHeaders(badArchiveRes);

  nextSnapFn = () => {
    throw Object.assign(new Error("Invalid archive id"), { code: "INVALID_ARCHIVE_ID" });
  };
  const errInvalidArchive = handlers.handleSnapshot({ conversationId: convId, archiveId: "20261221-120000" });
  assert.equal(errInvalidArchive.status, 400);
  assertBaseHeaders(errInvalidArchive);

  nextSnapFn = () => {
    throw Object.assign(new Error("Archive not found"), { code: "ARCHIVE_NOT_FOUND" });
  };
  const errMissingArchive = handlers.handleSnapshot({ conversationId: convId, archiveId: "20261221-120000" });
  assert.equal(errMissingArchive.status, 404);
  assertBaseHeaders(errMissingArchive);

  // handleAgentDetail headers
  const detailOk = handlers.handleAgentDetail({ conversationId: convId, agentId: "worker-1" });
  assert.equal(detailOk.status, 200);
  assertBaseHeaders(detailOk);
  const detailMissing = handlers.handleAgentDetail({ conversationId: convId, agentId: "missing-agent" });
  assert.equal(detailMissing.status, 404);
  assertBaseHeaders(detailMissing);

  // handleCancelAudit boundary validation (400) & missing state.json (404)
  for (const badBody of [
    { conversationId: "not-a-uuid", auditKey: "plan:1", runId: "run_1" },
    { conversationId: convId, auditKey: "plan:6", runId: "run_1" },
    { conversationId: convId, auditKey: "bad:1", runId: "run_1" },
    { conversationId: convId, auditKey: "plan:1", runId: "bad run id!" }
  ]) {
    const r = await handlers.handleCancelAudit(badBody);
    assert.equal(r.status, 400);
    assertBaseHeaders(r);
  }
  const missingStateConv = "22222222-3333-4444-8555-666666666666";
  const missingStateRes = await handlers.handleCancelAudit({
    conversationId: missingStateConv,
    auditKey: "plan:1",
    runId: "run_1"
  });
  assert.equal(missingStateRes.status, 404);
  assertBaseHeaders(missingStateRes);

  // beginCancelAudit NOT_FOUND -> 404, ALREADY_FINISHED -> 409, alreadyCancelled -> 200 idempotent
  const makeCancelHandler = (overrides = {}) =>
    createSidecarHandlers({
      brainRoot,
      jobsRoot,
      sleepImpl: async () => {},
      ...overrides
    });

  {
    const h = makeCancelHandler({
      beginCancelAuditImpl: async () => ({ ok: false, reason: "NOT_FOUND" })
    });
    const r = await h.handleCancelAudit({ conversationId: convId, auditKey: "plan:1", runId: "run_1" });
    assert.equal(r.status, 404);
    assertBaseHeaders(r);
  }
  {
    const h = makeCancelHandler({
      beginCancelAuditImpl: async () => ({ ok: false, reason: "ALREADY_FINISHED", status: "done" })
    });
    const r = await h.handleCancelAudit({ conversationId: convId, auditKey: "plan:1", runId: "run_1" });
    assert.equal(r.status, 409);
    assertBaseHeaders(r);
  }
  {
    let jobCancelled = false;
    let completedCalled = false;
    const h = makeCancelHandler({
      beginCancelAuditImpl: async () => ({
        ok: true,
        alreadyCancelled: true,
        audit: { mode: "plan", round: 1, jobId: "job-1" }
      }),
      cancelJobImpl: async () => {
        jobCancelled = true;
        return { ok: true, exited: true };
      },
      completeCancelAuditImpl: async () => {
        completedCalled = true;
        return { ok: true };
      }
    });
    const r = await h.handleCancelAudit({ conversationId: convId, auditKey: "plan:1", runId: "run_1" });
    assert.equal(r.status, 200);
    assert.equal(r.body.alreadyCancelled, true);
    assert.equal(jobCancelled, false);
    assert.equal(completedCalled, false);
    assertBaseHeaders(r);
  }

  // JOB_INTEGRATING -> 409, job timeout -> 504, runner timeout -> 504, STILL_ALIVE -> 504
  {
    const h = makeCancelHandler({
      beginCancelAuditImpl: async () => ({
        ok: true,
        audit: { mode: "code", round: 2, jobId: "job-2" }
      }),
      cancelJobImpl: async () => {
        throw Object.assign(new Error("integrating"), { code: "JOB_INTEGRATING" });
      }
    });
    const r = await h.handleCancelAudit({ conversationId: convId, auditKey: "code:2", runId: "run_2" });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "JOB_INTEGRATING");
    assertBaseHeaders(r);
  }
  {
    const h = makeCancelHandler({
      beginCancelAuditImpl: async () => ({
        ok: true,
        audit: { mode: "code", round: 2, jobId: "job-2" }
      }),
      cancelJobImpl: async () => ({ ok: false, exited: false })
    });
    const r = await h.handleCancelAudit({ conversationId: convId, auditKey: "code:2", runId: "run_2" });
    assert.equal(r.status, 504);
    assert.equal(r.body.code, "CANCEL_TIMEOUT");
    assert.equal(r.body.retryable, true);
    assertBaseHeaders(r);
  }
  {
    const h = makeCancelHandler({
      beginCancelAuditImpl: async () => ({
        ok: true,
        audit: { mode: "plan", round: 1, runnerPid: 99999, runnerPgid: 99999 }
      }),
      aliveImpl: () => true,
      terminateImpl: async () => ({ exited: false })
    });
    const r = await h.handleCancelAudit({ conversationId: convId, auditKey: "plan:1", runId: "run_3" });
    assert.equal(r.status, 504);
    assert.equal(r.body.retryable, true);
    assertBaseHeaders(r);
  }
  {
    const h = makeCancelHandler({
      beginCancelAuditImpl: async () => ({
        ok: true,
        audit: { mode: "plan", round: 1, jobId: "job-3" }
      }),
      cancelJobImpl: async () => ({ ok: true, exited: true }),
      aliveImpl: () => false,
      completeCancelAuditImpl: async () => ({ ok: false, reason: "STILL_ALIVE" })
    });
    const r = await h.handleCancelAudit({ conversationId: convId, auditKey: "plan:1", runId: "run_4" });
    assert.equal(r.status, 504);
    assert.equal(r.body.code, "CANCEL_TIMEOUT");
    assert.equal(r.body.retryable, true);
    assertBaseHeaders(r);
  }

  // Full happy path: job + runner + auditPid self-exit before terminateImpl + completeCancelAuditImpl
  {
    const steps = [];
    let auditPidChecks = 0;
    const h = makeCancelHandler({
      beginCancelAuditImpl: async (dir, opts) => {
        steps.push(["begin", path.resolve(dir) === path.resolve(wfDir), opts.key, opts.runId]);
        return {
          ok: true,
          audit: {
            mode: "plan",
            round: 3,
            jobId: "job-ok",
            runnerPid: 44444,
            runnerPgid: 44444,
            runnerWinJobName: "Local\\MyWorkflowJob-test",
            auditPid: 55555
          }
        };
      },
      cancelJobImpl: async (jobId, _ctx, opts) => {
        steps.push(["cancelJob", jobId, opts.writeTombstoneOnMissing]);
        return { ok: true, exited: true };
      },
      aliveImpl: (target) => {
        if (target.pid === 44444) return true;
        if (target.pid === 55555) {
          auditPidChecks += 1;
          return auditPidChecks <= 2;
        }
        return false;
      },
      terminateImpl: async (pid, opts) => {
        steps.push(["terminate", pid, opts.processGroup, opts.winJobName]);
        return { exited: true };
      },
      completeCancelAuditImpl: async (_dir, opts) => {
        steps.push(["complete", opts.key, opts.runId]);
        return { ok: true, alreadyCancelled: false };
      }
    });
    const r = await h.handleCancelAudit({ conversationId: convId, auditKey: "plan:3", runId: "run_ok" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      ok: true,
      cancelled: true,
      alreadyCancelled: false,
      auditKey: "plan:3",
      runId: "run_ok",
      mode: "plan",
      round: 3,
      jobId: "job-ok"
    });
    assertBaseHeaders(r);
    assert.deepEqual(steps, [
      ["begin", true, "plan:3", "run_ok"],
      ["cancelJob", "job-ok", true],
      ["terminate", 44444, true, "Local\\MyWorkflowJob-test"],
      ["complete", "plan:3", "run_ok"]
    ]);
  }
});

// ---------------------------------------------------------------------------
// Slice 2: Shared collector, strict config, 3-state configAction, npm_swap
// recovery, transactional installer, and generic privacy scanner
// ---------------------------------------------------------------------------

function isolateRuntimeEnv(t, root) {
  const codexHome = path.join(root, "codex-home");
  const storeDir = path.join(codexHome, "antigravity-plugin");
  const workflowSettingsPath = path.join(root, "wf-data", "settings.json");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(path.dirname(workflowSettingsPath), { recursive: true });

  const keys = ["CODEX_HOME", "MY_WORKFLOW_STORE_DIR", "MY_WORKFLOW_SETTINGS_PATH"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.CODEX_HOME = codexHome;
  process.env.MY_WORKFLOW_STORE_DIR = storeDir;
  process.env.MY_WORKFLOW_SETTINGS_PATH = workflowSettingsPath;
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  return { codexHome, storeDir, workflowSettingsPath };
}

function writeFakeDeps(nmDir, versions = {}) {
  const specs = {
    "@modelcontextprotocol/sdk": versions["@modelcontextprotocol/sdk"] || "1.32.2",
    "@modelcontextprotocol/ext-apps": versions["@modelcontextprotocol/ext-apps"] || "2.0.4",
    zod: versions.zod || "4.2.0"
  };
  for (const [dep, ver] of Object.entries(specs)) {
    const depDir = path.join(nmDir, ...dep.split("/"));
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(
      path.join(depDir, "package.json"),
      JSON.stringify({ name: dep, version: ver, type: "module", main: "index.js" }),
      "utf8"
    );
    fs.writeFileSync(path.join(depDir, "index.js"), "export const ok = true;\n", "utf8");
  }
}

function createInstallablePluginFixture(
  root,
  { version = "2.5.0", toolCount = EXPECTED_MCP_TOOL_COUNT, newerSourceMtime = false } = {}
) {
  createPluginFixture(root, { staleUi: newerSourceMtime, version });
  const deps = {
    "@modelcontextprotocol/ext-apps": "^2.0.4",
    "@modelcontextprotocol/sdk": "^1.32.2",
    zod: "^4.2.0"
  };
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "my-workflow-plugin", version, type: "module", dependencies: deps }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "package-lock.json"),
    JSON.stringify({
      name: "my-workflow-plugin",
      version,
      lockfileVersion: 3,
      packages: {
        "": { name: "my-workflow-plugin", version, dependencies: deps },
        "node_modules/@modelcontextprotocol/ext-apps": { version: "2.0.4" },
        "node_modules/@modelcontextprotocol/sdk": { version: "1.32.2" },
        "node_modules/zod": { version: "4.2.0" }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "mcp", "server.mjs"),
    [
      'import readline from "node:readline";',
      `const version = ${JSON.stringify(version)};`,
      `const tools = Array.from({ length: ${Number(toolCount)} }, (_, i) => ({ name: "tool_" + i }));`,
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "my-workflow", version }, capabilities: {} } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } }) + "\\n");',
      "  }",
      "});",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(path.join(root, "scripts", "install.mjs"), "// installer placeholder\n", "utf8");
  fs.writeFileSync(path.join(root, "scripts", "check-privacy.mjs"), "// privacy placeholder\n", "utf8");
}

test("shared collector supports checkFreshMtime toggle, includes installer/privacy scripts, and rejects symlinked dist", (t) => {
  const realBundle = buildPluginBundle(REPO_ROOT, { checkFreshMtime: false });
  assert.equal(realBundle.version, "3.2.0");
  const realPaths = new Set(realBundle.files.map((f) => f.path));
  assert.equal(realPaths.has("scripts/install.mjs"), true);
  assert.equal(realPaths.has("scripts/check-privacy.mjs"), true);
  assert.equal(realPaths.has("mcp/dist/settings.html"), true);
  assert.equal(realPaths.has("sidecars/workflow_panel/dist/panel.html"), true);

  const staleDir = makeTempDir("mw-collect-fresh-");
  t.after(() => fs.rmSync(staleDir, { recursive: true, force: true }));
  createPluginFixture(staleDir, { staleUi: true, version: "2.5.0" });
  assert.throws(() => collectPluginFiles(staleDir, { checkFreshMtime: true }), /Stale UI bundle/);
  assert.throws(() => collectSyncFiles(staleDir), /Stale UI bundle/);
  assert.ok(collectPluginFiles(staleDir, { checkFreshMtime: false }).length > 0);

  const symDir = makeTempDir("mw-collect-sym-");
  t.after(() => fs.rmSync(symDir, { recursive: true, force: true }));
  createPluginFixture(symDir, { staleUi: false, version: "2.5.0" });
  const targetHtml = path.join(symDir, "real.html");
  fs.writeFileSync(targetHtml, "<html>ok</html>");
  const settingsHtml = path.join(symDir, "mcp", "dist", "settings.html");
  fs.rmSync(settingsHtml);
  try {
    fs.symlinkSync(targetHtml, settingsHtml);
  } catch (err) {
    if (err?.code === "EPERM") return;
    throw err;
  }
  assert.throws(() => collectPluginFiles(symDir, { checkFreshMtime: false }), /Symlinks are not allowed/);
});

test("readConfigSnapshot rejects blank/corrupt config.json and applySyncBundle enforces 3-state configAction", async (t) => {
  const root = makeTempDir("mw-cfg-strict-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  isolateRuntimeEnv(t, root);

  const configDir = path.join(root, "config");
  fs.mkdirSync(configDir, { recursive: true });
  const cfgPath = path.join(configDir, "config.json");

  assert.equal(readConfigSnapshot(cfgPath).configExisted, false);

  for (const badRaw of ["", "   \n\t ", "{not-json", "[]", '{"plugins":[]}', '{"plugins":{"my-workflow":true}}']) {
    fs.writeFileSync(cfgPath, badRaw, "utf8");
    assert.throws(() => readConfigSnapshot(cfgPath));
  }

  setupCodexModules(configDir);
  const preserveCfg = JSON.stringify({ plugins: { codex: { enabled: true }, "my-workflow": { enabled: false } } }, null, 2) + "\n";
  fs.writeFileSync(cfgPath, preserveCfg, "utf8");

  await assert.rejects(
    () =>
      applySyncBundle({
        payloadGzBase64: makeBundleBase64({ version: "2.5.0" }),
        remoteConfigDir: configDir,
        defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
        lockModuleUrl: LOCK_MODULE_URL,
        configAction: "bogus",
        runTests: false,
        verifyMcpHandshake: false
      }),
    /Invalid configAction/
  );

  // preserve leaves config.json byte-for-byte untouched
  const preservedRes = await applySyncBundle({
    payloadGzBase64: makeBundleBase64({ version: "2.5.0" }),
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    configAction: "preserve",
    runTests: false,
    verifyMcpHandshake: false
  });
  assert.equal(preservedRes.configAction, "preserve");
  assert.equal(fs.readFileSync(cfgPath, "utf8"), preserveCfg);

  // enable with disableLegacyCodex: false enables my-workflow and keeps codex enabled
  const enabledRes = await applySyncBundle({
    payloadGzBase64: makeBundleBase64({ version: "2.5.0" }),
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    configAction: "enable",
    disableLegacyCodex: false,
    runTests: false,
    verifyMcpHandshake: false
  });
  assert.equal(enabledRes.pluginEnabled, true);
  assert.equal(enabledRes.legacyCodexDisabled, false);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins.codex.enabled, true);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins["my-workflow"].enabled, true);

  // disable sets my-workflow.enabled = false and keeps codex enabled
  const disabledRes = await applySyncBundle({
    payloadGzBase64: makeBundleBase64({ version: "2.5.0" }),
    remoteConfigDir: configDir,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    configAction: "disable",
    disableLegacyCodex: true,
    runTests: false,
    verifyMcpHandshake: false
  });
  assert.equal(disabledRes.pluginEnabled, false);
  assert.equal(disabledRes.configAction, "disable");
  assert.equal(disabledRes.legacyCodexDisabled, false);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins.codex.enabled, true);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins["my-workflow"].enabled, false);

  // skipNpmInstall: true skips runNpmCi when target node_modules is missing
  const emptyTarget = path.join(root, "empty-target");
  let npmCalled = false;
  const skippedRes = await applySyncBundle({
    payloadGzBase64: makeBundleBase64({ version: "2.5.0" }),
    remoteConfigDir: emptyTarget,
    defaultSettings: DEFAULT_WORKFLOW_SETTINGS,
    lockModuleUrl: LOCK_MODULE_URL,
    configAction: "disable",
    skipNpmInstall: true,
    runTests: false,
    verifyMcpHandshake: false,
    runNpmCi: () => {
      npmCalled = true;
    }
  });
  assert.equal(npmCalled, false);
  assert.equal(skippedRes.depsSource, "missing");
  assert.equal(skippedRes.pluginEnabled, false);
});

test("recoverInterruptedTransaction handles npm_swap across uncommitted, pre-rename, and committed phases", async (t) => {
  const root = makeTempDir("mw-npm-recover-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const setupDirs = (name) => {
    const configDir = path.join(root, name);
    const pluginsDir = path.join(configDir, "plugins");
    const livePluginDir = path.join(pluginsDir, "my-workflow");
    const liveModulesDir = path.join(livePluginDir, "node_modules");
    const stagingModulesDir = path.join(pluginsDir, ".my-workflow.npm-staging");
    const backupModulesDir = path.join(pluginsDir, ".my-workflow.npm-backup");
    const txPath = path.join(pluginsDir, ".my-workflow.tx.json");
    const configPath = path.join(configDir, "config.json");
    fs.mkdirSync(livePluginDir, { recursive: true });
    return { configDir, pluginsDir, livePluginDir, liveModulesDir, stagingModulesDir, backupModulesDir, txPath, configPath };
  };

  // 1. Mid-swap with backupModulesDir restores old node_modules and config.json
  {
    const d = setupDirs("mid-swap");
    fs.mkdirSync(d.liveModulesDir, { recursive: true });
    fs.writeFileSync(path.join(d.liveModulesDir, "marker.txt"), "new-partial");
    fs.mkdirSync(d.backupModulesDir, { recursive: true });
    fs.writeFileSync(path.join(d.backupModulesDir, "marker.txt"), "old-good");
    fs.mkdirSync(d.stagingModulesDir, { recursive: true });
    const prevRaw = '{"plugins":{"other":{"enabled":true}}}\n';
    fs.writeFileSync(d.configPath, '{"plugins":{"my-workflow":{"enabled":true}}}\n');
    fs.writeFileSync(
      d.txPath,
      JSON.stringify({
        kind: "npm_swap",
        phase: "verifying",
        liveModulesDir: d.liveModulesDir,
        stagingModulesDir: d.stagingModulesDir,
        backupModulesDir: d.backupModulesDir,
        hadLiveModules: true,
        configPath: d.configPath,
        configExisted: true,
        prevConfigRaw: prevRaw,
        configMode: 0o600
      })
    );
    await recoverInterruptedTransaction({ ...d, backupDir: path.join(d.pluginsDir, ".my-workflow.backup") });
    assert.equal(fs.readFileSync(path.join(d.liveModulesDir, "marker.txt"), "utf8"), "old-good");
    assert.equal(fs.readFileSync(d.configPath, "utf8"), prevRaw);
    assert.equal(fs.existsSync(d.backupModulesDir), false);
    assert.equal(fs.existsSync(d.stagingModulesDir), false);
    assert.equal(fs.existsSync(d.txPath), false);
  }

  // 2. Crash before live->backup rename leaves intact liveModulesDir untouched
  {
    const d = setupDirs("pre-rename");
    fs.mkdirSync(d.liveModulesDir, { recursive: true });
    fs.writeFileSync(path.join(d.liveModulesDir, "marker.txt"), "intact");
    fs.mkdirSync(d.stagingModulesDir, { recursive: true });
    fs.writeFileSync(
      d.txPath,
      JSON.stringify({
        kind: "npm_swap",
        phase: "swapping",
        liveModulesDir: d.liveModulesDir,
        stagingModulesDir: d.stagingModulesDir,
        backupModulesDir: d.backupModulesDir,
        hadLiveModules: true,
        configPath: d.configPath,
        configExisted: false,
        prevConfigRaw: null,
        configMode: 0o600
      })
    );
    await recoverInterruptedTransaction({ ...d, backupDir: path.join(d.pluginsDir, ".my-workflow.backup") });
    assert.equal(fs.readFileSync(path.join(d.liveModulesDir, "marker.txt"), "utf8"), "intact");
    assert.equal(fs.existsSync(d.stagingModulesDir), false);
    assert.equal(fs.existsSync(d.txPath), false);
  }

  // 3. First-time install activating crash removes partial node_modules and newly created config.json
  {
    const d = setupDirs("no-live");
    fs.mkdirSync(d.liveModulesDir, { recursive: true });
    fs.writeFileSync(path.join(d.liveModulesDir, "marker.txt"), "partial");
    fs.writeFileSync(d.configPath, '{"plugins":{"my-workflow":{"enabled":true}}}\n');
    fs.writeFileSync(
      d.txPath,
      JSON.stringify({
        kind: "npm_swap",
        phase: "activating",
        liveModulesDir: d.liveModulesDir,
        stagingModulesDir: d.stagingModulesDir,
        backupModulesDir: d.backupModulesDir,
        hadLiveModules: false,
        configPath: d.configPath,
        configExisted: false,
        prevConfigRaw: null,
        configMode: 0o600
      })
    );
    await recoverInterruptedTransaction({ ...d, backupDir: path.join(d.pluginsDir, ".my-workflow.backup") });
    assert.equal(fs.existsSync(d.liveModulesDir), false);
    assert.equal(fs.existsSync(d.configPath), false);
    assert.equal(fs.existsSync(d.txPath), false);
  }

  // 4. Committed phase cleans backup, staging, and tx while keeping new node_modules & config.json
  {
    const d = setupDirs("committed");
    fs.mkdirSync(d.liveModulesDir, { recursive: true });
    fs.writeFileSync(path.join(d.liveModulesDir, "marker.txt"), "new-good");
    fs.mkdirSync(d.backupModulesDir, { recursive: true });
    fs.mkdirSync(d.stagingModulesDir, { recursive: true });
    const newRaw = '{"plugins":{"my-workflow":{"enabled":true}}}\n';
    fs.writeFileSync(d.configPath, newRaw);
    fs.writeFileSync(
      d.txPath,
      JSON.stringify({
        kind: "npm_swap",
        phase: "committed",
        liveModulesDir: d.liveModulesDir,
        stagingModulesDir: d.stagingModulesDir,
        backupModulesDir: d.backupModulesDir
      })
    );
    await recoverInterruptedTransaction({ ...d, backupDir: path.join(d.pluginsDir, ".my-workflow.backup") });
    assert.equal(fs.readFileSync(path.join(d.liveModulesDir, "marker.txt"), "utf8"), "new-good");
    assert.equal(fs.readFileSync(d.configPath, "utf8"), newRaw);
    assert.equal(fs.existsSync(d.backupModulesDir), false);
    assert.equal(fs.existsSync(d.stagingModulesDir), false);
    assert.equal(fs.existsSync(d.txPath), false);
  }

  // 5. Unknown kind and incomplete npm_swap journals fail loudly without silently deleting txPath
  {
    const d = setupDirs("bad-kind");
    fs.writeFileSync(d.txPath, JSON.stringify({ kind: "mystery", phase: "swapping" }));
    await assert.rejects(
      () => recoverInterruptedTransaction({ ...d, backupDir: path.join(d.pluginsDir, ".my-workflow.backup") }),
      /Unknown interrupted transaction kind/
    );
    assert.equal(fs.existsSync(d.txPath), true);
  }
  {
    const d = setupDirs("bad-npm-missing-backup");
    fs.writeFileSync(
      d.txPath,
      JSON.stringify({ kind: "npm_swap", phase: "swapping", liveModulesDir: d.liveModulesDir, stagingModulesDir: d.stagingModulesDir })
    );
    await assert.rejects(
      () => recoverInterruptedTransaction({ ...d, backupDir: path.join(d.pluginsDir, ".my-workflow.backup") }),
      /Invalid npm_swap transaction journal.*backupModulesDir/
    );
    assert.equal(fs.existsSync(d.txPath), true);
  }
  {
    const d = setupDirs("bad-npm-missing-prevcfg");
    fs.writeFileSync(
      d.txPath,
      JSON.stringify({
        kind: "npm_swap",
        phase: "verifying",
        liveModulesDir: d.liveModulesDir,
        stagingModulesDir: d.stagingModulesDir,
        backupModulesDir: d.backupModulesDir,
        hadLiveModules: false,
        configPath: d.configPath,
        configMode: 0o600,
        configExisted: true
      })
    );
    await assert.rejects(
      () => recoverInterruptedTransaction({ ...d, backupDir: path.join(d.pluginsDir, ".my-workflow.backup") }),
      /Invalid npm_swap transaction journal.*prevConfigRaw/
    );
    assert.equal(fs.existsSync(d.txPath), true);
  }
});

test("install.mjs independent install: newer source mtime, old file cleanup, data/local preservation, sibling codex preserved, and rollback on failure", async (t) => {
  const root = makeTempDir("mw-inst-indep-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  isolateRuntimeEnv(t, root);

  const sourceDir = path.join(root, "source-clone");
  const configDir = path.join(root, "antigravity-config");
  const liveDir = path.join(configDir, "plugins", "my-workflow");
  const cfgPath = path.join(configDir, "config.json");
  createInstallablePluginFixture(sourceDir, { version: "2.5.0", newerSourceMtime: true });

  // Seed prior install with obsolete file, custom data, local rule, and sibling codex enabled
  fs.mkdirSync(path.join(liveDir, "data", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(liveDir, "rules"), { recursive: true });
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "2.4.0" }));
  fs.writeFileSync(path.join(liveDir, "obsolete-old-file.txt"), "delete-me");
  fs.writeFileSync(path.join(liveDir, "data", "workflows", "keep.json"), '{"keep":true}\n');
  fs.writeFileSync(path.join(liveDir, "rules", "AGENTS.local.md"), "# keep local\n");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ plugins: { codex: { enabled: true }, other: { enabled: true } } }, null, 2) + "\n"
  );
  fs.chmodSync(cfgPath, 0o600);

  const okRes = await runInstallCli(["install", "--config-dir", configDir, "--json"], {
    sourceRoot: sourceDir,
    runNpmCiImpl: ({ stagingDir }) => {
      writeFakeDeps(path.join(stagingDir, "node_modules"));
    }
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.mode, "independent");
  assert.equal(okRes.pluginEnabled, true);
  assert.equal(okRes.legacyCodexDisabled, false);
  assert.deepEqual(okRes.mcpHandshake, { version: "2.5.0", toolCount: EXPECTED_MCP_TOOL_COUNT });
  assert.equal(fs.existsSync(path.join(liveDir, "obsolete-old-file.txt")), false);
  assert.equal(fs.readFileSync(path.join(liveDir, "data", "workflows", "keep.json"), "utf8"), '{"keep":true}\n');
  assert.equal(fs.readFileSync(path.join(liveDir, "rules", "AGENTS.local.md"), "utf8"), "# keep local\n");
  const cfgAfter = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(cfgAfter.plugins["my-workflow"].enabled, true);
  assert.equal(cfgAfter.plugins.codex.enabled, true);
  assert.equal(cfgAfter.plugins.other.enabled, true);

  // Default independent install over an existing live install with matching node_modules STILL executes staged npm ci
  let reinstallNpmCalls = 0;
  const reinstallRes = await runInstallCli(["install", "--config-dir", configDir, "--json"], {
    sourceRoot: sourceDir,
    runNpmCiImpl: ({ stagingDir }) => {
      reinstallNpmCalls += 1;
      writeFakeDeps(path.join(stagingDir, "node_modules"));
    }
  });
  assert.equal(reinstallRes.ok, true);
  assert.equal(reinstallNpmCalls, 1);
  assert.equal(reinstallRes.depsSource, "npm-ci");

  // Independent install --skip-npm with interrupted backup holding valid node_modules recovers under lock and ENABLES plugin!
  const indepTxDir = path.join(configDir, ".my-workflow-tx");
  fs.mkdirSync(indepTxDir, { recursive: true });
  const backupPluginDir = path.join(indepTxDir, ".my-workflow.backup");
  const txPath = path.join(indepTxDir, ".my-workflow.tx.json");
  fs.renameSync(liveDir, backupPluginDir);
  fs.mkdirSync(liveDir, { recursive: true });
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "0.0.0-broken" }));
  fs.writeFileSync(
    txPath,
    JSON.stringify({
      kind: "plugin_swap",
      phase: "verifying",
      hadLive: true,
      backupDir: backupPluginDir,
      livePluginDir: liveDir,
      configPath: cfgPath,
      configExisted: true,
      prevConfigRaw: JSON.stringify(cfgAfter, null, 2) + "\n",
      configMode: 0o600
    })
  );
  const skipRecovered = await runInstallCli(["install", "--config-dir", configDir, "--skip-npm", "--json"], {
    sourceRoot: sourceDir
  });
  assert.equal(skipRecovered.ok, true);
  assert.equal(skipRecovered.pluginEnabled, true);
  assert.equal(skipRecovered.depsSource, "live");
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins["my-workflow"].enabled, true);
  // Staging/backup/locks stay in .my-workflow-tx/, never polluting plugins/
  assert.deepEqual(fs.readdirSync(path.join(configDir, "plugins")), ["my-workflow"]);

  // Failing MCP handshake (wrong tool count) rolls back cleanly to prior live install and config.json
  const cfgBeforeFail = JSON.stringify({ plugins: { codex: { enabled: true }, "my-workflow": { enabled: false } } }, null, 2) + "\n";
  fs.writeFileSync(cfgPath, cfgBeforeFail, "utf8");
  fs.writeFileSync(path.join(liveDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "2.4.9" }));
  const badSourceDir = path.join(root, "bad-source");
  createInstallablePluginFixture(badSourceDir, { version: "2.5.0", toolCount: 9 });
  await assert.rejects(
    () =>
      runInstallCli(["install", "--config-dir", configDir], {
        sourceRoot: badSourceDir,
        runNpmCiImpl: ({ stagingDir }) => {
          writeFakeDeps(path.join(stagingDir, "node_modules"));
        }
      }),
    /tool count mismatch/
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "plugin.json"), "utf8")).version, "2.4.9");
  assert.equal(fs.readFileSync(cfgPath, "utf8"), cfgBeforeFail);
  assert.equal(fs.existsSync(path.join(configDir, ".my-workflow-tx", ".my-workflow.tx.json")), false);

  // Blank config.json is rejected without overwriting
  fs.writeFileSync(cfgPath, "   \n", "utf8");
  await assert.rejects(() => runInstallCli(["install", "--config-dir", configDir, "--skip-npm"], { sourceRoot: sourceDir }));
  assert.equal(fs.readFileSync(cfgPath, "utf8"), "   \n");
  await assert.rejects(() => runInstallCli(["install", "--config-dir", configDir, "--dry-run"], { sourceRoot: sourceDir }));
});

test("install.mjs in-place npm_swap, rollback, mid-swap crash recovery, --skip-npm disable, status, and uninstall recovery", async (t) => {
  const root = makeTempDir("mw-inst-inplace-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  isolateRuntimeEnv(t, root);

  const configDir = path.join(root, "config");
  const pluginsDir = path.join(configDir, "plugins");
  const liveDir = path.join(pluginsDir, "my-workflow");
  const cfgPath = path.join(configDir, "config.json");
  createInstallablePluginFixture(liveDir, { version: "2.5.0" });
  writeFakeDeps(path.join(liveDir, "node_modules"));
  fs.writeFileSync(path.join(liveDir, "node_modules", "prev-marker.txt"), "v-old");
  const origCfg = JSON.stringify({ plugins: { codex: { enabled: true }, "my-workflow": { enabled: false } } }, null, 2) + "\n";
  fs.writeFileSync(cfgPath, origCfg, "utf8");

  // 1. Rollback on verification failure preserves previous node_modules and config.json
  await assert.rejects(
    () =>
      runInstallCli(["install", "--config-dir", configDir], {
        sourceRoot: liveDir,
        runNpmCiImpl: ({ stagingDir }) => {
          writeFakeDeps(path.join(stagingDir, "node_modules"));
          fs.writeFileSync(path.join(stagingDir, "node_modules", "prev-marker.txt"), "v-broken");
        },
        runMcpStdioHandshakeImpl: async () => {
          throw new Error("HANDSHAKE_BOOM");
        }
      }),
    /HANDSHAKE_BOOM/
  );
  assert.equal(fs.readFileSync(path.join(liveDir, "node_modules", "prev-marker.txt"), "utf8"), "v-old");
  assert.equal(fs.readFileSync(cfgPath, "utf8"), origCfg);
  const inplaceTxDir = path.join(configDir, ".my-workflow-tx");
  assert.equal(fs.existsSync(path.join(inplaceTxDir, ".my-workflow.npm-staging")), false);
  assert.equal(fs.existsSync(path.join(inplaceTxDir, ".my-workflow.npm-backup")), false);
  assert.equal(fs.existsSync(path.join(inplaceTxDir, ".my-workflow.tx.json")), false);
  assert.deepEqual(fs.readdirSync(pluginsDir), ["my-workflow"]);

  // 2. Successful in-place npm_swap stages, verifies, enables, and preserves sibling codex
  const swapOk = await runInstallCli(["install", "--config-dir", configDir, "--json"], {
    sourceRoot: liveDir,
    runNpmCiImpl: ({ stagingDir }) => {
      writeFakeDeps(path.join(stagingDir, "node_modules"));
      fs.writeFileSync(path.join(stagingDir, "node_modules", "prev-marker.txt"), "v-new");
    }
  });
  assert.equal(swapOk.ok, true);
  assert.equal(swapOk.mode, "inplace");
  assert.equal(swapOk.pluginEnabled, true);
  assert.equal(fs.readFileSync(path.join(liveDir, "node_modules", "prev-marker.txt"), "utf8"), "v-new");
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins.codex.enabled, true);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins["my-workflow"].enabled, true);

  // 2b. In-place install recovers an interrupted mid-swap npm_swap tx before proceeding
  {
    const liveModulesDir = path.join(liveDir, "node_modules");
    fs.mkdirSync(inplaceTxDir, { recursive: true });
    const backupModulesDir = path.join(inplaceTxDir, ".my-workflow.npm-backup");
    const stagingModulesDir = path.join(inplaceTxDir, ".my-workflow.npm-staging");
    const txPath = path.join(inplaceTxDir, ".my-workflow.tx.json");
    fs.renameSync(liveModulesDir, backupModulesDir);
    fs.mkdirSync(liveModulesDir, { recursive: true });
    fs.writeFileSync(path.join(liveModulesDir, "marker.txt"), "half-swapped");
    fs.mkdirSync(stagingModulesDir, { recursive: true });
    const preCrashCfg = JSON.stringify({ plugins: { codex: { enabled: true }, other: { enabled: true } } }, null, 2) + "\n";
    fs.writeFileSync(cfgPath, '{"plugins":{"my-workflow":{"enabled":true}}}\n', "utf8");
    fs.writeFileSync(
      txPath,
      JSON.stringify({
        kind: "npm_swap",
        phase: "swapping",
        liveModulesDir,
        stagingModulesDir,
        backupModulesDir,
        hadLiveModules: true,
        configPath: cfgPath,
        configExisted: true,
        prevConfigRaw: preCrashCfg,
        configMode: 0o600
      })
    );
    const recoveredSwap = await runInstallCli(["install", "--config-dir", configDir, "--json"], {
      sourceRoot: liveDir,
      runNpmCiImpl: ({ stagingDir }) => {
        writeFakeDeps(path.join(stagingDir, "node_modules"));
        fs.writeFileSync(path.join(stagingDir, "node_modules", "prev-marker.txt"), "v-recovered");
      }
    });
    assert.equal(recoveredSwap.ok, true);
    assert.equal(recoveredSwap.pluginEnabled, true);
    assert.equal(fs.readFileSync(path.join(liveModulesDir, "prev-marker.txt"), "utf8"), "v-recovered");
    const recCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(recCfg.plugins.codex.enabled, true);
    assert.equal(recCfg.plugins.other.enabled, true);
    assert.equal(recCfg.plugins["my-workflow"].enabled, true);
    assert.equal(fs.existsSync(txPath), false);
    assert.equal(fs.existsSync(stagingModulesDir), false);
    assert.equal(fs.existsSync(backupModulesDir), false);
  }

  // 3. --skip-npm with missing deps explicitly disables even over previously enabled install
  fs.rmSync(path.join(liveDir, "node_modules"), { recursive: true, force: true });
  const skipInPlace = await runInstallCli(["install", "--config-dir", configDir, "--skip-npm", "--json"], {
    sourceRoot: liveDir
  });
  assert.equal(skipInPlace.ok, true);
  assert.equal(skipInPlace.pluginEnabled, false);
  assert.equal(skipInPlace.configAction, "disable");
  assert.equal(skipInPlace.reason, "dependencies_missing");
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins["my-workflow"].enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).plugins.codex.enabled, true);

  // Same for independent --skip-npm over a previously enabled install
  const indepCfgDir = path.join(root, "indep-skip-cfg");
  fs.mkdirSync(indepCfgDir, { recursive: true });
  const indepCfgPath = path.join(indepCfgDir, "config.json");
  fs.writeFileSync(
    indepCfgPath,
    JSON.stringify({ plugins: { codex: { enabled: true }, "my-workflow": { enabled: true } } }, null, 2) + "\n"
  );
  const skipIndep = await runInstallCli(["install", "--config-dir", indepCfgDir, "--skip-npm", "--json"], {
    sourceRoot: liveDir
  });
  assert.equal(skipIndep.ok, true);
  assert.equal(skipIndep.pluginEnabled, false);
  assert.equal(skipIndep.configAction, "disable");
  assert.equal(skipIndep.reason, "dependencies_missing");
  assert.equal(JSON.parse(fs.readFileSync(indepCfgPath, "utf8")).plugins["my-workflow"].enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(indepCfgPath, "utf8")).plugins.codex.enabled, true);

  // 4. status reports accurately without modifying disk
  const statusRes = await runInstallCli(["status", "--config-dir", configDir, "--json"], {
    sourceRoot: liveDir
  });
  assert.equal(statusRes.installed, true);
  assert.equal(statusRes.mode, "inplace");
  assert.equal(statusRes.config.enabled, false);
  assert.equal(statusRes.dependencies.ok, false);
  assert.equal(statusRes.pendingTransaction, false);

  // 5. uninstall recovers interrupted npm_swap tx FIRST (restoring sibling plugin & backup node_modules) before disabling
  const liveModulesDir = path.join(liveDir, "node_modules");
  fs.mkdirSync(inplaceTxDir, { recursive: true });
  const backupModulesDir = path.join(inplaceTxDir, ".my-workflow.npm-backup");
  const stagingModulesDir = path.join(inplaceTxDir, ".my-workflow.npm-staging");
  const txPath = path.join(inplaceTxDir, ".my-workflow.tx.json");
  fs.mkdirSync(liveModulesDir, { recursive: true });
  fs.writeFileSync(path.join(liveModulesDir, "marker.txt"), "corrupt-partial");
  fs.mkdirSync(backupModulesDir, { recursive: true });
  fs.writeFileSync(path.join(backupModulesDir, "marker.txt"), "restored-before-uninstall");
  fs.mkdirSync(stagingModulesDir, { recursive: true });
  const preCrashCfg = JSON.stringify({ plugins: { sibling: { enabled: true }, "my-workflow": { enabled: true } } }, null, 2) + "\n";
  fs.writeFileSync(cfgPath, '{"plugins":{"my-workflow":{"enabled":true}}}\n', "utf8");
  fs.writeFileSync(
    txPath,
    JSON.stringify({
      kind: "npm_swap",
      phase: "verifying",
      liveModulesDir,
      stagingModulesDir,
      backupModulesDir,
      hadLiveModules: true,
      configPath: cfgPath,
      configExisted: true,
      prevConfigRaw: preCrashCfg,
      configMode: 0o600
    })
  );
  const unRes = await runInstallCli(["uninstall", "--config-dir", configDir, "--json"], {
    sourceRoot: liveDir
  });
  assert.equal(unRes.ok, true);
  assert.equal(unRes.purged, false);
  assert.equal(fs.readFileSync(path.join(liveModulesDir, "marker.txt"), "utf8"), "restored-before-uninstall");
  assert.equal(fs.existsSync(txPath), false);
  assert.equal(fs.existsSync(stagingModulesDir), false);
  assert.equal(fs.existsSync(backupModulesDir), false);
  const unCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(unCfg.plugins.sibling.enabled, true);
  assert.equal(unCfg.plugins["my-workflow"].enabled, false);

  // 5b. Blank config.json is rejected by in-place install and uninstall without overwriting
  fs.writeFileSync(cfgPath, "", "utf8");
  await assert.rejects(() => runInstallCli(["install", "--config-dir", configDir, "--skip-npm"], { sourceRoot: liveDir }));
  await assert.rejects(() => runInstallCli(["uninstall", "--config-dir", configDir], { sourceRoot: liveDir }));
  assert.equal(fs.readFileSync(cfgPath, "utf8"), "");
  const badStatus = await runInstallCli(["status", "--config-dir", configDir, "--json"], { sourceRoot: liveDir });
  assert.equal(badStatus.ok, true);
  assert.ok(badStatus.config.error);

  // 6. CLI argument validation and real repo isolated smoke test (--dry-run, --skip-npm, status, uninstall --purge)
  assert.throws(() => parseInstallArgs(["--purge"]), /only valid with the uninstall/);
  assert.throws(() => parseInstallArgs(["status", "--skip-npm"]), /only valid with the install/);
  assert.throws(() => parseInstallArgs(["bogus"]), /Unknown command/);

  const smokeCfg = path.join(root, "smoke-cfg");
  const runReal = (args) => {
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "install.mjs"), ...args], {
      cwd: REPO_ROOT,
      env: process.env,
      encoding: "utf8",
      timeout: 60000
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  };
  assert.equal(runReal(["install", "--config-dir", smokeCfg, "--dry-run", "--json"]).ok, true);
  const realSkipped = runReal(["install", "--config-dir", smokeCfg, "--skip-npm", "--json"]);
  assert.equal(realSkipped.ok, true);
  assert.equal(realSkipped.pluginEnabled, false);
  assert.equal(realSkipped.reason, "dependencies_missing");
  const realStatus = runReal(["status", "--config-dir", smokeCfg, "--json"]);
  assert.equal(realStatus.installed, true);
  assert.equal(realStatus.config.enabled, false);
  const realPurge = runReal(["uninstall", "--config-dir", smokeCfg, "--purge", "--json"]);
  assert.equal(realPurge.ok, true);
  assert.equal(realPurge.purged, true);
  assert.equal(fs.existsSync(path.join(smokeCfg, "plugins", "my-workflow")), false);
});

test("check-privacy.mjs supports --dir and --git-tracked modes with generic rules and safe output", (t) => {
  assert.throws(() => parsePrivacyArgs([]), /Specify exactly one/);
  assert.throws(() => parsePrivacyArgs(["--git-tracked", "--dir", "."]), /Specify exactly one/);

  // Allowed documentation IPs, loopback, and generic placeholders pass
  const cleanSample = [
    "ssh user@192.0.2.10",
    "doc2=198.51.100.25 doc3=203.0.113.7 local=127.0.0.1",
    "win=C:\\Users\\user\\.gemini\\config mac=/Users/example/work linux=/home/runner/repo",
    "admin=/home/admin/app you=C:\\Users\\you\\src your=/Users/your-user/x ubu=/home/ubuntu/y"
  ].join("\n");
  assert.deepEqual(scanTextForPrivacyIssues(cleanSample, "clean.md"), []);

  // Private RFC 1918, personal home paths, and credentials are caught
  const dirtyDir = makeTempDir("mw-privacy-dir-");
  t.after(() => fs.rmSync(dirtyDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dirtyDir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dirtyDir, "scripts", "check-privacy.mjs"), `${["192", "168", "1", "10"].join(".")}\n`, "utf8");
  fs.writeFileSync(path.join(dirtyDir, "bin.dat"), Buffer.from([0x00, 0x31, 0x30, 0x2e, 0x30, 0x2e, 0x30, 0x2e, 0x31]));
  const fakePrivIp10 = ["10", "1", "2", "3"].join(".");
  const fakePrivIp172 = ["172", "16", "5", "4"].join(".");
  const fakePrivIp192 = ["192", "168", "50", "9"].join(".");
  const fakeWinHome = ["C:", "Users", "jdoe", ".config", ""].join("\\");
  const fakeMacHome = ["", "Users", "jdoe", "projects", ""].join("/");
  const fakeLinuxHome = ["", "home", "jdoe", "app", ""].join("/");
  const fakeAwsKey = "AKIA" + "0123456789ABCDEF";
  const fakeSkProj = "sk-" + "proj-abc12345";
  const fakeGhp = "ghp" + "_secretToken123";
  const fakeGhPat = "github_" + "pat_secret123";
  const fakePrivKey = "-----BEGIN " + "OPENSSH PRIVATE KEY-----";
  fs.writeFileSync(
    path.join(dirtyDir, "leak.txt"),
    [
      `a=${fakePrivIp10}`,
      `b=${fakePrivIp172}`,
      `c=${fakePrivIp192}`,
      `d=${fakeWinHome}`,
      `e=${fakeMacHome}`,
      `f=${fakeLinuxHome}`,
      `g=${fakeSkProj}`,
      `h=${fakeGhp}`,
      `i=${fakeGhPat}`,
      `j=${fakeAwsKey}`,
      `k=${fakePrivKey}`
    ].join("\n"),
    "utf8"
  );

  const dirRes = scanDirectory(dirtyDir);
  assert.equal(dirRes.ok, false);
  const rules = new Set(dirRes.findings.map((f) => f.rule));
  assert.deepEqual(
    [...rules].sort(),
    [
      "credential-aws-akia",
      "credential-ghp",
      "credential-github-pat",
      "credential-sk-proj",
      "posix-user-home",
      "private-key-header",
      "rfc1918-ipv4",
      "win-user-home"
    ]
  );

  // CLI stderr must NOT echo the matched secret values
  const cliFail = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "check-privacy.mjs"), "--dir", dirtyDir],
    { encoding: "utf8" }
  );
  assert.equal(cliFail.status, 1);
  assert.equal(cliFail.stderr.includes("leak.txt"), true);
  assert.equal(cliFail.stderr.includes(fakeAwsKey), false);
  assert.equal(cliFail.stderr.includes(fakeSkProj), false);
  assert.equal(cliFail.stderr.includes(fakePrivIp192), false);

  // --git-tracked scans only tracked files
  const gitRepo = makeTempDir("mw-privacy-git-");
  t.after(() => fs.rmSync(gitRepo, { recursive: true, force: true }));
  assert.equal(spawnSync("git", ["init", gitRepo], { encoding: "utf8" }).status, 0);
  fs.writeFileSync(path.join(gitRepo, "clean.txt"), "safe=192.0.2.10\n", "utf8");
  fs.writeFileSync(path.join(gitRepo, "untracked.txt"), `leak=${["192", "168", "1", "99"].join(".")}\n`, "utf8");
  assert.equal(spawnSync("git", ["-C", gitRepo, "add", "clean.txt"], { encoding: "utf8" }).status, 0);
  assert.equal(scanGitTracked(gitRepo).ok, true);
  assert.equal(spawnSync("git", ["-C", gitRepo, "add", "untracked.txt"], { encoding: "utf8" }).status, 0);
  const trackedFail = scanGitTracked(gitRepo);
  assert.equal(trackedFail.ok, false);
  assert.equal(trackedFail.findings[0].file, "untracked.txt");
  assert.equal(trackedFail.findings[0].rule, "rfc1918-ipv4");
});

// =============================================================================
// v3.0.0 Updater Transaction, Recovery Conflict, Admission Lock & Isolation Tests
// =============================================================================

function initGitPluginRepo(repoDir, { version = "2.5.1", remoteUrl = "https://github.com/AaronWu77/My-Workflow.git", writeDataSettings = false } = {}) {
  fs.mkdirSync(repoDir, { recursive: true });
  createInstallablePluginFixture(repoDir, { version });
  // createPluginFixture writes a fake .git marker; remove it before real git init.
  fs.rmSync(path.join(repoDir, ".git"), { recursive: true, force: true });
  const git = (args) => {
    const res = spawnSync("git", args, { cwd: repoDir, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return String(res.stdout || "").trim();
  };
  git(["init"]);
  git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test User"]);
  git(["remote", "add", "origin", remoteUrl]);
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\ndata/\nrules/*.local.md\n");
  // Copy minimal real scripts/lib modules needed by git-update-worker isolated module graph
  const dstLib = path.join(repoDir, "scripts", "lib");
  fs.mkdirSync(dstLib, { recursive: true });
  for (const modName of [
    "file-lock.mjs",
    "model-capabilities.mjs",
    "runtime-settings.mjs",
    "providers.mjs",
    "settings.mjs",
    "jobs.mjs",
    "win-job.mjs",
    "codex.mjs",
    "transport.mjs",
    "remote-sync-core.mjs"
  ]) {
    fs.copyFileSync(path.join(REPO_ROOT, "scripts", "lib", modName), path.join(dstLib, modName));
  }
  if (writeDataSettings) {
    fs.mkdirSync(path.join(repoDir, "data"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "data", "settings.json"), JSON.stringify(DEFAULT_WORKFLOW_SETTINGS, null, 2) + "\n");
  } else {
    fs.rmSync(path.join(repoDir, "data", "settings.json"), { force: true });
  }
  git(["add", "-A"]);
  git(["commit", "-m", `release v${version}`]);
  return { sha: git(["rev-parse", "HEAD"]), git };
}

function makeFakeReleaseFetch({ tagName = "v3.0.0", releaseCommitSha, tarballBytes = null, checksumsText = null, releaseUrl = null, tarballUrl = null, checksumsUrl = null }) {
  const version = tagName.replace(/^v/, "");
  const tbName = `my-workflow-v${version}.tar.gz`;
  const effectiveTbUrl = tarballUrl || `https://release-assets.githubusercontent.com/AaronWu77/My-Workflow/${tbName}`;
  const effectiveSumUrl = checksumsUrl || "https://release-assets.githubusercontent.com/AaronWu77/My-Workflow/SHA256SUMS.txt";
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/releases/latest")) {
      return new Response(
        JSON.stringify({
          tag_name: tagName,
          html_url: releaseUrl || `https://github.com/AaronWu77/My-Workflow/releases/tag/${tagName}`,
          published_at: "2026-12-22T00:00:00Z",
          body: "v3.0.0 release notes",
          assets: [
            ...(tarballBytes !== null || tarballUrl ? [{ name: tbName, browser_download_url: effectiveTbUrl }] : []),
            ...(checksumsText !== null || checksumsUrl ? [{ name: "SHA256SUMS.txt", browser_download_url: effectiveSumUrl }] : [])
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url.includes("/git/ref/tags/")) {
      return new Response(
        JSON.stringify({ object: { type: "commit", sha: releaseCommitSha } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url === effectiveSumUrl && checksumsText !== null) {
      return new Response(checksumsText, { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (url === effectiveTbUrl && tarballBytes !== null) {
      return new Response(tarballBytes, { status: 200, headers: { "content-type": "application/gzip" } });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls, tbName };
}

test("v3.0.0 updater helpers: canonical GitHub remote, host allowlist, SHA-256 mismatch, and tar traversal/symlink audit", (t) => {
  assert.equal(canonicalizeGitHubRepo("https://github.com/AaronWu77/My-Workflow.git"), "AaronWu77/My-Workflow");
  assert.equal(canonicalizeGitHubRepo("git@github.com:AaronWu77/My-Workflow.git"), "AaronWu77/My-Workflow");
  assert.equal(canonicalizeGitHubRepo("ssh://git@github.com/AaronWu77/My-Workflow"), "AaronWu77/My-Workflow");
  assert.equal(canonicalizeGitHubRepo("https://evil.example/AaronWu77/My-Workflow.git"), null);
  assert.equal(canonicalizeGitHubRepo("https://user:pass@github.com/AaronWu77/My-Workflow.git"), null);
  assert.equal(canonicalizeGitHubRepo("https://github.com/AaronWu77/My-Workflow.git?ref=x"), null);

  assert.equal(
    validateAllowedHttpsUrl("https://objects.githubusercontent.com/assets/release.tar.gz"),
    "https://objects.githubusercontent.com/assets/release.tar.gz"
  );
  assert.throws(() => validateAllowedHttpsUrl("http://github.com/a/b"), (e) => e.code === "DISALLOWED_DOWNLOAD_HOST");
  assert.throws(() => validateAllowedHttpsUrl("https://evil.example/file.tar.gz"), (e) => e.code === "DISALLOWED_DOWNLOAD_HOST");
  assert.throws(() => validateAllowedHttpsUrl("https://tok@github.com/a/b"), (e) => e.code === "DISALLOWED_DOWNLOAD_HOST");

  const payload = Buffer.from("release-bytes");
  const goodHash = crypto.createHash("sha256").update(payload).digest("hex");
  const sumMap = parseChecksumsFile(`${goodHash} *my-workflow-v3.0.0.tar.gz\n`);
  assert.equal(sumMap.get("my-workflow-v3.0.0.tar.gz"), goodHash);
  verifyTarballChecksum(payload, goodHash);
  assert.throws(
    () => verifyTarballChecksum(payload, "0".repeat(64)),
    (e) => e.code === "CHECKSUM_MISMATCH"
  );

  // Tar audit rejects traversal, absolute paths, Windows drives, backslashes, symlinks, and device nodes
  auditTarListing("-rw-r--r-- 0 0 10 Jan 1 plugin.json\n", "plugin.json\n");
  assert.throws(() => auditTarListing("lrwxrwxrwx 0 0 0 Jan 1 link -> /etc/passwd\n", "link\n"), (e) => e.code === "UNSAFE_TAR_ENTRY");
  assert.throws(() => auditTarListing("-rw-r--r-- 0 0 1 Jan 1 a\n", "../escape.txt\n"), (e) => e.code === "UNSAFE_TAR_ENTRY");
  assert.throws(() => auditTarListing("-rw-r--r-- 0 0 1 Jan 1 a\n", "/etc/passwd\n"), (e) => e.code === "UNSAFE_TAR_ENTRY");
  assert.throws(() => auditTarListing("-rw-r--r-- 0 0 1 Jan 1 a\n", "C:/Windows/win.ini\n"), (e) => e.code === "UNSAFE_TAR_ENTRY");
  assert.throws(() => auditTarListing("-rw-r--r-- 0 0 1 Jan 1 a\n", "dir\\evil.txt\n"), (e) => e.code === "UNSAFE_TAR_ENTRY");

  const symRoot = makeTempDir("mw-tar-sym-");
  t.after(() => fs.rmSync(symRoot, { recursive: true, force: true }));
  const realFile = path.join(symRoot, "real.txt");
  fs.writeFileSync(realFile, "ok");
  try {
    fs.symlinkSync(realFile, path.join(symRoot, "sym.txt"));
    assert.throws(() => assertNoSymlinksInTree(symRoot), (e) => e.code === "UNSAFE_TAR_ENTRY");
  } catch (err) {
    if (err?.code !== "EPERM") throw err;
  }
});

test("v3.0.0 updater checkForUpdate: remote-only cache, live local blockers, and --config-dir target isolation", async (t) => {
  const root = makeTempDir("mw-upd-cache-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { storeDir, workflowSettingsPath, codexHome, brainRoot } = isolateRuntimeEnv(t, root);
  const ctx = { codexHome, storeDir, workflowSettingsPath, brainRoot };

  const cfgA = path.join(root, "cfg-a");
  const cfgB = path.join(root, "cfg-b");
  createInstallablePluginFixture(path.join(cfgA, "plugins", "my-workflow"), { version: "2.5.1" });
  createInstallablePluginFixture(path.join(cfgB, "plugins", "my-workflow"), { version: "3.0.0" });
  // Remove dummy .git marker written by createPluginFixture so these simulate Mode A tarball installs
  fs.rmSync(path.join(cfgA, "plugins", "my-workflow", ".git"), { recursive: true, force: true });
  fs.rmSync(path.join(cfgB, "plugins", "my-workflow", ".git"), { recursive: true, force: true });

  assert.equal(resolveUpdateTarget({ configDir: cfgA }).targetDir, path.join(cfgA, "plugins", "my-workflow"));

  const sha = "a".repeat(40);
  const { fetchImpl, calls } = makeFakeReleaseFetch({
    tagName: "v3.0.0",
    releaseCommitSha: sha,
    tarballBytes: Buffer.from("tar"),
    checksumsText: `${"b".repeat(64)}  my-workflow-v3.0.0.tar.gz\n`
  });

  const baseNow = Date.parse("2026-12-22T01:00:00.000Z");
  const first = await checkForUpdate({ ctx, configDir: cfgA, fetchImpl, nowMs: baseNow });
  assert.equal(first.ok, true);
  assert.equal(first.fromCache, false);
  assert.equal(first.currentVersion, "2.5.1");
  assert.equal(first.updateAvailable, true);
  assert.equal(first.canApply, true, JSON.stringify({ blockCode: first.blockCode, blockMessage: first.blockMessage, activeJobIds: first.activeJobIds, installMode: first.installMode, tarballUrl: first.tarballUrl, checksumsUrl: first.checksumsUrl }));
  assert.equal(calls.length, 2);

  // Cache file MUST store only immutable remote release metadata (no local mutable fields)
  const cachedJson = JSON.parse(fs.readFileSync(path.join(storeDir, UPDATE_CACHE_FILE), "utf8"));
  assert.equal("currentVersion" in cachedJson, false);
  assert.equal("activeJobIds" in cachedJson, false);
  assert.equal("canApply" in cachedJson, false);
  assert.equal("installed" in cachedJson, false);
  assert.equal(cachedJson.latestVersion, "3.0.0");

  // Re-check within TTL against cfgB reuses remote cache but recomputes local version (already up to date)
  const second = await checkForUpdate({ ctx, configDir: cfgB, fetchImpl, nowMs: baseNow + 60_000 });
  assert.equal(second.fromCache, true);
  assert.equal(second.currentVersion, "3.0.0");
  assert.equal(second.updateAvailable, false);
  assert.equal(second.canApply, false);
  assert.equal(second.blockCode, "ALREADY_UP_TO_DATE");
  assert.equal(calls.length, 2);

  // Creating an active job blocks cfgA immediately even while reading the cached remote metadata
  const activeJob = createJob(
    { id: "codex-active-upd-1", status: "running", pid: process.pid, kind: "audit", cwd: cfgA },
    ctx
  );
  const blocked = await checkForUpdate({ ctx, configDir: cfgA, fetchImpl, nowMs: baseNow + 120_000 });
  assert.equal(blocked.fromCache, true);
  assert.equal(blocked.canApply, false);
  assert.equal(blocked.blockCode, "ACTIVE_JOBS_RUNNING");
  assert.deepEqual(blocked.activeJobIds, [activeJob.id]);
  assert.equal(calls.length, 2);

  // Expired TTL refreshes remote metadata
  const afterTtl = await checkForUpdate({
    ctx,
    configDir: cfgA,
    fetchImpl,
    nowMs: baseNow + UPDATE_CACHE_TTL_MS + 1
  });
  assert.equal(afterTtl.fromCache, false);
  assert.equal(calls.length, 4);
});

test("v3.0.0 git_update recovery: active-job guard, GIT_RECOVERY_CONFLICT (git/external/unrelated provider.tx), owned provider.tx, !externalMutated skip, and intermediate migration rollback", async (t) => {
  const root = makeTempDir("mw-git-rec-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { storeDir, workflowSettingsPath, codexHome, brainRoot } = isolateRuntimeEnv(t, root);
  const ctx = { codexHome, storeDir, workflowSettingsPath, brainRoot };

  const makeTxEnv = (name) => {
    const configDir = path.join(root, name);
    const txPaths = resolvePluginTxPaths(configDir);
    const localStore = path.join(root, `${name}-store`);
    const localWfSettings = path.join(root, `${name}-wf`, "settings.json");
    fs.mkdirSync(txPaths.txDir, { recursive: true });
    fs.mkdirSync(txPaths.extBackupDir, { recursive: true });
    fs.mkdirSync(localStore, { recursive: true });
    fs.mkdirSync(path.dirname(localWfSettings), { recursive: true });
    const repo = initGitPluginRepo(txPaths.livePluginDir, { version: "2.5.1" });
    const prevSha = repo.sha;
    fs.writeFileSync(path.join(txPaths.livePluginDir, "plugin.json"), JSON.stringify({ name: "my-workflow", version: "3.0.0" }) + "\n");
    repo.git(["add", "plugin.json"]);
    repo.git(["commit", "-m", "v3.0.0"]);
    const targetSha = repo.git(["rev-parse", "HEAD"]);
    const cfgPath = txPaths.configPath;
    fs.writeFileSync(cfgPath, JSON.stringify({ plugins: { "my-workflow": { enabled: true } } }, null, 2) + "\n");
    const origCfg = fs.readFileSync(cfgPath, "utf8");
    const origWf = JSON.stringify({ ...DEFAULT_WORKFLOW_SETTINGS, updatedAt: "2026-12-20T00:00:00.000Z" }, null, 2) + "\n";
    const origProv = JSON.stringify({ version: 2, defaultProvider: "chatgpt", providers: [] }, null, 2) + "\n";
    const origRt = JSON.stringify({ version: 1, model: "gpt-6.2-sol" }, null, 2) + "\n";
    fs.writeFileSync(localWfSettings, origWf);
    fs.writeFileSync(path.join(localStore, "providers.json"), origProv);
    fs.writeFileSync(path.join(localStore, "settings.json"), origRt);
    const existedFlags = snapshotExternalState(txPaths.extBackupDir, {
      workflowSettingsPath: localWfSettings,
      storeDir: localStore
    });
    const preHashes = hashExternalState({ workflowSettingsPath: localWfSettings, storeDir: localStore });
    const tx = {
      kind: "git_update",
      txId: `tx-${name}`,
      phase: "verifying",
      externalMutated: false,
      configMutated: false,
      preHashes,
      expectedPostHashes: null,
      repoDir: txPaths.livePluginDir,
      prevSha,
      targetSha,
      targetVersion: "3.0.0",
      liveModulesDir: path.join(txPaths.livePluginDir, "node_modules"),
      stagingModulesDir: txPaths.npmStagingDir,
      backupModulesDir: txPaths.npmBackupDir,
      hadLiveModules: false,
      extBackupDir: txPaths.extBackupDir,
      storeDir: localStore,
      workflowSettingsPath: localWfSettings,
      isolatedModDir: null,
      ...existedFlags
    };
    return { configDir, txPaths, repo, prevSha, targetSha, localStore, localWfSettings, origCfg, origWf, origProv, origRt, tx };
  };

  // 1. Universal active-job guard runs BEFORE touching Git, external state, or tx.json
  {
    const env = makeTxEnv("guard");
    const activeJobDir = path.join(env.localStore, "jobs", "codex-active-recover-1");
    fs.mkdirSync(activeJobDir, { recursive: true });
    fs.writeFileSync(
      path.join(activeJobDir, "meta.json"),
      JSON.stringify({ id: "codex-active-recover-1", status: "running", pid: process.pid, ownerPid: process.pid }) + "\n"
    );
    fs.writeFileSync(env.txPaths.txPath, JSON.stringify(env.tx, null, 2) + "\n");
    let gitCalled = false;
    await assert.rejects(
      () =>
        recoverInterruptedTransaction({
          configDir: env.configDir,
          txDir: env.txPaths.txDir,
          configPath: env.txPaths.configPath,
          livePluginDir: env.txPaths.livePluginDir,
          backupDir: env.txPaths.backupDir,
          extBackupDir: env.txPaths.extBackupDir,
          txPath: env.txPaths.txPath,
          storeDir: env.localStore,
          gitRunner: () => {
            gitCalled = true;
            return { status: 0, stdout: "" };
          }
        }),
      (e) => e.code === "ACTIVE_JOBS_RUNNING"
    );
    assert.equal(gitCalled, false);
    assert.equal(fs.existsSync(env.txPaths.txPath), true);
    assert.equal(env.repo.git(["rev-parse", "HEAD"]), env.targetSha);
  }

  // 2. !tx.externalMutated skips external restore so post-crash settings/provider edits survive rollback
  {
    const env = makeTxEnv("skip-ext");
    const postCrashWf = JSON.stringify({ ...DEFAULT_WORKFLOW_SETTINGS, updatedAt: "2026-12-22T09:00:00.000Z" }, null, 2) + "\n";
    fs.writeFileSync(env.localWfSettings, postCrashWf);
    fs.writeFileSync(env.txPaths.txPath, JSON.stringify(env.tx, null, 2) + "\n");
    await recoverInterruptedTransaction({
      configDir: env.configDir,
      txDir: env.txPaths.txDir,
      configPath: env.txPaths.configPath,
      livePluginDir: env.txPaths.livePluginDir,
      backupDir: env.txPaths.backupDir,
      extBackupDir: env.txPaths.extBackupDir,
      txPath: env.txPaths.txPath,
      storeDir: env.localStore
    });
    assert.equal(env.repo.git(["rev-parse", "HEAD"]), env.prevSha);
    assert.equal(fs.readFileSync(env.localWfSettings, "utf8"), postCrashWf);
    assert.equal(fs.readFileSync(env.txPaths.configPath, "utf8"), env.origCfg);
    assert.equal(fs.existsSync(env.txPaths.txPath), false);
  }

  // 3. Post-crash dirty Git edit (unstaged first tracked file + nested untracked dir) triggers GIT_RECOVERY_CONFLICT
  // and preserves BOTH live-git edits and pre-update backups cleanly via NUL-delimited -z -uall status
  {
    const env = makeTxEnv("git-dirty");
    const dirtyPluginJson = JSON.stringify({ name: "my-workflow", version: "3.0.0-user-edit" }) + "\n";
    fs.writeFileSync(path.join(env.txPaths.livePluginDir, "plugin.json"), dirtyPluginJson);
    fs.writeFileSync(path.join(env.txPaths.livePluginDir, "..notes.md"), "leading-double-dot-file\n");
    fs.mkdirSync(path.join(env.txPaths.livePluginDir, "untracked-dir", "nested"), { recursive: true });
    fs.writeFileSync(path.join(env.txPaths.livePluginDir, "untracked-dir", "nested", "note.txt"), "keep-nested\n");
    fs.writeFileSync(path.join(env.txPaths.livePluginDir, "user-edit.txt"), "keep-me\n");
    fs.writeFileSync(env.txPaths.txPath, JSON.stringify(env.tx, null, 2) + "\n");
    let conflictErr = null;
    try {
      rollbackGitUpdateTransaction({
        txPath: env.txPaths.txPath,
        tx: env.tx,
        configDir: env.configDir,
        txDir: env.txPaths.txDir
      });
    } catch (err) {
      conflictErr = err;
    }
    assert.equal(conflictErr?.code, "GIT_RECOVERY_CONFLICT");
    assert.equal(fs.existsSync(conflictErr.conflictDir), true);
    assert.equal(
      fs.readFileSync(path.join(conflictErr.conflictDir, "live-git", "plugin.json"), "utf8"),
      dirtyPluginJson,
      "first unstaged tracked modification must not lose its first path character"
    );
    assert.equal(
      fs.readFileSync(path.join(conflictErr.conflictDir, "live-git", "..notes.md"), "utf8"),
      "leading-double-dot-file\n",
      "valid filenames starting with two dots must be preserved in live-git conflict backup"
    );
    assert.equal(
      fs.readFileSync(path.join(conflictErr.conflictDir, "live-git", "untracked-dir", "nested", "note.txt"), "utf8"),
      "keep-nested\n",
      "untracked files inside nested untracked directories must be preserved"
    );
    assert.equal(
      fs.readFileSync(path.join(conflictErr.conflictDir, "live-git", "user-edit.txt"), "utf8"),
      "keep-me\n"
    );
    assert.equal(
      fs.readFileSync(path.join(conflictErr.conflictDir, "backup", "workflow-settings.json"), "utf8"),
      env.origWf
    );
    assert.equal(fs.readFileSync(path.join(env.txPaths.livePluginDir, "user-edit.txt"), "utf8"), "keep-me\n");
    assert.equal(env.repo.git(["rev-parse", "HEAD"]), env.targetSha);
    assert.equal(fs.existsSync(env.txPaths.txPath), true);
  }

  // 3b. Opening Control Center (my_workflow_settings + workflow_app_get_settings) or calling providers/ensureMigrated
  // while an interrupted update tx + update-owned provider.tx.json exist MUST NOT replay provider.tx.json or overwrite post-crash edits
  {
    const env = makeTxEnv("pending-tx-mcp-guard");
    fs.rmSync(path.join(env.localStore, "providers.json"), { force: true });
    const postCrashRuntime = JSON.stringify({ defaultModel: "gpt-6.2-sol", defaultEffort: "high" }, null, 2) + "\n";
    const rtPath = path.join(env.localStore, "settings.json");
    fs.writeFileSync(rtPath, postCrashRuntime);
    const provTxPath = path.join(env.localStore, "provider.tx.json");
    const ownedProvTx =
      JSON.stringify({
        version: 1,
        phase: "applying",
        ownerTxId: env.tx.txId,
        nextRuntimeSettings: { defaultModel: "gpt-6.2-sol", defaultEffort: "low" }
      }) + "\n";
    fs.writeFileSync(provTxPath, ownedProvTx);
    fs.writeFileSync(
      env.txPaths.txPath,
      JSON.stringify({ ...env.tx, externalMutated: true }, null, 2) + "\n"
    );

    const { ensureMigrated, saveSettings, capturePublicStateSnapshot } = await import("../scripts/lib/providers.mjs");
    const guardBase = path.dirname(env.configDir);
    const guardCtx = {
      storeDir: env.localStore,
      workflowSettingsPath: env.localWfSettings,
      codexHome: path.join(guardBase, "codex"),
      brainRoot: path.join(guardBase, "brain")
    };
    fs.mkdirSync(guardCtx.codexHome, { recursive: true });
    fs.mkdirSync(guardCtx.brainRoot, { recursive: true });
    await assert.rejects(() => ensureMigrated(guardCtx, { configDir: env.configDir }), (e) => e.code === "PENDING_UPDATE_TRANSACTION");
    await assert.rejects(() => saveSettings({ defaultEffort: "medium" }, guardCtx), (e) => e.code === "PENDING_UPDATE_TRANSACTION");
    await assert.rejects(() => capturePublicStateSnapshot(guardCtx), (e) => e.code === "PENDING_UPDATE_TRANSACTION");

    const { createWorkflowServer } = await import("../mcp/server.mjs");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const mcp = createWorkflowServer({
      storeDir: env.localStore,
      workflowSettingsPath: env.localWfSettings,
      codexHome: guardCtx.codexHome,
      brainRoot: guardCtx.brainRoot,
      configDir: env.configDir
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "pending-tx-guard-test", version: "1.0.0" });
    await Promise.all([mcp.connect(serverTransport), mcpClient.connect(clientTransport)]);
    t.after(() => Promise.all([mcpClient.close(), mcp.close()]));

    const openRes = await mcpClient.callTool({ name: "my_workflow_settings", arguments: {} });
    assert.equal(Boolean(openRes.isError), false, "opening Control Center must succeed so user can trigger update recovery");
    const getRes = await mcpClient.callTool({ name: "workflow_app_get_settings", arguments: {} });
    assert.equal(
      Boolean(getRes.isError),
      false,
      `loading Control Center settings during pending tx must stay read-only: ${JSON.stringify(getRes)}`
    );
    assert.equal(
      getRes.structuredContent?.codexCatalog?.defaultEffort,
      "high",
      "read-only settings snapshot during pending tx must display persisted disk effort (high), NOT pending provider.tx effort (low)"
    );
    assert.equal(fs.readFileSync(rtPath, "utf8"), postCrashRuntime, "opening Control Center must NOT overwrite post-crash runtime settings");
    assert.equal(fs.existsSync(provTxPath), true, "opening Control Center must NOT replay or delete owned provider.tx.json");

    // Even WITHOUT any provider.tx.json on disk, canonical .my-workflow-tx/.my-workflow.tx.json MUST block
    // ensureMigrated & withProviderLocks (both via explicit configDir and auto-derived plugin data/settings.json layout)
    fs.rmSync(provTxPath, { force: true });
    await assert.rejects(() => ensureMigrated(guardCtx, { configDir: env.configDir }), (e) => e.code === "PENDING_UPDATE_TRANSACTION");
    const realLayoutCtx = {
      ...guardCtx,
      workflowSettingsPath: path.join(env.txPaths.livePluginDir, "data", "settings.json")
    };
    await assert.rejects(() => ensureMigrated(realLayoutCtx), (e) => e.code === "PENDING_UPDATE_TRANSACTION");
    await assert.rejects(() => saveSettings({ defaultEffort: "medium" }, realLayoutCtx), (e) => e.code === "PENDING_UPDATE_TRANSACTION");
    await assert.rejects(() => capturePublicStateSnapshot(realLayoutCtx), (e) => e.code === "PENDING_UPDATE_TRANSACTION");
    fs.writeFileSync(provTxPath, ownedProvTx);

    // CLI `install.mjs update --recover` must be accepted and forward to recoverPendingUpdateImpl
    let cliRecoverCalled = false;
    const cliRec = await runInstallCli(["update", "--recover", "--config-dir", env.configDir], {
      recoverPendingUpdateImpl: async ({ configDir: cd }) => {
        cliRecoverCalled = cd === env.configDir;
        return { ok: true, targetDir: env.txPaths.livePluginDir };
      }
    });
    assert.equal(cliRecoverCalled, true, "install.mjs update --recover must invoke recoverPendingUpdate");
    assert.equal(cliRec.action, "recover");

    const mutRes = await mcpClient.callTool({ name: "workflow_app_save_runtime_settings", arguments: { defaultEffort: "low" } });
    assert.equal(mutRes.isError, true, "mutating settings must be blocked while update tx is pending");

    await assert.rejects(
      () =>
        recoverInterruptedTransaction({
          configDir: env.configDir,
          txDir: env.txPaths.txDir,
          configPath: env.txPaths.configPath,
          livePluginDir: env.txPaths.livePluginDir,
          backupDir: env.txPaths.backupDir,
          extBackupDir: env.txPaths.extBackupDir,
          txPath: env.txPaths.txPath,
          storeDir: env.localStore
        }),
      (e) => e.code === "GIT_RECOVERY_CONFLICT"
    );
  }

  // 3c. Mode A crash recovery cleans up orphaned staged-mod-* isolated module directories
  {
    const modeARoot = makeTempDir("mw-modea-stagedmod-");
    t.after(() => fs.rmSync(modeARoot, { recursive: true, force: true }));
    const modeATxPaths = resolvePluginTxPaths(path.join(modeARoot, "config"));
    fs.mkdirSync(modeATxPaths.txDir, { recursive: true });
    const orphanStagedMod = path.join(modeATxPaths.txDir, "staged-mod-orphan-test");
    fs.mkdirSync(orphanStagedMod, { recursive: true });
    fs.writeFileSync(path.join(orphanStagedMod, "marker.txt"), "stale\n");
    await recoverInterruptedTransaction({
      configDir: modeATxPaths.configDir,
      txDir: modeATxPaths.txDir,
      configPath: modeATxPaths.configPath,
      livePluginDir: modeATxPaths.livePluginDir,
      backupDir: modeATxPaths.backupDir,
      extBackupDir: modeATxPaths.extBackupDir,
      txPath: modeATxPaths.txPath,
      storeDir: path.join(modeARoot, "store")
    });
    assert.equal(fs.existsSync(orphanStagedMod), false, "Mode A recovery must remove orphaned staged-mod-* dirs");
  }

  // 4. Post-crash external edit AND unrelated provider.tx.json preserve BOTH live & backup copies in recovery-conflicts/<txId>/
  {
    const env = makeTxEnv("ext-conflict");
    const migratedWf = JSON.stringify({ ...DEFAULT_WORKFLOW_SETTINGS, updatedAt: "2026-12-22T05:00:00.000Z" }, null, 2) + "\n";
    const postCrashUserWf = JSON.stringify({ ...DEFAULT_WORKFLOW_SETTINGS, updatedAt: "2026-12-22T10:00:00.000Z" }, null, 2) + "\n";
    const unrelatedProvTx = JSON.stringify({ version: 1, phase: "applying", ownerTxId: "other-tx-999" }) + "\n";
    const provTxPath = path.join(env.localStore, "provider.tx.json");
    fs.writeFileSync(env.localWfSettings, migratedWf);
    const expectedWfHash = hashFileState(env.localWfSettings);
    fs.writeFileSync(env.localWfSettings, postCrashUserWf);
    fs.writeFileSync(provTxPath, unrelatedProvTx);
    env.tx.externalMutated = true;
    env.tx.expectedPostHashes = {
      workflowSettings: expectedWfHash,
      providers: env.tx.preHashes.providers,
      runtimeSettings: env.tx.preHashes.runtimeSettings
    };
    fs.writeFileSync(env.txPaths.txPath, JSON.stringify(env.tx, null, 2) + "\n");
    let caught = null;
    try {
      rollbackGitUpdateTransaction({
        txPath: env.txPaths.txPath,
        tx: env.tx,
        configDir: env.configDir,
        txDir: env.txPaths.txDir
      });
    } catch (err) {
      caught = err;
    }
    assert.equal(caught?.code, "GIT_RECOVERY_CONFLICT");
    assert.equal(fs.readFileSync(env.localWfSettings, "utf8"), postCrashUserWf);
    assert.equal(fs.readFileSync(provTxPath, "utf8"), unrelatedProvTx);
    assert.equal(fs.readFileSync(path.join(caught.conflictDir, "live", "workflow-settings.json"), "utf8"), postCrashUserWf);
    assert.equal(fs.readFileSync(path.join(caught.conflictDir, "backup", "workflow-settings.json"), "utf8"), env.origWf);
    assert.equal(fs.readFileSync(path.join(caught.conflictDir, "live", "provider.tx.json"), "utf8"), unrelatedProvTx);
    assert.equal(env.repo.git(["rev-parse", "HEAD"]), env.targetSha);
  }

  // 5. Intermediate live-migration failure (file 1 written matching expectedPostHash, file 2 still preHash) + owned provider.tx.json rolls back cleanly
  {
    const env = makeTxEnv("mid-migrate-ok");
    const migratedWf = JSON.stringify({ ...DEFAULT_WORKFLOW_SETTINGS, updatedAt: "2026-12-22T06:00:00.000Z" }, null, 2) + "\n";
    const migratedProv = JSON.stringify({ version: 2, defaultProvider: "chatgpt", providers: [{ id: "m" }] }, null, 2) + "\n";
    const tmpWf = path.join(root, "tmp-wf.json");
    const tmpProv = path.join(root, "tmp-prov.json");
    fs.writeFileSync(tmpWf, migratedWf);
    fs.writeFileSync(tmpProv, migratedProv);
    env.tx.externalMutated = true;
    env.tx.expectedPostHashes = {
      workflowSettings: hashFileState(tmpWf),
      providers: hashFileState(tmpProv),
      runtimeSettings: env.tx.preHashes.runtimeSettings
    };
    // Simulate partial migration: workflowSettings written, providers NOT written yet, owned provider.tx.json left behind
    fs.writeFileSync(env.localWfSettings, migratedWf);
    const ownedProvTxPath = path.join(env.localStore, "provider.tx.json");
    fs.writeFileSync(ownedProvTxPath, JSON.stringify({ version: 1, phase: "applying", ownerTxId: env.tx.txId }) + "\n");
    fs.writeFileSync(env.txPaths.txPath, JSON.stringify(env.tx, null, 2) + "\n");
    rollbackGitUpdateTransaction({
      txPath: env.txPaths.txPath,
      tx: env.tx,
      configDir: env.configDir,
      txDir: env.txPaths.txDir
    });
    assert.equal(fs.readFileSync(env.localWfSettings, "utf8"), env.origWf);
    assert.equal(fs.readFileSync(path.join(env.localStore, "providers.json"), "utf8"), env.origProv);
    assert.equal(fs.existsSync(ownedProvTxPath), false);
    assert.equal(env.repo.git(["rev-parse", "HEAD"]), env.prevSha);
    assert.equal(fs.existsSync(env.txPaths.txPath), false);
  }

  // 6. applyReleaseUpdate Step 0 performs pre-preflight recovery of interrupted git_update
  {
    const env = makeTxEnv("step0-preflight");
    fs.writeFileSync(env.txPaths.txPath, JSON.stringify(env.tx, null, 2) + "\n");
    const { fetchImpl } = makeFakeReleaseFetch({ tagName: "v2.5.1", releaseCommitSha: env.prevSha });
    await assert.rejects(
      () =>
        applyReleaseUpdate({
          ctx: { codexHome, storeDir: env.localStore, workflowSettingsPath: env.localWfSettings, brainRoot },
          configDir: env.configDir,
          fetchImpl
        }),
      (e) => e.code === "ALREADY_UP_TO_DATE"
    );
    assert.equal(fs.existsSync(env.txPaths.txPath), false);
    assert.equal(env.repo.git(["rev-parse", "HEAD"]), env.prevSha);
  }

  // Silence unused warning
  assert.ok(ctx.storeDir);
});

test("v3.0.0 admission lock race, Mode A TOCTOU revalidation, and expectedToolCount: from_staged forward compat", async (t) => {
  const root = makeTempDir("mw-admit-toctou-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { storeDir, workflowSettingsPath, codexHome, brainRoot } = isolateRuntimeEnv(t, root);
  const ctx = { codexHome, storeDir, workflowSettingsPath, brainRoot };

  // 1. Active update-admission.lock blocks createJob and releases cleanly when validateBeforeSwap throws
  const configDir = path.join(root, "cfg");
  const prevSrc = path.join(root, "prev-src");
  const nextSrc = path.join(root, "next-src");
  createInstallablePluginFixture(prevSrc, { version: "2.5.1", toolCount: 14 });
  createInstallablePluginFixture(nextSrc, { version: "3.1.0", toolCount: 16 });
  setupCodexModules(configDir);

  await applySyncBundle({
    bundle: buildPluginBundle(prevSrc, { checkFreshMtime: false }),
    remoteConfigDir: configDir,
    configAction: "preserve",
    runTests: false,
    verifySidecar: true,
    verifyMcpHandshake: true,
    expectedToolCount: "from_staged"
  });

  // Admission lock contention test: hold update-admission.lock in a separate child process
  // because createJob acquires update-admission.lock synchronously (acquireLockSync).
  const holderScript = [
    `import { acquireLock, releaseDirLockIfOwned } from ${JSON.stringify(LOCK_MODULE_URL)};`,
    `const h = await acquireLock({ dir: ${JSON.stringify(storeDir)}, lockName: "update-admission.lock", timeoutMs: 2000 });`,
    'process.stdout.write("LOCKED\\n");',
    "await new Promise((r) => setTimeout(r, 250));",
    "releaseDirLockIfOwned(h);"
  ].join("\n");
  const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    holder.stdout.setEncoding("utf8").once("data", () => resolve());
    holder.once("error", reject);
    holder.once("exit", (code) => { if (code !== 0) reject(new Error(`holder exited ${code}`)); });
  });
  const t0 = Date.now();
  const queued = createJob({ id: "codex-admit-race-1", status: "completed", kind: "audit", cwd: root }, ctx);
  assert.ok(Date.now() - t0 >= 150, `Expected createJob to wait for update-admission.lock (waited ${Date.now() - t0}ms)`);
  await new Promise((resolve) => holder.once("close", resolve));
  assert.equal(fs.existsSync(jobPaths(queued.id, ctx).meta), true);

  // TOCTOU validateBeforeSwap rejection rolls back cleanly and releases admission lock
  await assert.rejects(
    () =>
      applySyncBundle({
        bundle: buildPluginBundle(nextSrc, { checkFreshMtime: false }),
        remoteConfigDir: configDir,
        configAction: "preserve",
        runTests: false,
        verifySidecar: true,
        verifyMcpHandshake: false,
        expectedToolCount: "from_staged",
        validateBeforeSwap: async () => {
          const err = new Error("Live version bumped concurrently");
          err.code = "ALREADY_UP_TO_DATE";
          throw err;
        }
      }),
    (e) => e.code === "ALREADY_UP_TO_DATE"
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(configDir, "plugins", "my-workflow", "plugin.json"), "utf8")).version,
    "2.5.1"
  );
  assert.equal(fs.existsSync(path.join(storeDir, "update-admission.lock")), false);

  // Forward-compat: expectedToolCount: "from_staged" accepts a 16-tool staged release cleanly!
  fs.writeFileSync(
    path.join(nextSrc, "scripts", "lib", "remote-sync-core.mjs"),
    fs.readFileSync(path.join(REPO_ROOT, "scripts", "lib", "remote-sync-core.mjs"), "utf8").replace(
      "export const EXPECTED_MCP_TOOL_COUNT = 14;",
      "export const EXPECTED_MCP_TOOL_COUNT = 16;"
    )
  );
  const fwdRes = await applySyncBundle({
    bundle: buildPluginBundle(nextSrc, { checkFreshMtime: false }),
    remoteConfigDir: configDir,
    configAction: "preserve",
    runTests: false,
    verifySidecar: true,
    verifyMcpHandshake: true,
    expectedToolCount: "from_staged"
  });
  assert.equal(fwdRes.ok, true);
  assert.equal(fwdRes.mcpHandshake.toolCount, 16);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(configDir, "plugins", "my-workflow", "plugin.json"), "utf8")).version,
    "3.1.0"
  );
});

test("v3.0.0 Mode B runGitUpdateWorker: isolated module graph, missing data/settings.json, provider.tx recovery before snapshot, and commit SHA/version checks", async (t) => {
  const root = makeTempDir("mw-git-worker-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { storeDir, workflowSettingsPath, codexHome, brainRoot } = isolateRuntimeEnv(t, root);

  const configDir = path.join(root, "config");
  const txPaths = resolvePluginTxPaths(configDir);
  const remoteBare = path.join(root, "origin.git");
  fs.mkdirSync(remoteBare, { recursive: true });
  assert.equal(spawnSync("git", ["init", "--bare", remoteBare], { encoding: "utf8" }).status, 0);
  assert.equal(spawnSync("git", ["--git-dir", remoteBare, "symbolic-ref", "HEAD", "refs/heads/main"], { encoding: "utf8" }).status, 0);

  // Build v2.5.1 checkout WITHOUT local data/settings.json
  const repo = initGitPluginRepo(txPaths.livePluginDir, { version: "2.5.1", writeDataSettings: false });
  assert.equal(fs.existsSync(path.join(txPaths.livePluginDir, "data", "settings.json")), false);
  const prevSha = repo.sha;

  // Create v3.0.0 commit + tag on a sibling workdir and push into remoteBare
  const upstreamDir = path.join(root, "upstream");
  fs.cpSync(txPaths.livePluginDir, upstreamDir, { recursive: true });
  const upGit = (args) => {
    const res = spawnSync("git", args, { cwd: upstreamDir, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `upstream git ${args.join(" ")} failed: ${res.stderr}`);
    return String(res.stdout || "").trim();
  };
  createInstallablePluginFixture(upstreamDir, { version: "3.0.0" });
  // Restore real .git metadata if createPluginFixture dropped a fake .git marker inside upstreamDir
  fs.rmSync(path.join(upstreamDir, ".git", "HEAD.lock"), { force: true });
  fs.rmSync(path.join(upstreamDir, ".git"), { recursive: true, force: true });
  fs.cpSync(path.join(txPaths.livePluginDir, ".git"), path.join(upstreamDir, ".git"), { recursive: true });
  fs.rmSync(path.join(upstreamDir, "data", "settings.json"), { force: true });
  fs.writeFileSync(path.join(upstreamDir, ".gitignore"), "node_modules/\ndata/\nrules/*.local.md\n");
  fs.rmSync(path.join(upstreamDir, ".git", "index"), { force: true });
  upGit(["add", "-A"]);
  upGit(["commit", "-m", "release v3.0.0"]);
  const targetSha = upGit(["rev-parse", "HEAD"]);
  upGit(["tag", "v3.0.0", targetSha]);
  // Fetch tag into local repo while keeping origin URL canonical (use skipFetch: true in worker deps)
  repo.git(["fetch", upstreamDir, "refs/tags/v3.0.0:refs/tags/v3.0.0"]);

  // Seed legacy provider.tx.json to verify it is recovered BEFORE snapshotExternalState
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(
    path.join(storeDir, "provider.tx.json"),
    JSON.stringify({
      version: 1,
      phase: "applying",
      previousRuntimeSettingsExisted: false,
      previousRuntimeSettingsRaw: null
    }) + "\n"
  );

  // 1. Commit SHA mismatch fails cleanly before merging
  await assert.rejects(
    () =>
      runGitUpdateWorker(
        {
          configDir,
          repo: "AaronWu77/My-Workflow",
          tagName: "v3.0.0",
          latestVersion: "3.0.0",
          releaseCommitSha: "f".repeat(40),
          storeDir,
          workflowSettingsPath,
          codexHome,
          brainRoot
        },
        { skipFetch: true }
      ),
    (e) => e.code === "GIT_RELEASE_COMMIT_MISMATCH"
  );
  assert.equal(repo.git(["rev-parse", "HEAD"]), prevSha);

  // 2. plugin.json version mismatch fails cleanly
  await assert.rejects(
    () =>
      runGitUpdateWorker(
        {
          configDir,
          repo: "AaronWu77/My-Workflow",
          tagName: "v3.0.0",
          latestVersion: "3.0.1",
          releaseCommitSha: targetSha,
          storeDir,
          workflowSettingsPath,
          codexHome,
          brainRoot
        },
        { skipFetch: true }
      ),
    (e) => e.code === "VERSION_MISMATCH"
  );
  assert.equal(repo.git(["rev-parse", "HEAD"]), prevSha);

  // 3. Valid Mode B run succeeds without local data/settings.json, recovers provider.tx.json, and cleans git-mod-*
  const ok = await runGitUpdateWorker(
    {
      configDir,
      repo: "AaronWu77/My-Workflow",
      tagName: "v3.0.0",
      latestVersion: "3.0.0",
      releaseCommitSha: targetSha,
      storeDir,
      workflowSettingsPath,
      codexHome,
      brainRoot
    },
    {
      skipFetch: true,
      runNpmCi: ({ stagingDir }) => {
        writeFakeDeps(path.join(stagingDir, "node_modules"));
      }
    }
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.mode, "git");
  assert.equal(ok.previousVersion, "2.5.1");
  assert.equal(ok.version, "3.0.0");
  assert.equal(ok.mcpHandshake.toolCount, EXPECTED_MCP_TOOL_COUNT);
  assert.equal(repo.git(["rev-parse", "HEAD"]), targetSha);
  assert.equal(fs.existsSync(path.join(storeDir, "provider.tx.json")), false);
  assert.equal(fs.existsSync(txPaths.txPath), false);
  assert.equal(
    fs.readdirSync(txPaths.txDir).some((n) => n.startsWith("git-mod-")),
    false,
    "isolated git-mod-* dir must be removed after worker completes"
  );

  // 4. Real subprocess integration: spawn git-update-worker.mjs directly, verify lock owner PID === child.pid, kill mid-tx, and recover cleanly
  const subRoot = makeTempDir("mw-git-worker-subproc-");
  t.after(() => fs.rmSync(subRoot, { recursive: true, force: true }));
  const subCfgDir = path.join(subRoot, "config");
  const subTxPaths = resolvePluginTxPaths(subCfgDir);
  const subStore = path.join(subRoot, "store");
  const subCodexHome = path.join(subRoot, "codex");
  const subBrain = path.join(subRoot, "brain");
  const subRemoteBare = path.join(subRoot, "origin.git");
  fs.mkdirSync(subStore, { recursive: true });
  fs.mkdirSync(subCodexHome, { recursive: true });
  fs.mkdirSync(subBrain, { recursive: true });
  fs.mkdirSync(subRemoteBare, { recursive: true });
  assert.equal(spawnSync("git", ["init", "--bare", subRemoteBare], { encoding: "utf8" }).status, 0);
  assert.equal(spawnSync("git", ["--git-dir", subRemoteBare, "symbolic-ref", "HEAD", "refs/heads/main"], { encoding: "utf8" }).status, 0);
  const subRepo = initGitPluginRepo(subTxPaths.livePluginDir, {
    version: "2.5.1",
    remoteUrl: "git@github.com:AaronWu77/My-Workflow.git",
    writeDataSettings: false
  });
  const subPrevSha = subRepo.sha;
  const subUpDir = path.join(subRoot, "upstream");
  fs.cpSync(subTxPaths.livePluginDir, subUpDir, { recursive: true });
  createInstallablePluginFixture(subUpDir, { version: "3.0.0" });
  fs.rmSync(path.join(subUpDir, ".git"), { recursive: true, force: true });
  fs.cpSync(path.join(subTxPaths.livePluginDir, ".git"), path.join(subUpDir, ".git"), { recursive: true });
  fs.rmSync(path.join(subUpDir, "data", "settings.json"), { force: true });
  fs.writeFileSync(path.join(subUpDir, ".gitignore"), "node_modules/\ndata/\nrules/*.local.md\n");
  const subUpGit = (args) => {
    const r = spawnSync("git", args, { cwd: subUpDir, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `subUpGit ${args.join(" ")} failed: ${r.stderr}`);
    return String(r.stdout || "").trim();
  };
  fs.rmSync(path.join(subUpDir, ".git", "index"), { force: true });
  subUpGit(["add", "-A"]);
  subUpGit(["commit", "-m", "release v3.0.0"]);
  const subTargetSha = subUpGit(["rev-parse", "HEAD"]);
  subUpGit(["tag", "v3.0.0", subTargetSha]);
  subUpGit(["push", subRemoteBare, "main", "refs/tags/v3.0.0"]);

  // Inject a slow fake npm shim in PATH AND use GIT_SSH_COMMAND -> local `git upload-pack` so the real
  // worker subprocess executes a genuine offline `git fetch --tags origin` against the canonical GitHub SSH remote
  // on both Windows and POSIX without any network access or shell-dependent git.cmd shim.
  const shimDir = path.join(subRoot, "shim-bin");
  fs.mkdirSync(shimDir, { recursive: true });
  const lockMarkerFile = path.join(subRoot, "npm-started.flag");
  const fakeNpmScript = path.join(shimDir, "fake-npm.mjs");
  fs.writeFileSync(
    fakeNpmScript,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(lockMarkerFile)}, String(process.pid)); setTimeout(() => {}, 5000);\n`
  );
  const fakeSshScript = path.join(shimDir, "fake-ssh-upload-pack.mjs");
  fs.writeFileSync(
    fakeSshScript,
    [
      'import { spawnSync } from "node:child_process";',
      `const r = spawnSync("git", ["upload-pack", ${JSON.stringify(subRemoteBare)}], { stdio: "inherit", windowsHide: true });`,
      "process.exit(r.status ?? 1);",
      ""
    ].join("\n")
  );
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(shimDir, "npm.cmd"), `@echo off\r\n"${process.execPath}" "${fakeNpmScript}" %*\r\n`);
  } else {
    const npmShPath = path.join(shimDir, "npm");
    fs.writeFileSync(npmShPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeNpmScript}" "$@"\n`, { mode: 0o755 });
  }

  const workerScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "lib", "git-update-worker.mjs");
  const childEnv = { ...process.env };
  const pathKey = Object.keys(childEnv).find((k) => k.toLowerCase() === "path") || "PATH";
  childEnv[pathKey] = `${shimDir}${path.delimiter}${childEnv[pathKey] || ""}`;
  childEnv.GIT_SSH_COMMAND = `"${process.execPath.replace(/\\/g, "/")}" "${fakeSshScript.replace(/\\/g, "/")}"`;
  childEnv.CODEX_HOME = subCodexHome;
  childEnv.MY_WORKFLOW_STORE_DIR = subStore;
  childEnv.MY_WORKFLOW_BRAIN_ROOT = subBrain;
  const child = spawn(process.execPath, [workerScript], {
    env: childEnv,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  });
  let childStdout = "";
  let childStderr = "";
  child.stdout.on("data", (d) => {
    childStdout += String(d);
  });
  child.stderr.on("data", (d) => {
    childStderr += String(d);
  });
  child.stdin.end(
    JSON.stringify({
      configDir: subCfgDir,
      repo: "AaronWu77/My-Workflow",
      tagName: "v3.0.0",
      latestVersion: "3.0.0",
      releaseCommitSha: subTargetSha,
      storeDir: subStore,
      workflowSettingsPath: path.join(subTxPaths.livePluginDir, "data", "settings.json"),
      codexHome: subCodexHome,
      brainRoot: subBrain
    })
  );
  const waitStart = Date.now();
  while (!fs.existsSync(lockMarkerFile) && child.exitCode === null && Date.now() - waitStart < 10000) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(
    fs.existsSync(lockMarkerFile),
    true,
    `real git-update-worker subprocess must reach npm swap phase (exit=${child.exitCode}, stdout=${childStdout.slice(-400)}, stderr=${childStderr.slice(-400)})`
  );
  const syncOwner = JSON.parse(fs.readFileSync(path.join(subTxPaths.txDir, ".my-workflow-sync.lock", "owner.json"), "utf8"));
  const admOwner = JSON.parse(fs.readFileSync(path.join(subStore, "update-admission.lock", "owner.json"), "utf8"));
  assert.equal(syncOwner.pid, child.pid, "sync lock must be owned directly by git-update-worker PID");
  assert.equal(admOwner.pid, child.pid, "update-admission.lock must be owned directly by git-update-worker PID");

  // Kill the worker (and its fake-npm grandchild on Windows so cwd handle closes) mid-transaction
  // and confirm post-crash recovery rolls back Git cleanly
  const fakeNpmPid = Number.parseInt(fs.readFileSync(lockMarkerFile, "utf8").trim(), 10);
  child.kill("SIGKILL");
  if (Number.isInteger(fakeNpmPid) && fakeNpmPid > 0) {
    try {
      process.kill(fakeNpmPid, "SIGKILL");
    } catch {
      // already exited
    }
  }
  await new Promise((r) => child.once("close", r));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fs.existsSync(subTxPaths.txPath), true);
  await recoverInterruptedTransaction({
    configDir: subCfgDir,
    txDir: subTxPaths.txDir,
    configPath: subTxPaths.configPath,
    livePluginDir: subTxPaths.livePluginDir,
    backupDir: subTxPaths.backupDir,
    extBackupDir: subTxPaths.extBackupDir,
    txPath: subTxPaths.txPath,
    storeDir: subStore
  });
  assert.equal(subRepo.git(["rev-parse", "HEAD"]), subPrevSha, "interrupted worker must roll back cleanly to prevSha");
  assert.equal(fs.existsSync(subTxPaths.txPath), false);

  // 5. Stalled response body times out cleanly under fetchBytesWithHostAllowlist
  const stalledRes = await checkForUpdate({
    ctx: { storeDir: subStore, brainRoot: subBrain, codexHome: subCodexHome },
    configDir: subCfgDir,
    force: true,
    timeoutMs: 60,
    fetchImpl: async (_url, { signal }) => ({
      ok: true,
      status: 200,
      url: "https://api.github.com/repos/AaronWu77/My-Workflow/releases/latest",
      headers: new Headers(),
      body: {
        getReader() {
          return {
            read() {
              return new Promise((_res, rej) => {
                if (signal?.aborted) rej(signal.reason || new Error("aborted"));
                else signal?.addEventListener("abort", () => rej(signal.reason || new Error("aborted")), { once: true });
              });
            },
            cancel() {},
            releaseLock() {}
          };
        }
      }
    })
  });
  assert.equal(stalledRes.ok, false);
  assert.match(stalledRes.error || "", /timed out|aborted/i);
});
