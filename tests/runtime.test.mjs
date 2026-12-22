import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { cmdCancel, executeJob, integrateStagedChanges, rollbackStagedIntegration } from "../scripts/codex-runner.mjs";
import { clearRolloutCache, readRolloutTailMetricsCached } from "../scripts/lib/cache.mjs";
import { buildCodexArgs, createJsonlAccumulator, providerEnv, runCodex } from "../scripts/lib/codex.mjs";
import {
  isManagedTargetAlive,
  isProcessGroupAlive,
  killChildTree,
  killPidTree,
  terminatePidTreeAndWait
} from "../scripts/lib/codex.mjs";
import { acquireLock, acquireLockSync, readLockOwner, releaseDirLockIfOwned } from "../scripts/lib/file-lock.mjs";
import {
  buildWinJobSpawnSpec,
  isWindowsJobAlive,
  makeWinJobName,
  terminateWindowsJob
} from "../scripts/lib/win-job.mjs";
import { git, isGitRepo } from "../scripts/lib/git.mjs";
import {
  HTTP_CHAT_READ_TOOLS,
  HTTP_CHAT_TOOLS,
  HTTP_CHAT_WRITE_TOOLS,
  createWorkspaceAccessGuard,
  executeHttpChatJob,
  executeWorkspaceTool,
  readRegularUtf8FileBounded,
  shouldSendReasoningEffort
} from "../scripts/lib/http-chat-engine.mjs";
import {
  adoptPreallocatedJob,
  cancelJobById,
  commitJobTerminalMeta,
  createJob,
  isActiveStatus,
  isJobProcessesAlive,
  paths as jobPaths,
  readMeta,
  readMetaUncached,
  readSession,
  reconcile,
  resumeSession,
  spawnUnderJobLockSync,
  transitionJobToIntegrating,
  updateMeta
} from "../scripts/lib/jobs.mjs";
import {
  PROVIDER_PRESETS,
  capturePublicStateSnapshot,
  deleteProvider,
  ensureMigrated,
  loadProviders,
  migrateLegacyProvidersAndSettingsLocked,
  normalizeProviderRecord,
  publicProviders,
  recoverPendingProviderTx,
  redactSecrets,
  resolveProviderEngine,
  resolveRoute,
  saveProvider,
  saveSettings,
  setDefaultProvider,
  testProviderConnection
} from "../scripts/lib/providers.mjs";
import {
  loadSettings,
  resolveRuntimeContext as resolveFromRuntimeSettings
} from "../scripts/lib/runtime-settings.mjs";
import {
  DEFAULT_WORKFLOW_SETTINGS,
  buildSettingsPayload,
  projectPublicProvider,
  readCodexCatalog,
  readWorkflowSettings,
  resolveEffectiveCodexRoute,
  resolveRuntimeContext as resolveFromSettings,
  saveWorkflowSettings
} from "../scripts/lib/settings.mjs";
import {
  clearWsFailure,
  detectWsFallback,
  getWsCooldownState,
  recordWsFailure,
  resolveTransportPlan
} from "../scripts/lib/transport.mjs";
import {
  DISPOSABLE_CACHE_FILES,
  cleanStorage,
  scanStorage,
  selectStorageCleanupTargets
} from "../scripts/lib/storage.mjs";
import {
  collectLiveWorkflowProtection,
  collectLiveWorkflowProtectionLocked,
  collectStateJobReferences,
  initCodingPhase,
  recordCodingSliceResult
} from "../scripts/lib/workflow-state.mjs";
import { buildDashboardSnapshot, computeSnapshotEtag } from "../scripts/lib/usage.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const RUNNER_PATH = path.join(PLUGIN_ROOT, "scripts", "codex-runner.mjs");

function makeCtx(t, prefix = "mw-rt-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, "codex-home");
  const storeDir = path.join(root, "store");
  const workflowSettingsPath = path.join(root, "data", "settings.json");
  const brainRoot = path.join(root, "brain");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(brainRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  return {
    root,
    workspace,
    ctx: resolveFromRuntimeSettings({ codexHome, storeDir, workflowSettingsPath, brainRoot })
  };
}

function ctxEnv(ctx, extra = {}) {
  return {
    ...process.env,
    CODEX_HOME: ctx.codexHome,
    MY_WORKFLOW_STORE_DIR: ctx.storeDir,
    MY_WORKFLOW_SETTINGS_PATH: ctx.workflowSettingsPath,
    MY_WORKFLOW_BRAIN_ROOT: ctx.brainRoot,
    ...extra
  };
}

function runRunner(args, { cwd, ctx, env = {}, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER_PATH, ...args], {
      cwd,
      env: ctxEnv(ctx, env),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false
    });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
    }, timeoutMs);
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8")
      });
    });
  });
}

async function startMockServer(t, handler) {
  const server = http.createServer(async (req, res) => {
    res.setHeader("Connection", "close");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let jsonBody = null;
    try {
      jsonBody = rawBody ? JSON.parse(rawBody) : null;
    } catch {}
    await handler(req, res, { rawBody, jsonBody });
  });
  server.keepAliveTimeout = 1;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}/v1`;
}

test("resolveRuntimeContext, providerEnv propagation, and real ~/.codex untouched", async (t) => {
  const realCodexPluginDir = path.join(os.homedir(), ".codex", "antigravity-plugin");
  const realProvidersFile = path.join(realCodexPluginDir, "providers.json");
  const existedBefore = fs.existsSync(realProvidersFile);
  const mtimeBefore = existedBefore ? fs.statSync(realProvidersFile).mtimeMs : null;

  const { ctx } = makeCtx(t);
  assert.deepEqual(resolveFromRuntimeSettings(ctx), resolveFromSettings(ctx));
  assert.throws(() => resolveFromRuntimeSettings({ ctx }), /Invalid RuntimeContext key "ctx"/);
  assert.throws(() => resolveFromRuntimeSettings(new Date()), /RuntimeContext overrides must be a plain object/);
  assert.throws(
    () => buildSettingsPayload({ ctx, storeDir: ctx.storeDir }),
    /Pass either opts\.ctx or flat RuntimeContext fields, not both/
  );
  await assert.rejects(() => saveWorkflowSettings({}, { ctx }), /Invalid RuntimeContext key "ctx"/);

  const orig = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    CODEX_API_KEY: process.env.CODEX_API_KEY
  };
  t.after(() => {
    for (const [k, v] of Object.entries(orig)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.OPENAI_API_KEY = "sk-ambient-leak";
  process.env.CODEX_API_KEY = "sk-ambient-codex";

  const env = providerEnv("sk-explicit-123456", ctx);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.CODEX_API_KEY, undefined);
  assert.equal(env.AG_CODEX_REQUEST_KEY, "sk-explicit-123456");
  assert.equal(env.CODEX_HOME, ctx.codexHome);
  assert.equal(env.MY_WORKFLOW_STORE_DIR, ctx.storeDir);
  assert.equal(env.MY_WORKFLOW_SETTINGS_PATH, ctx.workflowSettingsPath);
  assert.equal(env.MY_WORKFLOW_BRAIN_ROOT, ctx.brainRoot);

  // Confirm real ~/.codex was never touched
  assert.equal(fs.existsSync(realProvidersFile), existedBefore);
  if (existedBefore) {
    assert.equal(fs.statSync(realProvidersFile).mtimeMs, mtimeBefore);
  }
});

test("exhaustive (auth, wireApi) schema, legacy providers.json migration, presets, and settings payload", async (t) => {
  const { ctx } = makeCtx(t);

  assert.equal(resolveProviderEngine({ auth: "chatgpt_oauth", wireApi: null }), "codex_cli");
  assert.equal(resolveProviderEngine({ auth: "api_key", wireApi: "responses" }), "codex_cli");
  assert.equal(resolveProviderEngine({ auth: "api_key", wireApi: "chat" }), "native_http_chat");

  assert.throws(() => resolveProviderEngine({ auth: "chatgpt_oauth", wireApi: "chat" }), /Unsupported/);
  assert.throws(() => resolveProviderEngine({ auth: "api_key", wireApi: null }), /Unsupported/);
  assert.throws(() => resolveProviderEngine({ auth: "api_key", wireApi: "ws" }), /Unsupported/);
  assert.throws(() => resolveProviderEngine({ auth: "oauth2", wireApi: null }), /Unsupported/);

  // Legacy providers.json lacking auth / wireApi normalizes once at read boundary
  fs.writeFileSync(
    path.join(ctx.storeDir, "providers.json"),
    JSON.stringify({
      version: 1,
      defaultProvider: "legacyproxy",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"] },
        {
          id: "legacyproxy",
          label: "Legacy Proxy",
          baseUrl: "https://legacy.example/v1",
          models: [{ alias: "m1", id: "legacy-model-1" }]
        },
        {
          id: "ds",
          label: "DeepSeek",
          auth: "api_key",
          baseUrl: "https://api.deepseek.com/v1",
          wireApi: "chat",
          models: [{ alias: "deepseek-chat", id: "deepseek-chat" }]
        }
      ]
    }),
    "utf8"
  );

  const loaded = await loadProviders(ctx);
  assert.equal(loaded.providers[0].auth, "chatgpt_oauth");
  assert.equal(loaded.providers[0].wireApi, null);
  assert.equal(loaded.providers[0].engine, "codex_cli");

  assert.equal(loaded.providers[1].auth, "api_key");
  assert.equal(loaded.providers[1].wireApi, "responses");
  assert.equal(loaded.providers[1].engine, "codex_cli");

  assert.equal(loaded.providers[2].auth, "api_key");
  assert.equal(loaded.providers[2].wireApi, "chat");
  assert.equal(loaded.providers[2].engine, "native_http_chat");

  const pub = publicProviders(loaded, ctx);
  assert.equal(pub[2].wireApi, "chat");
  assert.equal(pub[2].engine, "native_http_chat");

  const projected = projectPublicProvider({
    id: "ds",
    auth: "api_key",
    wireApi: "chat",
    baseUrl: "https://api.deepseek.com/v1",
    models: [{ id: "deepseek-chat", efforts: [], effort: null }]
  });
  assert.equal(projected.wireApi, "chat");
  assert.equal(projected.engine, "native_http_chat");

  const catalog = readCodexCatalog(ctx);
  assert.equal(catalog.providers[2].engine, "native_http_chat");
  const route = resolveEffectiveCodexRoute({
    mode: "plan",
    cliProvider: "ds",
    workflowSettings: DEFAULT_WORKFLOW_SETTINGS,
    codexCatalog: catalog
  });
  assert.equal(route.ok, true);
  assert.equal(route.wireApi, "chat");
  assert.equal(route.engine, "native_http_chat");

  const payload = buildSettingsPayload(ctx);
  assert.equal(payload.providerPresets.length, 5);
  assert.deepEqual(
    PROVIDER_PRESETS.map((p) => p.id),
    ["deepseek", "openrouter", "siliconflow", "openai", "custom-chat"]
  );
  assert.equal(resolveTransportPlan(loaded.providers[2], "ws-first", ctx).engine, "native_http_chat");
});

test("deleteProvider crash recovery after step 1 & step 2, stale-PID lock reclamation, and pure publicProviders", async (t) => {
  const { ctx } = makeCtx(t);
  await saveProvider(
    {
      id: "deepseek",
      label: "DeepSeek",
      aliases: ["ds"],
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "chat",
      retryPolicy: "default",
      models: [{ alias: "chat", id: "deepseek-chat", efforts: ["low", "medium", "high"], effort: "high" }],
      apiKey: "sk-ds-secret-12345"
    },
    ctx
  );
  await setDefaultProvider("deepseek", ctx);
  await saveWorkflowSettings(
    {
      codexOverrides: {
        plan: { provider: "ds", model: "chat", effort: "high" }, // alias reference!
        code: { provider: "deepseek", model: "chat", effort: "medium" } // id reference!
      }
    },
    ctx
  );

  // Cannot delete chatgpt
  await assert.rejects(() => deleteProvider("chatgpt", ctx), /cannot be deleted/);

  // 1) Simulate crash after Step 1 (workflowSettingsPath written, providers.json/credentials.json untouched)
  await assert.rejects(() => deleteProvider("deepseek", ctx, { __testAbortAfterStep: 1 }), { code: "TEST_ABORT" });
  const txFile = path.join(ctx.storeDir, "provider.tx.json");
  assert.equal(fs.existsSync(txFile), true);
  assert.equal(readWorkflowSettings(ctx).codexOverrides.plan.provider, "follow");
  assert.equal(readWorkflowSettings(ctx).codexOverrides.code.provider, "follow");

  // publicProviders() must never mutate disk (tx file still present, raw providers.json still has deepseek)
  const purePub = publicProviders(ctx);
  assert.equal(purePub.some((p) => p.id === "deepseek"), false); // reflects committed tx in-memory
  assert.equal(fs.existsSync(txFile), true);
  const rawBeforeRecover = JSON.parse(fs.readFileSync(path.join(ctx.storeDir, "providers.json"), "utf8"));
  assert.equal(rawBeforeRecover.providers.some((p) => p.id === "deepseek"), true);

  // Recover journal cleanly
  const recovered1 = await recoverPendingProviderTx(ctx);
  assert.equal(recovered1, true);
  assert.equal(fs.existsSync(txFile), false);
  const regAfter1 = await loadProviders(ctx);
  assert.equal(regAfter1.defaultProvider, "chatgpt");
  assert.equal(regAfter1.providers.some((p) => p.id === "deepseek"), false);
  const credsAfter1 = JSON.parse(fs.readFileSync(path.join(ctx.storeDir, "credentials.json"), "utf8"));
  assert.equal(credsAfter1.deepseek, undefined);

  // 2) Re-create, place a stale dead-PID providers.lock, and simulate crash after Step 2
  await saveProvider(
    {
      id: "deepseek2",
      label: "DeepSeek 2",
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "chat",
      models: [{ alias: "chat", id: "deepseek-chat", efforts: ["low", "medium", "high"], effort: "high" }],
      apiKey: "sk-ds2-secret-99999"
    },
    ctx
  );
  const staleLockDir = path.join(ctx.storeDir, "providers.lock");
  fs.mkdirSync(staleLockDir, { recursive: true });
  fs.writeFileSync(
    path.join(staleLockDir, "owner.json"),
    JSON.stringify({ pid: 999999, token: "dead-token", acquiredAt: new Date().toISOString() })
  );

  await assert.rejects(() => deleteProvider("deepseek2", ctx, { __testAbortAfterStep: 2 }), { code: "TEST_ABORT" });
  assert.equal(fs.existsSync(txFile), true);
  const credsMid = JSON.parse(fs.readFileSync(path.join(ctx.storeDir, "credentials.json"), "utf8"));
  assert.ok(credsMid.deepseek2?.apiKey); // step 3 hasn't run yet

  // loadProviders recovers pending tx automatically
  const regAfter2 = await loadProviders(ctx);
  assert.equal(fs.existsSync(txFile), false);
  assert.equal(regAfter2.providers.some((p) => p.id === "deepseek2"), false);
  const credsAfter2 = JSON.parse(fs.readFileSync(path.join(ctx.storeDir, "credentials.json"), "utf8"));
  assert.equal(credsAfter2.deepseek2, undefined);

  // Crash after step 3 (credentials written, tx journal still pending)
  await saveProvider(
    { id: "deepseek3", label: "DeepSeek 3", baseUrl: "https://api.deepseek.com/v1", wireApi: "chat", models: [{ alias: "chat", id: "deepseek-chat", efforts: ["high"], effort: "high" }], apiKey: "sk-key-3" },
    ctx
  );
  await assert.rejects(() => deleteProvider("deepseek3", ctx, { __testAbortAfterStep: 3 }), { code: "TEST_ABORT" });
  assert.equal(fs.existsSync(txFile), true);
  assert.equal(readCodexCatalog(ctx).providers.some((p) => p.id === "deepseek3"), false);
  await recoverPendingProviderTx(ctx);
  assert.equal(fs.existsSync(txFile), false);
});

test("testProviderConnection probes native_http_chat (200 tool ok, 400 tool fallback, 401 fail-fast) and codex_cli boundary", async (t) => {
  const { ctx } = makeCtx(t);
  let mode = "ok";
  const seenUrls = [];
  const baseUrl = await startMockServer(t, (req, res, { jsonBody }) => {
    seenUrls.push(`${req.method} ${req.url}`);
    if (req.url === "/v1/models") {
      if (mode === "401") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid key sk-secret-abc" } }));
        return;
      }
      if (mode === "404-models") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Not found" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "deepseek-chat" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      if (mode === "400-tools" && Array.isArray(jsonBody?.tools)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "tools parameter not supported" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
      return;
    }
    res.writeHead(404).end();
  });

  await saveProvider(
    {
      id: "ds",
      label: "DeepSeek Mock",
      baseUrl,
      wireApi: "chat",
      models: [{ alias: "chat", id: "deepseek-chat", efforts: ["low", "medium", "high"], effort: "high" }],
      apiKey: "sk-secret-abc"
    },
    ctx
  );

  // Full OK with toolCalling
  const okRes = await testProviderConnection("ds", null, ctx);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.engine, "native_http_chat");
  assert.equal(okRes.capabilities.modelsEndpoint, "ok");
  assert.equal(okRes.capabilities.chatCompletions, "ok");
  assert.equal(okRes.capabilities.toolCalling, "ok");
  assert.equal(okRes.capabilities.modelTested, "deepseek-chat");

  // 404 on /models + 400 tool rejection -> fallback without tools
  mode = "404-models";
  const fallbackRes = await testProviderConnection(
    "ds",
    {
      baseUrl,
      wireApi: "chat",
      retryPolicy: "default",
      models: [{ alias: "chat", id: "deepseek-chat", efforts: ["high"], effort: "high" }]
    },
    ctx
  );
  assert.equal(fallbackRes.capabilities.modelsEndpoint, "unsupported");
  assert.equal(fallbackRes.capabilities.toolCalling, "ok");

  mode = "400-tools";
  const noToolsRes = await testProviderConnection("ds", null, ctx);
  assert.equal(noToolsRes.ok, true);
  assert.equal(noToolsRes.capabilities.chatCompletions, "ok");
  assert.equal(noToolsRes.capabilities.toolCalling, "unsupported");

  // 401 on /models fails fast without hitting /chat/completions
  seenUrls.length = 0;
  mode = "401";
  const authErr = await testProviderConnection("ds", null, ctx);
  assert.equal(authErr.ok, false);
  assert.equal(authErr.status, 401);
  assert.equal(authErr.capabilities.modelsEndpoint, "error");
  assert.deepEqual(seenUrls, ["GET /v1/models"]);
  assert.equal(authErr.error.includes("sk-secret-abc"), false);

  // codex_cli never hits /chat/completions (use hermetic mock CODEX_BIN so test is offline & deterministic)
  const mockBin = path.join(path.dirname(ctx.storeDir), "mock-codex.mjs");
  fs.writeFileSync(
    mockBin,
    'process.stdin.resume();\nprocess.stdin.on("data", () => { process.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\\n"); });\n',
    "utf8"
  );
  const prevCodexBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = mockBin;
  t.after(() => {
    if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevCodexBin;
  });

  seenUrls.length = 0;
  mode = "ok";
  await saveProvider(
    {
      id: "resp",
      label: "Responses Mock",
      baseUrl,
      wireApi: "responses",
      models: [{ alias: "sol", id: "gpt-6.2-sol", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" }],
      apiKey: "sk-resp-123"
    },
    ctx
  );
  const cliProbe = await testProviderConnection("resp", null, ctx);
  assert.equal(cliProbe.engine, "codex_cli");
  assert.equal(cliProbe.ok, true);
  assert.ok(!seenUrls.includes("POST /v1/chat/completions"));
});

test("createWorkspaceAccessGuard & 4 read-only tools reject NUL, symlink jailbreak, deny prefixes, and non-Git diff", (t) => {
  const { root, workspace, ctx } = makeCtx(t);
  const outsideFile = path.join(root, "outside-secret.txt");
  fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE", "utf8");

  const extraRoot = path.join(root, "extra-plan-dir");
  fs.mkdirSync(extraRoot, { recursive: true });
  fs.writeFileSync(path.join(extraRoot, "plan.md"), "# Plan\nAll good\n", "utf8");

  // Nested storeDir & auth.json inside workspace must STILL be denied
  const nestedStore = path.join(workspace, ".nested-store");
  fs.mkdirSync(nestedStore, { recursive: true });
  fs.writeFileSync(path.join(nestedStore, "credentials.json"), '{"ds":{"apiKey":"sk-nested"}}', "utf8");
  const nestedCodexHome = path.join(workspace, ".nested-codex");
  fs.mkdirSync(nestedCodexHome, { recursive: true });
  fs.writeFileSync(path.join(nestedCodexHome, "auth.json"), '{"tokens":{}}', "utf8");

  fs.writeFileSync(path.join(workspace, "app.js"), "const key = 'sk-secret-value-123456';\nconsole.log(key);\n", "utf8");
  fs.writeFileSync(path.join(workspace, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
  const bigLines = Array.from({ length: 450 }, (_, i) => `line-${i + 1}`).join("\n");
  fs.writeFileSync(path.join(workspace, "big.txt"), bigLines, "utf8");

  let symlinkCreated = false;
  const linkPath = path.join(workspace, "escape-link.txt");
  try {
    fs.symlinkSync(outsideFile, linkPath, "file");
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may forbid file symlinks; test directory junction or skip symlink creation
    try {
      const outsideDir = path.join(root, "outside-dir");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE", "utf8");
      fs.symlinkSync(outsideDir, path.join(workspace, "escape-dir"), "junction");
      symlinkCreated = true;
    } catch {}
  }

  const guard = createWorkspaceAccessGuard({
    cwd: workspace,
    storeDir: nestedStore,
    codexHome: nestedCodexHome,
    extraReadRoots: [extraRoot]
  });

  // NUL & outside traversal denied
  assert.throws(() => guard.assertPathAllowed("app\0.js"), /NUL/);
  assert.throws(() => guard.assertPathAllowed("../outside-secret.txt"), /outside allowed/);

  // Explicit deny prefixes denied even inside cwd
  assert.throws(() => guard.assertPathAllowed(".nested-store/credentials.json"), /Access denied/);
  assert.throws(() => guard.assertPathAllowed(".nested-codex/auth.json"), /Access denied/);
  assert.throws(() => guard.assertPathAllowed(path.join(os.homedir(), ".ssh", "id_rsa"), { allowMissing: true }), /Access denied/);
  assert.throws(() => guard.assertPathAllowed(path.join(os.homedir(), ".gnupg", "secring"), { allowMissing: true }), /Access denied/);
  assert.throws(() => guard.assertPathAllowed(path.join(os.homedir(), ".aws", "credentials"), { allowMissing: true }), /Access denied/);

  if (symlinkCreated) {
    const target = fs.existsSync(linkPath) ? "escape-link.txt" : "escape-dir/secret.txt";
    assert.throws(() => guard.assertPathAllowed(target), /outside allowed/);
  }

  // Extra read root allowed
  const inspectedPaths = new Set();
  const secrets = ["sk-secret-value-123456"];
  const toolCtx = { guard, secrets, inspectedPaths };

  const planRead = executeWorkspaceTool("read_file", { path: path.join(extraRoot, "plan.md") }, toolCtx);
  assert.ok(planRead.content.includes("# Plan"));

  // Secret redacted & 400-line cap enforced & binary rejected
  const appRead = executeWorkspaceTool("read_file", { path: "app.js" }, toolCtx);
  assert.equal(appRead.content.includes("sk-secret-value-123456"), false);
  assert.ok(appRead.content.includes("[REDACTED]"));

  const binRead = executeWorkspaceTool("read_file", { path: "bin.dat" }, toolCtx);
  assert.match(binRead.error, /binary/i);

  const bigRead = executeWorkspaceTool("read_file", { path: "big.txt" }, toolCtx);
  assert.equal(bigRead.endLine, 400);
  assert.equal(bigRead.truncated, true);

  const searchRes = executeWorkspaceTool("search_text", { query: "sk-secret-value" }, toolCtx);
  assert.equal(searchRes.hits.length, 1);
  assert.equal(searchRes.hits[0].text.includes("sk-secret-value-123456"), false);

  // Non-Git git_diff returns clean structured guidance
  const diffNonGit = executeWorkspaceTool("git_diff", {}, toolCtx);
  assert.equal(diffNonGit.error, "Not a git repository; use read_file, list_dir, or search_text.");
});

test("git_diff enforces read-only git, validated base_ref, and -- separator in git repo", (t) => {
  const { workspace, ctx } = makeCtx(t);
  const init = spawnSync("git", ["init"], { cwd: workspace, encoding: "utf8" });
  if (init.status !== 0) return; // git unavailable in environment
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: workspace });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: workspace });
  fs.writeFileSync(path.join(workspace, "a.txt"), "v1\n", "utf8");
  spawnSync("git", ["add", "a.txt"], { cwd: workspace });
  spawnSync("git", ["commit", "-m", "init"], { cwd: workspace });
  fs.writeFileSync(path.join(workspace, "a.txt"), "v2 sk-leak-in-diff-999\n", "utf8");

  const guard = createWorkspaceAccessGuard({
    cwd: workspace,
    storeDir: ctx.storeDir,
    codexHome: ctx.codexHome
  });
  const toolCtx = { guard, secrets: ["sk-leak-in-diff-999"], inspectedPaths: new Set() };

  const badRef = executeWorkspaceTool("git_diff", { base_ref: "--output=/tmp/pwn" }, toolCtx);
  assert.match(badRef.error, /Invalid git ref/);

  const goodDiff = executeWorkspaceTool("git_diff", { file_path: "a.txt" }, toolCtx);
  assert.ok(goodDiff.diff.includes("+v2 [REDACTED]"));
  assert.equal(goodDiff.diff.includes("sk-leak-in-diff-999"), false);
});

test("reasoning_effort gating, DeepSeek reasoning_content tool loop, durable commit, and Round-2 --parent-job", async (t) => {
  const { root, workspace, ctx } = makeCtx(t);
  fs.writeFileSync(path.join(workspace, "hello.js"), "export const x = 42;\n", "utf8");

  assert.equal(shouldSendReasoningEffort("https://api.openai.com/v1", "gpt-5", "high"), false);
  assert.equal(shouldSendReasoningEffort("https://openrouter.ai/api/v1", "openai/gpt-5", "medium"), true);
  assert.equal(shouldSendReasoningEffort("https://openrouter.ai/api/v1", "openai/o3", "medium"), false);
  assert.equal(shouldSendReasoningEffort("https://api.deepseek.com/v1", "deepseek-v4-pro", "high"), true);
  assert.equal(shouldSendReasoningEffort("https://api.deepseek.com/v1", "deepseek-reasoner", "high"), false);
  assert.equal(shouldSendReasoningEffort("https://api.openai.com/v1", "gpt-4o", "high"), false);

  const recordedBodies = [];
  const baseUrl = await startMockServer(t, (req, res, { jsonBody }) => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    recordedBodies.push(jsonBody);
    const hasToolResult = jsonBody.messages.some((m) => m.role === "tool");
    if (!hasToolResult) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          usage: { prompt_tokens: 100, completion_tokens: 20 },
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                reasoning_content: "Need to inspect hello.js first.",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "read_file", arguments: JSON.stringify({ path: "hello.js" }) }
                  }
                ]
              }
            }
          ]
        })
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        usage: { prompt_tokens: 150, completion_tokens: 30 },
        choices: [
          {
            message: {
              role: "assistant",
              content: "Reviewed hello.js cleanly.\nVERDICT: PASS"
            }
          }
        ]
      })
    );
  });

  await saveProvider(
    {
      id: "deepseek",
      label: "DeepSeek",
      baseUrl,
      wireApi: "chat",
      models: [{ alias: "r1", id: "deepseek-reasoner", efforts: [], effort: null }],
      apiKey: "sk-ds-loop-secret"
    },
    ctx
  );

  // Round 1 non-Git workspace review via CLI codex-runner.mjs
  const extraDir = path.join(root, "audit-state");
  fs.mkdirSync(extraDir, { recursive: true });
  const r1 = await runRunner(
    ["review", "--provider", "deepseek", "--model", "r1", "Inspect hello.js"],
    {
      cwd: workspace,
      ctx,
      env: { MY_WORKFLOW_READ_ROOTS: JSON.stringify([extraDir]) }
    }
  );
  assert.equal(r1.code, 0, r1.stderr || r1.stdout);
  assert.ok(r1.stdout.includes("VERDICT: PASS"));
  assert.equal(recordedBodies.length, 2);

  // Turn 1 omitted reasoning_effort
  assert.equal(recordedBodies[0].reasoning_effort, undefined);
  // Turn 2 preserved reasoning_content on intra-turn tool_calls assistant message
  const assistantToolMsg = recordedBodies[1].messages.find((m) => m.role === "assistant" && m.tool_calls);
  assert.equal(assistantToolMsg.reasoning_content, "Need to inspect hello.js first.");

  // Verify durable commit artifacts & session.json (no reasoning_content, has inspectedPaths)
  const sessionMatch = r1.stdout.match(/\bsession=([A-Za-z0-9_-]+)/);
  assert.ok(sessionMatch);
  const r1Jobs = fs.readdirSync(path.join(ctx.storeDir, "jobs"));
  assert.equal(r1Jobs.length, 1);
  const r1JobId = r1Jobs[0];
  const r1Meta = readMeta(r1JobId, ctx);
  assert.equal(r1Meta.status, "completed");
  assert.equal(r1Meta.engine, "native_http_chat");
  assert.equal(r1Meta.tokens.total, 300);
  assert.equal(r1Meta.tokens.tokensKnown, true);

  const r1Session = readSession(r1JobId, ctx);
  assert.deepEqual(r1Session.inspectedPaths, ["hello.js"]);
  assert.equal(JSON.stringify(r1Session).includes("reasoning_content"), false);
  const r1Log = fs.readFileSync(jobPaths(r1JobId, ctx).log, "utf8");
  assert.ok(r1Log.includes('"token_count"'));
  assert.ok(r1Log.includes('"turn.completed"'));

  // Round 2 continuation via --parent-job
  recordedBodies.length = 0;
  const r2 = await runRunner(
    ["review", "--provider", "deepseek", "--model", "r1", "--parent-job", r1JobId, "Follow up"],
    { cwd: workspace, ctx }
  );
  assert.equal(r2.code, 0, r2.stderr || r2.stdout);
  const r2FirstUserMsgs = recordedBodies[0].messages.filter((m) => m.role === "user");
  assert.ok(r2FirstUserMsgs.some((m) => m.content.includes("[Round 1 inspected paths: hello.js]")));
  assert.equal(JSON.stringify(recordedBodies[0]).includes("Need to inspect hello.js first."), false);

  // Strict resumeSession rejections
  const provider = (await loadProviders(ctx)).providers.find((p) => p.id === "deepseek");
  assert.throws(
    () => resumeSession({ "parent-job": r1JobId }, provider, path.join(root, "other-cwd"), { model: "deepseek-reasoner", kind: "review", reviewScope: "workspace", ctx }),
    /working directory/
  );
  assert.throws(
    () => resumeSession({ "parent-job": r1JobId }, provider, workspace, { model: "other-model", kind: "review", reviewScope: "workspace", ctx }),
    /model/
  );
  assert.throws(
    () => resumeSession({ "parent-job": r1JobId }, provider, workspace, { model: "deepseek-reasoner", kind: "task", reviewScope: "workspace", ctx }),
    /incompatible/
  );
  assert.throws(
    () => resumeSession({ "parent-job": r1JobId }, provider, workspace, { model: "deepseek-reasoner", kind: "review", reviewScope: "branch:main", ctx }),
    /reviewScope/
  );
  // Non-completed parent job rejected
  createJob({ id: "failed-job-1", kind: "review", cwd: workspace, status: "failed", providerId: "deepseek", baseUrl, model: "deepseek-reasoner", sessionId: "s-fail" }, ctx);
  assert.throws(
    () => resumeSession({ "parent-job": "failed-job-1" }, provider, workspace, { model: "deepseek-reasoner", kind: "review", reviewScope: null, ctx }),
    /not completed/
  );
});

test("HTTP 401, 400, signal cancellation, and non-Git codex_cli rejection", async (t) => {
  const { workspace, ctx } = makeCtx(t);
  let httpMode = "401";
  const baseUrl = await startMockServer(t, async (req, res) => {
    if (httpMode === "hang") {
      // Hold connection open until aborted
      req.on("close", () => res.destroy());
      return;
    }
    const status = httpMode === "401" ? 401 : 400;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Simulated ${status} with sk-bad-secret` } }));
  });

  await saveProvider(
    {
      id: "ds",
      label: "DeepSeek Err",
      baseUrl,
      wireApi: "chat",
      models: [{ alias: "chat", id: "deepseek-chat", efforts: ["low", "medium", "high"], effort: "high" }],
      apiKey: "sk-bad-secret"
    },
    ctx
  );

  // 401 failure path
  const res401 = await runRunner(["task", "--provider", "ds", "do work"], { cwd: workspace, ctx });
  assert.equal(res401.code, 1);
  assert.equal(res401.stdout.includes("sk-bad-secret"), false);
  const job401 = fs.readdirSync(path.join(ctx.storeDir, "jobs"))[0];
  assert.equal(readMeta(job401, ctx).status, "failed");
  assert.ok(fs.readFileSync(jobPaths(job401, ctx).log, "utf8").includes('"turn.failed"'));

  // 400 failure path
  httpMode = "400";
  const res400 = await runRunner(["task", "--provider", "ds", "do work"], { cwd: workspace, ctx });
  assert.equal(res400.code, 1);

  // Cancellation via AbortSignal in executeHttpChatJob -> status: "cancelled", exitCode: 130
  httpMode = "hang";
  const ac = new AbortController();
  const provider = (await loadProviders(ctx)).providers.find((p) => p.id === "ds");
  const cancelJobId = "task-cancel-test";
  const cancelMeta = createJob(
    {
      id: cancelJobId,
      kind: "task",
      cwd: workspace,
      providerId: "ds",
      providerLabel: "DeepSeek Err",
      baseUrl,
      model: "deepseek-chat",
      effort: "high",
      engine: "native_http_chat"
    },
    ctx
  );
  setTimeout(() => ac.abort(new Error("user cancelled")), 80);
  const cancelRes = await executeHttpChatJob(
    cancelMeta,
    {
      engine: "native_http_chat",
      provider,
      options: { cwd: workspace, prompt: "hang", model: "deepseek-chat", effort: "high" },
      secrets: ["sk-bad-secret"],
      extraReadRoots: []
    },
    "sk-bad-secret",
    ctx,
    { abortSignal: ac.signal }
  );
  assert.equal(cancelRes.code, 130);
  assert.equal(cancelRes.finished.status, "cancelled");
  assert.equal(cancelRes.finished.exitCode, 130);

  // Non-Git codex_cli review without --files fails cleanly
  const nonGitCli = await runRunner(["review", "--provider", "chatgpt"], { cwd: workspace, ctx });
  assert.equal(nonGitCli.code, 1);
  assert.match(nonGitCli.stdout, /Not inside a git repository/);
});

test("usage.mjs aggregates API local job tokens (tokensKnown aware), billing.spend: null, and ETag invalidation", async (t) => {
  const { workspace, ctx } = makeCtx(t);
  await saveProvider(
    {
      id: "ds",
      label: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "chat",
      models: [{ alias: "chat", id: "deepseek-chat", efforts: ["low", "medium", "high"], effort: "high" }],
      apiKey: "sk-usage-secret"
    },
    ctx
  );

  const nowIso = new Date().toISOString();
  createJob(
    {
      id: "job-known-tokens",
      kind: "review",
      cwd: workspace,
      providerId: "ds",
      providerLabel: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      engine: "native_http_chat",
      model: "deepseek-chat",
      effort: "high",
      status: "completed",
      createdAt: nowIso,
      finishedAt: nowIso,
      tokens: { input: 300, cachedInput: 0, output: 120, total: 420, tokensKnown: true }
    },
    ctx
  );
  createJob(
    {
      id: "job-unknown-tokens",
      kind: "task",
      cwd: workspace,
      providerId: "ds",
      providerLabel: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      engine: "native_http_chat",
      model: "deepseek-chat",
      effort: "high",
      status: "completed",
      createdAt: nowIso,
      finishedAt: nowIso,
      tokens: { input: 0, cachedInput: 0, output: 0, total: 0, tokensKnown: false }
    },
    ctx
  );

  const snap = await buildDashboardSnapshot({ provider: "ds", forceRefresh: false }, ctx);
  assert.equal(snap.metricsStatus, "local_only");
  assert.equal(snap.billing.spend, null);
  assert.equal(snap.billing.available, false);
  assert.equal(snap.tokenStats.totalTokens, 420);
  assert.equal(snap.tokenStats.todayTokens, 420);
  assert.equal(snap.tokenStats.totalSessions, 2);
  assert.equal(snap.recentRequests.find((r) => r.id === "job-known-tokens").tokensKnown, true);
  const recUnknown = snap.recentRequests.find((r) => r.id === "job-unknown-tokens");
  assert.equal(recUnknown.tokensKnown, false);
  assert.equal(recUnknown.tokensBreakdownKnown, false);
  assert.equal(recUnknown.inputTokens, null);
  assert.equal(recUnknown.outputTokens, null);
  assert.equal(recUnknown.tokens, null);

  // ETag invalidation on providerId, baseUrl, providers.json, credentials.json, settings.json, and storeDir
  const e1 = computeSnapshotEtag({ provider: "ds" }, ctx);
  assert.equal(e1, snap.etag);

  const eChatgpt = computeSnapshotEtag({ provider: "chatgpt" }, ctx);
  assert.notEqual(eChatgpt, e1);

  await saveProvider(
    {
      id: "ds",
      label: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v2", // changed baseUrl
      wireApi: "chat",
      models: [{ alias: "chat", id: "deepseek-chat", efforts: ["low", "medium", "high"], effort: "high" }],
      apiKey: "sk-usage-secret"
    },
    ctx
  );
  const e2 = computeSnapshotEtag({ provider: "ds" }, ctx);
  assert.notEqual(e2, e1);

  await saveSettings({ defaultEffort: "low" }, ctx);
  const e3 = computeSnapshotEtag({ provider: "ds" }, ctx);
  assert.notEqual(e3, e2);

  // Different storeDir produces different ETag even with identical provider ID
  const other = makeCtx(t, "mw-rt-other-");
  await saveProvider(
    {
      id: "ds",
      label: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v2",
      wireApi: "chat",
      models: [{ alias: "chat", id: "deepseek-chat", efforts: ["low", "medium", "high"], effort: "high" }],
      apiKey: "sk-usage-secret"
    },
    other.ctx
  );
  const eOtherStore = computeSnapshotEtag({ provider: "ds" }, other.ctx);
  assert.notEqual(eOtherStore, e3);
});

test("R2 runtime regressions: malformed loadSettings, HTTP resume/missing parent/timeout, buildCodexArgs review resume, cmdCancel completed, git fail-fast, model-400 no fallback", async (t) => {
  const { ctx, workspace } = makeCtx(t, "mw-rt-r2-");

  // 1. Corrupt runtime settings.json throws on loadSettings
  fs.mkdirSync(ctx.storeDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.storeDir, "settings.json"), "{broken json");
  assert.throws(() => loadSettings(ctx));
  fs.rmSync(path.join(ctx.storeDir, "settings.json"), { force: true });

  // 2. buildCodexArgs puts `exec resume <id>` before review flags
  const resumeReviewArgs = buildCodexArgs({
    provider: { id: "chatgpt", label: "ChatGPT", auth: "chatgpt_oauth", wireApi: null },
    kind: "review",
    cwd: workspace,
    resumeId: "thread_123",
    prompt: "R2 follow-up",
    model: "gpt-6.2-sol",
    effort: "high"
  });
  const resumeIdx = resumeReviewArgs.indexOf("resume");
  assert.equal(resumeReviewArgs[0], "exec");
  assert.ok(resumeIdx > 0);
  assert.equal(resumeReviewArgs[resumeIdx + 1], "thread_123");
  assert.equal(resumeReviewArgs.includes("review"), false);

  // 3. git() fails fast while isGitRepo() returns false cleanly
  assert.equal(isGitRepo(workspace), false);
  assert.throws(() => git(["rev-parse", "--verify", "does-not-exist"], workspace), /git rev-parse/);

  // 4. cmdCancel refuses to overwrite already completed job
  const completedId = "task-completed-keep";
  createJob(
    {
      id: completedId,
      kind: "task",
      cwd: workspace,
      providerId: "chatgpt",
      providerLabel: "ChatGPT",
      engine: "codex_cli",
      model: "gpt-6.2-sol",
      effort: "high",
      status: "completed",
      exitCode: 0,
      phase: "done",
      finishedAt: "2026-12-18T12:00:00.000Z"
    },
    ctx
  );
  assert.equal(await cmdCancel([completedId], ctx), 0);
  const keptMeta = readMeta(completedId, ctx);
  assert.equal(keptMeta.status, "completed");
  assert.equal(keptMeta.exitCode, 0);

  // 5. HTTP chat: preserves options.resumeId, fails fast on missing parentJobId session, exits 124 on jobTimeoutMs, and model-400 does not retry tool-free
  let mode = "ok";
  let chatHitCount = 0;
  const baseUrl = await startMockServer(t, (req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "deepseek-chat" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      chatHitCount++;
      if (mode === "model-400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model not found: bad-model" } }));
        return;
      }
      if (mode === "hang") return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
      return;
    }
    res.writeHead(404).end();
  });

  await saveProvider(
    {
      id: "ds2",
      label: "DeepSeek R2",
      baseUrl,
      wireApi: "chat",
      models: [{ alias: "chat", id: "deepseek-chat", efforts: ["low", "medium", "high"], effort: "high" }],
      apiKey: "sk-r2-secret"
    },
    ctx
  );
  const provider = (await loadProviders(ctx)).providers.find((p) => p.id === "ds2");

  mode = "model-400";
  chatHitCount = 0;
  const modelErrProbe = await testProviderConnection("ds2", null, ctx);
  assert.equal(modelErrProbe.ok, false);
  assert.equal(modelErrProbe.status, 400);
  assert.equal(chatHitCount, 1);

  mode = "ok";
  const r2Meta = createJob(
    { id: "task-http-resume-id", kind: "task", cwd: workspace, providerId: "ds2", providerLabel: "DeepSeek R2", baseUrl, model: "deepseek-chat", effort: "high", engine: "native_http_chat" },
    ctx
  );
  const r2Res = await executeHttpChatJob(
    r2Meta,
    { engine: "native_http_chat", provider, options: { cwd: workspace, prompt: "hi", model: "deepseek-chat", effort: "high", resumeId: "http_kept_session_1" }, secrets: ["sk-r2-secret"] },
    "sk-r2-secret",
    ctx
  );
  assert.equal(r2Res.code, 0);
  assert.equal(r2Res.finished.sessionId, "http_kept_session_1");
  assert.equal(readSession("task-http-resume-id", ctx).sessionId, "http_kept_session_1");

  const missingParentMeta = createJob(
    { id: "task-http-missing-parent", kind: "task", cwd: workspace, providerId: "ds2", providerLabel: "DeepSeek R2", baseUrl, model: "deepseek-chat", effort: "high", engine: "native_http_chat" },
    ctx
  );
  const missingParentRes = await executeHttpChatJob(
    missingParentMeta,
    { engine: "native_http_chat", provider, options: { cwd: workspace, prompt: "r2", model: "deepseek-chat", effort: "high", parentJobId: "nonexistent-parent-job" }, secrets: ["sk-r2-secret"] },
    "sk-r2-secret",
    ctx
  );
  assert.equal(missingParentRes.code, 1);
  assert.equal(missingParentRes.finished.status, "failed");
  assert.match(missingParentRes.stderr, /missing or corrupt/);

  mode = "hang";
  const timeoutMeta = createJob(
    { id: "task-http-timeout", kind: "task", cwd: workspace, providerId: "ds2", providerLabel: "DeepSeek R2", baseUrl, model: "deepseek-chat", effort: "high", engine: "native_http_chat" },
    ctx
  );
  const timeoutRes = await executeHttpChatJob(
    timeoutMeta,
    { engine: "native_http_chat", provider, options: { cwd: workspace, prompt: "hang", model: "deepseek-chat", effort: "high" }, secrets: ["sk-r2-secret"] },
    "sk-r2-secret",
    ctx,
    { jobTimeoutMs: 60 }
  );
  assert.equal(timeoutRes.code, 124);
  assert.equal(timeoutRes.finished.status, "failed");
  assert.equal(timeoutRes.finished.exitCode, 124);
  assert.equal(timeoutRes.finished.phase, "timeout");

  // 6. Strict RuntimeContext null rejection
  assert.throws(() => resolveFromRuntimeSettings(null), /plain object/);
  assert.throws(() => buildSettingsPayload({ ctx: null, storeDir: ctx.storeDir }), /Pass either opts\.ctx or flat/);
});

test("v2.0.0 single-row multi-effort models, strict API alias matching, independent provider effort & strictNew validation", async (t) => {
  const { ctx } = makeCtx(t, "mw-v20-effort-");
  await saveProvider(
    {
      id: "ds-multi",
      label: "DeepSeek Multi",
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "chat",
      models: [
        { alias: "ds-v4", id: "deepseek-v4-pro", efforts: ["low", "high", "max"], effort: "high" },
        { alias: "ds-flash", id: "deepseek-flash", efforts: ["low", "high", "max"], effort: "low" }
      ],
      apiKey: "sk-multi-123"
    },
    ctx
  );

  // Duplicate upstream model ID rejected under strictNew
  await assert.rejects(
    () =>
      saveProvider(
        {
          id: "ds-dup",
          label: "DeepSeek Dup",
          baseUrl: "https://api.deepseek.com/v1",
          wireApi: "chat",
          models: [
            { alias: "ds-fast", id: "deepseek-v4-pro", efforts: ["low"], effort: "low" },
            { alias: "ds-deep", id: "deepseek-v4-pro", efforts: ["max"], effort: "max" }
          ],
          apiKey: "sk-multi-123"
        },
        ctx
      ),
    /Duplicate model IDs/
  );

  // Invalid efforts/effort pairing rejected
  await assert.rejects(
    () =>
      saveProvider(
        {
          id: "ds-bad-pair",
          label: "DeepSeek Bad Pair",
          baseUrl: "https://api.deepseek.com/v1",
          wireApi: "chat",
          models: [{ alias: "m1", id: "deepseek-v4-pro", efforts: [], effort: "high" }],
          apiKey: "sk-bad"
        },
        ctx
      ),
    /effort must be null/
  );
  await assert.rejects(
    () =>
      saveProvider(
        {
          id: "ds-bad-def",
          label: "DeepSeek Bad Def",
          baseUrl: "https://api.deepseek.com/v1",
          wireApi: "chat",
          models: [{ alias: "m1", id: "deepseek-v4-pro", efforts: ["low", "high"], effort: "max" }],
          apiKey: "sk-bad"
        },
        ctx
      ),
    /must be one of its enabled efforts/
  );

  // Save ChatGPT global defaultEffort=max; then save provider-specific effort and clear it with "follow"
  await saveSettings({ defaultEffort: "max" }, ctx);
  await saveSettings({ provider: "ds-multi", taskModel: "ds-v4", defaultEffort: "low" }, ctx);
  const afterProvEffort = loadSettings(ctx);
  assert.equal(afterProvEffort.defaultEffort, "max");
  assert.equal(afterProvEffort.providerModels["ds-multi"].defaultEffort, "low");

  // Explicit api_key model override uses matchedModel.effort (model_variant), NOT provider-wide defaultEffort
  const wfOverrideDeep = {
    ...DEFAULT_WORKFLOW_SETTINGS,
    codexOverrides: {
      ...DEFAULT_WORKFLOW_SETTINGS.codexOverrides,
      plan: { provider: "ds-multi", model: "ds-v4", effort: "follow" }
    }
  };
  const routeWithProvDefault = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: wfOverrideDeep,
    ctx
  });
  assert.equal(routeWithProvDefault.ok, true);
  assert.equal(routeWithProvDefault.model, "deepseek-v4-pro");
  assert.equal(routeWithProvDefault.modelAlias, "ds-v4");
  assert.equal(routeWithProvDefault.runnerModel, "ds-v4");
  assert.equal(routeWithProvDefault.effort, "high");
  assert.equal(routeWithProvDefault.effortSource, "model_variant");

  // With modelSource="codex_default" (model="follow"), providerModels["ds-multi"].defaultEffort="low" applies
  const wfFollowModel = {
    ...DEFAULT_WORKFLOW_SETTINGS,
    codexOverrides: {
      ...DEFAULT_WORKFLOW_SETTINGS.codexOverrides,
      plan: { provider: "ds-multi", model: "follow", effort: "follow" }
    }
  };
  const routeFollowWithProvDefault = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: wfFollowModel,
    ctx
  });
  assert.equal(routeFollowWithProvDefault.effort, "low");
  assert.equal(routeFollowWithProvDefault.effortSource, "codex_default");

  // Clear provider defaultEffort with "follow" -> deletes entry.defaultEffort without touching ChatGPT defaultEffort
  await saveSettings({ provider: "ds-multi", defaultEffort: "follow" }, ctx);
  const cleared = loadSettings(ctx);
  assert.equal(cleared.defaultEffort, "max");
  assert.equal(cleared.providerModels["ds-multi"].defaultEffort, undefined);

  // Explicit stage override effort beats model_variant
  const routeOverrideEffort = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: {
      ...DEFAULT_WORKFLOW_SETTINGS,
      codexOverrides: {
        ...DEFAULT_WORKFLOW_SETTINGS.codexOverrides,
        plan: { provider: "ds-multi", model: "ds-v4", effort: "max" }
      }
    },
    ctx
  });
  assert.equal(routeOverrideEffort.effort, "max");
  assert.equal(routeOverrideEffort.effortSource, "override");

  // Strict alias matching on api_key explicit override: matching by raw m.id returns INVALID_MODEL_OVERRIDE
  const strictAliasMiss = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: {
      ...DEFAULT_WORKFLOW_SETTINGS,
      codexOverrides: {
        ...DEFAULT_WORKFLOW_SETTINGS.codexOverrides,
        plan: { provider: "ds-multi", model: "deepseek-v4-pro", effort: "follow" }
      }
    },
    ctx
  });
  assert.equal(strictAliasMiss.ok, false);
  assert.equal(strictAliasMiss.errorCode, "INVALID_MODEL_OVERRIDE");

  // Implicit follow with stale/deleted providerModels alias falls back cleanly to provider.models[0]
  await saveSettings({ provider: "ds-multi", reviewModel: "deleted-alias" }, ctx);
  const followFallback = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: {
      ...DEFAULT_WORKFLOW_SETTINGS,
      codexOverrides: {
        ...DEFAULT_WORKFLOW_SETTINGS.codexOverrides,
        plan: { provider: "ds-multi", model: "follow", effort: "follow" }
      }
    },
    ctx
  });
  assert.equal(followFallback.ok, true);
  assert.equal(followFallback.modelAlias, "ds-v4");
  assert.equal(followFallback.effort, "high");

  // Shared resolveRoute returns modelEfforts alongside model & effort
  const loadedProv = (await loadProviders(ctx)).providers.find((p) => p.id === "ds-multi");
  assert.deepEqual(resolveRoute(loadedProv, { model: "ds-v4" }, "gpt-6.2-sol", loadSettings(ctx), "review"), {
    model: "deepseek-v4-pro",
    effort: "high",
    modelEfforts: ["low", "high", "max"]
  });
  assert.throws(
    () => resolveRoute(loadedProv, { model: "deepseek-v4-pro", "strict-model-alias": true }, "gpt-6.2-sol", loadSettings(ctx), "review"),
    /Unknown model/
  );
  // Explicit unchecked effort fails fast in resolveRoute
  assert.throws(
    () => resolveRoute(loadedProv, { model: "ds-v4", effort: "medium" }, "gpt-6.2-sol", loadSettings(ctx), "review"),
    /not enabled/
  );

  // API provider model alias "astra"/"sol" preserved verbatim by saveSettings
  await saveSettings({ provider: "ds-multi", taskModel: "astra", reviewModel: "sol" }, ctx);
  assert.equal(loadSettings(ctx).providerModels["ds-multi"].taskModel, "astra");
  assert.equal(loadSettings(ctx).providerModels["ds-multi"].reviewModel, "sol");

  // Provider registration rejects "follow" sentinel and spaced/invalid model aliases
  await assert.rejects(
    () =>
      saveProvider(
        {
          id: "bad-alias",
          label: "Bad Alias",
          baseUrl: "https://bad.example/v1",
          wireApi: "chat",
          models: [{ alias: "follow", id: "m1", efforts: [], effort: null }],
          apiKey: "sk-bad"
        },
        ctx
      ),
    /Cannot be "follow"/
  );
  await assert.rejects(
    () =>
      saveProvider(
        {
          id: "bad-alias-space",
          label: "Bad Alias Space",
          baseUrl: "https://bad.example/v1",
          wireApi: "chat",
          models: [{ alias: "has space", id: "m1", efforts: [], effort: null }],
          apiKey: "sk-bad"
        },
        ctx
      ),
    /Invalid model alias/
  );
});

test("v1.1.0 pre-execution WS->stream fallback, execution-activity guard, generation CAS, and cancellation", async (t) => {
  const { workspace, ctx } = makeCtx(t, "mw-v11-ws-");

  // 1. JSONL accumulator tracks execution activity strictly on non-diagnostic items
  const accDiagOnly = createJsonlAccumulator();
  accDiagOnly.push(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
  accDiagOnly.push(JSON.stringify({ type: "error", message: "HTTP 426 Upgrade Required" }));
  accDiagOnly.push(JSON.stringify({ type: "turn.failed", error: { message: "websocket handshake failed" } }));
  assert.equal(accDiagOnly.finish().hasExecutionActivity, false);

  const accActive = createJsonlAccumulator();
  accActive.push(JSON.stringify({ type: "item.started", item: { type: "command_execution" } }));
  assert.equal(accActive.finish().hasExecutionActivity, true);

  const accReadFile = createJsonlAccumulator();
  accReadFile.push(JSON.stringify({ type: "item.completed", item: { type: "read_file", path: "src/a.js" } }));
  assert.equal(accReadFile.finish().hasExecutionActivity, true);

  // 2. detectWsFallback detects 426/tungstenite/WS errors strictly on diagnostic sources, never agent text
  assert.equal(detectWsFallback("stderr", "Error: HTTP 426 Upgrade Required"), "ws-handshake");
  assert.equal(detectWsFallback("stderr", "tokio_tungstenite: connection reset"), "ws-handshake");
  assert.equal(
    detectWsFallback("stdout", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "HTTP 426 Upgrade Required" } })),
    null
  );

  // 3. Generation CAS on recordWsFailure / clearWsFailure
  const provKey = "resp:https://ws.example/v1";
  const initialPlan = resolveTransportPlan(
    { id: "resp", auth: "api_key", wireApi: "responses", baseUrl: "https://ws.example/v1" },
    "ws-first",
    ctx
  );
  assert.equal(initialPlan.supportsWebsockets, true);
  assert.equal(initialPlan.wsGeneration, 0);

  const rec1 = await recordWsFailure(provKey, "ws-handshake", ctx);
  assert.equal(rec1.generation, 1);
  // Stale generation 0 must NOT clear generation 1
  assert.equal(await clearWsFailure(provKey, 0, ctx), false);
  assert.equal(getWsCooldownState(provKey, ctx).inCooldown, true);
  // Matching generation 1 DOES clear it while preserving monotonic generation counter
  assert.equal(await clearWsFailure(provKey, 1, ctx), true);
  assert.equal(getWsCooldownState(provKey, ctx).inCooldown, false);
  assert.equal(getWsCooldownState(provKey, ctx).generation, 1);
  // Re-recording cooldown increments to generation 2; stale gen 1 cannot clear gen 2
  const rec2 = await recordWsFailure(provKey, "ws-handshake", ctx);
  assert.equal(rec2.generation, 2);
  assert.equal(await clearWsFailure(provKey, 1, ctx), false);
  assert.equal(getWsCooldownState(provKey, ctx).inCooldown, true);
  assert.equal(await clearWsFailure(provKey, 2, ctx), true);
  assert.equal(getWsCooldownState(provKey, ctx).inCooldown, false);

  // 4. End-to-end codex-runner WS pre-execution fallback with mock CODEX_BIN
  await saveProvider(
    {
      id: "wsprov",
      label: "WS Provider",
      baseUrl: "https://wsprov.example/v1",
      wireApi: "responses",
      models: [{ alias: "sol", id: "gpt-6.2-sol", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" }],
      apiKey: "sk-ws-secret"
    },
    ctx
  );

  const mockCodex = path.join(ctx.storeDir, "mock-codex-ws.mjs");
  const argsLog = path.join(ctx.storeDir, "invocations.jsonl");
  fs.writeFileSync(
    mockCodex,
    `import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + "\\n");
const scenario = process.env.WS_SCENARIO || "pre_exec_ws_fail";
const hasWsTrue = args.some((a) => a.includes("supports_websockets=true"));
if (scenario === "pre_exec_ws_fail" && hasWsTrue) {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "ws-bad-sess" }) + "\\n");
  process.stderr.write("tokio_tungstenite: HTTP 426 Upgrade Required\\n");
  process.exit(1);
}
if (scenario === "post_exec_fail") {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "post-sess" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.started", item: { type: "agent_message" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "partial" } }) + "\\n");
  process.stderr.write("websocket connection closed unexpectedly\\n");
  process.exit(1);
}
if (scenario === "auth_fail") {
  process.stderr.write("401 Unauthorized\\n");
  process.exit(1);
}
if (scenario === "ws_warn_then_auth_fail") {
  process.stderr.write("websocket handshake error before fallback check\\n");
  process.stderr.write("401 Unauthorized\\n");
  process.exit(1);
}
if (scenario === "corrupt_cache_dir_on_success") {
  const pathMod = await import("node:path");
  const cacheFile = pathMod.join(process.env.MY_WORKFLOW_STORE_DIR, "transport_cache.json");
  fs.rmSync(cacheFile, { recursive: true, force: true });
  fs.mkdirSync(cacheFile, { recursive: true });
}
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "stream-good-sess" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Attempt 2 stream success" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }) + "\\n");
process.exit(0);
`,
    "utf8"
  );

  // Case A: Pre-execution WS failure retries same job over stream, overwrites output.txt, emits transport=ws->stream, records cooldown
  const okFallback = await runRunner(["task", "--provider", "wsprov", "Check WS fallback"], {
    cwd: workspace,
    ctx,
    env: { CODEX_BIN: mockCodex, WS_SCENARIO: "pre_exec_ws_fail" }
  });
  assert.equal(okFallback.code, 0, okFallback.stderr || okFallback.stdout);
  assert.match(okFallback.stdout, /transport=ws->stream/);
  assert.match(okFallback.stdout, /Attempt 2 stream success/);

  const jobIds = fs.readdirSync(path.join(ctx.storeDir, "jobs"));
  assert.equal(jobIds.length, 1);
  const fbMeta = readMeta(jobIds[0], ctx);
  assert.equal(fbMeta.transportPolicy, "stream-fallback");
  assert.equal(fbMeta.fallbackObserved, true);
  assert.equal(fbMeta.fallbackReason, "ws-handshake");
  assert.equal(fbMeta.sessionId, "stream-good-sess");
  assert.equal(fs.readFileSync(jobPaths(jobIds[0], ctx).output, "utf8").trim(), "Attempt 2 stream success");
  assert.match(fs.readFileSync(jobPaths(jobIds[0], ctx).log, "utf8"), /\[transport\] WebSocket pre-execution failure \(ws-handshake\); retrying over HTTPS stream/);

  const invLines = fs.readFileSync(argsLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(invLines.length, 2);
  assert.equal(invLines[0].some((a) => a.includes("supports_websockets=true")), true);
  assert.equal(invLines[1].some((a) => a.includes("supports_websockets=false")), true);

  // Cooldown is active now -> next run uses stream-only directly without trying WS
  fs.writeFileSync(argsLog, "");
  const cooldownRun = await runRunner(["task", "--provider", "wsprov", "Second run"], {
    cwd: workspace,
    ctx,
    env: { CODEX_BIN: mockCodex, WS_SCENARIO: "pre_exec_ws_fail" }
  });
  assert.equal(cooldownRun.code, 0);
  const inv2 = fs.readFileSync(argsLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(inv2.length, 1);
  assert.equal(inv2[0].some((a) => a.includes("supports_websockets=false")), true);

  // Clear cooldown for Case B & C
  fs.rmSync(path.join(ctx.storeDir, "transport_cache.json"), { force: true });
  fs.writeFileSync(argsLog, "");

  // Case B: Post-execution failure does NOT retry Attempt 2
  const postExec = await runRunner(["task", "--provider", "wsprov", "Post exec fail"], {
    cwd: workspace,
    ctx,
    env: { CODEX_BIN: mockCodex, WS_SCENARIO: "post_exec_fail" }
  });
  assert.equal(postExec.code, 1);
  assert.equal(fs.readFileSync(argsLog, "utf8").trim().split(/\r?\n/).length, 1);

  // Case C: Non-WS 401 failure (with WS active, NOT cooldown!) does NOT retry Attempt 2
  fs.rmSync(path.join(ctx.storeDir, "transport_cache.json"), { force: true });
  fs.writeFileSync(argsLog, "");
  const authFail = await runRunner(["task", "--provider", "wsprov", "Auth fail"], {
    cwd: workspace,
    ctx,
    env: { CODEX_BIN: mockCodex, WS_SCENARIO: "auth_fail" }
  });
  assert.equal(authFail.code, 1);
  const authInv = fs.readFileSync(argsLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(authInv.length, 1);
  assert.equal(authInv[0].some((a) => a.includes("supports_websockets=true")), true);

  // Case C2: Earlier WS warning followed by unrelated terminal 401 does NOT retry Attempt 2
  fs.rmSync(path.join(ctx.storeDir, "transport_cache.json"), { force: true });
  fs.writeFileSync(argsLog, "");
  const wsThenAuth = await runRunner(["task", "--provider", "wsprov", "Warn then auth"], {
    cwd: workspace,
    ctx,
    env: { CODEX_BIN: mockCodex, WS_SCENARIO: "ws_warn_then_auth_fail" }
  });
  assert.equal(wsThenAuth.code, 1);
  const warnAuthInv = fs.readFileSync(argsLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(warnAuthInv.length, 1);
  assert.equal(warnAuthInv[0].some((a) => a.includes("supports_websockets=true")), true);

  // Case C3: Cooldown cache persistence failure does NOT lose completed job output or terminal status
  fs.rmSync(path.join(ctx.storeDir, "transport_cache.json"), { recursive: true, force: true });
  const beforeJobs = new Set(fs.readdirSync(path.join(ctx.storeDir, "jobs")));
  const cacheErrRun = await runRunner(["task", "--provider", "wsprov", "Success despite cache dir"], {
    cwd: workspace,
    ctx,
    env: { CODEX_BIN: mockCodex, WS_SCENARIO: "corrupt_cache_dir_on_success" }
  });
  assert.equal(cacheErrRun.code, 0);
  assert.match(cacheErrRun.stderr, /\[transport\] Cooldown cache warning/);
  assert.equal(cacheErrRun.stdout.includes("Cooldown cache warning"), false);
  const newJobId = fs.readdirSync(path.join(ctx.storeDir, "jobs")).find((id) => !beforeJobs.has(id));
  assert.equal(readMeta(newJobId, ctx).status, "completed");
  assert.equal(fs.readFileSync(jobPaths(newJobId, ctx).output, "utf8").trim(), "Attempt 2 stream success");
  fs.rmSync(path.join(ctx.storeDir, "transport_cache.json"), { recursive: true, force: true });

  // Case D: Cancelled executeJob after pre-execution WS diagnostic runs only 1 invocation (never replays stream fallback)
  const slowWsCodex = path.join(ctx.storeDir, "mock-codex-slow-ws.mjs");
  const cancelArgsLog = path.join(ctx.storeDir, "cancel-invocations.jsonl");
  const cancelSignalFile = path.join(ctx.storeDir, "cancel-emitted.flag");
  fs.writeFileSync(
    slowWsCodex,
    `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(cancelArgsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write("tokio_tungstenite: HTTP 426 Upgrade Required\\n");
fs.writeFileSync(${JSON.stringify(cancelSignalFile)}, "ready");
setTimeout(() => process.exit(1), 5000);
`,
    "utf8"
  );
  const prevBin = process.env.CODEX_BIN;
  process.env.CODEX_BIN = slowWsCodex;
  t.after(() => {
    if (prevBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevBin;
  });
  const wsProv = (await loadProviders(ctx)).providers.find((p) => p.id === "wsprov");
  const cancelPlan = resolveTransportPlan(wsProv, "ws-first", ctx);
  assert.equal(cancelPlan.supportsWebsockets, true);
  const cancelJobMeta = createJob(
    {
      id: "task-ws-cancel-test",
      kind: "task",
      providerId: wsProv.id,
      providerLabel: wsProv.label,
      baseUrl: wsProv.baseUrl,
      wireApi: wsProv.wireApi,
      engine: "codex_cli",
      mode: "foreground",
      transportMode: cancelPlan.transportMode,
      transportPolicy: cancelPlan.transportPolicy,
      cwd: workspace,
      model: "gpt-6.2-sol",
      effort: "high",
      sandbox: "read-only"
    },
    ctx
  );
  const ac = new AbortController();
  const pollCancel = setInterval(() => {
    if (fs.existsSync(cancelSignalFile)) {
      clearInterval(pollCancel);
      ac.abort();
    }
  }, 20);
  t.after(() => clearInterval(pollCancel));
  const cancelExec = await executeJob(
    cancelJobMeta,
    {
      engine: "codex_cli",
      provider: wsProv,
      args: buildCodexArgs({ kind: "exec", provider: wsProv, model: "gpt-6.2-sol", effort: "high", cwd: workspace, prompt: "hi", supportsWebsockets: true, json: true }),
      streamFallbackArgs: buildCodexArgs({ kind: "exec", provider: wsProv, model: "gpt-6.2-sol", effort: "high", cwd: workspace, prompt: "hi", supportsWebsockets: false, json: true }),
      secrets: [],
      transportPlan: cancelPlan
    },
    "sk-ws-secret",
    ctx,
    { signal: ac.signal }
  );
  assert.equal(cancelExec.finished.status, "failed");
  const cancelInv = fs.readFileSync(cancelArgsLog, "utf8").trim().split(/\r?\n/);
  assert.equal(cancelInv.length, 1);

  // Case E: Cancellation firing DURING persistCooldown lock wait also skips Attempt 2 and avoids stream-fallback metadata
  const cooldownLockCodex = path.join(ctx.storeDir, "mock-codex-ws-instant.mjs");
  const lockArgsLog = path.join(ctx.storeDir, "lock-cancel-invocations.jsonl");
  const attempt1DoneFlag = path.join(ctx.storeDir, "lock-attempt1-done.flag");
  fs.writeFileSync(
    cooldownLockCodex,
    `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(lockArgsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write("tokio_tungstenite: HTTP 426 Upgrade Required\\n");
fs.writeFileSync(${JSON.stringify(attempt1DoneFlag)}, "done");
process.exit(1);
`,
    "utf8"
  );
  process.env.CODEX_BIN = cooldownLockCodex;
  fs.rmSync(path.join(ctx.storeDir, "transport_cache.json"), { recursive: true, force: true });
  const cacheLock = await acquireLock({ dir: ctx.storeDir, lockName: "transport_cache.lock" });
  const acDuringLock = new AbortController();
  const lockJobMeta = createJob(
    {
      id: "task-ws-lock-cancel",
      kind: "task",
      providerId: wsProv.id,
      providerLabel: wsProv.label,
      baseUrl: wsProv.baseUrl,
      wireApi: wsProv.wireApi,
      engine: "codex_cli",
      mode: "foreground",
      transportMode: cancelPlan.transportMode,
      transportPolicy: cancelPlan.transportPolicy,
      cwd: workspace,
      model: "gpt-6.2-sol",
      effort: "high",
      sandbox: "read-only"
    },
    ctx
  );
  const waitLockCancel = setInterval(() => {
    if (fs.existsSync(attempt1DoneFlag)) {
      clearInterval(waitLockCancel);
      setTimeout(() => {
        acDuringLock.abort();
        releaseDirLockIfOwned(cacheLock);
      }, 30);
    }
  }, 15);
  t.after(() => clearInterval(waitLockCancel));
  const lockCancelExec = await executeJob(
    lockJobMeta,
    {
      engine: "codex_cli",
      provider: wsProv,
      args: buildCodexArgs({ kind: "exec", provider: wsProv, model: "gpt-6.2-sol", effort: "high", cwd: workspace, prompt: "hi", supportsWebsockets: true, json: true }),
      streamFallbackArgs: buildCodexArgs({ kind: "exec", provider: wsProv, model: "gpt-6.2-sol", effort: "high", cwd: workspace, prompt: "hi", supportsWebsockets: false, json: true }),
      secrets: [],
      transportPlan: cancelPlan
    },
    "sk-ws-secret",
    ctx,
    { signal: acDuringLock.signal }
  );
  assert.equal(lockCancelExec.finished.status, "failed");
  assert.notEqual(lockCancelExec.finished.transportPolicy, "stream-fallback");
  assert.equal(fs.readFileSync(lockArgsLog, "utf8").trim().split(/\r?\n/).length, 1);
});

test("v1.2.0 deleteProvider resets external swarm.workerModel, strictExactAlias, HTTP write tools, staged isolation & rollback", async (t) => {
  const { ctx, workspace } = makeCtx(t, "mw-v12-rt-");

  // 1. deleteProvider resets swarm.workerModel referencing provider id or alias
  await saveProvider(
    {
      id: "ds-code",
      label: "DS Code",
      aliases: ["dsc"],
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "chat",
      models: [{ alias: "coder", id: "deepseek-coder", efforts: ["low", "high", "max"], effort: "high" }],
      apiKey: "sk-ds-code"
    },
    ctx
  );
  await saveWorkflowSettings({ swarm: { workerModel: "provider:dsc/coder" } }, ctx);
  await deleteProvider("ds-code", ctx);
  assert.equal(readWorkflowSettings(ctx).swarm.workerModel, "inherit");

  // 2. strictExactAlias rejects raw ID even on chatgpt_oauth
  const reg = await loadProviders(ctx);
  const chatgpt = reg.providers.find((p) => p.id === "chatgpt");
  assert.throws(
    () => resolveRoute(chatgpt, { model: "gpt-6.2-sol", "strict-model-alias": true }, "gpt-6.2-sol", loadSettings(ctx), "task"),
    /Unknown model/
  );
  assert.deepEqual(
    resolveRoute(chatgpt, { model: "sol", "strict-model-alias": true }, "gpt-6.2-sol", loadSettings(ctx), "task"),
    { model: "gpt-6.2-sol", effort: "high", modelEfforts: ["low", "medium", "high", "xhigh", "max"] }
  );

  // 3. HTTP write tools constants, read-only guard, assertWritePathAllowed, literal edit_file, UTF-8 check
  assert.equal(HTTP_CHAT_TOOLS, HTTP_CHAT_READ_TOOLS);
  assert.equal(HTTP_CHAT_READ_TOOLS.length, 4);
  assert.equal(HTTP_CHAT_WRITE_TOOLS.length, 6);

  fs.writeFileSync(path.join(workspace, "a.js"), "const x = 'TARGET';\nconst y = 'TARGET';\n", "utf8");
  fs.writeFileSync(path.join(workspace, "bad.bin"), Buffer.from([0x61, 0x00, 0x62]));
  fs.writeFileSync(path.join(workspace, "bad.utf8"), Buffer.from([0xff, 0xfe]));
  assert.throws(() => readRegularUtf8FileBounded(path.join(workspace, "bad.bin")), /binary/);
  assert.throws(() => readRegularUtf8FileBounded(path.join(workspace, "bad.utf8")), /decoded|UTF-8/i);

  const guard = createWorkspaceAccessGuard({ cwd: workspace, storeDir: ctx.storeDir, codexHome: ctx.codexHome });
  assert.throws(() => guard.assertWritePathAllowed(".git/config"), /\.git/);
  assert.throws(() => guard.assertWritePathAllowed("outside.js", { allowedFiles: new Set(["a.js"]) }), /allowedFiles/);
  assert.equal(
    executeWorkspaceTool("write_file", { path: "a.js", content: "nope" }, { guard, secrets: [], allowWrite: false }).error.includes("disabled"),
    true
  );

  // Literal edit_file ($& must NOT expand) & replace_all
  const modifiedPaths = new Set();
  const writeCtx = {
    guard,
    secrets: [],
    inspectedPaths: new Set(),
    allowWrite: true,
    allowedFiles: new Set(["a.js"]),
    stagedMode: false,
    modifiedPaths,
    ctx
  };
  const ambigErr = executeWorkspaceTool("edit_file", { path: "a.js", old_text: "TARGET", new_text: "$&!" }, writeCtx);
  assert.match(ambigErr.error, /matched 2 times/);
  const editOk = executeWorkspaceTool("edit_file", { path: "a.js", old_text: "TARGET", new_text: "$&!", replace_all: true }, writeCtx);
  assert.equal(editOk.ok, true);
  assert.equal(fs.readFileSync(path.join(workspace, "a.js"), "utf8"), "const x = '$&!';\nconst y = '$&!';\n");

  // 4. Staged mode HTTP write job (R5-H2): mutates stagingDir ONLY, records stagedFiles, NEVER touches live backups/manifest.json
  const dsUrl = await startMockServer(t, (req, res, { jsonBody }) => {
    const toolTurn = !jsonBody.messages.some((m) => m.role === "tool");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (toolTurn) {
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{
              id: "call_1",
              type: "function",
              function: { name: "write_file", arguments: JSON.stringify({ path: "a.js", content: "STAGED_EDIT\n" }) }
            }]
          }
        }]
      }));
    } else {
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "updated a.js" } }] }));
    }
  });
  await saveProvider(
    {
      id: "ds-live",
      label: "DS Live",
      baseUrl: dsUrl,
      wireApi: "chat",
      models: [{ alias: "coder", id: "deepseek-chat", efforts: ["low", "high", "max"], effort: "high" }],
      apiKey: "sk-ds-live"
    },
    ctx
  );

  // Route drift check fails before creating job
  const driftRes = await runRunner(
    [
      "task",
      "--write",
      "--provider",
      "ds-live",
      "--model",
      "coder",
      "--strict-model-alias",
      "--files",
      "a.js",
      "--expect-provider-id",
      "wrong-provider",
      "do work"
    ],
    { cwd: workspace, ctx }
  );
  assert.equal(driftRes.code, 1);
  assert.match(driftRes.stderr, /ROUTE_DRIFT_ERROR/);

  // Missing --files fails on --write --strict-model-alias
  const noFilesRes = await runRunner(
    ["task", "--write", "--provider", "ds-live", "--model", "coder", "--strict-model-alias", "do work"],
    { cwd: workspace, ctx }
  );
  assert.equal(noFilesRes.code, 1);
  assert.match(noFilesRes.stderr, /--files/);

  // Real staged HTTP coding job runs end-to-end and applies atomically with integrationReceipt & backup manifest
  const stagedRes = await runRunner(
    [
      "task",
      "--write",
      "--provider",
      "ds-live",
      "--model",
      "coder",
      "--strict-model-alias",
      "--effort",
      "high",
      "--files",
      "a.js",
      "--slice",
      "slice-1",
      "--run-started-at",
      "2026-12-19T00:00:00.000Z",
      "--expect-provider-id",
      "ds-live",
      "--expect-model-id",
      "deepseek-chat",
      "--expect-base-url",
      dsUrl,
      "--expect-engine",
      "native_http_chat",
      "--expect-effort",
      "high",
      "edit a.js"
    ],
    { cwd: workspace, ctx }
  );
  assert.equal(stagedRes.code, 0, stagedRes.stderr + stagedRes.stdout);
  assert.equal(fs.readFileSync(path.join(workspace, "a.js"), "utf8"), "STAGED_EDIT\n");

  const jobsDir = path.join(ctx.storeDir, "jobs");
  const jobIds = fs.readdirSync(jobsDir).filter((id) => id.startsWith("task-"));
  assert.equal(jobIds.length, 1);
  const jobMeta = readMeta(jobIds[0], ctx);
  assert.deepEqual(jobMeta.stagedFiles, ["a.js"]);
  assert.deepEqual(jobMeta.modifiedFiles, ["a.js"]);
  assert.equal(jobMeta.integrationReceipt.sliceId, "slice-1");
  assert.equal(jobMeta.integrationReceipt.runStartedAt, "2026-12-19T00:00:00.000Z");
  assert.equal(fs.existsSync(path.join(jobMeta.backupDir, "manifest.json")), true);

  // Safe rollback refuses to overwrite externally modified file
  fs.writeFileSync(path.join(workspace, "a.js"), "EXTERNAL_CHANGE\n", "utf8");
  const rbConflict = await rollbackStagedIntegration(jobIds[0], ctx);
  assert.deepEqual(rbConflict.conflicts, ["a.js"]);
  assert.equal(fs.readFileSync(path.join(workspace, "a.js"), "utf8"), "EXTERNAL_CHANGE\n");

  // Restore applied content -> rollback restores baseline cleanly
  fs.writeFileSync(path.join(workspace, "a.js"), "STAGED_EDIT\n", "utf8");
  const rbOk = await rollbackStagedIntegration(jobIds[0], ctx);
  assert.deepEqual(rbOk.restored, ["a.js"]);
  assert.equal(fs.readFileSync(path.join(workspace, "a.js"), "utf8"), "const x = '$&!';\nconst y = '$&!';\n");

  // 5. OWNERSHIP_VIOLATION and LIVE_CONFLICT_ERROR in integrateStagedChanges
  const dsProv = (await loadProviders(ctx)).providers.find((p) => p.id === "ds-live");
  const stagingOv = path.join(ctx.storeDir, "staging-ov");
  fs.mkdirSync(stagingOv, { recursive: true });
  fs.writeFileSync(path.join(stagingOv, "disallowed.js"), "oops\n", "utf8");
  const ovJob = createJob({ id: "task-ov-1", kind: "task", providerId: "ds-live", model: "deepseek-chat", engine: "native_http_chat", cwd: workspace, sandbox: "workspace-write" }, ctx);
  const ovRes = await integrateStagedChanges({
    meta: ovJob,
    invocation: { execCwd: stagingOv, stagingBaseline: {}, allowedFiles: ["a.js"], sliceId: "ov" },
    ctx
  });
  assert.equal(ovRes.ok, false);
  assert.equal(ovRes.errorCode, "OWNERSHIP_VIOLATION");
  assert.equal(fs.existsSync(path.join(workspace, "disallowed.js")), false);

  const stagingLc = path.join(ctx.storeDir, "staging-lc");
  fs.mkdirSync(stagingLc, { recursive: true });
  fs.writeFileSync(path.join(stagingLc, "a.js"), "new-content\n", "utf8");
  const lcJob = createJob({ id: "task-lc-1", kind: "task", providerId: dsProv.id, model: "deepseek-chat", engine: "native_http_chat", cwd: workspace, sandbox: "workspace-write" }, ctx);
  const lcRes = await integrateStagedChanges({
    meta: lcJob,
    invocation: {
      execCwd: stagingLc,
      stagingBaseline: { "a.js": { sha256: "deadbeef", mode: 0o644, size: 1 } },
      allowedFiles: ["a.js"],
      sliceId: "lc"
    },
    ctx
  });
  assert.equal(lcRes.ok, false);
  assert.equal(lcRes.errorCode, "LIVE_CONFLICT_ERROR");
  assert.equal(fs.readFileSync(path.join(workspace, "a.js"), "utf8"), "const x = '$&!';\nconst y = '$&!';\n");
});

test("v1.2.0 review fixes: UTF-8 BOM preserved, opts.signal cancels HTTP job, empty --files rejected, rollback invalidates receipt", async (t) => {
  const { ctx, workspace } = makeCtx(t, "mw-v12-fix-");
  const bomFile = path.join(workspace, "bom.txt");
  const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello world\n", "utf8")]);
  fs.writeFileSync(bomFile, bomBuf);
  const guard = createWorkspaceAccessGuard({ cwd: workspace, storeDir: ctx.storeDir, codexHome: ctx.codexHome });
  const editRes = executeWorkspaceTool(
    "edit_file",
    { path: "bom.txt", old_text: "world", new_text: "codex" },
    {
      guard,
      secrets: [],
      inspectedPaths: new Set(),
      allowWrite: true,
      allowedFiles: new Set(["bom.txt"]),
      stagedMode: false,
      modifiedPaths: new Set(),
      stagedPaths: new Set(),
      meta: { id: "bom-job", cwd: workspace },
      backupDir: null,
      backupsManifestPath: null,
      backupState: { created: false, entries: new Map() },
      ctx
    }
  );
  assert.equal(editRes.ok, true);
  const afterBom = fs.readFileSync(bomFile);
  assert.deepEqual(afterBom.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  assert.equal(afterBom.subarray(3).toString("utf8"), "hello codex\n");

  // opts.signal cancels executeHttpChatJob
  const ac = new AbortController();
  ac.abort();
  const sigJob = createJob(
    { id: "task-http-sig", kind: "task", providerId: "ds", model: "deepseek-chat", engine: "native_http_chat", cwd: workspace, sandbox: "read-only" },
    ctx
  );
  const sigRes = await executeHttpChatJob(
    sigJob,
    { provider: { id: "ds", label: "DS", baseUrl: "https://api.deepseek.com/v1" }, options: { model: "deepseek-chat", prompt: "hi", sandbox: "read-only" }, secrets: [] },
    "sk-test",
    ctx,
    { signal: ac.signal, fetchImpl: async () => { throw new Error("should not fetch"); } }
  );
  assert.equal(sigRes.finished.status, "cancelled");

  // Empty --files "" is rejected instead of falling through to workspace-wide write
  const emptyFilesRes = spawnSync(
    process.execPath,
    [RUNNER_PATH, "task", "--write", "--files", "", "edit stuff"],
    {
      cwd: workspace,
      encoding: "utf8",
      env: { ...process.env, CODEX_HOME: ctx.codexHome, MY_WORKFLOW_STORE_DIR: ctx.storeDir, MY_WORKFLOW_SETTINGS_PATH: ctx.workflowSettingsPath, MY_WORKFLOW_BRAIN_ROOT: ctx.brainRoot }
    }
  );
  assert.equal(emptyFilesRes.status, 1);
  assert.match(emptyFilesRes.stderr, /--files/);

  // Rollback invalidates completed status & integrationReceipt
  const rbFile = path.join(workspace, "rb.txt");
  fs.writeFileSync(rbFile, "orig\n", "utf8");
  const rbMode = fs.statSync(rbFile).mode & 0o777;
  const rbStaging = path.join(ctx.storeDir, "staging-rb");
  fs.mkdirSync(rbStaging, { recursive: true });
  fs.writeFileSync(path.join(rbStaging, "rb.txt"), "updated\n", "utf8");
  const origSha = crypto.createHash("sha256").update("orig\n").digest("hex");
  const rbJob = createJob(
    { id: "task-rb-inv", kind: "task", providerId: "ds", model: "deepseek-chat", engine: "native_http_chat", cwd: workspace, sandbox: "workspace-write" },
    ctx
  );
  const intRes = await integrateStagedChanges({
    meta: rbJob,
    invocation: { execCwd: rbStaging, stagingBaseline: { "rb.txt": { sha256: origSha, mode: rbMode, size: 5 } }, allowedFiles: ["rb.txt"], sliceId: "rb" },
    ctx
  });
  assert.equal(intRes.ok, true);
  assert.equal(intRes.finished.status, "completed");
  assert.ok(intRes.finished.integrationReceipt);
  const rbRes = await rollbackStagedIntegration("task-rb-inv", ctx);
  assert.deepEqual(rbRes.restored, ["rb.txt"]);
  assert.equal(fs.readFileSync(rbFile, "utf8"), "orig\n");
  const afterRbMeta = readMeta("task-rb-inv", ctx);
  assert.equal(afterRbMeta.status, "rolled_back");
  assert.equal(afterRbMeta.integrationReceipt, null);
});

test("v1.3.0 http-chat wireEffort/reasoning_details/null-tokens, cache.mjs nulls, usage projection, billing TTL & saveProvider reconciliation", async (t) => {
  const { ctx, workspace } = makeCtx(t, "mw-v13-rt-");
  fs.writeFileSync(path.join(workspace, "a.txt"), "alpha\n", "utf8");

  // 1. cache.mjs preserves null vs measured 0
  clearRolloutCache();
  const rolloutFile = path.join(ctx.codexHome, "rollout-null.jsonl");
  fs.writeFileSync(
    rolloutFile,
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 0,
            output_tokens: 12
          }
        }
      }
    }) + "\n"
  );
  const tail = readRolloutTailMetricsCached(rolloutFile);
  assert.equal(tail.found, true);
  assert.equal(tail.inputTokens, 0);
  assert.equal(tail.outputTokens, 12);
  assert.equal(tail.cacheWriteTokens, null);
  assert.equal(tail.cacheReadTokens, null);

  // 2. http-chat-engine: OpenRouter reasoning_details continuity, wireEffort mapping & null token availability
  const capturedBodies = [];
  const orJob = createJob(
    {
      id: "task-or-v13",
      kind: "task",
      providerId: "openrouter",
      model: "deepseek/deepseek-v4-pro",
      effort: "max",
      engine: "native_http_chat",
      cwd: workspace,
      sandbox: "read-only"
    },
    ctx
  );
  const orRes = await executeHttpChatJob(
    orJob,
    {
      provider: { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
      options: { model: "deepseek/deepseek-v4-pro", effort: "max", prompt: "read a.txt", sandbox: "read-only" },
      secrets: []
    },
    "sk-or-test",
    ctx,
    {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        capturedBodies.push(body);
        const hasTool = body.messages.some((m) => m.role === "tool");
        if (!hasTool) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: "",
                    reasoning_content: "think 1",
                    reasoning_details: [{ type: "reasoning.text", text: "detail 1" }],
                    tool_calls: [
                      {
                        id: "c1",
                        type: "function",
                        function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) }
                      }
                    ]
                  }
                }
              ]
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            usage: { prompt_tokens: 0, completion_tokens: 7 },
            choices: [{ message: { role: "assistant", content: "done" } }]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }
  );
  assert.equal(orRes.finished.status, "completed");
  assert.equal(capturedBodies[0].reasoning_effort, "xhigh");
  assert.equal(orRes.finished.wireEffort, "xhigh");
  assert.equal(orRes.finished.tokens.tokensKnown, true);
  assert.equal(orRes.finished.tokens.input, 0);
  assert.equal(orRes.finished.tokens.output, 7);
  assert.equal(orRes.finished.tokens.cachedInput, null);
  assert.equal(orRes.finished.tokens.total, 7);
  const echoedToolMsg = capturedBodies[1].messages.find((m) => m.role === "assistant" && m.tool_calls);
  assert.deepEqual(echoedToolMsg.reasoning_details, [{ type: "reasoning.text", text: "detail 1" }]);
  assert.equal(echoedToolMsg.reasoning_content, "think 1");

  // Unknown-usage HTTP job writes null tokens (not synthetic zeros) and wireEffort: null when omitted
  const unkJob = createJob(
    {
      id: "task-ds-legacy-v13",
      kind: "task",
      providerId: "openrouter",
      model: "deepseek-chat",
      effort: "high",
      engine: "native_http_chat",
      cwd: workspace,
      sandbox: "read-only"
    },
    ctx
  );
  const unkBodies = [];
  const unkRes = await executeHttpChatJob(
    unkJob,
    {
      provider: { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
      options: { model: "deepseek-chat", effort: "high", prompt: "hi", sandbox: "read-only" },
      secrets: []
    },
    "sk-or-test",
    ctx,
    {
      fetchImpl: async (_url, init) => {
        unkBodies.push(JSON.parse(init.body));
        return new Response(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }
  );
  assert.equal(Object.prototype.hasOwnProperty.call(unkBodies[0], "reasoning_effort"), false);
  assert.equal(unkRes.finished.wireEffort, null);
  assert.deepEqual(unkRes.finished.tokens, {
    input: null,
    cachedInput: null,
    output: null,
    total: null,
    tokensKnown: false
  });

  // Historical job without wireEffort key keeps wireEffort === undefined in usage.mjs projection
  createJob(
    {
      id: "task-hist-v12",
      kind: "task",
      providerId: "openrouter",
      model: "deepseek/deepseek-v4-pro",
      effort: "high",
      engine: "native_http_chat",
      cwd: workspace,
      status: "completed"
    },
    ctx
  );
  await saveProvider(
    {
      id: "openrouter",
      label: "OpenRouter",
      aliases: ["or"],
      baseUrl: "https://openrouter.ai/api/v1",
      wireApi: "chat",
      models: [{ alias: "v4pro", id: "deepseek/deepseek-v4-pro", efforts: ["high", "xhigh"], effort: "high" }],
      apiKey: "sk-or-key"
    },
    ctx
  );

  const snap = await buildDashboardSnapshot({ provider: "openrouter", forceRefresh: false, ctx });
  const recOr = snap.recentRequests.find((r) => r.id === "task-or-v13");
  assert.equal(recOr.engine, "native_http_chat");
  assert.equal(recOr.wireEffort, "xhigh");
  assert.equal(recOr.inputTokens, 0);
  assert.equal(recOr.cacheReadTokens, null);
  assert.equal(recOr.tokensBreakdownKnown, true);

  const recUnk = snap.recentRequests.find((r) => r.id === "task-ds-legacy-v13");
  assert.equal(recUnk.wireEffort, null);
  assert.equal(recUnk.tokensKnown, false);
  assert.equal(recUnk.tokensBreakdownKnown, false);
  assert.equal(recUnk.inputTokens, null);
  assert.equal(recUnk.outputTokens, null);

  const recHist = snap.recentRequests.find((r) => r.id === "task-hist-v12");
  assert.equal(Object.prototype.hasOwnProperty.call(recHist, "wireEffort"), false);

  // 3. Billing cache invalidates ETag when credentials.json changes
  const etag1 = computeSnapshotEtag({ provider: "openrouter", ctx }, ctx);
  await new Promise((r) => setTimeout(r, 20));
  const credsPath = path.join(ctx.storeDir, "credentials.json");
  const curCreds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
  curCreds.openrouter.apiKey = "sk-or-key-rotated";
  fs.writeFileSync(credsPath, JSON.stringify(curCreds, null, 2) + "\n");
  const etag2 = computeSnapshotEtag({ provider: "openrouter", ctx }, ctx);
  assert.notEqual(etag1, etag2);

  // 4. saveProvider reconciles swarm.workerModel/workerEffort atomically via provider.tx.json
  await saveWorkflowSettings({ swarm: { workerModel: "provider:or/v4pro", workerEffort: "xhigh" } }, ctx);
  assert.equal(readWorkflowSettings(ctx).swarm.workerModel, "provider:openrouter/v4pro");
  assert.equal(readWorkflowSettings(ctx).swarm.workerEffort, "xhigh");
  // Updating checked efforts on the same model ID to exclude "xhigh" resets workerEffort to "follow"
  await saveProvider(
    {
      id: "openrouter",
      label: "OpenRouter",
      aliases: ["or"],
      baseUrl: "https://openrouter.ai/api/v1",
      wireApi: "chat",
      models: [{ alias: "v4pro", id: "deepseek/deepseek-v4-pro", efforts: ["high"], effort: "high" }]
    },
    ctx
  );
  assert.equal(readWorkflowSettings(ctx).swarm.workerEffort, "follow");
  const diskAfterMulti = JSON.parse(fs.readFileSync(ctx.workflowSettingsPath, "utf8"));
  assert.equal(Object.prototype.hasOwnProperty.call(diskAfterMulti.swarm, "workerEffort"), false);
  // Removing referenced alias resets both workerModel and workerEffort
  await saveProvider(
    {
      id: "openrouter",
      label: "OpenRouter",
      aliases: ["or"],
      baseUrl: "https://openrouter.ai/api/v1",
      wireApi: "chat",
      models: [{ alias: "other", id: "deepseek/deepseek-v4-flash", efforts: ["high"], effort: "high" }]
    },
    ctx
  );
  assert.deepEqual(readWorkflowSettings(ctx).swarm, { workerModel: "inherit", workerEffort: "follow" });

  // 5. preferMatchedVariant honors matchedModel.effort even for chatgpt_oauth override
  const chatgptCat = readCodexCatalog(ctx);
  const chatgptProv = chatgptCat.providers.find((p) => p.id === "chatgpt");
  assert.equal(chatgptProv.auth, "chatgpt_oauth");
  await saveWorkflowSettings({ swarm: { workerModel: "provider:chatgpt/sol", workerEffort: "follow" } }, ctx);
  const { resolveProviderRouteSpec } = await import("../scripts/lib/providers.mjs");
  const oauthSpec = resolveProviderRouteSpec({
    provider: chatgptProv,
    explicitModel: "sol",
    preferredModels: [],
    explicitEffort: null,
    globalDefaultEffort: "low",
    strictExactAlias: true
  });
  assert.equal(oauthSpec.effort, "high");
  assert.equal(oauthSpec.effortSource, "model_variant");
});

test("v1.3.0 R1: multi-turn HTTP preserves total_tokens before input/output & billing refresh bumps ETag generation", async (t) => {
  const { workspace, ctx } = makeCtx(t, "mw-v13-r1-");
  await saveProvider(
    {
      id: "openai-chat",
      label: "OpenAI Chat",
      baseUrl: "https://api.openai.com/v1",
      wireApi: "chat",
      retryPolicy: "none",
      models: [{ alias: "v4", id: "gpt-4o", efforts: [], effort: null }],
      apiKey: "sk-test-r1",
      adminKey: "sk-admin-r1"
    },
    ctx
  );

  // 1. Multi-turn HTTP usage: turn 1 reports only total_tokens: 100; turn 2 reports input: 3, output: 2 => total 105
  let callNum = 0;
  const prov = readCodexCatalog(ctx).providers.find((p) => p.id === "openai-chat");
  createJob(
    {
      id: "task-multiturn-tot",
      kind: "task",
      cwd: workspace,
      providerId: "openai-chat",
      providerLabel: "OpenAI Chat",
      baseUrl: prov.baseUrl,
      engine: "native_http_chat",
      model: "gpt-4o",
      effort: "high",
      status: "starting",
      createdAt: new Date().toISOString()
    },
    ctx
  );
  await executeHttpChatJob(
    readMeta("task-multiturn-tot", ctx),
    {
      prompt: "check total_tokens",
      provider: prov,
      options: {
        model: "gpt-4o",
        effort: "high",
        sandbox: "read-only"
      }
    },
    "sk-test-r1",
    ctx,
    {
      fetchImpl: async (url) => {
        if (String(url).includes("/chat/completions")) {
          callNum += 1;
          if (callNum === 1) {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: "",
                      tool_calls: [{ id: "tc1", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } }]
                    }
                  }
                ],
                usage: { total_tokens: 100 }
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: "done" } }],
              usage: { prompt_tokens: 3, completion_tokens: 2 }
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
    }
  );
  const doneMeta = readMeta("task-multiturn-tot", ctx);
  assert.equal(doneMeta.tokens.tokensKnown, true);
  assert.equal(doneMeta.tokens.input, 3);
  assert.equal(doneMeta.tokens.output, 2);
  assert.equal(doneMeta.tokens.total, 105);

  // 2. Billing refresh advances billingGeneration so ETag changes even after billingExpired returns to 0
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  const eBefore = computeSnapshotEtag({ provider: "openai-chat", ctx }, ctx);
  await buildDashboardSnapshot({ provider: "openai-chat", forceRefresh: true, ctx }, ctx);
  const eAfter = computeSnapshotEtag({ provider: "openai-chat", ctx }, ctx);
  assert.notEqual(eBefore, eAfter);
});

test("v2.0.0 transactional legacy migration: duplicate-id task/review split, DeepSeek medium->high, mixed-wireDisabled fail-fast, creds untouched & crash recovery", async (t) => {
  // 1. Mixed wireDisabled duplicate-id group fails fast BEFORE mutating any persisted file
  const failMix = makeCtx(t, "mw-v20-mig-mix-");
  const mixProvidersRaw = JSON.stringify(
    {
      version: 1,
      defaultProvider: "or",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" },
        {
          id: "or",
          label: "OpenRouter",
          auth: "api_key",
          baseUrl: "https://openrouter.ai/api/v1",
          wireApi: "chat",
          models: [
            { alias: "g5-ok", id: "openai/gpt-5", effort: "high" },
            { alias: "g5-bad", id: "openai/gpt-5", effort: "max" }
          ]
        }
      ]
    },
    null,
    2
  );
  fs.writeFileSync(path.join(failMix.ctx.storeDir, "providers.json"), mixProvidersRaw);
  await assert.rejects(() => ensureMigrated(failMix.ctx), /incompatible legacy aliases/);
  assert.equal(fs.readFileSync(path.join(failMix.ctx.storeDir, "providers.json"), "utf8"), mixProvidersRaw);

  // 2. Full successful migration: duplicate-id preserves independent taskEffort/reviewEffort,
  //    DeepSeek explicit medium -> high on swarm & codexOverrides, alias & provider:"follow" remapped,
  //    unknown HTTP & OpenRouter openai/gpt-5 "max" -> efforts:[], effort:null + reset overrides to "follow",
  //    credentials.json untouched!
  const { ctx } = makeCtx(t, "mw-v20-mig-ok-");
  const credsContent = JSON.stringify({ deepseek: { apiKey: "sk-keep-untouched" } }, null, 2);
  fs.writeFileSync(path.join(ctx.storeDir, "credentials.json"), credsContent);
  fs.writeFileSync(
    path.join(ctx.storeDir, "providers.json"),
    JSON.stringify({
      version: 1,
      defaultProvider: "deepseek",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" },
        {
          id: "deepseek",
          label: "DeepSeek",
          aliases: ["ds"],
          auth: "api_key",
          baseUrl: "https://api.deepseek.com/v1",
          wireApi: "chat",
          models: [
            { alias: "ds-fast", id: "deepseek-v4-pro", effort: "low" },
            { alias: "ds-deep", id: "deepseek-v4-pro", effort: "max" }
          ]
        },
        {
          id: "custom-http",
          label: "Custom HTTP",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://custom.relay.example/v1",
          wireApi: "chat",
          models: [{ alias: "c1", id: "custom-model", effort: "high" }]
        },
        {
          id: "or-unmap",
          label: "OpenRouter Unmap",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://openrouter.ai/api/v1",
          wireApi: "chat",
          models: [{ alias: "g5-max", id: "openai/gpt-5", effort: "max" }]
        }
      ]
    })
  );
  fs.writeFileSync(
    path.join(ctx.storeDir, "settings.json"),
    JSON.stringify({
      taskModel: "gpt-6.3-astra",
      reviewModel: "gpt-6.2-sol",
      defaultEffort: "high",
      providerModels: {
        ds: { taskModel: "ds-fast", reviewModel: "ds-deep" }
      }
    })
  );
  fs.mkdirSync(path.dirname(ctx.workflowSettingsPath), { recursive: true });
  fs.writeFileSync(
    ctx.workflowSettingsPath,
    JSON.stringify({
      version: 1,
      reviewPolicies: { plan: "converge_5", code: "converge_5" },
      swarm: { workerModel: "provider:ds/ds-deep", workerEffort: "medium" },
      codexOverrides: {
        plan: { provider: "follow", model: "ds-deep", effort: "medium" },
        code: { provider: "or-unmap", model: "g5-max", effort: "max" }
      },
      updatedAt: null
    })
  );

  // Simulate crash after step 2 (providers.json written, runtime settings.json NOT written yet)
  await assert.rejects(
    () => ensureMigrated(ctx, { __testAbortAfterStep: 2 }),
    (err) => err.code === "TEST_ABORT"
  );
  assert.equal(fs.existsSync(path.join(ctx.storeDir, "provider.tx.json")), true);

  // Recovery completes all remaining steps atomically
  await recoverPendingProviderTx(ctx);
  assert.equal(fs.existsSync(path.join(ctx.storeDir, "provider.tx.json")), false);

  // credentials.json untouched byte-for-byte
  assert.equal(fs.readFileSync(path.join(ctx.storeDir, "credentials.json"), "utf8"), credsContent);

  const migratedReg = JSON.parse(fs.readFileSync(path.join(ctx.storeDir, "providers.json"), "utf8"));
  assert.equal(migratedReg.version, 2);
  const dsProv = migratedReg.providers.find((p) => p.id === "deepseek");
  assert.equal(dsProv.models.length, 1);
  assert.equal(dsProv.models[0].alias, "ds-fast");
  assert.deepEqual(dsProv.models[0].efforts, ["low", "high", "max"]);
  assert.equal(dsProv.models[0].effort, "low");

  const customProv = migratedReg.providers.find((p) => p.id === "custom-http");
  assert.deepEqual(customProv.models[0], { alias: "c1", id: "custom-model", efforts: [], effort: null });
  const orUnmapProv = migratedReg.providers.find((p) => p.id === "or-unmap");
  assert.deepEqual(orUnmapProv.models[0], { alias: "g5-max", id: "openai/gpt-5", efforts: [], effort: null });

  const migratedWf = readWorkflowSettings(ctx);
  assert.equal(migratedWf.swarm.workerModel, "provider:deepseek/ds-fast");
  assert.equal(migratedWf.swarm.workerEffort, "high");
  assert.equal(migratedWf.codexOverrides.plan.model, "ds-fast");
  assert.equal(migratedWf.codexOverrides.plan.effort, "high");
  assert.equal(migratedWf.codexOverrides.code.effort, "follow");

  const migratedRt = loadSettings(ctx);
  assert.equal(migratedRt.providerModels.ds, undefined);
  assert.equal(migratedRt.providerModels.deepseek.taskModel, "ds-fast");
  assert.equal(migratedRt.providerModels.deepseek.reviewModel, "ds-fast");
  assert.equal(migratedRt.providerModels.deepseek.reviewEffort, "max");
  assert.equal(migratedRt.providerModels.deepseek.taskEffort, undefined);

  // Runtime settings lifecycle: changing defaultEffort clears taskEffort/reviewEffort
  await saveSettings({ provider: "deepseek", defaultEffort: "high" }, ctx);
  assert.equal(loadSettings(ctx).providerModels.deepseek.reviewEffort, undefined);

  // Re-running ensureMigrated is a zero-write no-op
  const secondRun = await ensureMigrated(ctx);
  assert.equal(secondRun.migrated, false);

  // 3. Reconcile on saveProvider & setDefaultProvider
  await saveWorkflowSettings(
    {
      swarm: { workerModel: "provider:deepseek/ds-fast", workerEffort: "max" },
      codexOverrides: {
        plan: { provider: "follow", model: "ds-fast", effort: "max" },
        code: { provider: "deepseek", model: "ds-fast", effort: "max" }
      }
    },
    ctx
  );
  await saveProvider(
    {
      id: "deepseek",
      label: "DeepSeek",
      aliases: ["ds"],
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "chat",
      models: [{ alias: "ds-fast", id: "deepseek-v4-pro", efforts: ["low", "high"], effort: "high" }]
    },
    ctx
  );
  const afterRemoveMax = readWorkflowSettings(ctx);
  assert.equal(afterRemoveMax.swarm.workerEffort, "follow");
  assert.equal(afterRemoveMax.codexOverrides.plan.effort, "follow");
  assert.equal(afterRemoveMax.codexOverrides.code.effort, "follow");

  await saveWorkflowSettings({ codexOverrides: { plan: { provider: "follow", model: "ds-fast", effort: "low" } } }, ctx);
  await setDefaultProvider("chatgpt", ctx);
  const afterDefaultSwitch = readWorkflowSettings(ctx);
  assert.equal(afterDefaultSwitch.codexOverrides.plan.model, "follow");
  assert.equal(afterDefaultSwitch.codexOverrides.plan.effort, "low");

  // Switching defaultProvider to an effort-disabled provider resets follow effort to "follow"
  await setDefaultProvider("or-unmap", ctx);
  assert.equal(readWorkflowSettings(ctx).codexOverrides.plan.effort, "follow");

  // capturePublicStateSnapshot never leaks credentials
  const pubSnap = await capturePublicStateSnapshot(ctx);
  assert.equal(JSON.stringify(pubSnap).includes("sk-keep-untouched"), false);
  assert.equal(pubSnap.providers.version, 2);
});

test("v2.0.0 HTTP Chat modelEfforts enforcement (strict [] vs legacy undefined) & nullable --expect-effort none drift guard", async (t) => {
  const { ctx, workspace } = makeCtx(t, "mw-v20-http-drift-");

  // 1. Explicit modelEfforts: [] ALWAYS omits reasoning_effort even on known DeepSeek endpoint!
  const emptyBodies = [];
  const j1 = createJob(
    { id: "task-v20-empty", kind: "task", providerId: "deepseek", model: "deepseek-v4-pro", effort: "high", engine: "native_http_chat", cwd: workspace, sandbox: "read-only" },
    ctx
  );
  const r1 = await executeHttpChatJob(
    j1,
    {
      provider: { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
      options: { model: "deepseek-v4-pro", effort: "high", modelEfforts: [], prompt: "hi", sandbox: "read-only" },
      secrets: []
    },
    "sk-test",
    ctx,
    {
      fetchImpl: async (_url, init) => {
        emptyBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
    }
  );
  assert.equal(Object.prototype.hasOwnProperty.call(emptyBodies[0], "reasoning_effort"), false);
  assert.equal(r1.finished.wireEffort, null);

  // 2. Legacy detached job (modelEfforts === undefined) preserves exact v1 behavior
  const legacyDsBodies = [];
  const j2 = createJob(
    { id: "task-v20-leg-ds", kind: "task", providerId: "deepseek", model: "deepseek-v4-pro", effort: "medium", engine: "native_http_chat", cwd: workspace, sandbox: "read-only" },
    ctx
  );
  await executeHttpChatJob(
    j2,
    {
      provider: { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
      options: { model: "deepseek-v4-pro", effort: "medium", prompt: "hi", sandbox: "read-only" },
      secrets: []
    },
    "sk-test",
    ctx,
    {
      fetchImpl: async (_url, init) => {
        legacyDsBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
    }
  );
  assert.equal(legacyDsBodies[0].reasoning_effort, "high");

  const legacyCustomBodies = [];
  const j3 = createJob(
    { id: "task-v20-leg-cust", kind: "task", providerId: "custom", model: "deepseek-v4-pro", effort: "high", engine: "native_http_chat", cwd: workspace, sandbox: "read-only" },
    ctx
  );
  await executeHttpChatJob(
    j3,
    {
      provider: { id: "custom", label: "Custom", baseUrl: "https://custom.proxy.example/v1" },
      options: { model: "deepseek-v4-pro", effort: "high", prompt: "hi", sandbox: "read-only" },
      secrets: []
    },
    "sk-test",
    ctx,
    {
      fetchImpl: async (_url, init) => {
        legacyCustomBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
    }
  );
  assert.equal(Object.prototype.hasOwnProperty.call(legacyCustomBodies[0], "reasoning_effort"), false);

  // 3. Nullable --expect-effort none drift guard via codex-runner.mjs CLI
  await saveProvider(
    {
      id: "noeff-srv",
      label: "NoEffort Server",
      baseUrl: "https://custom.relay.example/v1",
      wireApi: "chat",
      models: [{ alias: "m0", id: "model-zero", efforts: [], effort: null }],
      apiKey: "sk-noeff"
    },
    ctx
  );
  const driftFail = await runRunner(
    ["task", "--provider", "noeff-srv", "--model", "m0", "--expect-effort", "high", "hello"],
    { cwd: workspace, ctx }
  );
  assert.equal(driftFail.code, 1);
  assert.match(driftFail.stderr, /ROUTE_DRIFT_ERROR.*Expected --expect-effort=high, resolved none/);

  const driftPass = await runRunner(
    ["task", "--provider", "noeff-srv", "--model", "m0", "--expect-effort", "none"],
    { cwd: workspace, ctx }
  );
  assert.equal(driftPass.stderr.includes("ROUTE_DRIFT_ERROR"), false);
  assert.match(driftPass.stdout, /No task text provided/);
});

test("v2.1.0 http-chat workspaceInspection telemetry excludes list_dir, extraReadRoots, empty searches & empty diffs", async (t) => {
  const { root, workspace, ctx } = makeCtx(t, "mw-v21-ws-insp-");
  const extraRoot = path.join(root, "extra");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "empty-dir"), { recursive: true });
  fs.mkdirSync(extraRoot, { recursive: true });
  fs.writeFileSync(path.join(workspace, "src", "a.js"), "export const hello = 'world';\n", "utf8");
  const planPath = path.join(extraRoot, "plan.md");
  fs.writeFileSync(planPath, "# External Plan Needle\n", "utf8");

  const prov = {
    id: "insp-test",
    label: "Inspection Test",
    baseUrl: "https://custom.relay.example/v1",
    wireApi: "chat",
    retryPolicy: "default",
    engine: "native_http_chat"
  };

  async function runToolSequence(id, toolCalls) {
    createJob(
      {
        id,
        kind: "task",
        cwd: workspace,
        providerId: prov.id,
        providerLabel: prov.label,
        baseUrl: prov.baseUrl,
        engine: "native_http_chat",
        model: "m1",
        effort: null,
        status: "starting",
        createdAt: new Date().toISOString()
      },
      ctx
    );
    let turn = 0;
    await executeHttpChatJob(
      readMeta(id, ctx),
      {
        prompt: "inspect",
        provider: prov,
        extraReadRoots: [extraRoot],
        options: { model: "m1", effort: null, modelEfforts: [], sandbox: "read-only" }
      },
      "sk-insp-test",
      ctx,
      {
        fetchImpl: async () => {
          turn++;
          if (turn === 1) {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: "",
                      tool_calls: toolCalls.map((tc, i) => ({
                        id: `tc-${i}`,
                        type: "function",
                        function: { name: tc.name, arguments: JSON.stringify(tc.args) }
                      }))
                    }
                  }
                ]
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { role: "assistant", content: "done" } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      }
    );
    return readMeta(id, ctx).workspaceInspection;
  }

  // 1. list_dir + extraReadRoots read + out-of-range empty read + zero-hit search + zero-file search + external search => zero inspection
  const nonContent = await runToolSequence("job-insp-none", [
    { name: "list_dir", args: { path: "." } },
    { name: "read_file", args: { path: planPath } },
    { name: "read_file", args: { path: "src/a.js", start_line: 9999 } },
    { name: "search_text", args: { query: "NO_MATCH_ZZZ", path: "." } },
    { name: "search_text", args: { query: "hello", path: "empty-dir" } },
    { name: "search_text", args: { query: "External Plan Needle", path: extraRoot } }
  ]);
  assert.deepEqual(nonContent, {
    inspected: false,
    successfulReads: 0,
    failedReads: 0,
    inspectedPaths: []
  });

  // 2. In-workspace failures (missing file + file-as-dir ENOTDIR path + non-git git_diff) => failedReads incremented without crashing job
  const failed = await runToolSequence("job-insp-fail", [
    { name: "read_file", args: { path: "src/missing.js" } },
    { name: "read_file", args: { path: "src/a.js/child.js" } },
    { name: "git_diff", args: {} }
  ]);
  assert.deepEqual(failed, {
    inspected: false,
    successfulReads: 0,
    failedReads: 3,
    inspectedPaths: []
  });

  // 3. Valid workspace read + non-empty workspace search (with external read still excluded from inspectedPaths)
  const valid = await runToolSequence("job-insp-ok", [
    { name: "read_file", args: { path: planPath } },
    { name: "read_file", args: { path: "src/a.js" } },
    { name: "search_text", args: { query: "hello", path: "." } }
  ]);
  assert.equal(valid.inspected, true);
  assert.equal(valid.successfulReads, 2);
  assert.equal(valid.failedReads, 0);
  assert.deepEqual(valid.inspectedPaths, ["src/a.js"]);

  // 4. git_diff empty vs substantive diff (if git is installed)
  const gitInit = spawnSync("git", ["init"], { cwd: workspace, encoding: "utf8" });
  if (gitInit.status === 0) {
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: workspace });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: workspace });
    spawnSync("git", ["add", "src/a.js"], { cwd: workspace });
    spawnSync("git", ["commit", "-m", "init"], { cwd: workspace });

    const cleanDiff = await runToolSequence("job-insp-diff-empty", [{ name: "git_diff", args: {} }]);
    assert.deepEqual(cleanDiff, {
      inspected: false,
      successfulReads: 0,
      failedReads: 0,
      inspectedPaths: []
    });

    fs.writeFileSync(path.join(workspace, "src", "a.js"), "export const hello = 'updated';\n", "utf8");
    const dirtyDiff = await runToolSequence("job-insp-diff-ok", [{ name: "git_diff", args: { file_path: "src/a.js" } }]);
    assert.equal(dirtyDiff.inspected, true);
    assert.equal(dirtyDiff.successfulReads, 1);
    assert.equal(dirtyDiff.failedReads, 0);
    assert.deepEqual(dirtyDiff.inspectedPaths, ["src/a.js"]);
  }
});

test("v2.5.0 file-lock acquireLockSync shares owner format and reclaims dead/orphan locks", async (t) => {
  const { root } = makeCtx(t, "mw-v25-lock-");
  const lock1 = acquireLockSync({ dir: root, lockName: "job.lock", timeoutMs: 500 });
  const owner = JSON.parse(fs.readFileSync(lock1.ownerPath, "utf8"));
  assert.equal(owner.pid, process.pid);
  assert.equal(typeof owner.token, "string");
  assert.equal(typeof owner.createdAt, "string");
  assert.equal(typeof owner.acquiredAt, "string");

  // Live lock blocks async acquireLock
  await assert.rejects(
    () => acquireLock({ dir: root, lockName: "job.lock", timeoutMs: 120 }),
    /LOCK_TIMEOUT/
  );
  releaseDirLockIfOwned(lock1);

  // Dead PID owner is reclaimed synchronously
  const deadDir = path.join(root, "job.lock");
  fs.mkdirSync(deadDir, { recursive: true });
  fs.writeFileSync(
    path.join(deadDir, "owner.json"),
    JSON.stringify({ pid: 999999, token: "dead-tok", createdAt: new Date().toISOString(), acquiredAt: new Date().toISOString() }),
    "utf8"
  );
  const lock2 = acquireLockSync({ dir: root, lockName: "job.lock", timeoutMs: 500 });
  releaseDirLockIfOwned(lock2);

  // Orphan lock dir without owner.json is reclaimed after staleMs
  fs.mkdirSync(deadDir, { recursive: true });
  const oldTime = new Date(Date.now() - 5000);
  fs.utimesSync(deadDir, oldTime, oldTime);
  const lock3 = acquireLockSync({ dir: root, lockName: "job.lock", timeoutMs: 500, staleMs: 50 });
  releaseDirLockIfOwned(lock3);
});

test("v2.5.0 job.lock full-path, queued ownership, tombstone cancel race, and dual-engine exit 130", async (t) => {
  const { root, workspace, ctx } = makeCtx(t, "mw-v25-jobs-");
  assert.equal(isActiveStatus("queued"), true);
  assert.equal(isActiveStatus("cancelling"), true);

  // 1. Pre-allocated queued job ownership & reconcile
  const qId = "task-queued-owner";
  createJob({ id: qId, kind: "task", status: "queued", phase: "queued", cwd: workspace, ownerPid: process.pid }, ctx);
  assert.equal(isJobProcessesAlive(readMetaUncached(qId, ctx)), true);
  reconcile(readMetaUncached(qId, ctx), ctx);
  assert.equal(readMetaUncached(qId, ctx).status, "queued");

  const deadQId = "task-queued-dead";
  createJob({ id: deadQId, kind: "task", status: "queued", phase: "queued", cwd: workspace, ownerPid: 999999 }, ctx);
  reconcile(readMetaUncached(deadQId, ctx), ctx);
  assert.equal(readMetaUncached(deadQId, ctx).status, "failed");

  // adoptPreallocatedJob rejects non-queued states
  assert.equal(adoptPreallocatedJob(deadQId, { status: "running" }, ctx).adopted, false);
  assert.equal(adoptPreallocatedJob("task-nonexistent", { status: "running" }, ctx).adopted, false);
  assert.equal(adoptPreallocatedJob(qId, { status: "running", pid: process.pid }, ctx).adopted, true);
  assert.equal(adoptPreallocatedJob(qId, { status: "running" }, ctx).adopted, false);

  // 2. Persistent tombstone on missing job & createJob refuses overwrite
  const tombId = "task-tombstone-cancel";
  const tombRes = await cancelJobById(tombId, ctx, { writeTombstoneOnMissing: true });
  assert.equal(tombRes.ok, true);
  assert.equal(tombRes.status, "cancelled");
  assert.equal(readMetaUncached(tombId, ctx).status, "cancelled");
  createJob({ id: tombId, kind: "task", status: "queued", cwd: workspace }, ctx);
  assert.equal(readMetaUncached(tombId, ctx).status, "cancelled");
  assert.equal(adoptPreallocatedJob(tombId, { status: "running" }, ctx).adopted, false);

  // 3. updateMeta cannot overwrite cancelling/cancelled lifecycle fields
  const lockId = "task-cancelling-guard";
  createJob({ id: lockId, kind: "task", status: "running", phase: "codex working", cwd: workspace, pid: 999998 }, ctx);
  updateMeta(lockId, { status: "cancelling", phase: "cancelling by user" }, ctx);
  const protectedMeta = updateMeta(
    lockId,
    { status: "completed", phase: "done", exitCode: 0, finishedAt: "2026-12-21T00:00:00.000Z", sessionId: "s-ok" },
    ctx
  );
  assert.equal(protectedMeta.status, "cancelling");
  assert.equal(protectedMeta.phase, "cancelling by user");
  assert.equal(protectedMeta.exitCode, null);
  assert.equal(protectedMeta.finishedAt, undefined);
  assert.equal(protectedMeta.sessionId, "s-ok");

  assert.equal((await transitionJobToIntegrating(lockId, { stagedFiles: ["a.js"] }, ctx)).allowed, false);
  assert.equal((await commitJobTerminalMeta(lockId, { status: "completed", exitCode: 0 }, ctx)).committed, false);

  // 4. cancelJobById throws JOB_INTEGRATING while integrating staged changes
  const intId = "task-integrating";
  createJob({ id: intId, kind: "task", status: "running", phase: "integrating staged changes", cwd: workspace }, ctx);
  await assert.rejects(() => cancelJobById(intId, ctx), (err) => err?.code === "JOB_INTEGRATING");

  // 5. codex-runner.mjs with pre-cancelled --job-id exits 130 without spawning codex
  const fakeCodex = path.join(root, "fake-codex-never.mjs");
  const markerFile = path.join(root, "codex-should-not-run.txt");
  fs.writeFileSync(fakeCodex, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(markerFile)}, "RAN");\n`, "utf8");
  const savedCli = await saveProvider(
    {
      id: "cli-test",
      label: "CLI Test",
      auth: "api_key",
      wireApi: "responses",
      baseUrl: "http://127.0.0.1:1/v1",
      models: [{ alias: "gpt-6.2-sol", id: "gpt-6.2-sol", efforts: ["high"], effort: "high" }]
    },
    ctx
  );
  const prov = savedCli.provider || savedCli.providers?.find((p) => p.id === "cli-test") || {
    id: "cli-test",
    label: "CLI Test",
    auth: "api_key",
    wireApi: "responses",
    baseUrl: "http://127.0.0.1:1/v1",
    models: [{ alias: "gpt-6.2-sol", id: "gpt-6.2-sol", efforts: ["high"], effort: "high" }]
  };
  const runnerRes = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [RUNNER_PATH, "task", "--provider", prov.id, "--model", "gpt-6.2-sol", "--job-id", tombId, "should abort"],
      { cwd: workspace, env: ctxEnv(ctx, { CODEX_BIN: fakeCodex }), stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(runnerRes.code, 130, `stdout=${runnerRes.stdout}\nstderr=${runnerRes.stderr}`);
  assert.equal(fs.existsSync(markerFile), false);

  // 6. Dual-engine exit 130 when cancel wins terminal race (even when upstream returns 0 / HTTP 200)
  const savedHttp = await saveProvider(
    {
      id: "http-race",
      label: "HTTP Race",
      auth: "api_key",
      wireApi: "chat",
      baseUrl: "http://127.0.0.1:1/v1",
      models: [{ alias: "m1", id: "m1", efforts: ["high"], effort: "high" }]
    },
    ctx
  );
  const httpProv = savedHttp.provider || savedHttp.providers?.find((p) => p.id === "http-race") || {
    id: "http-race",
    label: "HTTP Race",
    auth: "api_key",
    wireApi: "chat",
    baseUrl: "http://127.0.0.1:1/v1",
    models: [{ alias: "m1", id: "m1", efforts: ["high"], effort: "high" }]
  };
  const httpRaceId = "task-http-cancel-race";
  createJob(
    {
      id: httpRaceId,
      kind: "task",
      status: "running",
      phase: "starting",
      cwd: workspace,
      providerId: httpProv.id,
      providerLabel: httpProv.label,
      baseUrl: httpProv.baseUrl,
      engine: "native_http_chat",
      model: "m1",
      effort: "high"
    },
    ctx
  );
  const httpRaceRes = await executeHttpChatJob(
    readMetaUncached(httpRaceId, ctx),
    {
      provider: httpProv,
      options: { model: "m1", effort: "high", modelEfforts: ["high"], sandbox: "read-only", prompt: "hi" }
    },
    "sk-test-race",
    ctx,
    {
      fetchImpl: async () => {
        updateMeta(httpRaceId, { status: "cancelling", phase: "cancelling by user" }, ctx);
        return new Response(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }
  );
  assert.equal(httpRaceRes.code, 130);
  assert.equal(httpRaceRes.cancelled, true);

  const cliRaceId = "task-cli-cancel-race";
  createJob(
    {
      id: cliRaceId,
      kind: "task",
      status: "running",
      phase: "starting",
      cwd: workspace,
      providerId: prov.id,
      providerLabel: prov.label,
      engine: "codex_cli",
      model: "gpt-6.2-sol",
      effort: "high"
    },
    ctx
  );
  const prevCodexBin = process.env.CODEX_BIN;
  const raceCodex = path.join(root, "fake-codex-race.mjs");
  const raceMetaPath = jobPaths(cliRaceId, ctx).meta;
  fs.writeFileSync(
    raceCodex,
    [
      'import fs from "node:fs";',
      `const p = ${JSON.stringify(raceMetaPath)};`,
      'const m = JSON.parse(fs.readFileSync(p, "utf8"));',
      'm.status = "cancelling"; m.phase = "cancelling by user";',
      'fs.writeFileSync(p, JSON.stringify(m));',
      'console.log(JSON.stringify({ type: "turn.completed", usage: null }));'
    ].join("\n"),
    "utf8"
  );
  process.env.CODEX_BIN = raceCodex;
  try {
    const cliRaceRes = await executeJob(
      readMetaUncached(cliRaceId, ctx),
      {
        engine: "codex_cli",
        provider: prov,
        args: ["exec", "--json", "--", "hi"],
        secrets: [],
        transportPlan: { supportsWebsockets: false, providerKey: null, wsGeneration: 0 },
        shouldStage: false
      },
      null,
      ctx
    );
    assert.equal(cliRaceRes.code, 130);
    assert.equal(cliRaceRes.cancelled, true);
  } finally {
    if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevCodexBin;
  }
});

test("v2.5.0 startup commit barrier rollback and MY_WORKFLOW_WAIT_COMMIT=1 EOF exits 130", async (t) => {
  const { root, workspace, ctx } = makeCtx(t, "mw-v25-barrier-");
  const id = "task-barrier-rollback";
  createJob({ id, kind: "task", status: "running", cwd: workspace }, ctx);

  let aborted = false;
  let killed = false;
  let released = false;
  assert.throws(
    () =>
      spawnUnderJobLockSync(
        id,
        ctx,
        () => ({
          child: null,
          pid: 123456,
          pgid: 123456,
          winJobName: null,
          abortCommitBarrier: () => {
            aborted = true;
          },
          releaseCommitBarrier: () => {
            released = true;
          }
        }),
        {
          persistImpl: () => {
            throw new Error("simulated disk failure");
          },
          killOnAbort: () => {
            killed = true;
          }
        }
      ),
    /simulated disk failure/
  );
  assert.equal(aborted, true);
  assert.equal(killed, true);
  assert.equal(released, false);

  // MY_WORKFLOW_WAIT_COMMIT=1 receiving EOF without GO exits 130 immediately
  const eofRes = await new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER_PATH, "status"], {
      cwd: workspace,
      env: ctxEnv(ctx, { MY_WORKFLOW_WAIT_COMMIT: "1" }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end();
    child.once("close", (code) => resolve({ code, out }));
  });
  assert.equal(eofRes.code, 130);
  assert.equal(eofRes.out, "");

  // MY_WORKFLOW_WAIT_COMMIT=1 receiving "GO\n" proceeds normally
  const goRes = await new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER_PATH, "status"], {
      cwd: workspace,
      env: ctxEnv(ctx, { MY_WORKFLOW_WAIT_COMMIT: "1" }),
      stdio: ["pipe", "pipe", "pipe"]
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end("GO\n");
    child.once("close", (code) => resolve({ code, out }));
  });
  assert.equal(goRes.code, 0);
  assert.match(goRes.out, /task-barrier-rollback/);
});

test("v2.5.0 cross-platform process tree: POSIX pgid, Windows PID-reuse immunity & real Job Object grandchild", async (t) => {
  // 1. Mocked Windows Job Object: grandchild alive after root exit & PID reuse does not touch unrelated PID
  const reusedLivePid = process.pid;
  let winAlive = true;
  let terminatedJob = null;
  let taskkillCalled = false;
  assert.equal(
    isManagedTargetAlive(
      { pid: reusedLivePid, winJobName: "Local\\MyWorkflowJob-test-alive" },
      { platform: "win32", winJobAliveImpl: () => winAlive }
    ),
    true
  );
  const termRes = killPidTree(reusedLivePid === process.pid ? 55555 : reusedLivePid, {
    platform: "win32",
    winJobName: "Local\\MyWorkflowJob-test-alive",
    winJobTerminateImpl: (name) => {
      terminatedJob = name;
      winAlive = false;
      return { ok: true, exited: true, activeProcesses: 0, error: null };
    },
    winJobAliveImpl: () => winAlive,
    taskkillImpl: () => {
      taskkillCalled = true;
      return { status: 0 };
    }
  });
  assert.equal(termRes.ok, true);
  assert.equal(termRes.exited, true);
  assert.equal(terminatedJob, "Local\\MyWorkflowJob-test-alive");
  assert.equal(taskkillCalled, false);
  // PID reuse: dead Job Object + live unrelated PID => NOT alive
  assert.equal(
    isManagedTargetAlive(
      { pid: reusedLivePid, winJobName: "Local\\MyWorkflowJob-test-dead" },
      { platform: "win32", winJobAliveImpl: () => false }
    ),
    false
  );

  // 2. Mocked POSIX process group: alive & SIGTERM -> SIGKILL escalation
  const signals = [];
  let pgAlive = true;
  const posixWait = await terminatePidTreeAndWait(4242, {
    platform: "linux",
    processGroup: true,
    graceMs: 30,
    forceMs: 50,
    pollMs: 10,
    killImpl: (pid, opts) => {
      signals.push(`${opts.processGroup ? "-" : ""}${pid}:${opts.signal}`);
      if (opts.signal === "SIGKILL") pgAlive = false;
      return { ok: true, exited: !pgAlive, error: null };
    },
    aliveImpl: () => pgAlive,
    sleepImpl: async () => {}
  });
  assert.equal(posixWait.exited, true);
  assert.equal(posixWait.escalated, true);
  assert.deepEqual(signals, ["-4242:SIGTERM", "-4242:SIGKILL"]);
  assert.equal(isProcessGroupAlive(1, { platform: "linux" }), false);

  // 3. Real Windows Kernel32 Job Object integration test: root & middle exit while grandchild lives
  if (process.platform === "win32") {
    const { root } = makeCtx(t, "mw-v25-winjob-");
    const jobName = makeWinJobName("int");
    const gcPidFile = path.join(root, "grandchild.pid");
    const readyFile = path.join(root, "holder.ready");
    const releaseFile = path.join(root, "holder.release");

    const grandchildScript = path.join(root, "grandchild.mjs");
    fs.writeFileSync(
      grandchildScript,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`,
      "utf8"
    );
    const middleScript = path.join(root, "middle.mjs");
    fs.writeFileSync(
      middleScript,
      [
        `import { spawn } from "node:child_process";`,
        `import fs from "node:fs";`,
        `const c = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { detached: true, stdio: "ignore", windowsHide: true });`,
        `c.unref();`,
        `const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gcPidFile)})) { clearInterval(t); process.exit(0); } }, 20);`,
        `setTimeout(() => process.exit(2), 5000);`
      ].join("\n"),
      "utf8"
    );
    const rootScript = path.join(root, "root.mjs");
    fs.writeFileSync(
      rootScript,
      `import { spawn } from "node:child_process"; const c = spawn(process.execPath, [${JSON.stringify(middleScript)}], { stdio: "ignore", windowsHide: true }); c.on("close", () => process.exit(0));\n`,
      "utf8"
    );
    const holderPs1 = path.join(root, "holder.ps1");
    fs.writeFileSync(
      holderPs1,
      [
        `param([string]$JobName, [string]$ReadyFile, [string]$ReleaseFile)`,
        `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class JH { [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr CreateJobObjectW(IntPtr a, string n); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h); }'`,
        `$h = [JH]::CreateJobObjectW([IntPtr]::Zero, $JobName)`,
        `[System.IO.File]::WriteAllText($ReadyFile, "OK")`,
        `while (-not (Test-Path $ReleaseFile)) { Start-Sleep -Milliseconds 50 }`,
        `[JH]::CloseHandle($h)`
      ].join("\n"),
      "utf8"
    );

    const holder = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", holderPs1, "-JobName", jobName, "-ReadyFile", readyFile, "-ReleaseFile", releaseFile],
      { stdio: "ignore", windowsHide: true }
    );
    try {
      for (let i = 0; i < 60 && !fs.existsSync(readyFile); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(fs.existsSync(readyFile), true);

      const spec = buildWinJobSpawnSpec({
        jobName,
        command: process.execPath,
        args: [rootScript],
        waitCommit: true
      });
      const runner = spawn(spec.cmd, spec.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let rErr = "";
      runner.stderr.on("data", (d) => (rErr += d));
      runner.stdin.end("GO\n");
      const runnerCode = await new Promise((r) => runner.once("exit", r));
      assert.equal(runnerCode, 0, rErr);

      assert.equal(fs.existsSync(gcPidFile), true);
      const gcPid = Number(fs.readFileSync(gcPidFile, "utf8").trim());
      assert.equal(Number.isInteger(gcPid) && gcPid > 0, true);
      // Root and middle exited, holder keeps Job Object open -> grandchild is still active in kernel!
      assert.equal(isWindowsJobAlive(jobName), true);

      const killRes = terminateWindowsJob(jobName);
      assert.equal(killRes.ok, true);
      let stillAlive = isWindowsJobAlive(jobName);
      for (let i = 0; i < 20 && stillAlive; i++) {
        await new Promise((r) => setTimeout(r, 50));
        stillAlive = isWindowsJobAlive(jobName);
      }
      assert.equal(stillAlive, false);
      let gcPidStillAlive = false;
      try {
        process.kill(gcPid, 0);
        gcPidStillAlive = true;
      } catch {}
      assert.equal(gcPidStillAlive, false);
    } finally {
      fs.writeFileSync(releaseFile, "DONE", "utf8");
      await new Promise((r) => holder.once("close", r));
    }
  }
});

test("v2.5.0 R1 regressions: starting/win32 startup reconcile, POSIX killChildTree after leader exit, shared cancel artifacts, and cmdResult active status", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mw-v25-r1-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = {
    codexHome: path.join(root, "codex"),
    storeDir: path.join(root, "store"),
    workflowSettingsPath: path.join(root, "settings.json"),
    brainRoot: path.join(root, "brain")
  };

  // 1. Ordinary starting job with live ownerPid & no pid must survive reconcile
  const startId = "task-starting-owner";
  createJob({ id: startId, kind: "task", status: "starting", phase: "queued", cwd: root, ownerPid: process.pid }, ctx);
  assert.equal(isJobProcessesAlive(readMetaUncached(startId, ctx)), true);
  reconcile(readMetaUncached(startId, ctx), ctx);
  assert.equal(readMetaUncached(startId, ctx).status, "starting");

  // 2. Windows starting bg job with live wrapper pid before Job Object activates must survive reconcile,
  //    while running job keeps strict PID-reuse immunity when Job Object is dead.
  assert.equal(
    isJobProcessesAlive(
      { status: "starting", ownerPid: 999998, pid: process.pid, winJobName: "Local\\MyWorkflowJob-booting" },
      { platform: "win32", winJobAliveImpl: () => false, pidAliveImpl: (p) => p === process.pid }
    ),
    true
  );
  assert.equal(
    isJobProcessesAlive(
      { status: "running", ownerPid: 999998, pid: process.pid, winJobName: "Local\\MyWorkflowJob-dead" },
      { platform: "win32", winJobAliveImpl: () => false, pidAliveImpl: (p) => p === process.pid }
    ),
    false
  );

  // 3. POSIX killChildTree still terminates process group when group leader already exited
  const killedTargets = [];
  killChildTree(
    { pid: 4321, exitCode: 0, signalCode: null },
    {
      platform: "linux",
      processGroup: true,
      pgid: 4321,
      signal: "SIGTERM",
      killProcessImpl: (target, sig) => {
        killedTargets.push(`${target}:${sig}`);
      },
      pidAliveImpl: () => false
    }
  );
  assert.deepEqual(killedTargets, ["-4321:SIGTERM", "-4321:0"]);

  // 4. win-job.ps1 explicitly terminates unassigned suspended process on AssignProcessToJobObject / ResumeThread rollback
  const winJobPs1 = fs.readFileSync(path.join(PLUGIN_ROOT, "scripts", "lib", "win-job.ps1"), "utf8");
  assert.match(winJobPs1, /public static extern bool TerminateProcess\(/);
  assert.match(winJobPs1, /AssignProcessToJobObject[\s\S]{0,200}TerminateProcess\(pi\.hProcess,\s*1\)/);
  assert.match(winJobPs1, /ResumeThread[\s\S]{0,200}TerminateProcess\(pi\.hProcess,\s*1\)/);

  // 5. Reconciling a dead cancelling job uses the shared cancellation commit path (output.txt + single turn.failed log event)
  const cancelRecId = "task-reconcile-cancel-artifacts";
  createJob({ id: cancelRecId, kind: "task", status: "cancelling", phase: "cancelling by user", cwd: root, pid: 999996 }, ctx);
  reconcile(readMetaUncached(cancelRecId, ctx), ctx);
  const recMeta = readMetaUncached(cancelRecId, ctx);
  assert.equal(recMeta.status, "cancelled");
  assert.equal(recMeta.exitCode, 130);
  const p = jobPaths(cancelRecId, ctx);
  assert.equal(fs.readFileSync(p.output, "utf8"), "Cancelled by user.\n");
  const logLines = fs.readFileSync(p.log, "utf8").trim().split(/\r?\n/);
  assert.equal(logLines.length, 1);
  assert.deepEqual(JSON.parse(logLines[0]), { type: "turn.failed", error: { message: "cancelled by user" } });

  // 6. cmdResult treats queued and cancelling as active statuses (exit 0)
  const queuedResId = "task-result-queued";
  createJob({ id: queuedResId, kind: "task", status: "queued", phase: "queued", cwd: root, ownerPid: process.pid }, ctx);
  const cancellingResId = "task-result-cancelling";
  createJob({ id: cancellingResId, kind: "task", status: "cancelling", phase: "cancelling by user", cwd: root, pid: process.pid }, ctx);
  const runnerEnv = {
    ...process.env,
    CODEX_HOME: ctx.codexHome,
    MY_WORKFLOW_STORE_DIR: ctx.storeDir,
    MY_WORKFLOW_SETTINGS_PATH: ctx.workflowSettingsPath,
    MY_WORKFLOW_BRAIN_ROOT: ctx.brainRoot
  };
  const qRes = spawnSync(process.execPath, [RUNNER_PATH, "result", queuedResId], { env: runnerEnv, encoding: "utf8" });
  assert.equal(qRes.status, 0, qRes.stderr);
  assert.match(qRes.stdout, /is still queued/);
  const cRes = spawnSync(process.execPath, [RUNNER_PATH, "result", cancellingResId], { env: runnerEnv, encoding: "utf8" });
  assert.equal(cRes.status, 0, cRes.stderr);
  assert.match(cRes.stdout, /is still cancelling/);

  // 7. R3 #2: Queued job with live ownerPid and no managed runner cancels IMMEDIATELY (never CANCEL_TIMEOUT)
  const queuedImmediateId = "task-queued-immediate-cancel";
  createJob(
    { id: queuedImmediateId, kind: "task", status: "queued", phase: "queued", cwd: root, ownerPid: process.pid },
    ctx
  );
  let queuedTermCalled = 0;
  const queuedCancel = await cancelJobById(queuedImmediateId, ctx, {
    terminateImpl: async () => {
      queuedTermCalled += 1;
      return { exited: true, escalated: false, error: null };
    }
  });
  assert.equal(queuedCancel.ok, true);
  assert.equal(queuedCancel.status, "cancelled");
  assert.equal(queuedTermCalled, 0, "Unclaimed queued job cancellation needs zero process termination calls");
  assert.equal(readMetaUncached(queuedImmediateId, ctx).status, "cancelled");

  // 8. R2 #1 + R3 #3: Windows starting job cancellation waits for Job Object activation or wrapper self-exit,
  //    NEVER falls back to PID-only termination (winJobName: null).
  const winBootId = "task-win-boot-cancel";
  createJob(
    {
      id: winBootId,
      kind: "task",
      status: "starting",
      phase: "queued",
      cwd: root,
      ownerPid: 999995,
      pid: 44444,
      winJobName: "Local\\MyWorkflowJob-boot-cancel"
    },
    ctx
  );
  let wrapperAlive = true;
  let winJobActivated = false;
  let pollTicks = 0;
  const termCalls = [];
  const bootCancel = await cancelJobById(winBootId, ctx, {
    graceMs: 200,
    forceMs: 20,
    pollMs: 5,
    aliveOpts: {
      platform: "win32",
      winJobAliveImpl: () => winJobActivated,
      pidAliveImpl: (pid) => pid === 44444 && wrapperAlive
    },
    sleepImpl: async () => {
      pollTicks += 1;
      if (pollTicks === 1) winJobActivated = true;
    },
    terminateImpl: async (pid, opts) => {
      termCalls.push({ pid, winJobName: opts.winJobName });
      if (opts.winJobName === "Local\\MyWorkflowJob-boot-cancel" && winJobActivated) {
        winJobActivated = false;
        wrapperAlive = false;
      }
      return { exited: true, escalated: false, error: null };
    }
  });
  assert.equal(bootCancel.ok, true);
  assert.equal(bootCancel.status, "cancelled");
  assert.equal(wrapperAlive, false);
  assert.equal(
    termCalls.every((c) => c.winJobName === "Local\\MyWorkflowJob-boot-cancel"),
    true,
    "Windows cancellation with winJobName must never fall back to PID-only termination"
  );
  assert.equal(termCalls.length, 2);

  // If wrapper stays alive without Job Object activation, MUST return CANCEL_TIMEOUT (never premature success, never PID-only kill)
  const winBootTimeoutId = "task-win-boot-timeout";
  createJob(
    {
      id: winBootTimeoutId,
      kind: "task",
      status: "starting",
      phase: "queued",
      cwd: root,
      ownerPid: 999995,
      pid: 44445,
      winJobName: "Local\\MyWorkflowJob-boot-timeout"
    },
    ctx
  );
  const timeoutTermCalls = [];
  const bootTimeout = await cancelJobById(winBootTimeoutId, ctx, {
    graceMs: 15,
    forceMs: 10,
    pollMs: 5,
    aliveOpts: {
      platform: "win32",
      winJobAliveImpl: () => false,
      pidAliveImpl: (pid) => pid === 44445
    },
    terminateImpl: async (pid, opts) => {
      timeoutTermCalls.push({ pid, winJobName: opts.winJobName });
      return { exited: true, escalated: false, error: null };
    }
  });
  assert.equal(bootTimeout.ok, false);
  assert.equal(bootTimeout.code, "CANCEL_TIMEOUT");
  assert.equal(readMetaUncached(winBootTimeoutId, ctx).status, "cancelling");
  assert.equal(
    timeoutTermCalls.every((c) => c.winJobName === "Local\\MyWorkflowJob-boot-timeout"),
    true
  );

  // 9. R3 #4: runCodex never returns code=0 when process-tree cleanup fails
  const fakeCodexCleanup = path.join(root, "fake-codex-cleanup.mjs");
  fs.writeFileSync(
    fakeCodexCleanup,
    `process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n"); setTimeout(() => process.exit(0), 2000);\n`,
    "utf8"
  );
  const cleanupAbort = new AbortController();
  const cleanupLines = [];
  const cleanupRes = await runCodex([], {
    cwd: root,
    env: { ...process.env, CODEX_BIN: fakeCodexCleanup },
    timeoutMs: 5000,
    signal: cleanupAbort.signal,
    spawnWrapper: (spawnFn) => {
      const spawned = spawnFn();
      spawned.releaseCommitBarrier?.();
      return { spawned: true, ...spawned, pgid: spawned.pid || 12345, winJobName: spawned.winJobName || "Local\\MyWorkflowJob-fake-cleanup" };
    },
    terminateTreeImpl: async () => ({ exited: false, escalated: true, error: "still alive" }),
    onLine: (src, line) => {
      cleanupLines.push(`${src}:${line}`);
      if (src === "stdout" && line.includes("turn.completed") && !cleanupAbort.signal.aborted) {
        cleanupAbort.abort();
      }
    }
  });
  assert.equal(cleanupRes.code, 1, "Failed process-tree cleanup must fail the run rather than returning code 0");
  assert.equal(cleanupRes.cleanupFailed, true);
  assert.equal(cleanupLines.some((l) => l.includes("Process group cleanup failed")), true);

  // 10. R2 #3: readLockOwner returns null only on ENOENT, and throws on unreadable path (EISDIR)
  assert.equal(readLockOwner(path.join(root, "does-not-exist-owner.json")), null);
  assert.throws(() => readLockOwner(root), (err) => err?.code === "EISDIR");
});

test("v2.5.0 http-chat git_diff: two-tree, name_only pagination, >32KiB single-line UTF-8 byte pagination, validation & empty-delta read_file", (t) => {
  const { workspace, ctx } = makeCtx(t, "mw-diff-page-");
  const init = spawnSync("git", ["init"], { cwd: workspace, encoding: "utf8" });
  if (init.status !== 0) return;
  const runGit = (args) => {
    const res = spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return (res.stdout || "").trim();
  };
  runGit(["config", "user.email", "test@example.com"]);
  runGit(["config", "user.name", "Test"]);

  // Build initial tree with 3 files + single-line >32KiB multibyte UTF-8 bundle (simulating settings.html)
  const unit = "中A😀b"; // 3 + 1 + 4 + 1 = 9 UTF-8 bytes
  const bigLineV1 = "<html>" + unit.repeat(400) + "</html>";
  const bigLineV2 = "<html>" + unit.repeat(4200) + "</html>"; // ~37.8 KiB on ONE line!
  fs.writeFileSync(path.join(workspace, "bundle.html"), bigLineV1 + "\n", "utf8");
  fs.writeFileSync(path.join(workspace, "alpha.txt"), "v1\n", "utf8");
  fs.writeFileSync(path.join(workspace, "beta with space.txt"), "b1\n", "utf8");
  fs.writeFileSync(path.join(workspace, "gamma.txt"), "g1\n", "utf8");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "v1"]);
  const tree1 = runGit(["write-tree"]);

  fs.writeFileSync(path.join(workspace, "bundle.html"), bigLineV2 + "\n", "utf8");
  fs.writeFileSync(path.join(workspace, "alpha.txt"), "v2\n", "utf8");
  fs.writeFileSync(path.join(workspace, "beta with space.txt"), "b2\n", "utf8");
  fs.writeFileSync(path.join(workspace, "gamma.txt"), "g2\n", "utf8");
  runGit(["add", "-A"]);
  const tree2 = runGit(["write-tree"]);

  const guard = createWorkspaceAccessGuard({
    cwd: workspace,
    storeDir: ctx.storeDir,
    codexHome: ctx.codexHome
  });
  const inspection = { successfulReadCount: 0, failedReadCount: 0 };
  const toolCtx = { guard, secrets: [], inspectedPaths: new Set(), inspection };

  // head_ref without base_ref fails cleanly, and non-boolean name_only is rejected explicitly
  const missingBase = executeWorkspaceTool("git_diff", { head_ref: tree2 }, toolCtx);
  assert.match(missingBase.error, /head_ref requires base_ref/);
  const badNameOnly = executeWorkspaceTool("git_diff", { base_ref: tree1, head_ref: tree2, name_only: "true" }, toolCtx);
  assert.match(badNameOnly.error, /name_only must be a boolean/);

  // name_only pagination returns exact paths including spaces and does NOT increment successfulReadCount
  const listPage1 = executeWorkspaceTool(
    "git_diff",
    { base_ref: tree1, head_ref: tree2, name_only: true, offset: 0, limit: 2 },
    toolCtx
  );
  assert.equal(listPage1.total, 4);
  assert.equal(listPage1.files.length, 2);
  assert.equal(listPage1.hasMore, true);
  const listPage2 = executeWorkspaceTool(
    "git_diff",
    { base_ref: tree1, head_ref: tree2, name_only: true, offset: 2, limit: 2 },
    toolCtx
  );
  assert.equal(listPage2.total, 4);
  assert.equal(listPage2.files.length, 2);
  assert.equal(listPage2.hasMore, false);
  assert.deepEqual([...listPage1.files, ...listPage2.files].sort(), [
    "alpha.txt",
    "beta with space.txt",
    "bundle.html",
    "gamma.txt"
  ]);
  assert.equal(inspection.successfulReadCount, 0);

  // Validate limit_bytes < 4 and offset_bytes landing on UTF-8 continuation byte
  const tooSmall = executeWorkspaceTool(
    "git_diff",
    { base_ref: tree1, head_ref: tree2, file_path: "bundle.html", limit_bytes: 3 },
    toolCtx
  );
  assert.match(tooSmall.error, /limit_bytes/);

  const firstRaw = spawnSync("git", ["diff", tree1, tree2, "--", "bundle.html"], {
    cwd: workspace,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  }).stdout;
  const firstBuf = Buffer.from(firstRaw, "utf8");
  assert.ok(firstBuf.length > 32 * 1024);
  const contIdx = firstBuf.findIndex((b) => (b & 0xc0) === 0x80);
  assert.ok(contIdx > 0);
  const badOffset = executeWorkspaceTool(
    "git_diff",
    { base_ref: tree1, head_ref: tree2, file_path: "bundle.html", offset_bytes: contIdx },
    toolCtx
  );
  assert.match(badOffset.error, /continuation byte/);

  // Paginate full >32KiB single-line UTF-8 diff page-by-page without corrupting multibyte chars
  let offsetBytes = 0;
  let assembled = "";
  let pages = 0;
  for (;;) {
    const page = executeWorkspaceTool(
      "git_diff",
      { base_ref: tree1, head_ref: tree2, file_path: "bundle.html", offset_bytes: offsetBytes, limit_bytes: 4096 },
      toolCtx
    );
    assert.equal(page.error, undefined);
    assert.equal(page.diff.includes("\uFFFD"), false);
    assert.equal(page.offsetBytes, offsetBytes);
    assert.equal(page.totalBytes, firstBuf.length);
    assembled += page.diff;
    pages++;
    if (!page.truncated) {
      assert.equal(page.nextOffsetBytes, null);
      break;
    }
    assert.ok(page.nextOffsetBytes > offsetBytes);
    assert.match(page.hint, new RegExp(`offset_bytes=${page.nextOffsetBytes}`));
    offsetBytes = page.nextOffsetBytes;
  }
  assert.ok(pages > 8);
  assert.equal(assembled, firstRaw);
  assert.ok(inspection.successfulReadCount > 0);

  // Empty delta verified via read_file increments successfulReadCount
  const emptyInsp = { successfulReadCount: 0, failedReadCount: 0 };
  const emptyCtx = { guard, secrets: [], inspectedPaths: new Set(), inspection: emptyInsp };
  const emptyDiff = executeWorkspaceTool("git_diff", { base_ref: tree2, head_ref: tree2 }, emptyCtx);
  assert.equal(emptyDiff.diff, "(no diff)");
  assert.equal(emptyDiff.totalBytes, 0);
  assert.equal(emptyInsp.successfulReadCount, 0);
  const rf = executeWorkspaceTool("read_file", { path: "alpha.txt" }, emptyCtx);
  assert.match(rf.content, /v2/);
  assert.equal(emptyInsp.successfulReadCount, 1);
});

test("v2.5.0 http-chat executeHttpChatJob paginates >2MiB single-line diff within review tool-call budget", async (t) => {
  const { workspace, ctx } = makeCtx(t, "mw-diff-budget-");
  const init = spawnSync("git", ["init"], { cwd: workspace, encoding: "utf8" });
  if (init.status !== 0) return;
  const runGit = (args) => {
    const res = spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return (res.stdout || "").trim();
  };
  runGit(["config", "user.email", "test@example.com"]);
  runGit(["config", "user.name", "Test"]);

  // Build >2MiB single-line UTF-8 bundle diff (simulating large bundled diffs beyond 16-turn sequential pagination)
  const chunk = "中A😀b0123456789"; // 19 bytes
  fs.writeFileSync(path.join(workspace, "settings.html"), "<html>v1</html>\n", "utf8");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "v1"]);
  const tree1 = runGit(["write-tree"]);

  fs.writeFileSync(path.join(workspace, "settings.html"), "<html>" + chunk.repeat(125_000) + "</html>\n", "utf8");
  runGit(["add", "-A"]);
  const tree2 = runGit(["write-tree"]);
  const fullDiff = spawnSync("git", ["diff", tree1, tree2, "--", "settings.html"], {
    cwd: workspace,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  }).stdout;
  assert.ok(Buffer.byteLength(fullDiff, "utf8") > 2 * 1024 * 1024);

  const job = createJob(
    {
      id: "task-v25-big-diff",
      kind: "task",
      providerId: "deepseek",
      model: "deepseek-v4-pro",
      effort: "high",
      engine: "native_http_chat",
      cwd: workspace,
      sandbox: "read-only"
    },
    ctx
  );

  let assembled = "";
  let pages = 0;
  let nextOffset = 0;
  let done = false;
  const res = await executeHttpChatJob(
    job,
    {
      provider: { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.example/v1" },
      options: { model: "deepseek-v4-pro", effort: "high", prompt: "Inspect settings.html diff.", sandbox: "read-only" },
      secrets: []
    },
    "sk-test",
    ctx,
    {
      fetchImpl: async (_url, init) => {
        const reqBody = JSON.parse(init.body);
        const lastMsg = reqBody.messages[reqBody.messages.length - 1];
        if (lastMsg.role === "tool") {
          const parsed = JSON.parse(lastMsg.content);
          assert.equal(parsed.error, undefined);
          assert.equal(parsed.diff.includes("\uFFFD"), false);
          assembled += parsed.diff;
          pages += 1;
          if (!parsed.truncated) {
            done = true;
          } else {
            nextOffset = parsed.nextOffsetBytes;
          }
        }
        if (done) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: "Reviewed all pages.\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS"
                  }
                }
              ]
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `call_diff_${pages}`,
                      type: "function",
                      function: {
                        name: "git_diff",
                        arguments: JSON.stringify({
                          base_ref: tree1,
                          head_ref: tree2,
                          file_path: "settings.html",
                          offset_bytes: nextOffset
                        })
                      }
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }
  );
  assert.equal(res.finished.exitCode, 0);
  assert.equal(res.finished.status, "completed");
  assert.equal(assembled, fullDiff);
  assert.ok(pages >= 18 && pages <= 24);
});

// =============================================================================
// v3.0.0 Storage Recycle Manager & Retention Lock Integrity Tests
// =============================================================================

test("v3.0.0 storage: read-only scan/dryRun, state.lock protection, all state job refs, runStartedAt retention, cache/archive-only policies, AND intersection, and payload-first delete", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mw-storage-v3-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storeDir = path.join(root, "store");
  const brainRoot = path.join(root, "brain");
  const jobsDir = path.join(storeDir, "jobs");
  const settingsPath = path.join(root, "settings.json");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.mkdirSync(brainRoot, { recursive: true });
  const ctx = { codexHome: root, storeDir, workflowSettingsPath: settingsPath, brainRoot };

  // Helper to seed a job with custom timestamps and payload files
  const seedJob = (id, { status = "completed", pid = 999999, finishedAt, runStartedAt = null, integrationRunStartedAt = null, extraBytes = 64 } = {}) => {
    const dir = path.join(jobsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const meta = {
      id,
      status,
      pid,
      kind: "audit",
      createdAt: finishedAt,
      updatedAt: finishedAt,
      finishedAt,
      ...(runStartedAt ? { runStartedAt } : {}),
      ...(integrationRunStartedAt ? { integrationReceipt: { runStartedAt: integrationRunStartedAt } } : {})
    };
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
    fs.writeFileSync(path.join(dir, "codex.log"), "x".repeat(extraBytes));
    fs.writeFileSync(path.join(dir, "output.txt"), "out");
    return dir;
  };

  const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
  const isoDaysAgo = (d) => new Date(nowMs - d * 86400_000).toISOString();

  // 1. collectStateJobReferences covers ALL 6 state.json job reference locations
  const refs = collectStateJobReferences({
    planParentJobId: "codex-ref-plan-p",
    codeParentJobId: "codex-ref-code-p",
    activeAudits: { "plan-r1": { jobId: "codex-ref-audit-1" } },
    codingPhase: { slices: { s1: { status: "passed", jobId: "codex-ref-slice-1" } } },
    reviews: [{ mode: "plan", round: 1, jobId: "codex-ref-review-1" }],
    history: [{ stage: "done", jobId: "codex-ref-hist-1" }]
  });
  assert.deepEqual(
    [...refs].sort(),
    [
      "codex-ref-audit-1",
      "codex-ref-code-p",
      "codex-ref-hist-1",
      "codex-ref-plan-p",
      "codex-ref-review-1",
      "codex-ref-slice-1"
    ]
  );

  // Seed live conversation workflow + committed archive + pending reset archive
  const convId = "11111111-2222-4333-8444-555555555555";
  const wfDir = path.join(brainRoot, convId, "workflow");
  const archDir = path.join(wfDir, "archive", "2026-12-01T00-00-00-000Z-old");
  const pendingDir = path.join(wfDir, "archive", "2026-12-22T01-00-00-000Z-pending");
  fs.mkdirSync(archDir, { recursive: true });
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "swarm_coding",
      runStartedAt: "2026-12-22T10:00:00.000Z",
      planParentJobId: "codex-ref-plan-p",
      codeParentJobId: "codex-ref-code-p",
      activeAudits: { "plan-r1": { jobId: "codex-ref-audit-1" } },
      codingPhase: {
        kind: "external_provider",
        runStartedAt: "2026-12-22T10:30:00.000Z",
        slices: { s1: { status: "passed", jobId: "codex-ref-slice-1" } }
      },
      reviews: [{ mode: "plan", round: 1, jobId: "codex-ref-review-1" }],
      history: [{ stage: "done", jobId: "codex-ref-hist-1" }]
    })
  );
  fs.writeFileSync(path.join(archDir, "state.json"), JSON.stringify({ activeStage: "done", runStartedAt: "2026-12-01T00:00:00.000Z" }));
  fs.writeFileSync(path.join(archDir, "plan.md"), "# Old Archive\n");
  fs.writeFileSync(path.join(pendingDir, ".pending-reset.json"), JSON.stringify({ resetId: "r-pending" }));
  fs.writeFileSync(path.join(pendingDir, "state.json"), JSON.stringify({ activeStage: "plan_v1", runStartedAt: "2026-12-21T23:00:00.000Z", planParentJobId: "codex-pending-ref-1" }));

  // Seed jobs: protected refs, runStartedAt, receipt runStartedAt, active live PID, dead stale active, and aged deletable jobs
  for (const id of refs) {
    seedJob(id, { finishedAt: isoDaysAgo(30) });
  }
  seedJob("codex-pending-ref-1", { finishedAt: isoDaysAgo(25) });
  seedJob("codex-run-match-1", { finishedAt: isoDaysAgo(20), runStartedAt: "2026-12-22T10:00:00.000Z" });
  seedJob("codex-receipt-match-1", { finishedAt: isoDaysAgo(20), integrationRunStartedAt: "2026-12-22T10:30:00.000Z" });
  seedJob("codex-live-active-1", { status: "running", pid: process.pid, finishedAt: isoDaysAgo(20) });
  seedJob("codex-stale-dead-1", { status: "running", pid: 999999, finishedAt: isoDaysAgo(15) });
  seedJob("codex-old-del-1", { finishedAt: isoDaysAgo(12) });
  seedJob("codex-old-del-2", { finishedAt: isoDaysAgo(10) });
  seedJob("codex-recent-del-1", { finishedAt: isoDaysAgo(2) });

  // Seed allowlisted caches + protected non-cache files
  for (const name of DISPOSABLE_CACHE_FILES) {
    fs.writeFileSync(path.join(storeDir, name), '{"cached":true}\n');
  }
  fs.writeFileSync(path.join(storeDir, "credentials.json"), '{"keep":true}\n');
  fs.writeFileSync(path.join(storeDir, "providers.json"), '{"version":2,"providers":[]}\n');

  const deadAliveOpts = { isAlive: (pid) => pid === process.pid };

  // 2. scanStorage & dryRun: true perform ZERO disk mutations (stale active job stays "running" on disk, no lock files created)
  const beforeStaleRaw = fs.readFileSync(path.join(jobsDir, "codex-stale-dead-1", "meta.json"), "utf8");
  const scan = scanStorage({ ctx, brainRoot, jobsRoot: jobsDir, aliveOpts: deadAliveOpts });
  const dry = await cleanStorage({
    ctx,
    brainRoot,
    jobsRoot: jobsDir,
    policy: { jobsOlderThanDays: 7, pruneAllArchives: true, clearCaches: true },
    dryRun: true,
    nowMs,
    aliveOpts: deadAliveOpts
  });
  assert.equal(dry.dryRun, true);
  assert.equal(fs.readFileSync(path.join(jobsDir, "codex-stale-dead-1", "meta.json"), "utf8"), beforeStaleRaw);
  assert.equal(fs.existsSync(path.join(wfDir, "state.lock")), false);
  assert.equal(fs.existsSync(path.join(storeDir, "jobs-retention.lock")), false);

  const byId = new Map(scan.jobs.map((j) => [j.id, j]));
  for (const id of refs) assert.equal(byId.get(id).protected, true, `${id} must be protected`);
  assert.equal(byId.get("codex-pending-ref-1").protected, true);
  assert.equal(byId.get("codex-run-match-1").protectReason, "live_workflow_run");
  assert.equal(byId.get("codex-receipt-match-1").protectReason, "live_workflow_run");
  assert.equal(byId.get("codex-live-active-1").protectReason, "active");
  assert.equal(byId.get("codex-stale-dead-1").staleActive, true);
  assert.equal(byId.get("codex-stale-dead-1").protected, false);

  // 3. Policy-XOR-items validation
  assert.throws(() => selectStorageCleanupTargets(scan, {}), (e) => e.code === "INVALID_CLEANUP_SELECTOR");
  assert.throws(
    () => selectStorageCleanupTargets(scan, { policy: { clearCaches: true }, items: { clearCaches: true } }),
    (e) => e.code === "INVALID_CLEANUP_SELECTOR"
  );

  // 4. Cache-only and archive-only policies select STRICTLY 0 jobs
  const cacheOnly = selectStorageCleanupTargets(scan, { policy: { clearCaches: true }, nowMs });
  assert.deepEqual(cacheOnly.selectedJobs, []);
  assert.equal(cacheOnly.selectedCaches.length, DISPOSABLE_CACHE_FILES.length);
  const archOnly = selectStorageCleanupTargets(scan, { policy: { pruneAllArchives: true }, nowMs });
  assert.deepEqual(archOnly.selectedJobs, []);
  assert.equal(archOnly.selectedArchives.length, 1);

  // 5. Policy intersection: keepLatestJobs=1 AND jobsOlderThanDays=7 (protected jobs do not consume budget)
  // Deletable newest-first: recent-del-1 (2d), old-del-2 (10d), old-del-1 (12d), stale-dead-1 (15d)
  const intersected = selectStorageCleanupTargets(scan, {
    policy: { keepLatestJobs: 1, jobsOlderThanDays: 7 },
    nowMs
  });
  assert.deepEqual(
    intersected.selectedJobs.map((j) => j.id).sort(),
    ["codex-old-del-1", "codex-old-del-2", "codex-stale-dead-1"]
  );
  // keepLatestJobs=2 excludes recent-del-1 AND old-del-2
  const intersected2 = selectStorageCleanupTargets(scan, {
    policy: { keepLatestJobs: 2, jobsOlderThanDays: 7 },
    nowMs
  });
  assert.deepEqual(
    intersected2.selectedJobs.map((j) => j.id).sort(),
    ["codex-old-del-1", "codex-stale-dead-1"]
  );

  // 6. collectLiveWorkflowProtectionLocked waits for live state.lock before reading live + pending archives
  const heldStateLock = await acquireLock({ dir: wfDir, lockName: "state.lock", timeoutMs: 2000 });
  const protT0 = Date.now();
  setTimeout(() => releaseDirLockIfOwned(heldStateLock), 120);
  const lockedProt = await collectLiveWorkflowProtectionLocked(brainRoot, { timeoutMs: 2000 });
  assert.ok(Date.now() - protT0 >= 90);
  assert.equal(lockedProt.referencedJobIds.has("codex-pending-ref-1"), true);
  assert.equal(lockedProt.liveRunStartedAts.has("2026-12-22T10:00:00.000Z"), true);
  assert.equal(collectLiveWorkflowProtection(brainRoot).referencedJobIds.has("codex-ref-plan-p"), true);

  // 7. cleanStorage execution: reconciles stale dead job under job.lock without timeout, deletes payload-first/meta-last, keeps protected & credentials/providers
  const execRes = await cleanStorage({
    ctx,
    brainRoot,
    jobsRoot: jobsDir,
    policy: { keepLatestJobs: 1, jobsOlderThanDays: 7, clearCaches: true },
    dryRun: false,
    nowMs,
    aliveOpts: deadAliveOpts
  });
  assert.equal(execRes.ok, true);
  assert.equal(execRes.dryRun, false);
  assert.deepEqual(
    execRes.deletedJobs.map((j) => j.id).sort(),
    ["codex-old-del-1", "codex-old-del-2", "codex-stale-dead-1"]
  );
  assert.equal(fs.existsSync(path.join(jobsDir, "codex-stale-dead-1")), false);
  assert.equal(fs.existsSync(path.join(jobsDir, "codex-recent-del-1")), true);
  assert.equal(fs.existsSync(path.join(jobsDir, "codex-ref-plan-p")), true);
  assert.equal(fs.existsSync(path.join(storeDir, "credentials.json")), true);
  assert.equal(fs.existsSync(path.join(storeDir, "providers.json")), true);
  for (const name of DISPOSABLE_CACHE_FILES) {
    assert.equal(fs.existsSync(path.join(storeDir, name)), false);
  }
  assert.equal(execRes.freedBytes > 0, true);

  // 8. Real intermediate partial-delete failure (EBUSY on 2nd payload file): preserves meta.json, reports partial freedBytes accurately, and retries cleanly
  const partialJobDir = path.join(jobsDir, "codex-partial-retry-1");
  fs.mkdirSync(partialJobDir, { recursive: true });
  fs.writeFileSync(
    path.join(partialJobDir, "meta.json"),
    JSON.stringify({ id: "codex-partial-retry-1", status: "completed", finishedAt: isoDaysAgo(20) }) + "\n"
  );
  fs.writeFileSync(path.join(partialJobDir, "a-first.log"), "A".repeat(2048));
  fs.writeFileSync(path.join(partialJobDir, "z-locked.log"), "Z".repeat(4096));
  const failFirstRes = await cleanStorage({
    ctx,
    brainRoot,
    jobsRoot: jobsDir,
    items: { jobIds: ["codex-partial-retry-1", "codex-ref-plan-p", "codex-missing-9"] },
    dryRun: false,
    nowMs,
    aliveOpts: deadAliveOpts,
    rmSyncImpl: (targetPath, opts) => {
      if (path.basename(targetPath) === "z-locked.log") {
        const err = new Error("Simulated EBUSY lock");
        err.code = "EBUSY";
        throw err;
      }
      return fs.rmSync(targetPath, opts);
    }
  });
  assert.deepEqual(failFirstRes.deletedJobs, []);
  assert.equal(fs.existsSync(path.join(partialJobDir, "a-first.log")), false);
  assert.equal(fs.existsSync(path.join(partialJobDir, "meta.json")), true, "meta.json must remain intact on partial failure");
  assert.equal(failFirstRes.freedBytes, 2048, "freedBytes must include bytes freed before EBUSY failure");
  const partialSkip = failFirstRes.skipped.find((s) => s.id === "codex-partial-retry-1");
  assert.equal(partialSkip?.reason, "delete_failed");
  assert.equal(partialSkip?.retryable, true);
  assert.equal(partialSkip?.partialFreedBytes, 2048);
  assert.equal(failFirstRes.skipped.some((s) => s.id === "codex-ref-plan-p" && s.reason === "live_workflow"), true);
  assert.equal(failFirstRes.skipped.some((s) => s.id === "codex-missing-9" && s.reason === "not_found"), true);

  // Retry succeeds and cleans remaining locked payload + meta.json
  const retryRes = await cleanStorage({
    ctx,
    brainRoot,
    jobsRoot: jobsDir,
    items: { jobIds: ["codex-partial-retry-1"] },
    dryRun: false,
    nowMs,
    aliveOpts: deadAliveOpts
  });
  assert.deepEqual(retryRes.deletedJobs.map((j) => j.id), ["codex-partial-retry-1"]);
  assert.equal(fs.existsSync(partialJobDir), false);

  // 8b. Newly committed archive of a 30-day-old workflow must NOT be deleted by 7-day archive policy (uses archive creation timestamp, not stale state.updatedAt)
  const freshArchStamp = new Date(nowMs - 60_000).toISOString().replace(/[:.]/g, "-");
  const freshArchId = `${freshArchStamp}-aabbccdd`;
  const freshArchDir = path.join(wfDir, "archive", freshArchId);
  fs.mkdirSync(freshArchDir, { recursive: true });
  fs.writeFileSync(path.join(freshArchDir, "state.json"), JSON.stringify({ activeStage: "done", updatedAt: isoDaysAgo(40) }));
  const archAgeDry = await cleanStorage({
    ctx,
    brainRoot,
    jobsRoot: jobsDir,
    policy: { archivesOlderThanDays: 7 },
    dryRun: true,
    nowMs,
    aliveOpts: deadAliveOpts
  });
  assert.equal(
    archAgeDry.plannedArchives.some((a) => a.archiveId === freshArchId),
    false,
    "freshly created archive of an old workflow must not be selected by 7-day archive cleanup"
  );

  // 8c. Mismatched meta.id inside job directory is protected/rejected as invalid_meta (never reconciles wrong job)
  const mismatchDir = path.join(jobsDir, "codex-mismatch-dir");
  fs.mkdirSync(mismatchDir, { recursive: true });
  fs.writeFileSync(
    path.join(mismatchDir, "meta.json"),
    JSON.stringify({ id: "codex-other-victim", status: "running", pid: 999999 }) + "\n"
  );
  const mismatchScan = scanStorage({ ctx, brainRoot, jobsRoot: jobsDir, aliveOpts: deadAliveOpts });
  const mismatchItem = mismatchScan.jobs.find((j) => j.id === "codex-mismatch-dir");
  assert.equal(mismatchItem?.protected, true);
  assert.equal(mismatchItem?.protectReason, "invalid_meta");

  // 9. jobs-retention.lock serializes recordCodingSliceResult for BOTH passed and failed slices
  const sliceConvWf = path.join(brainRoot, "22222222-2222-4333-8444-555555555555", "workflow");
  fs.mkdirSync(sliceConvWf, { recursive: true });
  fs.writeFileSync(
    path.join(sliceConvWf, "state.json"),
    JSON.stringify({
      activeStage: "plan_final",
      planRound: 1,
      activePolicies: { plan: "converge_5", code: "converge_5" },
      finalizedPhases: {
        plan: { round: 1, maxDisplay: 5, policy: "converge_5", finalizedAt: "2026-12-22T09:00:00.000Z" }
      },
      reviews: [{ mode: "plan", round: 1, verdict: "PASS", file: "reviews/plan-round-1.md", updatedAt: "2026-12-22T09:00:00.000Z" }]
    })
  );
  await initCodingPhase(sliceConvWf, {
    kind: "external_provider",
    slices: ["slice-pass", "slice-fail"]
  });
  for (const [id, status, exitCode] of [
    ["codex-slice-pass-1", "completed", 0],
    ["codex-slice-fail-1", "failed", 1]
  ]) {
    const dir = path.join(jobsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "meta.json"),
      JSON.stringify({ id, status, exitCode, createdAt: new Date().toISOString() }) + "\n"
    );
  }

  for (const [sliceId, result, jobId] of [
    ["slice-pass", "passed", "codex-slice-pass-1"],
    ["slice-fail", "failed", "codex-slice-fail-1"]
  ]) {
    const retLock = await acquireLock({ dir: storeDir, lockName: "jobs-retention.lock", timeoutMs: 2000 });
    const startMs = Date.now();
    setTimeout(() => releaseDirLockIfOwned(retLock), 120);
    await recordCodingSliceResult(sliceConvWf, {
      sliceId,
      result,
      jobId,
      ctx: { ...ctx, timeoutMs: 2000 }
    });
    assert.ok(Date.now() - startMs >= 90, `recordCodingSliceResult(${result}) must wait for jobs-retention.lock`);
  }
});

