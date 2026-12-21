// Windows named Job Object primitives (zero external dependencies).
// Uses Kernel32 via scripts/lib/win-job.ps1 on Windows; no-ops safely on POSIX.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WIN_JOB_SCRIPT_PATH = path.join(__dirname, "win-job.ps1");
const INLINE_ARGS_JSON_LIMIT = 8000;

export function makeWinJobName(prefix = "job") {
  const safe = String(prefix || "job").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "job";
  return `Local\\MyWorkflowJob-${safe}-${process.pid}-${crypto.randomUUID().slice(0, 12)}`;
}

export function buildWinJobSpawnSpec({
  jobName,
  command,
  args = [],
  waitCommit = false,
  cwd = null
}) {
  if (!jobName || typeof jobName !== "string") {
    throw new Error("buildWinJobSpawnSpec requires a non-empty jobName.");
  }
  if (!command || typeof command !== "string") {
    throw new Error("buildWinJobSpawnSpec requires a non-empty command.");
  }
  const argsJson = JSON.stringify(args.map((a) => String(a)));
  const psArgs = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    WIN_JOB_SCRIPT_PATH,
    "-Mode",
    "run",
    "-JobName",
    jobName,
    "-Exe",
    command,
    "-WaitCommit",
    waitCommit ? "1" : "0"
  ];
  let tempArgsFile = null;
  if (argsJson.length > INLINE_ARGS_JSON_LIMIT) {
    tempArgsFile = path.join(os.tmpdir(), `mw-winjob-${crypto.randomUUID()}.json`);
    fs.writeFileSync(tempArgsFile, argsJson, "utf8");
    psArgs.push("-ArgsFile", tempArgsFile);
  } else {
    psArgs.push("-ArgsJson", argsJson);
  }
  if (cwd) {
    psArgs.push("-Cwd", cwd);
  }
  return { cmd: "powershell.exe", args: psArgs, jobName, tempArgsFile };
}

function invokeWinJobMode(mode, jobName, execImpl = spawnSync) {
  return execImpl(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      WIN_JOB_SCRIPT_PATH,
      "-Mode",
      mode,
      "-JobName",
      jobName
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000
    }
  );
}

function parseActiveCount(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return Number.parseInt(trimmed, 10);
}

export function isWindowsJobAlive(
  jobName,
  { platform = process.platform, execImpl = spawnSync } = {}
) {
  if (platform !== "win32" || !jobName) return false;
  const res = invokeWinJobMode("alive", jobName, execImpl);
  if (res.error || res.status !== 0) {
    // Fail closed on unexpected query errors (ERROR_FILE_NOT_FOUND outputs "0" with exit 0).
    return true;
  }
  const active = parseActiveCount(res.stdout);
  if (active === null) return true;
  return active > 0;
}

export function terminateWindowsJob(
  jobName,
  { platform = process.platform, execImpl = spawnSync } = {}
) {
  if (platform !== "win32" || !jobName) {
    return { ok: true, exited: true, activeProcesses: 0, error: null };
  }
  const res = invokeWinJobMode("terminate", jobName, execImpl);
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      exited: false,
      activeProcesses: null,
      error: res.error?.message || String(res.stderr || `win-job terminate exited ${res.status}`).trim()
    };
  }
  const active = parseActiveCount(res.stdout);
  if (active === null) {
    return {
      ok: false,
      exited: false,
      activeProcesses: null,
      error: `Invalid active process count: ${String(res.stdout || "").trim()}`
    };
  }
  return { ok: true, exited: active === 0, activeProcesses: active, error: null };
}
