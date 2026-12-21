// Resolve and invoke the Codex CLI (`codex exec` & `codex app-server`) for My Workflow.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { pidAlive } from "./file-lock.mjs";
import { resolveRuntimeContext } from "./runtime-settings.mjs";
import { isCustomResponsesProvider } from "./transport.mjs";
import {
  buildWinJobSpawnSpec,
  isWindowsJobAlive,
  makeWinJobName,
  terminateWindowsJob
} from "./win-job.mjs";

const STRIPPED_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "OPENAI_ADMIN_KEY",
  "OPENAI_BASE_URL",
  "AG_CODEX_REQUEST_KEY",
  "CODEX_API_KEY"
]);

/**
 * Resolve the codex binary. Honours CODEX_BIN, then PATH, then common
 * install locations. Returns the command string to spawn.
 */
export function resolveCodexBin(env = process.env) {
  if (env?.CODEX_BIN && fs.existsSync(env.CODEX_BIN)) {
    return env.CODEX_BIN;
  }
  if (process.platform !== "win32") {
    const userBins = [
      path.join(os.homedir(), ".npm-global", "bin", "codex"),
      path.join(os.homedir(), ".local", "bin", "codex")
    ];
    for (const ub of userBins) {
      if (fs.existsSync(ub)) return ub;
    }
  }
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["codex"], {
    encoding: "utf8"
  });
  if (probe.status === 0 && probe.stdout.trim()) {
    if (process.platform === "win32") {
      const lines = probe.stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const exe = lines.find((p) => /\.exe$/i.test(p));
      const cmd = lines.find((p) => /\.(cmd|bat)$/i.test(p));
      return exe || cmd || lines[0];
    }
    return "codex";
  }
  const candidates = [
    path.join(os.homedir(), ".npm-global", "bin", "codex"),
    path.join(os.homedir(), ".local", "bin", "codex"),
    "/usr/local/bin/codex",
    "/opt/homebrew/bin/codex"
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "codex";
}

/**
 * Resolve how to spawn codex safely across platforms.
 * On Windows, prefer invoking the underlying `@openai/codex/bin/codex.js` via Node directly.
 * @returns {{ cmd: string, prefixArgs: string[], shell: boolean }}
 */
export function resolveCodexCommand(env = process.env) {
  const bin = resolveCodexBin(env);
  if (/\.(mjs|cjs|js)$/i.test(bin)) {
    return { cmd: process.execPath, prefixArgs: [bin], shell: false };
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const jsShim = path.join(path.dirname(bin), "node_modules", "@openai", "codex", "bin", "codex.js");
    if (fs.existsSync(jsShim)) {
      return { cmd: process.execPath, prefixArgs: [jsShim], shell: false };
    }
    throw new Error("Codex npm shim is missing. Reinstall @openai/codex or set CODEX_BIN to codex.exe.");
  }
  return { cmd: bin, prefixArgs: [], shell: false };
}

/** @returns {{ available: boolean, version: string|null, detail: string }} */
export function codexVersion() {
  const { cmd, prefixArgs, shell } = resolveCodexCommand();
  const result = spawnSync(cmd, [...prefixArgs, "--version"], { encoding: "utf8", shell });
  if (result.error || result.status !== 0) {
    return {
      available: false,
      version: null,
      detail: result.error ? String(result.error.message) : (result.stderr || "codex --version failed").trim()
    };
  }
  return { available: true, version: result.stdout.trim(), detail: result.stdout.trim() };
}

/**
 * Build a clean child environment propagating all 4 RuntimeContext variables
 * and stripping ambient API keys unless explicitly injected via AG_CODEX_REQUEST_KEY.
 */
export function providerEnv(apiKey, ctx) {
  const resolved = resolveRuntimeContext(ctx);
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (STRIPPED_ENV_KEYS.has(name.toUpperCase())) {
      delete env[name];
    }
  }
  if (apiKey) {
    env.AG_CODEX_REQUEST_KEY = apiKey;
  }
  env.CODEX_HOME = resolved.codexHome;
  env.MY_WORKFLOW_STORE_DIR = resolved.storeDir;
  env.MY_WORKFLOW_SETTINGS_PATH = resolved.workflowSettingsPath;
  env.MY_WORKFLOW_BRAIN_ROOT = resolved.brainRoot;
  return env;
}

export function providerArgs(provider, { supportsWebsockets } = {}) {
  if (!isCustomResponsesProvider(provider)) return ["-c", "model_provider=openai"];
  const id = "ag_" + provider.id;
  const fields = {
    name: provider.label,
    base_url: provider.baseUrl,
    wire_api: provider.wireApi,
    env_key: "AG_CODEX_REQUEST_KEY",
    requires_openai_auth: false
  };
  if (supportsWebsockets !== undefined) fields.supports_websockets = supportsWebsockets;
  if (provider.retryPolicy !== "default") {
    const retries = provider.retryPolicy === "none" ? 0 : 10;
    fields.request_max_retries = retries;
    fields.stream_max_retries = retries;
  }
  return [
    "-c",
    "model_provider=" + id,
    ...Object.entries(fields).flatMap(([key, value]) => [
      "-c",
      "model_providers." + id + "." + key + "=" + JSON.stringify(value)
    ])
  ];
}

export function isProcessGroupAlive(pgid, { platform = process.platform, killProcessImpl = process.kill.bind(process) } = {}) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  if (platform === "win32") return pidAlive(pgid);
  try {
    killProcessImpl(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function isManagedTargetAlive(
  { pid = null, pgid = null, winJobName = null } = {},
  {
    platform = process.platform,
    winJobAliveImpl = isWindowsJobAlive,
    pidAliveImpl = pidAlive,
    killProcessImpl = process.kill.bind(process)
  } = {}
) {
  if (platform === "win32") {
    if (winJobName) {
      return Boolean(winJobAliveImpl(winJobName));
    }
    return Number.isInteger(pid) && pid > 0 ? Boolean(pidAliveImpl(pid)) : false;
  }
  if (Number.isInteger(pgid) && pgid > 1) {
    if (isProcessGroupAlive(pgid, { platform, killProcessImpl })) return true;
  }
  return Number.isInteger(pid) && pid > 0 ? Boolean(pidAliveImpl(pid)) : false;
}

export function killPidTree(
  pid,
  {
    signal = "SIGTERM",
    processGroup = false,
    winJobName = null,
    platform = process.platform,
    winJobTerminateImpl = terminateWindowsJob,
    winJobAliveImpl = isWindowsJobAlive,
    pidAliveImpl = pidAlive,
    killProcessImpl = process.kill.bind(process),
    taskkillImpl = null
  } = {}
) {
  const hasPid = pid !== null && pid !== undefined;
  if (hasPid && (!Number.isInteger(pid) || pid <= 1 || pid === process.pid)) {
    return { ok: false, exited: false, error: "Invalid or self PID" };
  }
  if (platform === "win32") {
    if (winJobName) {
      const term = winJobTerminateImpl(winJobName);
      const exited = !winJobAliveImpl(winJobName);
      return {
        ok: term?.ok !== false || exited,
        exited,
        error: term?.error || null
      };
    }
    if (!hasPid) {
      return { ok: false, exited: false, error: "Invalid PID" };
    }
    const res = taskkillImpl
      ? taskkillImpl(pid)
      : spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
          timeout: 5000
        });
    const exited = !pidAliveImpl(pid);
    return {
      ok: res?.status === 0 || exited,
      exited,
      error: res?.error ? String(res.error.message || res.error) : null
    };
  }
  if (!hasPid) {
    return { ok: false, exited: false, error: "Invalid PID" };
  }
  let error = null;
  if (processGroup) {
    try {
      killProcessImpl(-pid, signal);
    } catch (err) {
      if (err?.code === "ESRCH") {
        try {
          killProcessImpl(pid, signal);
        } catch (err2) {
          if (err2?.code !== "ESRCH") error = err2?.message || String(err2);
        }
      } else {
        error = err?.message || String(err);
      }
    }
  } else {
    try {
      killProcessImpl(pid, signal);
    } catch (err) {
      if (err?.code !== "ESRCH") error = err?.message || String(err);
    }
  }
  const exited = !isManagedTargetAlive(
    { pid, pgid: processGroup ? pid : null },
    { platform, pidAliveImpl, killProcessImpl }
  );
  return { ok: !error || exited, exited, error };
}

export async function terminatePidTreeAndWait(
  pid,
  {
    processGroup = false,
    winJobName = null,
    platform = process.platform,
    graceMs = 1500,
    forceMs = 1000,
    pollMs = 50,
    killImpl = killPidTree,
    aliveImpl = isManagedTargetAlive,
    winJobAliveImpl = isWindowsJobAlive,
    winJobTerminateImpl = terminateWindowsJob,
    pidAliveImpl = pidAlive,
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  } = {}
) {
  const target = {
    pid: pid ?? null,
    pgid: processGroup && Number.isInteger(pid) && pid > 1 ? pid : null,
    winJobName: winJobName || null
  };
  const checkAlive = () => Boolean(aliveImpl(target, { platform, winJobAliveImpl, pidAliveImpl }));
  if (!checkAlive()) {
    return { exited: true, escalated: false, error: null };
  }

  let res = killImpl(pid, {
    signal: "SIGTERM",
    processGroup,
    winJobName,
    platform,
    winJobTerminateImpl,
    winJobAliveImpl,
    pidAliveImpl
  });
  const graceDeadline = Date.now() + Math.max(0, graceMs);
  while (checkAlive() && Date.now() < graceDeadline) {
    await sleepImpl(Math.min(pollMs, Math.max(1, graceDeadline - Date.now())));
  }
  if (!checkAlive()) {
    return { exited: true, escalated: false, error: null };
  }

  if (platform === "win32") {
    return { exited: false, escalated: false, error: res?.error || null };
  }

  res = killImpl(pid, {
    signal: "SIGKILL",
    processGroup,
    winJobName,
    platform,
    winJobTerminateImpl,
    winJobAliveImpl,
    pidAliveImpl
  });
  const forceDeadline = Date.now() + Math.max(0, forceMs);
  while (checkAlive() && Date.now() < forceDeadline) {
    await sleepImpl(Math.min(pollMs, Math.max(1, forceDeadline - Date.now())));
  }
  return { exited: !checkAlive(), escalated: true, error: res?.error || null };
}

export function killChildTree(child, opts = {}) {
  if (!child) return;
  const hasGroup = Boolean(opts.processGroup && (child.pid || opts.pgid));
  const hasWinJob = Boolean(opts.winJobName);
  if (!hasGroup && !hasWinJob && (child.exitCode !== null || child.signalCode !== null || !child.pid)) {
    return;
  }
  return killPidTree(child.pid ?? opts.pgid ?? null, opts);
}

// One stdio JSON-RPC session. Closing the process releases outstanding reads on timeout.
export async function queryAppServer(provider, env, requests, timeoutMs = 8000) {
  const { cmd, prefixArgs, shell } = resolveCodexCommand();
  const child = spawn(cmd, [...prefixArgs, ...providerArgs(provider), "app-server"], {
    env,
    shell,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const lines = readline.createInterface({ input: child.stdout });
  const closePromise =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => child.once("close", resolve));
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const results = [];
      const send = (method, params, id) =>
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
      timer = setTimeout(() => reject(new Error("App-server timed out.")), timeoutMs);
      child.on("error", reject);
      child.stdin.on("error", reject);
      child.on("close", () => reject(new Error(stderr.trim() || "App-server closed before responding.")));
      lines.on("line", (line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.id == null) return;
        if (msg.error) {
          reject(new Error(msg.error.message));
          return;
        }
        if (msg.id === 1) {
          send("initialized", {});
          requests.forEach(([method, params], i) => send(method, params, i + 2));
          if (!requests.length) resolve([]);
        } else {
          results[msg.id - 2] = msg.result;
          if (Object.keys(results).length === requests.length) resolve(results);
        }
      });
      send("initialize", { clientInfo: { name: "my-workflow-codex-monitor", version: "2.3.0" }, capabilities: {} }, 1);
    });
  } finally {
    clearTimeout(timer);
    lines.close();
    killChildTree(child);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    await closePromise;
  }
}

export async function probeAppServer(provider, env) {
  if (provider.auth === "chatgpt_oauth") {
    const [auth, models] = await queryAppServer(provider, env, [
      ["account/read", { refreshToken: false }],
      ["model/list", {}]
    ]);
    if (auth.account?.type !== "chatgpt") throw new Error("Sign in with ChatGPT using codex login.");
    if (!models.data?.length) throw new Error("App-server reported no models.");
  } else {
    await queryAppServer(provider, env, []);
  }
}

/**
 * Build the argv for a `codex exec` invocation.
 */
export function buildCodexArgs(o) {
  const args = ["exec", ...providerArgs(o.provider, { supportsWebsockets: o.supportsWebsockets })];

  if (o.resumeId) {
    args.push("resume", o.resumeId);
  } else if (o.kind === "review") {
    args.push("review", "-c", `review_model=${JSON.stringify(o.model)}`);
  }

  // Non-interactive `codex exec` rejects interactive approval prompts; keep execution bounded by sandbox_mode.
  args.push("-c", 'approval_policy="never"');

  if (o.model) {
    args.push("-m", o.model);
  }
  if (o.effort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(o.effort)}`);
  }
  const instructions = [o.developerInstructions, o.kind === "review" && !o.resumeId && o.prompt]
    .filter(Boolean)
    .join("\n\n");
  if (instructions) {
    args.push("-c", `developer_instructions=${JSON.stringify(instructions)}`);
  }

  if (o.resumeId) {
    if (o.sandbox) {
      args.push("-c", `sandbox_mode=${JSON.stringify(o.sandbox)}`);
    }
    if (o.skipGitCheck) {
      args.push("--skip-git-repo-check");
    }
  } else if (o.kind === "exec") {
    args.push("-C", o.cwd);
    args.push("-s", o.sandbox ?? "read-only");
    if (o.skipGitCheck) {
      args.push("--skip-git-repo-check");
    }
  } else {
    if (o.base) {
      args.push("--base", o.base);
    } else if (o.uncommitted !== false) {
      args.push("--uncommitted");
    }
  }

  if (o.json) {
    args.push("--json");
  }

  const effectivePrompt = o.resumeId
    ? (o.prompt?.trim() || (o.kind === "review" ? "Continue reviewing the changes in this workspace." : ""))
    : (o.kind === "exec" ? o.prompt?.trim() || "" : "");
  if (effectivePrompt) {
    args.push("--", effectivePrompt);
  }
  return args;
}

/**
 * Incremental JSONL accumulator for `codex exec --json` events.
 */
export function createJsonlAccumulator() {
  const files = new Set();
  const info = {
    sessionId: null,
    inputTokens: null,
    cachedInputTokens: null,
    cacheWriteTokens: null,
    hasCacheWrite: false,
    outputTokens: null,
    totalTokens: null,
    tokensKnown: false,
    modifiedFiles: [],
    lastAgentMessage: "",
    turnCompleted: false,
    hasTerminalEvent: false,
    hasExecutionActivity: false
  };
  const addMeasured = (acc, val) => (typeof val === "number" && Number.isFinite(val) ? (acc ?? 0) + val : acc);
  return {
    info,
    push(line) {
      const trimmed = String(line ?? "").trim();
      if (!trimmed.startsWith("{")) return false;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.thread_id && !info.sessionId) {
          info.sessionId = ev.thread_id;
        }
        if (ev.type === "item.started") {
          info.hasExecutionActivity = true;
        }
        if (ev.type === "turn.failed") {
          info.hasTerminalEvent = true;
        }
        if (ev.type === "turn.completed") {
          info.turnCompleted = true;
          info.hasTerminalEvent = true;
          info.hasExecutionActivity = true;
          if (ev.usage) {
            const u = ev.usage;
            const turnIn = typeof u.input_tokens === "number" && Number.isFinite(u.input_tokens) ? u.input_tokens : null;
            const turnCached =
              typeof u.cached_input_tokens === "number" && Number.isFinite(u.cached_input_tokens)
                ? u.cached_input_tokens
                : null;
            const turnCw =
              typeof u.cache_write_input_tokens === "number" && Number.isFinite(u.cache_write_input_tokens)
                ? u.cache_write_input_tokens
                : null;
            const turnOut =
              typeof u.output_tokens === "number" && Number.isFinite(u.output_tokens) ? u.output_tokens : null;
            const turnTotal =
              typeof u.total_tokens === "number" && Number.isFinite(u.total_tokens) ? u.total_tokens : null;
            if (turnIn !== null || turnCached !== null || turnCw !== null || turnOut !== null || turnTotal !== null) {
              info.tokensKnown = true;
              info.inputTokens = addMeasured(info.inputTokens, turnIn);
              info.cachedInputTokens = addMeasured(info.cachedInputTokens, turnCached);
              if (turnCw !== null) {
                info.hasCacheWrite = true;
                info.cacheWriteTokens = addMeasured(info.cacheWriteTokens, turnCw);
              }
              info.outputTokens = addMeasured(info.outputTokens, turnOut);
              if (turnTotal !== null) {
                info.totalTokens = addMeasured(info.totalTokens, turnTotal);
              } else if (turnIn !== null && turnOut !== null) {
                info.totalTokens = addMeasured(info.totalTokens, turnIn + turnOut);
              }
            }
          }
        }
        if (ev.type === "item.completed" && ev.item) {
          info.hasExecutionActivity = true;
          if (ev.item.type === "agent_message" && typeof ev.item.text === "string") {
            info.lastAgentMessage = ev.item.text;
          }
          if (ev.item.type === "file_change" && Array.isArray(ev.item.changes)) {
            for (const ch of ev.item.changes) {
              if (ch.path) files.add(ch.path);
            }
          }
        }
        return true;
      } catch {
        return false;
      }
    },
    finish() {
      info.modifiedFiles = [...files];
      return info;
    }
  };
}

export function parseCodexJsonl(raw) {
  const acc = createJsonlAccumulator();
  if (!raw) return acc.finish();
  for (const line of raw.split(/\r?\n/)) {
    acc.push(line);
  }
  return acc.finish();
}

export async function runCodex(
  args,
  {
    cwd,
    env,
    onLine,
    timeoutMs,
    signal: abortSignal = null,
    spawnWrapper = null,
    terminateTreeImpl = terminatePidTreeAndWait
  }
) {
  if (abortSignal?.aborted) {
    return { code: 124, signal: null, cancelled: true };
  }
  const { cmd, prefixArgs, shell } = resolveCodexCommand(env);
  const targetArgs = [...prefixArgs, ...args];
  let childWinJobName = null;
  let childPgid = null;

  const spawnFn = () => {
    if (process.platform === "win32" && spawnWrapper) {
      const jobName = makeWinJobName("codex");
      const spec = buildWinJobSpawnSpec({
        jobName,
        command: cmd,
        args: targetArgs,
        waitCommit: true,
        cwd
      });
      const proc = spawn(spec.cmd, spec.args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
      proc.stdin.on("error", () => {});
      return {
        child: proc,
        pid: proc.pid ?? null,
        pgid: null,
        winJobName: jobName,
        abortCommitBarrier: () => {
          try {
            proc.stdin.end();
          } catch {}
        },
        releaseCommitBarrier: () => {
          try {
            proc.stdin.end("GO\n");
          } catch {}
        }
      };
    }
    if (process.platform !== "win32" && spawnWrapper) {
      const proc = spawn(
        "sh",
        ["-c", 'IFS= read -r l && [ "$l" = GO ] || exit 130; exec "$@"', "_", cmd, ...targetArgs],
        {
          cwd,
          env,
          shell: false,
          detached: true,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"]
        }
      );
      proc.stdin.on("error", () => {});
      return {
        child: proc,
        pid: proc.pid ?? null,
        pgid: proc.pid ?? null,
        winJobName: null,
        abortCommitBarrier: () => {
          try {
            proc.stdin.end();
          } catch {}
        },
        releaseCommitBarrier: () => {
          try {
            proc.stdin.end("GO\n");
          } catch {}
        }
      };
    }
    const proc = spawn(cmd, targetArgs, {
      cwd,
      env,
      shell,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    proc.stdin.on("error", () => {});
    proc.stdin.end();
    return {
      child: proc,
      pid: proc.pid ?? null,
      pgid: process.platform !== "win32" ? (proc.pid ?? null) : null,
      winJobName: null,
      abortCommitBarrier: null,
      releaseCommitBarrier: null
    };
  };

  let child;
  if (typeof spawnWrapper === "function") {
    const wrapped = spawnWrapper(spawnFn);
    if (!wrapped || wrapped.spawned === false) {
      return { code: 130, signal: null, cancelled: true };
    }
    child = wrapped.child;
    childPgid = wrapped.pgid ?? null;
    childWinJobName = wrapped.winJobName ?? null;
  } else {
    const direct = spawnFn();
    child = direct.child;
    childPgid = direct.pgid ?? null;
    childWinJobName = direct.winJobName ?? null;
  }

  const killOpts = {
    signal: "SIGTERM",
    processGroup: process.platform !== "win32" && Boolean(childPgid),
    pgid: childPgid,
    winJobName: childWinJobName
  };
  let escalateKillTimer = null;
  let cleanupRequested = false;
  const terminateChildGroup = () => {
    cleanupRequested = true;
    killChildTree(child, killOpts);
    if (process.platform !== "win32" && !escalateKillTimer) {
      escalateKillTimer = setTimeout(() => {
        escalateKillTimer = null;
        killChildTree(child, { ...killOpts, signal: "SIGKILL" });
      }, 1500);
      escalateKillTimer.unref?.();
    }
  };
  let turnDoneTimer = null;
  let forcedDone = false;
  let timedOut = false;
  let externalCancelled = false;

  const jobTimer = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        terminateChildGroup();
      }, timeoutMs)
    : null;

  const onExternalAbort = () => {
    externalCancelled = true;
    terminateChildGroup();
  };
  process.on("SIGINT", onExternalAbort);
  process.on("SIGTERM", onExternalAbort);
  if (abortSignal) {
    if (abortSignal.aborted) onExternalAbort();
    else abortSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const handleLine = (source, line) => {
    onLine(source, line);
    if (source === "stdout" && !turnDoneTimer && line.includes('"turn.completed"')) {
      try {
        if (JSON.parse(line.trim()).type === "turn.completed") {
          turnDoneTimer = setTimeout(() => {
            forcedDone = true;
            terminateChildGroup();
          }, 10_000);
        }
      } catch {}
    }
  };
  for (const [source, stream] of [
    ["stdout", child.stdout],
    ["stderr", child.stderr]
  ]) {
    readline.createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => handleLine(source, line));
  }
  return new Promise((resolve) => {
    child.on("error", (err) => onLine("stderr", err.message));
    child.on("close", async (code, sig) => {
      if (turnDoneTimer) clearTimeout(turnDoneTimer);
      if (jobTimer) clearTimeout(jobTimer);
      if (escalateKillTimer) {
        clearTimeout(escalateKillTimer);
        escalateKillTimer = null;
      }
      process.off("SIGINT", onExternalAbort);
      process.off("SIGTERM", onExternalAbort);
      if (abortSignal) abortSignal.removeEventListener("abort", onExternalAbort);
      let cleanupFailed = false;
      if (cleanupRequested && (killOpts.processGroup || killOpts.winJobName)) {
        const termRes = await terminateTreeImpl(child.pid ?? childPgid ?? null, {
          processGroup: killOpts.processGroup,
          winJobName: killOpts.winJobName,
          graceMs: 1500,
          forceMs: 1000
        });
        if (!termRes?.exited) {
          cleanupFailed = true;
          onLine("stderr", "Process group cleanup failed; managed descendants may still be running.");
        }
      }
      const cancelled = Boolean(!forcedDone && (externalCancelled || timedOut || sig));
      const effectiveCode = cleanupFailed
        ? 1
        : forcedDone
          ? 0
          : (code ?? (sig || timedOut || externalCancelled ? 124 : 1));
      resolve({
        code: effectiveCode,
        signal: sig || null,
        cancelled,
        cleanupFailed
      });
    });
  });
}
