import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  analyzeReviewOutput,
  buildCodePrompt,
  buildPlanPrompt,
  captureWorkspaceTreeSha,
  computeTwoTreeChanges,
  detectUninspectedCodeReview,
  parseVerdict
} from "../scripts/codex-audit.mjs";
import { reclaimGatePaths } from "../scripts/lib/file-lock.mjs";
import {
  DEFAULT_WORKFLOW_SETTINGS,
  POLICY_LABELS,
  POLICY_SPECS,
  REVIEW_POLICIES,
  SELECTABLE_REVIEW_POLICIES,
  SWARM_NATIVE_FAMILIES,
  SWARM_PRESET_GROUPS,
  SWARM_PRESET_MODELS,
  buildSettingsPayload,
  isValidSwarmWorkerModel,
  normalizeWorkflowSettings,
  readCodexCatalog,
  readSwarmCatalog,
  readWorkflowSettings,
  resolveEffectiveCodingRoute,
  resolveEffectiveCodexRoute,
  saveWorkflowSettings,
  serializeWorkflowSettingsForDisk
} from "../scripts/lib/settings.mjs";
import {
  buildEffortWireMap,
  getKnownEndpointCapabilities,
  normalizeModelEfforts,
  resolveEndpointWireMapping,
  resolveLegacyHttpWireEffort,
  resolveWireEffortForModel,
  suggestModelEfforts,
  validateSelectableEfforts
} from "../scripts/lib/model-capabilities.mjs";
import {
  isSelectableExternalModel,
  parseExternalCodingSpec
} from "../scripts/lib/transport.mjs";
import { BLOCKING_SEVERITIES, CANONICAL_SEVERITIES, normalizeSeverity } from "../scripts/lib/severity.mjs";
import { createJob } from "../scripts/lib/jobs.mjs";
import {
  ARCHIVE_ID_RE,
  MAX_VIEWER_BYTES,
  buildAgentDetail,
  buildConversationWorkflowSnapshot,
  buildWorkflowSnapshot,
  cleanAgentMessage,
  inspectConversationWorkflowPresence,
  isSafeArchiveId,
  parsePlanInsights,
  parseReviewInsights,
  parseTranscript,
  resolveContainedPath,
  resolveConversationRoot
} from "../scripts/lib/telemetry.mjs";
import { createSidecarHandlers, resolveSidecarAppDataDir } from "../sidecars/workflow_panel/server-core.mjs";
import {
  STAGES,
  abortCancelAudit,
  beginAudit,
  beginCancelAudit,
  buildWorkflowSummary,
  completeCancelAudit,
  evaluateReviewPhase,
  finishAudit,
  initCodingPhase,
  isCommittedArchiveDirName,
  listCommittedArchiveEntries,
  moveFilePortable,
  mutateState,
  normalizeState,
  readState,
  reconcileDeadAudits,
  recordCodingSliceResult,
  recordStep,
  recoverPendingReset,
  resetWorkflowState,
  resolveCommittedArchiveEntry,
  resolvePreCommitResetDir,
  spawnAndAttachAuditRunner,
  validateAuditEligibility
} from "../scripts/lib/workflow-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const AUDIT_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-audit.mjs");
const SERVER_SCRIPT = path.join(PLUGIN_ROOT, "mcp", "server.mjs");

function makeTmpDir(t, prefix = "mw-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runNode(args, { cwd = PLUGIN_ROOT, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: false });
    const out = [];
    const err = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8")
      });
    });
  });
}

function uuid(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

test("workflow-state: 26-stage mapping and legacy state.json migration", () => {
  assert.equal(STAGES.length, 26);

  const legacyPlan2 = normalizeState({
    isGit: false,
    baselineSha: null,
    planRound: 2,
    planSessionId: "01a28815-b3f6-7430-b7af-db0a6c0d32f6"
  });
  assert.equal(legacyPlan2.isGit, false);
  assert.equal(legacyPlan2.baselineSha, null);
  assert.equal(legacyPlan2.planRound, 2);
  assert.equal(legacyPlan2.codeRound, 0);
  assert.equal(legacyPlan2.planSessionId, "01a28815-b3f6-7430-b7af-db0a6c0d32f6");
  assert.equal(legacyPlan2.activeStage, "plan_final");
  assert.deepEqual(legacyPlan2.activeAudits, {});
  assert.deepEqual(legacyPlan2.reviews, []);
  assert.deepEqual(legacyPlan2.history, []);

  assert.equal(normalizeState({ planRound: 1 }).activeStage, "plan_codex_r1");
  assert.equal(normalizeState({ planRound: 2, codeRound: 1 }).activeStage, "code_codex_r1");
  assert.equal(normalizeState({ planRound: 2, codeRound: 2 }).activeStage, "code_codex_r2");
  assert.equal(normalizeState({}).activeStage, "intake");
});

test("workflow-state: PID+token lock serializes mutations, races dead-lock reclamation safely, rejects live lock", async (t) => {
  const dir = makeTmpDir(t, "mw-lock-");

  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      mutateState(dir, (s) => {
        s.history.push({ i });
      })
    )
  );
  assert.equal(readState(dir).history.length, 8);

  // Two simultaneous callers racing on one dead lock must both succeed cleanly without stealing each other's lock.
  const lockDir = path.join(dir, "state.lock");
  fs.mkdirSync(lockDir);
  fs.writeFileSync(
    path.join(lockDir, "owner.json"),
    JSON.stringify({ pid: 999999, token: "dead-token", acquiredAt: new Date().toISOString() })
  );
  await Promise.all([
    mutateState(dir, (s) => {
      s.history.push({ race: 1 });
    }),
    mutateState(dir, (s) => {
      s.history.push({ race: 2 });
    })
  ]);
  assert.equal(readState(dir).history.length, 10);
  assert.equal(fs.existsSync(lockDir), false);

  // Live PID lock throws LOCK_TIMEOUT instead of stealing.
  fs.mkdirSync(lockDir);
  const liveOwner = { pid: process.pid, token: "live-holder-token", acquiredAt: new Date().toISOString() };
  fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify(liveOwner));

  await assert.rejects(
    () => mutateState(dir, () => {}, { timeoutMs: 120 }),
    (err) => err.code === "LOCK_TIMEOUT"
  );
  const stillOwner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
  assert.equal(stillOwner.token, "live-holder-token");
});

test("workflow-state: transactional audit missing-staged rejection, stale-run rejection, cross-mode concurrency, stageNote reset", async (t) => {
  const dir = makeTmpDir(t, "mw-txn-");
  const reviewsDir = path.join(dir, "reviews");
  fs.mkdirSync(reviewsDir, { recursive: true });

  await assert.rejects(
    () => beginAudit(dir, { mode: "plan", round: 1, runId: "run-no-route", policy: "strict_2", planPolicy: "strict_2" }),
    /Audit route must be an object/
  );

  const defaultRoute = { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" };
  const started = await beginAudit(dir, {
    mode: "plan",
    round: 1,
    runId: "run-valid",
    gitInfo: { isGit: true, baselineSha: "abc1234" },
    stageNote: "",
    policy: "strict_2",
    planPolicy: "strict_2",
    route: defaultRoute
  });
  assert.equal(started.stageNote, "");

  // Cross-mode concurrency (code:1 while plan:1 is running) must reject with CONCURRENT_ERROR
  await assert.rejects(
    () =>
      beginAudit(dir, {
        mode: "code",
        round: 1,
        runId: "run-code-1",
        policy: "strict_2",
        planPolicy: "strict_2",
        route: defaultRoute
      }),
    (err) => err.code === "CONCURRENT_ERROR"
  );

  // Stale runId must abort and unlink its staged file without advancing planRound.
  const staleTmp = path.join(reviewsDir, ".tmp-plan-round-1-run-stale.md");
  fs.writeFileSync(staleTmp, "stale output\nVERDICT: PASS\n");
  const staleRes = await finishAudit(dir, {
    key: "plan:1",
    runId: "run-stale",
    mode: "plan",
    round: 1,
    exitCode: 0,
    stagedReviewPath: staleTmp,
    verdict: "PASS",
    sessionId: "sess-stale"
  });
  assert.equal(staleRes.committed, false);
  assert.equal(staleRes.reason, "STALE_RUN");
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(readState(dir).planRound, 0);

  // Missing staged review on success must throw and NEVER advance planRound
  await assert.rejects(
    () =>
      finishAudit(dir, {
        key: "plan:1",
        runId: "run-valid",
        mode: "plan",
        round: 1,
        exitCode: 0,
        stagedReviewPath: path.join(reviewsDir, "missing.md"),
        verdict: "PASS",
        sessionId: "sess-missing"
      }),
    /Missing staged review/
  );
  assert.equal(readState(dir).planRound, 0);

  // Simulate process crash leaving dead auditPid in activeAudits.
  await mutateState(dir, (s) => {
    s.activeAudits["plan:1"].auditPid = 999999;
    s.activeAudits["plan:1"].runnerPid = null;
  });

  // New run recovers dead interrupted audit and preserves original baselineSha.
  const recovered = await beginAudit(dir, {
    mode: "plan",
    round: 1,
    runId: "run-2",
    gitInfo: { isGit: true, baselineSha: "should-not-overwrite" },
    route: defaultRoute
  });
  assert.equal(recovered.baselineSha, "abc1234");
  assert.equal(recovered.activeAudits["plan:1"].runId, "run-2");

  const validTmp = path.join(reviewsDir, ".tmp-plan-round-1-run-2.md");
  fs.writeFileSync(validTmp, "valid review\nVERDICT: PASS\n");
  const okRes = await finishAudit(dir, {
    key: "plan:1",
    runId: "run-2",
    mode: "plan",
    round: 1,
    exitCode: 0,
    stagedReviewPath: validTmp,
    verdict: "PASS",
    sessionId: "sess-ok"
  });
  assert.equal(okRes.committed, true);
  assert.equal(okRes.state.planRound, 1);
  assert.equal(okRes.state.stageRunning, false);
  assert.equal(fs.existsSync(path.join(reviewsDir, "plan-round-1.md")), true);
});

test("codex-audit CLI: dry-run stays read-only, code prompt enforces VERDICT, PID reuse ignored, round guards & correlation", async (t) => {
  const dir = makeTmpDir(t, "mw-cli-");
  const stateDir = path.join(dir, "workflow");
  const codexHome = path.join(dir, "codex-home");
  const jobsRoot = path.join(codexHome, "antigravity-plugin", "jobs");
  const planPath = path.join(stateDir, "plan.md");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  fs.writeFileSync(planPath, "# Plan\nDo work.\n");

  const mockRunner = path.join(dir, "mock-runner.mjs");
  fs.writeFileSync(
    mockRunner,
    `import fs from "node:fs";
import path from "node:path";
const jobsRoot = process.env.TEST_JOBS_ROOT;
const delayMs = Number(process.env.TEST_RUNNER_DELAY_MS || 0);
const args = process.argv.slice(2);
const isResume = args.includes("--resume");
const modelIdx = args.indexOf("--model");
const rawModel = modelIdx >= 0 && args[modelIdx + 1] ? args[modelIdx + 1] : "gpt-6.2-sol";
const model = rawModel === "sol" ? "gpt-6.2-sol" : rawModel;
const providerIdx = args.indexOf("--provider");
const providerId = providerIdx >= 0 && args[providerIdx + 1] ? args[providerIdx + 1] : "chatgpt";
const effortIdx = args.indexOf("--effort");
const effort = effortIdx >= 0 && args[effortIdx + 1] ? args[effortIdx + 1] : null;
const jobIdIdx = args.indexOf("--job-id");
const jobId = jobIdIdx >= 0 && args[jobIdIdx + 1] ? args[jobIdIdx + 1] : ("task-" + process.pid + "-" + (isResume ? "r2" : "r1"));
const jDir = path.join(jobsRoot, jobId);
fs.mkdirSync(jDir, { recursive: true });
fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({
  id: jobId,
  kind: "task",
  status: "running",
  phase: "codex working",
  pid: process.pid,
  cwd: process.cwd(),
  providerId,
  baseUrl: null,
  engine: "codex_cli",
  model,
  effort,
  providerLabel: "Test",
  sessionId: "shared-sess-1",
  createdAt: new Date().toISOString()
}));
fs.writeFileSync(path.join(jDir, "codex.log"), "live log for " + jobId + "\\n");
if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
const verdict = isResume
  ? "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\\nVERDICT: PASS"
  : "- [HIGH] Fix edge case\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=1 MEDIUM=0 LOW=0\\nVERDICT: REVISE";
const body = "Review body for " + jobId + "\\n" + verdict + "\\n";
fs.writeFileSync(path.join(jDir, "output.txt"), body);
fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({
  id: jobId,
  kind: "task",
  status: "completed",
  phase: "done",
  pid: process.pid,
  cwd: process.cwd(),
  providerId,
  baseUrl: null,
  engine: "codex_cli",
  model,
  effort,
  providerLabel: "Test",
  sessionId: "shared-sess-1",
  createdAt: new Date().toISOString(),
  finishedAt: new Date().toISOString()
}));
process.stdout.write("[codex task | model=" + model + " | session=shared-sess-1]\\n\\n" + body);
`
  );

  const settingsPath = path.join(dir, "settings.json");
  await saveWorkflowSettings(
    { reviewPolicies: { plan: "strict_2", code: "strict_2" } },
    { workflowSettingsPath: settingsPath, storeDir: path.join(codexHome, "antigravity-plugin") }
  );
  const cliEnvBase = {
    ...process.env,
    CODEX_HOME: codexHome,
    MY_WORKFLOW_RUNNER_PATH: mockRunner,
    MY_WORKFLOW_SETTINGS_PATH: settingsPath,
    TEST_JOBS_ROOT: jobsRoot
  };

  // 1. step subcommand
  const stepRes = await runNode(
    [AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "plan_v1", "--note", "Drafting v1"],
    { env: cliEnvBase }
  );
  assert.equal(stepRes.code, 0);
  const stepJson = JSON.parse(stepRes.stdout);
  assert.equal(stepJson.activeStage, "plan_v1");
  assert.equal(stepJson.stepNumber, 2);

  // 2. Dry-run code review before plan completion rejects cleanly with ORDER_ERROR
  const dryCodeEarly = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "1", "--state-dir", stateDir, "--plan", planPath, "--dry-run"],
    { env: cliEnvBase }
  );
  assert.equal(dryCodeEarly.code, 1);
  assert.match(dryCodeEarly.stderr, /ORDER_ERROR/);
  assert.equal(readState(stateDir).codeRound, 0);
  assert.equal(parseVerdict("line1\nVERDICT: REVISE\nVERDICT: PASS\n"), "PASS");

  // 3. ORDER_ERROR for R2 before R1
  const orderRes = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath],
    { env: cliEnvBase }
  );
  assert.equal(orderRes.code, 1);
  assert.match(orderRes.stderr, /ORDER_ERROR/);

  // 4. Concurrent R1: second must reject with CONCURRENT_ERROR while first commits and clears previous stageNote
  const baseEnv = {
    ...cliEnvBase,
    TEST_RUNNER_DELAY_MS: "700",
    ANTIGRAVITY_CONVERSATION_ID: uuid(99)
  };
  const firstPromise = runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath],
    { env: baseEnv }
  );
  await new Promise((r) => setTimeout(r, 200));
  const secondRes = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath],
    { env: baseEnv }
  );
  const firstRes = await firstPromise;

  assert.equal(firstRes.code, 0);
  assert.equal(secondRes.code, 1);
  assert.match(secondRes.stderr, /CONCURRENT_ERROR/);
  assert.equal(readState(stateDir).stageNote, "");

  // 5. Duplicate R1 fails with HARD_STOP (exit 2)
  const dupR1 = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath],
    { env: { ...baseEnv, TEST_RUNNER_DELAY_MS: "0" } }
  );
  assert.equal(dupR1.code, 2);
  assert.match(dupR1.stdout, /HARD_STOP/);

  // 6. R2 sharing same sessionId gets its own distinct jobId via meta.pid
  const r2Res = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath],
    { env: { ...baseEnv, TEST_RUNNER_DELAY_MS: "0" } }
  );
  assert.equal(r2Res.code, 0);

  const finalState = readState(stateDir);
  assert.equal(finalState.planRound, 2);
  assert.equal(finalState.reviews.length, 2);
  assert.equal(finalState.reviews[0].verdict, "REVISE");
  assert.equal(finalState.reviews[1].verdict, "PASS");
  assert.equal(finalState.reviews[0].sessionId, "shared-sess-1");
  assert.equal(finalState.reviews[1].sessionId, "shared-sess-1");
  assert.ok(finalState.reviews[0].jobId.startsWith("task-"));
  assert.ok(finalState.reviews[1].jobId.startsWith("task-"));
  assert.notEqual(finalState.reviews[0].jobId, finalState.reviews[1].jobId);

  // Dry-run code review after plan completion succeeds with VERDICT requirement and stays read-only
  const dryCode = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "1", "--state-dir", stateDir, "--plan", planPath, "--dry-run"],
    { env: cliEnvBase }
  );
  assert.equal(dryCode.code, 0);
  const dryParsed = JSON.parse(dryCode.stdout);
  assert.match(dryParsed.prompt, /VERDICT: PASS/);
  assert.match(dryParsed.prompt, /VERDICT: REVISE/);
  assert.equal(readState(stateDir).codeRound, 0);

  // Failed Codex runner preserves diagnostic stdout without advancing round
  const failDir = makeTmpDir(t, "mw-fail-");
  const failStateDir = path.join(failDir, "workflow");
  const failPlan = path.join(failStateDir, "plan.md");
  fs.mkdirSync(failStateDir, { recursive: true });
  fs.writeFileSync(failPlan, "# Fail Plan\n");
  const failRunner = path.join(failDir, "fail-runner.mjs");
  fs.writeFileSync(
    failRunner,
    'process.stdout.write("CODEX_DIAGNOSTIC_ON_STDOUT\\n"); process.stderr.write("CODEX_ERR\\n"); process.exit(1);\n'
  );
  const failRes = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", failStateDir, "--file", failPlan],
    { env: { ...cliEnvBase, MY_WORKFLOW_RUNNER_PATH: failRunner } }
  );
  assert.equal(failRes.code, 1);
  assert.match(failRes.stdout, /CODEX_DIAGNOSTIC_ON_STDOUT/);
  assert.match(failRes.stderr, /CODEX_ERR/);
  const failState = readState(failStateDir);
  assert.equal(failState.planRound, 0);
  assert.equal(failState.stageRunning, false);
  assert.equal(failState.activeAudits["plan:1"].status, "failed");

  // 7. R1->R2->R1, dup R2, and R3 all fail with HARD_STOP (exit 2)
  for (const round of ["1", "2", "3"]) {
    const blocked = await runNode(
      [AUDIT_SCRIPT, "plan", "--round", round, "--state-dir", stateDir, "--file", planPath],
      { env: baseEnv }
    );
    assert.equal(blocked.code, 2);
    assert.match(blocked.stdout, /HARD_STOP/);
  }
});

test("telemetry: empty brainRoot, top-30 child exclusion, >2MiB/partial JSONL, thinking strip, status precedence, ETag", (t) => {
  const tmp = makeTmpDir(t, "mw-tel-");
  const brainRoot = path.join(tmp, "brain");
  const jobsRoot = path.join(tmp, "jobs");
  const settingsPath = path.join(tmp, "settings.json");
  const telCtx = { storeDir: path.join(tmp, "store"), workflowSettingsPath: settingsPath, brainRoot };

  const emptySnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, ctx: telCtx });
  assert.equal(emptySnap.selectedConversationId, null);
  assert.deepEqual(emptySnap.conversations, []);
  assert.equal(emptySnap.swarm, null);

  fs.mkdirSync(brainRoot, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });

  const mainId = uuid(1);
  const subRunId = uuid(101);
  const subDoneId = uuid(102);
  const subKilledId = uuid(107);
  const swarmWorkId = uuid(103);
  const swarmWaitId = uuid(104);
  const swarmKilledId = uuid(105);
  const unlinkedSubId = uuid(106);

  for (let i = 2; i <= 35; i++) {
    const id = uuid(i);
    fs.mkdirSync(path.join(brainRoot, id, ".system_generated", "logs"), { recursive: true });
    fs.writeFileSync(
      path.join(brainRoot, id, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: `<USER_REQUEST>Task ${i}</USER_REQUEST>`, created_at: "2026-12-18T00:00:00Z" }) + "\n"
    );
  }

  const mainDir = path.join(brainRoot, mainId);
  fs.mkdirSync(path.join(mainDir, "workflow", "reviews"), { recursive: true });
  fs.mkdirSync(path.join(mainDir, ".system_generated", "subagents"), { recursive: true });
  fs.mkdirSync(path.join(mainDir, ".system_generated", "swarm"), { recursive: true });
  fs.mkdirSync(path.join(mainDir, ".system_generated", "logs"), { recursive: true });

  fs.writeFileSync(path.join(mainDir, "workflow", "plan.md"), "# Final Plan\nShip panel.\n");
  fs.writeFileSync(path.join(mainDir, "workflow", "reviews", "plan-round-1.md"), "Looks good\nVERDICT: PASS\n");
  fs.writeFileSync(
    path.join(mainDir, "workflow", "state.json"),
    JSON.stringify({
      activeStage: "swarm_coding",
      stageNote: "Coding backend & UI",
      planRound: 1,
      codeRound: 0,
      activeAudits: {
        "plan:1": {
          runId: "r1",
          mode: "plan",
          round: 1,
          status: "completed",
          jobId: "job-linked-1",
          antigravityConversationId: subDoneId
        }
      },
      reviews: [
        {
          key: "plan-round-1",
          mode: "plan",
          round: 1,
          file: "reviews/plan-round-1.md",
          verdict: "PASS",
          updatedAt: "2026-12-18T01:00:00Z",
          sessionId: "sess-1",
          jobId: "job-linked-1"
        }
      ]
    })
  );

  fs.mkdirSync(path.join(jobsRoot, "job-linked-1"), { recursive: true });
  fs.writeFileSync(
    path.join(jobsRoot, "job-linked-1", "meta.json"),
    JSON.stringify({
      id: "job-linked-1",
      status: "completed",
      phase: "done",
      model: "gpt-6.2-sol",
      effort: "high",
      providerLabel: "ChatGPT",
      sessionId: "sess-1",
      createdAt: "2026-12-18T00:58:00Z",
      finishedAt: "2026-12-18T01:00:00Z"
    })
  );
  fs.writeFileSync(path.join(jobsRoot, "job-linked-1", "codex.log"), "codex.log line 1\n");
  fs.writeFileSync(path.join(jobsRoot, "job-linked-1", "output.txt"), "Output preview text");

  fs.writeFileSync(
    path.join(mainDir, ".system_generated", "subagents", `${subRunId}.json`),
    JSON.stringify({ conversationId: subRunId, subagentDescriptor: { typeName: "explorer", role: "Running Sub" }, state: "SUBAGENT_STATE_ALIVE" })
  );
  fs.writeFileSync(
    path.join(mainDir, ".system_generated", "subagents", `${subDoneId}.json`),
    JSON.stringify({ conversationId: subDoneId, subagentDescriptor: { typeName: "codex-reviewer", role: "Done Sub" }, state: "SUBAGENT_STATE_ALIVE" })
  );
  fs.writeFileSync(
    path.join(mainDir, ".system_generated", "subagents", `${subKilledId}.json`),
    JSON.stringify({ conversationId: subKilledId, subagentDescriptor: { typeName: "explorer", role: "Killed Sub" }, state: "SUBAGENT_STATE_KILLED" })
  );
  fs.writeFileSync(
    path.join(mainDir, ".system_generated", "subagents", `${unlinkedSubId}.json`),
    JSON.stringify({ conversationId: unlinkedSubId, subagentDescriptor: { typeName: "worker", role: "Unlinked Sub" }, state: "SUBAGENT_STATE_ALIVE" })
  );
  fs.writeFileSync(
    path.join(mainDir, ".system_generated", "subagents", `${swarmWorkId}.json`),
    JSON.stringify({ conversationId: swarmWorkId, subagentDescriptor: { typeName: "worker", role: "Swarm Worker" }, state: "SUBAGENT_STATE_ALIVE" })
  );

  fs.writeFileSync(path.join(mainDir, ".system_generated", "swarm", "swarm.json"), JSON.stringify({ version: 1 }));
  fs.writeFileSync(
    path.join(mainDir, ".system_generated", "swarm", "plan.json"),
    JSON.stringify({ goal: { title: "Main Swarm Goal", line: "Ship it" } })
  );
  fs.writeFileSync(
    path.join(mainDir, ".system_generated", "swarm", "members.json"),
    JSON.stringify({
      title: "Main Swarm",
      members: {
        coordinator: { conversation_id: mainId, role: "coordinator", wake_mode: "working", killed: false },
        "worker-run": { conversation_id: swarmWorkId, role: "worker", wake_mode: "working", workspace_mode: "inherit", killed: false, model: "gemini-4-hydrogen-high" },
        "worker-wait": { conversation_id: swarmWaitId, role: "worker", wake_mode: "mentions", workspace_mode: "inherit", killed: false },
        "worker-dead": { conversation_id: swarmKilledId, role: "worker", wake_mode: "working", workspace_mode: "share", killed: true }
      }
    })
  );
  fs.writeFileSync(
    path.join(mainDir, ".system_generated", "swarm", "board.jsonl"),
    JSON.stringify({ seq: 1, agent: "coordinator", text: "@worker-run start", time: "2026-12-18 01:00:00", kind: "brief" }) + "\n"
  );

  // subRunId includes BOTH top-level thinking AND nested thinking inside tool_calls[].args
  const subRunLog = path.join(brainRoot, subRunId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(subRunLog), { recursive: true });
  fs.writeFileSync(
    subRunLog,
    [
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-18T01:00:00Z",
        model: "gemini-4-hydrogen-high",
        input_tokens: 100,
        cache_read_tokens: 50,
        output_tokens: 25,
        thinking: "SECRET_THINKING_TOP",
        tool_calls: [
          {
            name: "update_focus",
            args: {
              focus: "\"Checking state\"",
              thinking: "SECRET_THINKING_DIRECT_ARG",
              nested: { thinking: "SECRET_THINKING_NESTED_ARG", ok: "keep" },
              jsonStringified: JSON.stringify({ thinking: "SECRET_THINKING_STRINGIFIED", safe: "ok" })
            }
          }
        ]
      }),
      '{"step_index":1,"type":"GENERIC"'
    ].join("\n")
  );

  const subDoneLog = path.join(brainRoot, subDoneId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(subDoneLog), { recursive: true });
  fs.writeFileSync(
    subDoneLog,
    JSON.stringify({
      step_index: 0,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-18T01:00:05Z",
      content: "Review completed cleanly.",
      thinking: "HIDDEN_THOUGHT"
    }) + "\n"
  );

  const subKilledLog = path.join(brainRoot, subKilledId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(subKilledLog), { recursive: true });
  fs.writeFileSync(
    subKilledLog,
    JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "RUNNING", content: "Interrupted before completion" }) + "\n"
  );

  const unlinkedLog = path.join(brainRoot, unlinkedSubId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(unlinkedLog), { recursive: true });
  const fillerLine = JSON.stringify({ step_index: 0, type: "GENERIC", status: "DONE", content: "中文测试".repeat(300) }) + "\n";
  const repeatCount = Math.ceil((2.1 * 1024 * 1024) / Buffer.byteLength(fillerLine));
  fs.writeFileSync(unlinkedLog, fillerLine.repeat(repeatCount));

  for (const id of [swarmWorkId, swarmWaitId, swarmKilledId]) {
    fs.mkdirSync(path.join(brainRoot, id, ".system_generated", "logs"), { recursive: true });
  }

  const snap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: mainId, ctx: telCtx });
  assert.equal(snap.conversations.length, 30);
  const childSet = new Set([subRunId, subDoneId, subKilledId, swarmWorkId, swarmWaitId, swarmKilledId, unlinkedSubId]);
  assert.equal(snap.conversations.some((c) => childSet.has(c.id)), false);

  const byId = new Map(snap.agents.map((a) => [a.agentId, a]));
  assert.equal(byId.get(subRunId).status, "running");
  assert.equal(byId.get(subKilledId).status, "killed");
  assert.equal(byId.get(subDoneId).status, "done");
  assert.equal(byId.get(subDoneId).codexJobId, "job-linked-1");
  assert.equal(byId.get(unlinkedSubId).statsScope, "recent-window");
  assert.equal(byId.get(unlinkedSubId).codexJobId, null);
  assert.equal(byId.get("worker-run").status, "running");
  assert.equal(byId.get("worker-wait").status, "waiting");
  assert.equal(byId.get("worker-dead").status, "killed");

  const detailRun = buildAgentDetail({ brainRoot, jobsRoot, conversationId: mainId, agentId: subRunId });
  const allSerialized = JSON.stringify({ snap, detailRun });
  assert.equal(allSerialized.includes("SECRET_THINKING_TOP"), false);
  assert.equal(allSerialized.includes("SECRET_THINKING_DIRECT_ARG"), false);
  assert.equal(allSerialized.includes("SECRET_THINKING_NESTED_ARG"), false);
  assert.equal(allSerialized.includes("SECRET_THINKING_STRINGIFIED"), false);
  assert.equal(allSerialized.includes("HIDDEN_THOUGHT"), false);

  // ETag fast-path and invalidation when subagents/*.json role changes
  const unchanged = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: mainId, etag: snap.etag, ctx: telCtx });
  assert.deepEqual(unchanged, { unchanged: true, etag: snap.etag });

  fs.writeFileSync(
    path.join(mainDir, ".system_generated", "subagents", `${subRunId}.json`),
    JSON.stringify({ conversationId: subRunId, subagentDescriptor: { typeName: "explorer", role: "Renamed Sub Role" }, state: "SUBAGENT_STATE_ALIVE" })
  );
  const snapRenamed = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: mainId, etag: snap.etag, ctx: telCtx });
  assert.equal(snapRenamed.unchanged, undefined);
  assert.notEqual(snapRenamed.etag, snap.etag);
  assert.equal(snapRenamed.agents.find((a) => a.agentId === subRunId).name, "Renamed Sub Role");

  const snapOther = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: uuid(2), etag: snapRenamed.etag, ctx: telCtx });
  assert.equal(snapOther.selectedConversationId, uuid(2));
  assert.notEqual(snapOther.etag, snapRenamed.etag);

  // Malformed authoritative state.json must throw rather than fabricating an empty intake workflow
  const badConv = uuid(55);
  fs.mkdirSync(path.join(brainRoot, badConv, "workflow"), { recursive: true });
  fs.writeFileSync(path.join(brainRoot, badConv, "workflow", "state.json"), "{broken json");
  assert.throws(() => buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: badConv, ctx: telCtx }));

  // Path containment check
  assert.throws(() => resolveContainedPath(brainRoot, "..", "escape"), /escapes root boundary/);
});

test("MCP server stdio: resource, minimal my_workflow_panel, app-only visibility, validation & authorization", async (t) => {
  const tmp = makeTmpDir(t, "mw-mcp-");
  const appData = path.join(tmp, "appData");
  const brainRoot = path.join(appData, "brain");
  const codexHome = path.join(tmp, "codexHome");
  const settingsPath = path.join(tmp, "settings.json");
  const htmlPath = path.join(tmp, "panel.html");
  fs.writeFileSync(htmlPath, "<!doctype html><html><body>placeholder</body></html>");

  const convA = uuid(10);
  const convB = uuid(20);
  const agentA = uuid(110);
  const agentB = uuid(220);

  for (const [conv, agent, title] of [
    [convA, agentA, "Secret Alpha Title"],
    [convB, agentB, "Secret Beta Title"]
  ]) {
    const dir = path.join(brainRoot, conv);
    fs.mkdirSync(path.join(dir, "workflow"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".system_generated", "subagents"), { recursive: true });
    fs.mkdirSync(path.join(brainRoot, agent, ".system_generated", "logs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "workflow", "state.json"), JSON.stringify({ activeStage: "plan_v1" }));
    fs.writeFileSync(
      path.join(dir, ".system_generated", "subagents", `${agent}.json`),
      JSON.stringify({ conversationId: agent, subagentDescriptor: { typeName: "explorer", role: title }, state: "SUBAGENT_STATE_ALIVE" })
    );
    fs.writeFileSync(
      path.join(brainRoot, agent, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Done " + title }) + "\n"
    );
  }

  const earlier = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(brainRoot, convA, "workflow", "state.json"), earlier, earlier);
  fs.utimesSync(path.join(brainRoot, convA), earlier, earlier);
  fs.utimesSync(path.join(brainRoot, convB, "workflow", "state.json"), later, later);
  fs.utimesSync(path.join(brainRoot, convB), later, later);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      ...process.env,
      ANTIGRAVITY_APP_DATA_DIR: appData,
      CODEX_HOME: codexHome,
      MY_WORKFLOW_HTML_PATH: htmlPath,
      MY_WORKFLOW_SETTINGS_PATH: settingsPath,
      ANTIGRAVITY_CONVERSATION_ID: convA
    }
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(transport);
  t.after(() => client.close());

  const toolsRes = await client.listTools();
  assert.equal(toolsRes.tools.length, 14);
  const byName = new Map(toolsRes.tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.has("workflow_app_refresh"), false);
  assert.equal(byName.has("workflow_app_agent_detail"), false);
  assert.equal(byName.get("my_workflow_panel")._meta?.ui, undefined);
  assert.equal(byName.get("my_workflow_panel")._meta?.["com.google.antigravity/ui"], undefined);

  const resourcesRes = await client.listResources();
  assert.equal(resourcesRes.resources.some((r) => r.uri === "ui://my-workflow/panel.html"), false);
  assert.equal(resourcesRes.resources.some((r) => r.uri === "ui://my-workflow/settings.html"), true);

  // ANTIGRAVITY_CONVERSATION_ID in server env must NOT bind or focus my_workflow_panel({})
  const unboundRes = await client.callTool({ name: "my_workflow_panel", arguments: {} });
  assert.deepEqual(unboundRes.structuredContent, {
    focusedConversationId: null,
    hasWorkflow: false,
    stepNumber: 0,
    stageLabel: "未初始化",
    bound: false
  });
  assert.match(unboundRes.content[0].text, /My Workflow panel ready/);

  // Explicit conversationId binds strictly and returns text + structuredContent without leaking agent titles
  const panelRes = await client.callTool({ name: "my_workflow_panel", arguments: { conversationId: convA } });
  assert.deepEqual(panelRes.structuredContent, {
    focusedConversationId: convA,
    hasWorkflow: true,
    stepNumber: 2,
    stageLabel: "初版计划",
    bound: true
  });
  assert.match(panelRes.content[0].text, /Step 2\/6 — 初版计划/);
  assert.equal(JSON.stringify(panelRes).includes("Secret Alpha Title"), false);

  // Subsequent my_workflow_panel({}) does NOT inherit prior bound focus (zero bleed)
  const stillUnbound = await client.callTool({ name: "my_workflow_panel", arguments: {} });
  assert.deepEqual(stillUnbound.structuredContent, {
    focusedConversationId: null,
    hasWorkflow: false,
    stepNumber: 0,
    stageLabel: "未初始化",
    bound: false
  });

  // Explicit empty conversationId is rejected at MCP boundary
  const emptyIdErr = await client.callTool({ name: "my_workflow_panel", arguments: { conversationId: "" } });
  assert.equal(emptyIdErr.isError, true);

  // Non-existent conversationId is rejected and leaves subsequent {} unbound
  const missingConvErr = await client.callTool({ name: "my_workflow_panel", arguments: { conversationId: uuid(999) } });
  assert.equal(missingConvErr.isError, true);
  const afterMissing = await client.callTool({ name: "my_workflow_panel", arguments: {} });
  assert.equal(afterMissing.structuredContent.bound, false);
  assert.equal(afterMissing.structuredContent.focusedConversationId, null);

  // Traversal conversationId is rejected at MCP boundary
  const traversalErr = await client.callTool({
    name: "my_workflow_panel",
    arguments: { conversationId: "../escape" }
  });
  assert.equal(traversalErr.isError, true);
});


test("settings: schema validation, corrupt rejection, atomic writes, zero-secret catalog, bounded swarm catalog, route resolver", async (t) => {
  const tmp = makeTmpDir(t, "mw-settings-");
  const settingsPath = path.join(tmp, "data", "settings.json");
  const codexStore = path.join(tmp, "codex-home", "antigravity-plugin");
  const brainRoot = path.join(tmp, "brain");
  const settingsCtx = { storeDir: codexStore, workflowSettingsPath: settingsPath, brainRoot };

  // Absent file returns defaults
  assert.deepEqual(readWorkflowSettings(settingsCtx), DEFAULT_WORKFLOW_SETTINGS);

  // Corrupt JSON and unsupported version throw explicitly (never silently reset)
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, "{not valid json");
  assert.throws(() => readWorkflowSettings(settingsCtx));

  fs.writeFileSync(settingsPath, JSON.stringify({ version: 99 }));
  assert.throws(() => readWorkflowSettings(settingsCtx), /Unsupported workflow settings version/);
  fs.rmSync(settingsPath, { force: true });

  // Strict patch validation rejects unknown keys and resetToDefaults + partial patch
  await assert.rejects(() => saveWorkflowSettings({ unknownField: 1 }, settingsCtx), /Unknown settings patch key/);
  await assert.rejects(
    () => saveWorkflowSettings({ reviewPolicies: { plan: "quick_1", extra: true } }, settingsCtx),
    /Unknown reviewPolicies key/
  );
  await assert.rejects(
    () => saveWorkflowSettings({ resetToDefaults: true, swarm: { workerModel: "gemini-4-neon-high" } }, settingsCtx),
    /cannot be combined/
  );

  // Concurrent atomic saves serialize cleanly under settings.lock
  await Promise.all([
    saveWorkflowSettings({ reviewPolicies: { plan: "strict_2" } }, settingsCtx),
    saveWorkflowSettings({ swarm: { workerModel: "gemini-4-neon-high" } }, settingsCtx),
    saveWorkflowSettings({ codexOverrides: { code: { effort: "xhigh" } } }, settingsCtx)
  ]);
  const merged = readWorkflowSettings(settingsCtx);
  assert.equal(merged.reviewPolicies.plan, "pass_early");
  assert.equal(merged.swarm.workerModel, "gemini-4-neon-high");
  assert.equal(merged.codexOverrides.code.effort, "xhigh");
  assert.equal(fs.existsSync(path.join(path.dirname(settingsPath), "settings.lock")), false);

  // Zero-secret Codex catalog fallback when providers.json absent
  const fallbackCatalog = readCodexCatalog(settingsCtx);
  assert.equal(fallbackCatalog.defaultProvider, "chatgpt");
  assert.equal(fallbackCatalog.defaultEffort, "high");
  assert.deepEqual(
    fallbackCatalog.providers[0].models.map((m) => [m.alias, m.id]),
    [["sol", "gpt-6.2-sol"], ["astra", "gpt-6.3-astra"]]
  );

  // Zero-secret Codex catalog with providers.json + credentials.json secret trap
  fs.mkdirSync(codexStore, { recursive: true });
  fs.writeFileSync(
    path.join(codexStore, "credentials.json"),
    JSON.stringify({ custom: { apiKey: "sk-SUPER-SECRET-SHOULD-NEVER-APPEAR" } })
  );
  fs.writeFileSync(
    path.join(codexStore, "providers.json"),
    JSON.stringify({
      version: 2,
      defaultProvider: "custom",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" },
        {
          id: "custom",
          label: "Custom Proxy",
          aliases: ["cpx"],
          auth: "api_key",
          baseUrl: "https://custom.example.com/v1",
          wireApi: "responses",
          models: [{ alias: "fast", id: "custom-model-1", efforts: ["low", "medium", "high"], effort: "medium" }]
        }
      ]
    })
  );
  fs.writeFileSync(
    path.join(codexStore, "settings.json"),
    JSON.stringify({ reviewModel: "gpt-6.2-sol", taskModel: "gpt-6.3-astra" })
  );

  const catalog = readCodexCatalog(settingsCtx);
  assert.equal(JSON.stringify(catalog).includes("SUPER-SECRET"), false);
  assert.equal(catalog.providers[1].baseUrl, "https://custom.example.com/v1");

  // Follow model picks provider-supported model instead of leaking gpt-6.2-sol onto custom provider
  const customFollow = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: DEFAULT_WORKFLOW_SETTINGS,
    ctx: settingsCtx
  });
  assert.equal(customFollow.ok, true);
  assert.equal(customFollow.providerId, "custom");
  assert.equal(customFollow.model, "custom-model-1");
  assert.equal(customFollow.effort, "medium");

  // ChatGPT global defaultEffort does NOT couple to api_key providers; api_key uses providerModels[id].defaultEffort > matchedModel.effort
  fs.writeFileSync(
    path.join(codexStore, "settings.json"),
    JSON.stringify({ reviewModel: "gpt-6.2-sol", taskModel: "gpt-6.3-astra", defaultEffort: "xhigh" })
  );
  const customWithGlobalEffort = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: DEFAULT_WORKFLOW_SETTINGS,
    ctx: settingsCtx
  });
  assert.equal(customWithGlobalEffort.effort, "medium");
  assert.equal(customWithGlobalEffort.effortSource, "model_variant");
  assert.equal(customWithGlobalEffort.modelAlias, "fast");

  fs.writeFileSync(
    path.join(codexStore, "settings.json"),
    JSON.stringify({
      reviewModel: "gpt-6.2-sol",
      taskModel: "gpt-6.3-astra",
      defaultEffort: "xhigh",
      providerModels: { custom: { defaultEffort: "low" } }
    })
  );
  const customWithProviderEffort = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: DEFAULT_WORKFLOW_SETTINGS,
    ctx: settingsCtx
  });
  assert.equal(customWithProviderEffort.effort, "low");
  assert.equal(customWithProviderEffort.effortSource, "codex_default");

  fs.writeFileSync(
    path.join(codexStore, "settings.json"),
    JSON.stringify({ reviewModel: "gpt-6.2-sol", taskModel: "gpt-6.3-astra" })
  );

  // Alias matching before ID & cliProvider precedence
  const cliRoute = resolveEffectiveCodexRoute({
    mode: "plan",
    cliProvider: "pro",
    workflowSettings: {
      ...DEFAULT_WORKFLOW_SETTINGS,
      codexOverrides: {
        ...DEFAULT_WORKFLOW_SETTINGS.codexOverrides,
        plan: { provider: "custom", model: "sol", effort: "max" }
      }
    },
    ctx: settingsCtx
  });
  assert.equal(cliRoute.ok, true);
  assert.equal(cliRoute.providerId, "chatgpt");
  assert.equal(cliRoute.model, "gpt-6.2-sol");
  assert.equal(cliRoute.effort, "max");

  // Invalid provider or model override returns structured warning
  const badProvider = resolveEffectiveCodexRoute({
    mode: "code",
    workflowSettings: {
      ...DEFAULT_WORKFLOW_SETTINGS,
      codexOverrides: {
        ...DEFAULT_WORKFLOW_SETTINGS.codexOverrides,
        code: { provider: "missing-prov", model: "follow", effort: "follow" }
      }
    },
    ctx: settingsCtx
  });
  assert.equal(badProvider.ok, false);
  assert.equal(badProvider.errorCode, "INVALID_PROVIDER_OVERRIDE");
  assert.equal(
    badProvider.warning,
    '所选线路 "missing-prov" 不存在或已被删除，请恢复跟随默认或先在「模型与线路」中添加。'
  );

  const badModel = resolveEffectiveCodexRoute({
    mode: "code",
    workflowSettings: {
      ...DEFAULT_WORKFLOW_SETTINGS,
      codexOverrides: {
        ...DEFAULT_WORKFLOW_SETTINGS.codexOverrides,
        code: { provider: "custom", model: "gpt-6.2-sol", effort: "follow" }
      }
    },
    ctx: settingsCtx
  });
  assert.equal(badModel.ok, false);
  assert.equal(badModel.errorCode, "INVALID_MODEL_OVERRIDE");
  assert.equal(
    badModel.warning,
    '线路 "Custom Proxy" 不支持模型 "gpt-6.2-sol"，请改选其他模型或恢复跟随默认。'
  );

  // v1.3.0: readSwarmCatalog does NOT scan brainRoot members.json or emit observed models
  fs.mkdirSync(brainRoot, { recursive: true });
  const nowSec = Date.now() / 1000;
  for (let i = 1; i <= 5; i++) {
    const convDir = path.join(brainRoot, uuid(i), ".system_generated", "swarm");
    fs.mkdirSync(convDir, { recursive: true });
    const membersFile = path.join(convDir, "members.json");
    fs.writeFileSync(
      membersFile,
      JSON.stringify({
        members: {
          coordinator: { role: "coordinator", desired_model: "coord-only-model" },
          worker: { role: "worker", desired_model: `observed-model-${i}`, applied_model: `applied-model-${i}` }
        }
      })
    );
    const t = nowSec - (5 - i) * 10;
    fs.utimesSync(membersFile, t, t);
  }
  const swarmCat = readSwarmCatalog(settingsCtx);
  const swarmIds = new Set(swarmCat.models.map((m) => m.id));
  assert.equal(swarmIds.has("inherit"), true);
  assert.equal(swarmIds.has("observed-model-5"), false);
  assert.equal(swarmIds.has("applied-model-5"), false);
  assert.equal(swarmIds.has("coord-only-model"), false);
  assert.equal(swarmCat.models.some((m) => m.source === "observed" || m.group === "近期观测"), false);
});

test("workflow-state: evaluateReviewPhase, finalizedPhases immutability, legacy migration, recordStep gating, crash-safe reset", async (t) => {
  const dir = makeTmpDir(t, "mw-phase-");

  // Legacy migration: stepNumber >= 4 -> finalizedPhases.plan; activeStage === "done" -> finalizedPhases.code
  const migratedSwarm = normalizeState({ activeStage: "swarm_coding", planRound: 1 });
  assert.ok(migratedSwarm.finalizedPhases.plan);
  assert.equal(migratedSwarm.finalizedPhases.code, undefined);

  const migratedDone = normalizeState({ activeStage: "done", planRound: 2, codeRound: 2 });
  assert.ok(migratedDone.finalizedPhases.plan);
  assert.ok(migratedDone.finalizedPhases.code);

  // Badges never produce R2/1 even if quick_1 is set when 2 rounds already exist
  const r2QuickSummary = buildWorkflowSummary(
    normalizeState({ planRound: 2, activeStage: "plan_final" }),
    { ...DEFAULT_WORKFLOW_SETTINGS, reviewPolicies: { plan: "quick_1", code: "strict_2" } }
  );
  assert.equal(r2QuickSummary.planBadge, "Plan R2/2");
  assert.equal(r2QuickSummary.planMax, 2);

  // pass_early R1 PASS -> Plan R1/2 (PASS)
  const r1PassEval = evaluateReviewPhase(
    normalizeState({ planRound: 1, reviews: [{ mode: "plan", round: 1, verdict: "PASS" }] }),
    "plan",
    "pass_early"
  );
  assert.equal(r1PassEval.canFinalize, true);
  assert.equal(r1PassEval.nextAction, "FINALIZE_NOW");
  const r1PassSummary = buildWorkflowSummary(
    normalizeState({ planRound: 1, reviews: [{ mode: "plan", round: 1, verdict: "PASS" }] }),
    DEFAULT_WORKFLOW_SETTINGS
  );
  assert.equal(r1PassSummary.planBadge, "Plan R1/5 (PASS)");
  const r1PassEarlySummary = buildWorkflowSummary(
    normalizeState({ planRound: 1, reviews: [{ mode: "plan", round: 1, verdict: "PASS" }] }),
    { ...DEFAULT_WORKFLOW_SETTINGS, reviewPolicies: { plan: "pass_early", code: "strict_2" } }
  );
  assert.equal(r1PassEarlySummary.planBadge, "Plan R1/2 (PASS)");

  // recordStep rejects finalizing while audit running (CONCURRENT_ERROR) or before policy satisfied (ORDER_ERROR)
  const strictDir = makeTmpDir(t, "mw-phase-strict-");
  const strictReviewsDir = path.join(strictDir, "reviews");
  fs.mkdirSync(strictReviewsDir, { recursive: true });
  await beginAudit(strictDir, {
    mode: "plan",
    round: 1,
    runId: "r1-strict",
    policy: "strict_2",
    route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" }
  });
  const strictSettings = { ...DEFAULT_WORKFLOW_SETTINGS, reviewPolicies: { plan: "strict_2", code: "strict_2" } };
  await assert.rejects(
    () => recordStep(strictDir, { stage: "plan_final", workflowSettings: strictSettings }),
    (err) => err.code === "CONCURRENT_ERROR"
  );
  const strictTmp = path.join(strictReviewsDir, ".tmp-r1.md");
  fs.writeFileSync(strictTmp, "VERDICT: PASS\n");
  await finishAudit(strictDir, { key: "plan:1", runId: "r1-strict", mode: "plan", round: 1, exitCode: 0, stagedReviewPath: strictTmp, verdict: "PASS" });
  await assert.rejects(
    () => recordStep(strictDir, { stage: "swarm_coding", workflowSettings: strictSettings }),
    (err) => err.code === "ORDER_ERROR"
  );

  // Under pass_early, R1 PASS CAN finalize and locks finalizedPhases.plan
  const reviewsDir = path.join(dir, "reviews");
  fs.mkdirSync(reviewsDir, { recursive: true });
  await beginAudit(dir, {
    mode: "plan",
    round: 1,
    runId: "r1-live",
    policy: "pass_early",
    route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" }
  });
  const r1Tmp = path.join(reviewsDir, ".tmp-r1.md");
  fs.writeFileSync(r1Tmp, "VERDICT: PASS\n");
  await finishAudit(dir, { key: "plan:1", runId: "r1-live", mode: "plan", round: 1, exitCode: 0, stagedReviewPath: r1Tmp, verdict: "PASS" });
  const passEarlySettings = { ...DEFAULT_WORKFLOW_SETTINGS, reviewPolicies: { plan: "pass_early", code: "strict_2" } };
  const finalized = await recordStep(dir, { stage: "plan_final", workflowSettings: passEarlySettings });
  assert.equal(finalized.finalizedPhases.plan.round, 1);
  assert.equal(finalized.finalizedPhases.plan.policy, "pass_early");

  // Once finalized, beginAudit rejects plan R2 with HARD_STOP and changing policy does not alter badge
  await assert.rejects(
    () =>
      beginAudit(dir, {
        mode: "plan",
        round: 2,
        runId: "r2-blocked",
        policy: "strict_2",
        route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" }
      }),
    (err) => err.code === "HARD_STOP"
  );
  assert.equal(buildWorkflowSummary(finalized, strictSettings).planBadge, "Plan R1/2 (PASS)");

  // Crash-safe reset: pre-commit .tmp archive restores plan.md and reviews/
  fs.writeFileSync(path.join(dir, "plan.md"), "# Active Plan\n");
  const crashedTmp = path.join(dir, "archive", ".tmp-dead1234");
  fs.mkdirSync(crashedTmp, { recursive: true });
  fs.renameSync(path.join(dir, "plan.md"), path.join(crashedTmp, "plan.md"));
  fs.renameSync(reviewsDir, path.join(crashedTmp, "reviews"));
  assert.equal(recoverPendingReset(dir), true);
  assert.equal(fs.existsSync(path.join(dir, "plan.md")), true);
  assert.equal(fs.existsSync(path.join(dir, "reviews", "plan-round-1.md")), true);
  assert.equal(fs.existsSync(crashedTmp), false);

  // Normal reset archives old files and writes clean intake state
  const resetRes = await resetWorkflowState(dir, { note: "Fresh start" });
  assert.equal(resetRes.state.activeStage, "intake");
  assert.equal(resetRes.state.planRound, 0);
  assert.equal(resetRes.state.baselineSha, null);
  assert.deepEqual(resetRes.state.finalizedPhases, {});
  assert.deepEqual(resetRes.state.reviews, []);
  assert.equal(fs.existsSync(path.join(dir, "plan.md")), false);
  assert.equal(fs.existsSync(path.join(dir, "reviews")), false);
  assert.equal(fs.existsSync(path.join(resetRes.archiveDir, "plan.md")), true);
  assert.equal(fs.existsSync(path.join(resetRes.archiveDir, "reviews", "plan-round-1.md")), true);
});

test("codex-audit CLI v0.3.0: strict parseVerdict, MISSING_VERDICT, step/reset, policies, destination-aware R2", async (t) => {
  const dir = makeTmpDir(t, "mw-cli-v3-");
  const stateDir = path.join(dir, "workflow");
  const codexHome = path.join(dir, "codex-home");
  const codexStore = path.join(codexHome, "antigravity-plugin");
  const jobsRoot = path.join(codexStore, "jobs");
  const settingsPath = path.join(dir, "settings.json");
  const planPath = path.join(stateDir, "plan.md");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  fs.mkdirSync(codexStore, { recursive: true });
  fs.writeFileSync(planPath, "# Plan\nImplement settings.\n");

  // Strict final-line parseVerdict
  assert.equal(parseVerdict("VERDICT: PASS\nSome trailing note\n"), null);
  assert.equal(parseVerdict("Review ok\n`VERDICT: REVISE`\n\n"), "REVISE");

  // Providers for destination-aware R2 testing
  fs.writeFileSync(
    path.join(codexStore, "providers.json"),
    JSON.stringify({
      version: 1,
      defaultProvider: "chatgpt",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" },
        {
          id: "alt",
          label: "Alt Proxy",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://alt.example.com/v1",
          wireApi: "responses",
          models: [{ alias: "m1", id: "alt-model-1", effort: "high" }]
        }
      ]
    })
  );

  // step returns effectiveSettings & swarmModelParam
  const cliCtx = { storeDir: codexStore, workflowSettingsPath: settingsPath };
  await saveWorkflowSettings({ swarm: { workerModel: "gemini-4-neon-high" }, reviewPolicies: { plan: "quick_1" } }, cliCtx);
  const envBase = {
    ...process.env,
    CODEX_HOME: codexHome,
    MY_WORKFLOW_SETTINGS_PATH: settingsPath,
    TEST_JOBS_ROOT: jobsRoot
  };

  // Invalid model override rejects before beginAudit
  await saveWorkflowSettings({ codexOverrides: { plan: { provider: "alt", model: "missing-model" } } }, cliCtx);
  const mockRunner = path.join(dir, "mock-runner-v3.mjs");
  fs.writeFileSync(
    mockRunner,
    `import fs from "node:fs";
import path from "node:path";
const mode = process.env.MOCK_MODE || "pass";
if (mode === "missing-verdict") {
  process.stdout.write("[codex task | session=sess-mv]\\n\\nVERDICT: PASS\\nTrailing explanation breaks final-line check.\\n");
  process.exit(0);
}
const jobsRoot = process.env.TEST_JOBS_ROOT;
const isResume = process.argv.includes("--resume");
const jobIdIdx = process.argv.indexOf("--job-id");
const jobId = jobIdIdx >= 0 && process.argv[jobIdIdx + 1] ? process.argv[jobIdIdx + 1] : ("task-" + process.pid + "-" + (isResume ? "r2" : "r1"));
if (jobsRoot) {
  const jDir = path.join(jobsRoot, jobId);
  fs.mkdirSync(jDir, { recursive: true });
  fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({
    id: jobId,
    kind: "task",
    status: "completed",
    phase: "done",
    pid: process.pid,
    cwd: process.cwd(),
    providerId: "chatgpt",
    providerLabel: "ChatGPT",
    engine: "codex_cli",
    model: "gpt-6.2-sol",
    effort: "high",
    sessionId: "sess-r1",
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString()
  }));
}
const verdict = mode === "revise"
  ? "- [HIGH] Needs fix\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=1 MEDIUM=0 LOW=0\\nVERDICT: REVISE"
  : "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\\nVERDICT: PASS";
process.stdout.write("[codex task | session=sess-r1]\\n\\nBody text.\\n" + verdict + "\\n");
`
  );
  const badRouteRes = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath],
    { env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner } }
  );
  assert.equal(badRouteRes.code, 1);
  assert.match(badRouteRes.stderr, /INVALID_MODEL_OVERRIDE/);
  assert.deepEqual(readState(stateDir).activeAudits, {});

  // Reset overrides & test MISSING_VERDICT (retryable, no round advance, no next= header)
  await saveWorkflowSettings({ resetToDefaults: true }, cliCtx);
  const mvRes = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath],
    { env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner, MOCK_MODE: "missing-verdict" } }
  );
  assert.equal(mvRes.code, 1);
  assert.match(mvRes.stderr, /MISSING_VERDICT/);
  assert.equal(mvRes.stdout.includes("next="), false);
  assert.equal(readState(stateDir).planRound, 0);
  assert.equal(readState(stateDir).activeAudits["plan:1"].status, "failed");

  // Retry R1 under quick_1 -> emits Round 1/1 and next=FINALIZE_NOW, blocks R2 with HARD_STOP
  await saveWorkflowSettings({ reviewPolicies: { plan: "quick_1" } }, cliCtx);
  const quickDry = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath, "--dry-run"],
    { env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner } }
  );
  assert.equal(quickDry.code, 0);
  assert.match(JSON.parse(quickDry.stdout).prompt, /Round 1\/1 \(Final\)/);

  const quickRun = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath],
    { env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner, MOCK_MODE: "revise" } }
  );
  assert.equal(quickRun.code, 0);
  assert.match(quickRun.stdout, /round=1\/1 \| policy=quick_1 \| verdict=REVISE \| next=FINALIZE_NOW/);

  const blockedR2 = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath],
    { env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner } }
  );
  assert.equal(blockedR2.code, 2);
  assert.match(blockedR2.stdout, /HARD_STOP/);

  // step --stage swarm_coding returns swarmModelParam
  await saveWorkflowSettings({ swarm: { workerModel: "gemini-4-neon-high" } }, cliCtx);
  const stepSwarm = await runNode(
    [AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "swarm_coding", "--note", "Coding"],
    { env: envBase }
  );
  assert.equal(stepSwarm.code, 0);
  const stepJson = JSON.parse(stepSwarm.stdout);
  assert.equal(stepJson.swarmModelParam, "gemini-4-neon-high");
  assert.equal(stepJson.effectiveSettings.planPolicy, "quick_1");

  // Reset CLI subcommand
  const resetCli = await runNode([AUDIT_SCRIPT, "reset", "--state-dir", stateDir, "--note", "New task"], { env: envBase });
  assert.equal(resetCli.code, 0);
  assert.equal(JSON.parse(resetCli.stdout).activeStage, "intake");
  assert.equal(readState(stateDir).planRound, 0);
  assert.equal(fs.existsSync(planPath), false);

  // Destination-aware R2: R1 on chatgpt -> R2 on same destination resumes; R2 on alt destination uses fresh session + inline/file_ref context
  fs.writeFileSync(planPath, "# Plan v2\nAfter reset.\n");
  await saveWorkflowSettings({ reviewPolicies: { plan: "strict_2" } }, cliCtx);
  const r1Chatgpt = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath],
    { env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner, MOCK_MODE: "revise" } }
  );
  assert.equal(r1Chatgpt.code, 0);
  const r1State = readState(stateDir);
  assert.ok(r1State.planParentJobId);
  assert.deepEqual(r1State.reviews[0].destination, {
    providerId: "chatgpt",
    providerLabel: "ChatGPT",
    baseUrl: null,
    model: "gpt-6.2-sol",
    effort: "high",
    engine: "codex_cli",
    cwd: path.resolve(PLUGIN_ROOT)
  });

  const r2SameDest = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath, "--dry-run"],
    { env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner } }
  );
  assert.equal(r2SameDest.code, 0);
  const r2SameParsed = JSON.parse(r2SameDest.stdout);
  assert.equal(r2SameParsed.destinationMatch, true);
  assert.equal(r2SameParsed.resumeId, "sess-r1");
  assert.equal(r2SameParsed.parentJobId, r1State.planParentJobId);
  assert.equal(r2SameParsed.runnerArgs.includes("--parent-job"), true);
  assert.equal(
    r2SameParsed.runnerArgs[r2SameParsed.runnerArgs.indexOf("--parent-job") + 1],
    r1State.planParentJobId
  );
  assert.equal(r2SameParsed.r1ContextMode, "resume");

  // Different cwd triggers destinationMatch: false
  const r2DiffCwd = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath, "--dry-run"],
    { cwd: dir, env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner } }
  );
  assert.equal(r2DiffCwd.code, 0);
  assert.equal(JSON.parse(r2DiffCwd.stdout).destinationMatch, false);

  const r2DiffDest = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath, "--provider", "alt", "--dry-run"],
    { env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner } }
  );
  assert.equal(r2DiffDest.code, 0);
  const r2DiffParsed = JSON.parse(r2DiffDest.stdout);
  assert.equal(r2DiffParsed.destinationMatch, false);
  assert.equal(r2DiffParsed.resumeId, null);
  assert.equal(r2DiffParsed.r1ContextMode, "inline");
  assert.equal(r2DiffParsed.runnerArgs.includes("--resume"), false);
  assert.match(r2DiffParsed.prompt, /Previous Round 1 Review Context/);

  // Large R1 review (>6000 chars) falls back to file_ref
  fs.writeFileSync(path.join(stateDir, "reviews", "plan-round-1.md"), "X".repeat(6500));
  const r2LargeRef = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath, "--provider", "alt", "--dry-run"],
    { env: { ...envBase, MY_WORKFLOW_RUNNER_PATH: mockRunner } }
  );
  const r2LargeParsed = JSON.parse(r2LargeRef.stdout);
  assert.equal(r2LargeParsed.r1ContextMode, "file_ref");
  assert.match(r2LargeParsed.prompt, /plan-round-1\.md/);
});

test("MCP v0.3.0 & telemetry: entrypoint split, settings get/save, strict zod, ETag invalidation", async (t) => {
  const tmp = makeTmpDir(t, "mw-mcp-v3-");
  const appData = path.join(tmp, "appData");
  const brainRoot = path.join(appData, "brain");
  const codexHome = path.join(tmp, "codexHome");
  const codexStore = path.join(codexHome, "antigravity-plugin");
  const settingsPath = path.join(tmp, "settings.json");
  const htmlPath = path.join(tmp, "panel.html");
  const settingsHtmlPath = path.join(tmp, "settings.html");
  fs.writeFileSync(htmlPath, "<!doctype html><html><body>panel</body></html>");
  fs.writeFileSync(settingsHtmlPath, "<!doctype html><html><body>settings</body></html>");

  fs.mkdirSync(codexStore, { recursive: true });
  fs.writeFileSync(path.join(codexStore, "credentials.json"), JSON.stringify({ p: { apiKey: "SECRET_MCP_KEY" } }));

  const convA = uuid(10);
  fs.mkdirSync(path.join(brainRoot, convA, "workflow"), { recursive: true });
  fs.writeFileSync(path.join(brainRoot, convA, "workflow", "state.json"), JSON.stringify({ activeStage: "plan_v1", planRound: 0 }));

  // Telemetry ETag invalidates when settings.json changes
  const mcpCtx = { storeDir: codexStore, workflowSettingsPath: settingsPath, brainRoot };
  const snap1 = buildWorkflowSnapshot({ brainRoot, jobsRoot: path.join(codexStore, "jobs"), conversationId: convA, ctx: mcpCtx });
  assert.equal(snap1.workflow.planBadge, "Plan R0/5");
  await saveWorkflowSettings({ reviewPolicies: { plan: "quick_1" } }, mcpCtx);
  const snap2 = buildWorkflowSnapshot({ brainRoot, jobsRoot: path.join(codexStore, "jobs"), conversationId: convA, etag: snap1.etag, ctx: mcpCtx });
  assert.equal(snap2.unchanged, undefined);
  assert.notEqual(snap2.etag, snap1.etag);
  assert.equal(snap2.workflow.planBadge, "Plan R0/1");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      ...process.env,
      ANTIGRAVITY_APP_DATA_DIR: appData,
      CODEX_HOME: codexHome,
      MY_WORKFLOW_HTML_PATH: htmlPath,
      MY_WORKFLOW_SETTINGS_HTML_PATH: settingsHtmlPath,
      MY_WORKFLOW_SETTINGS_PATH: settingsPath,
      ANTIGRAVITY_CONVERSATION_ID: convA
    }
  });
  const client = new Client({ name: "test-client-v3", version: "1.0.0" });
  await client.connect(transport);
  t.after(() => client.close());

  const toolsRes = await client.listTools();
  const byName = new Map(toolsRes.tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.get("my_workflow_panel")._meta?.ui, undefined);
  assert.equal(byName.get("my_workflow_panel")._meta?.["com.google.antigravity/ui"], undefined);
  assert.deepEqual(byName.get("my_workflow_settings")._meta?.["com.google.antigravity/ui"]?.entrypoints, [
    { type: "global", title: "My Workflow" }
  ]);
  assert.equal(byName.get("my_workflow_settings")._meta?.ui?.resourceUri, "ui://my-workflow/settings.html");
  assert.deepEqual(byName.get("workflow_app_get_settings")._meta?.ui?.visibility, ["app"]);
  assert.deepEqual(byName.get("workflow_app_save_settings")._meta?.ui?.visibility, ["app"]);

  const settingsRes = await client.readResource({ uri: "ui://my-workflow/settings.html" });
  assert.equal(settingsRes.contents[0].text.includes("settings"), true);

  const openSettings = await client.callTool({ name: "my_workflow_settings", arguments: {} });
  assert.deepEqual(openSettings.structuredContent, { surface: "settings", initialTab: "orchestration" });

  const getRes = await client.callTool({ name: "workflow_app_get_settings", arguments: {} });
  assert.equal(JSON.stringify(getRes).includes("SECRET_MCP_KEY"), false);
  assert.equal(getRes.structuredContent.settings.reviewPolicies.plan, "quick_1");
  assert.equal(getRes.structuredContent.resolvedPreview.plan.providerId, "chatgpt");

  // Strict schema validation rejects unknown keys and resetToDefaults + partial patch
  const unknownKeyErr = await client.callTool({
    name: "workflow_app_save_settings",
    arguments: { bogusKey: true }
  });
  assert.equal(unknownKeyErr.isError, true);

  const mixedResetErr = await client.callTool({
    name: "workflow_app_save_settings",
    arguments: { resetToDefaults: true, swarm: { workerModel: "gemini-4-neon-high" } }
  });
  assert.equal(mixedResetErr.isError, true);

  const saveRes = await client.callTool({
    name: "workflow_app_save_settings",
    arguments: {
      reviewPolicies: { plan: "strict_2" },
      swarm: { workerModel: "gemini-4-carbon-high" },
      codexOverrides: { code: { effort: "xhigh" } }
    }
  });
  assert.equal(saveRes.isError, undefined);
  assert.equal(saveRes.structuredContent.settings.reviewPolicies.plan, "pass_early");
  assert.equal(saveRes.structuredContent.settings.swarm.workerModel, "gemini-4-carbon-high");
  assert.equal(saveRes.structuredContent.resolvedPreview.code.effort, "xhigh");

  const resetRes = await client.callTool({
    name: "workflow_app_save_settings",
    arguments: { resetToDefaults: true }
  });
  assert.equal(resetRes.isError, undefined);
  assert.equal(resetRes.structuredContent.settings.reviewPolicies.plan, "converge_5");
  assert.equal(resetRes.structuredContent.settings.reviewPolicies.code, "converge_5");
  assert.equal(resetRes.structuredContent.settings.swarm.workerModel, "inherit");
});

test("R1 & R2 regressions: cascading dead-lock reclaim, reset conflict & recovery, audit immutability, code gate, alias runnerModel, missing R1, strict schema & pre-commit catalog guard", async (t) => {
  // 1. Cross-process 3-deep cascading dead-lock + dead reclaim gate race
  const lockDirRoot = makeTmpDir(t, "mw-xproc-lock-");
  const lockPath = path.join(lockDirRoot, "state.lock");
  const counterPath = path.join(lockDirRoot, "counter.txt");
  fs.writeFileSync(counterPath, "0", "utf8");
  fs.mkdirSync(lockPath);
  fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({ pid: 999999, token: "dead-lock" }));
  const gate0 = reclaimGatePaths(lockDirRoot, "state.lock", lockPath, "dead-lock");
  fs.mkdirSync(gate0.gateDir);
  fs.writeFileSync(path.join(gate0.gateDir, "owner.json"), JSON.stringify({ pid: 999998, token: "dead-g0" }));
  const gate1 = reclaimGatePaths(lockDirRoot, "state.lock", gate0.gateDir, "dead-g0");
  fs.mkdirSync(gate1.gateDir);
  fs.writeFileSync(path.join(gate1.gateDir, "owner.json"), JSON.stringify({ pid: 999997, token: "dead-g1" }));

  const lockModUrl = pathToFileURL(path.join(PLUGIN_ROOT, "scripts", "lib", "file-lock.mjs")).href;
  const workerScript = path.join(lockDirRoot, "racer.mjs");
  fs.writeFileSync(
    workerScript,
    `import fs from "node:fs";
import { acquireLock, releaseDirLockIfOwned } from ${JSON.stringify(lockModUrl)};
const lock = await acquireLock({ dir: ${JSON.stringify(lockDirRoot)}, lockName: "state.lock", timeoutMs: 4000 });
try {
  const prev = Number(fs.readFileSync(${JSON.stringify(counterPath)}, "utf8"));
  await new Promise((r) => setTimeout(r, 120));
  fs.writeFileSync(${JSON.stringify(counterPath)}, String(prev + 1), "utf8");
} finally {
  releaseDirLockIfOwned(lock);
}
`
  );
  const [w1, w2] = await Promise.all([runNode([workerScript]), runNode([workerScript])]);
  assert.equal(w1.code, 0, w1.stderr);
  assert.equal(w2.code, 0, w2.stderr);
  assert.equal(Number(fs.readFileSync(counterPath, "utf8")), 2);

  // 2. Pre-commit vs post-commit reset crash consistency in telemetry + workflow-state + conflict preservation
  const appData = makeTmpDir(t, "mw-reset-crash-");
  const brainRoot = path.join(appData, "brain");
  const jobsRoot = path.join(appData, "jobs");
  const isolatedSettingsPath = path.join(appData, "settings.json");
  const convPre = uuid(31);
  const wfPre = path.join(brainRoot, convPre, "workflow");
  fs.mkdirSync(path.join(wfPre, "reviews"), { recursive: true });
  fs.writeFileSync(path.join(wfPre, "plan.md"), "# Active Plan\n");
  fs.writeFileSync(path.join(wfPre, "reviews", "plan-round-1.md"), "VERDICT: PASS\n");
  fs.writeFileSync(
    path.join(wfPre, "state.json"),
    JSON.stringify({
      version: 2,
      activeStage: "plan_final",
      planRound: 1,
      reviews: [{ key: "plan:1", mode: "plan", round: 1, verdict: "PASS", file: "reviews/plan-round-1.md", updatedAt: new Date().toISOString() }],
      lastResetId: null
    })
  );
  const preTmp = path.join(wfPre, "archive", ".tmp-pre1234");
  fs.mkdirSync(preTmp, { recursive: true });
  fs.renameSync(path.join(wfPre, "plan.md"), path.join(preTmp, "plan.md"));
  fs.renameSync(path.join(wfPre, "reviews"), path.join(preTmp, "reviews"));

  const isolatedCtx = { storeDir: path.join(appData, "store"), workflowSettingsPath: isolatedSettingsPath, brainRoot };
  const preSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convPre, ctx: isolatedCtx });
  assert.equal(preSnap.plan.exists, true);
  assert.equal(preSnap.reviews.length, 1);
  assert.equal(fs.existsSync(preTmp), true); // read-only telemetry must NOT mutate disk

  // Live codex-audit recovers interrupted pre-commit reset BEFORE checking plan.md
  const preRecoverDry = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "1", "--state-dir", wfPre, "--plan", path.join(wfPre, "plan.md")],
    { env: { ...process.env, MY_WORKFLOW_SETTINGS_PATH: isolatedSettingsPath, MY_WORKFLOW_RUNNER_PATH: path.join(appData, "missing-runner.mjs") } }
  );
  assert.equal(preRecoverDry.code, 1);
  assert.match(preRecoverDry.stderr, /Missing companion runner/);
  assert.equal(fs.existsSync(path.join(wfPre, "plan.md")), true);

  // Recreated destination files do NOT discard archived files during recovery
  const wfConflict = path.join(appData, "wf-conflict");
  fs.mkdirSync(path.join(wfConflict, "archive", ".tmp-conf99"), { recursive: true });
  fs.writeFileSync(path.join(wfConflict, "plan.md"), "# New Plan\n");
  fs.writeFileSync(path.join(wfConflict, "archive", ".tmp-conf99", "plan.md"), "# Archived Plan\n");
  await mutateState(wfConflict, () => {});
  assert.equal(fs.readFileSync(path.join(wfConflict, "plan.md"), "utf8"), "# New Plan\n");
  const conflictArchives = fs.readdirSync(path.join(wfConflict, "archive")).filter((n) => n.endsWith("-conflict-conf99"));
  assert.equal(conflictArchives.length, 1);
  assert.equal(
    fs.readFileSync(path.join(wfConflict, "archive", conflictArchives[0], "plan.md"), "utf8"),
    "# Archived Plan\n"
  );

  const convPost = uuid(32);
  const wfPost = path.join(brainRoot, convPost, "workflow");
  const postTmp = path.join(wfPost, "archive", ".tmp-post5678");
  fs.mkdirSync(path.join(postTmp, "reviews"), { recursive: true });
  fs.writeFileSync(path.join(postTmp, "plan.md"), "# Old Plan\n");
  fs.writeFileSync(
    path.join(wfPost, "state.json"),
    JSON.stringify({ version: 2, activeStage: "intake", planRound: 0, reviews: [], lastResetId: "post5678" })
  );
  const postSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convPost, ctx: isolatedCtx });
  assert.equal(postSnap.plan.exists, false);
  assert.equal(postSnap.reviews.length, 0);
  await mutateState(wfPost, () => {}); // lock-guarded recovery finalizes post-commit tmp dir
  assert.equal(fs.existsSync(postTmp), false);
  const archivedEntries = fs.readdirSync(path.join(wfPost, "archive")).filter((n) => n.endsWith("-post5678"));
  assert.equal(archivedEntries.length, 1);

  // 3. Code-review gate, audit record immutability & legacy migration restriction
  const rogue = normalizeState({ activeStage: "code_codex_r1", planRound: 0 });
  assert.equal(rogue.finalizedPhases.plan, undefined);
  const gateDir = makeTmpDir(t, "mw-code-gate-");
  await assert.rejects(
    () =>
      beginAudit(gateDir, {
        mode: "code",
        round: 1,
        runId: "c1",
        policy: "strict_2",
        planPolicy: "strict_2",
        route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" }
      }),
    (err) => err.code === "ORDER_ERROR"
  );

  // Committed audit record cannot be modified by a second finishAudit with same runId
  const immutDir = makeTmpDir(t, "mw-immut-");
  fs.mkdirSync(path.join(immutDir, "reviews"), { recursive: true });
  await beginAudit(immutDir, {
    mode: "plan",
    round: 1,
    runId: "run-immut",
    policy: "strict_2",
    planPolicy: "strict_2",
    route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" }
  });
  const stagedOk = path.join(immutDir, "reviews", ".tmp-immut.md");
  fs.writeFileSync(stagedOk, "VERDICT: PASS\n");
  const firstCommit = await finishAudit(immutDir, {
    key: "plan:1",
    runId: "run-immut",
    mode: "plan",
    round: 1,
    exitCode: 0,
    stagedReviewPath: stagedOk,
    verdict: "PASS"
  });
  assert.equal(firstCommit.committed, true);
  const secondCommit = await finishAudit(immutDir, {
    key: "plan:1",
    runId: "run-immut",
    mode: "plan",
    round: 1,
    exitCode: 1,
    verdict: null
  });
  assert.equal(secondCommit.committed, false);
  assert.equal(secondCommit.reason, "ALREADY_FINISHED");
  assert.equal(readState(immutDir).activeAudits["plan:1"].status, "completed");
  assert.equal(readState(immutDir).reviews[0].verdict, "PASS");

  // 4. Ambiguous model-alias routing (runnerModel) & missing R1 artifact on R2
  const routeRoot = makeTmpDir(t, "mw-route-r1-");
  const wfRoute = path.join(routeRoot, "workflow");
  const codexHome = path.join(routeRoot, "codex-home");
  const codexStore = path.join(codexHome, "antigravity-plugin");
  const settingsPath = path.join(routeRoot, "settings.json");
  const planPath = path.join(wfRoute, "plan.md");
  fs.mkdirSync(wfRoute, { recursive: true });
  fs.mkdirSync(codexStore, { recursive: true });
  fs.writeFileSync(planPath, "# Route Plan\n");
  fs.writeFileSync(
    path.join(codexStore, "providers.json"),
    JSON.stringify({
      version: 2,
      defaultProvider: "ambig",
      providers: [
        {
          id: "ambig",
          label: "Ambiguous",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://ambig.example/v1",
          wireApi: "responses",
          models: [
            { alias: "first", id: "shared", efforts: ["high"], effort: "high" },
            { alias: "shared", id: "other", efforts: ["high"], effort: "high" }
          ]
        },
        {
          id: "alt2",
          label: "Alt 2",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://alt2.example/v1",
          wireApi: "responses",
          models: [{ alias: "m2", id: "alt2-model", efforts: ["high"], effort: "high" }]
        }
      ]
    })
  );
  const routeCtx = { storeDir: codexStore, workflowSettingsPath: settingsPath, brainRoot };
  await saveWorkflowSettings({ codexOverrides: { plan: { provider: "ambig", model: "first" } }, reviewPolicies: { plan: "strict_2" } }, routeCtx);
  const rFirst = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: readWorkflowSettings(routeCtx),
    ctx: routeCtx
  });
  assert.equal(rFirst.model, "shared");
  assert.equal(rFirst.runnerModel, "first");
  const dryFirst = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", wfRoute, "--file", planPath, "--dry-run"],
    { env: { ...process.env, CODEX_HOME: codexHome, MY_WORKFLOW_SETTINGS_PATH: settingsPath } }
  );
  assert.equal(dryFirst.code, 0);
  const dryArgs = JSON.parse(dryFirst.stdout).runnerArgs;
  assert.equal(dryArgs[dryArgs.indexOf("--model") + 1], "first");

  // Inject planRound=1 state without R1 review artifact -> R2 rejects with MISSING_R1_REVIEW
  await saveWorkflowSettings({ codexOverrides: { plan: { provider: "ambig", model: "follow" } } }, routeCtx);
  fs.writeFileSync(
    path.join(wfRoute, "state.json"),
    JSON.stringify({ version: 2, activeStage: "plan_gemini_fix", planRound: 1, reviews: [] })
  );
  const missingR1 = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", wfRoute, "--file", planPath, "--provider", "alt2"],
    { env: { ...process.env, CODEX_HOME: codexHome, MY_WORKFLOW_SETTINGS_PATH: settingsPath } }
  );
  assert.equal(missingR1.code, 1);
  assert.match(missingR1.stderr, /MISSING_R1_REVIEW/);
  assert.equal(readState(wfRoute).planRound, 1);

  // 5. Strict settings.json / providers.json rejection + MCP pre-commit catalog validation
  const badSettingsPath = path.join(routeRoot, "bad-settings.json");
  fs.writeFileSync(badSettingsPath, JSON.stringify({ version: 1, reviewPolicies: null, swarm: {}, codexOverrides: {} }));
  assert.throws(() => readWorkflowSettings({ storeDir: codexStore, workflowSettingsPath: badSettingsPath }));

  const zeroModelsStore = path.join(routeRoot, "zero-models");
  fs.mkdirSync(zeroModelsStore, { recursive: true });
  fs.writeFileSync(
    path.join(zeroModelsStore, "providers.json"),
    JSON.stringify({
      version: 1,
      defaultProvider: "empty",
      providers: [{ id: "empty", auth: "api_key", baseUrl: "https://e.example/v1", wireApi: "responses", models: [] }]
    })
  );
  const noModelRoute = resolveEffectiveCodexRoute({
    mode: "plan",
    workflowSettings: DEFAULT_WORKFLOW_SETTINGS,
    ctx: { storeDir: zeroModelsStore, workflowSettingsPath: settingsPath }
  });
  assert.equal(noModelRoute.ok, false);
  assert.equal(noModelRoute.errorCode, "NO_MODELS_AVAILABLE");
  assert.equal(
    noModelRoute.warning,
    '线路 "empty" 尚未配置可用模型，请先在「模型与线路」中添加模型。'
  );

  // Corrupt providers.json prevents workflow_app_save_settings from committing to settings.json
  const htmlPath = path.join(routeRoot, "panel.html");
  const settingsHtmlPath = path.join(routeRoot, "settings.html");
  fs.writeFileSync(htmlPath, "<!doctype html><html><body>p</body></html>");
  fs.writeFileSync(settingsHtmlPath, "<!doctype html><html><body>s</body></html>");
  const mcpSettingsPath = path.join(routeRoot, "mcp-settings.json");
  const mcpCleanCtx = { storeDir: path.join(routeRoot, "mcp-clean-store"), workflowSettingsPath: mcpSettingsPath };
  await saveWorkflowSettings({ reviewPolicies: { plan: "pass_early" } }, mcpCleanCtx);
  fs.writeFileSync(path.join(codexStore, "providers.json"), "{broken json");
  const mcpTransport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      ...process.env,
      ANTIGRAVITY_APP_DATA_DIR: appData,
      CODEX_HOME: codexHome,
      MY_WORKFLOW_HTML_PATH: htmlPath,
      MY_WORKFLOW_SETTINGS_HTML_PATH: settingsHtmlPath,
      MY_WORKFLOW_SETTINGS_PATH: mcpSettingsPath
    }
  });
  const mcpClient = new Client({ name: "r1-reg-client", version: "1.0.0" });
  await mcpClient.connect(mcpTransport);
  t.after(() => mcpClient.close());
  const failedSave = await mcpClient.callTool({
    name: "workflow_app_save_settings",
    arguments: { reviewPolicies: { plan: "quick_1" } }
  });
  assert.equal(failedSave.isError, true);
  assert.equal(readWorkflowSettings(mcpCleanCtx).reviewPolicies.plan, "pass_early");
});

test("v0.4.0 reset & recovery: partial reviews/, .part fallback, EEXIST guard, post-commit provenance, dry-run fallback", async (t) => {
  const root = makeTmpDir(t, "mw-v4-reset-");

  // 1. moveFilePortable: EPERM on linkSync triggers .part staging + atomic publish + source unlink; idempotent retry cleans up duplicate
  const srcA = path.join(root, "src-a.txt");
  const dstA = path.join(root, "dst-a.txt");
  fs.writeFileSync(srcA, "atomic payload\n", "utf8");
  const origLink = fs.linkSync;
  let linkAttempts = 0;
  fs.linkSync = (from, to) => {
    linkAttempts++;
    if (linkAttempts === 1) {
      const err = new Error("Simulated Windows EPERM");
      err.code = "EPERM";
      throw err;
    }
    return origLink(from, to);
  };
  try {
    moveFilePortable(srcA, dstA);
  } finally {
    fs.linkSync = origLink;
  }
  assert.equal(linkAttempts, 2);
  assert.equal(fs.existsSync(srcA), false);
  assert.equal(fs.readFileSync(dstA, "utf8"), "atomic payload\n");
  assert.equal(fs.readdirSync(root).some((n) => n.endsWith(".part")), false);

  const srcSame = path.join(root, "src-same.txt");
  fs.writeFileSync(srcSame, "atomic payload\n", "utf8");
  moveFilePortable(srcSame, dstA, { idempotent: true });
  assert.equal(fs.existsSync(srcSame), false);

  const srcDup = path.join(root, "src-dup.txt");
  fs.writeFileSync(srcDup, "other", "utf8");
  assert.throws(() => moveFilePortable(srcDup, dstA, { idempotent: true }), (err) => err.code === "EEXIST");

  // 2. File-by-file reviews/ recovery + transient *.part/*.tmp skipping + marker post-unlink
  const wfDir = path.join(root, "wf-partial");
  const arcId = "2026-12-18T01-00-00-000Z-rst11111";
  const arcDir = path.join(wfDir, "archive", arcId);
  fs.mkdirSync(path.join(wfDir, "reviews"), { recursive: true });
  fs.mkdirSync(path.join(arcDir, "reviews"), { recursive: true });
  fs.writeFileSync(path.join(wfDir, "state.json"), JSON.stringify({ activeStage: "plan_codex_r2", planRound: 1, lastResetId: null }));
  fs.writeFileSync(path.join(arcDir, "state.json"), JSON.stringify({ activeStage: "plan_codex_r2", planRound: 1, lastResetId: null }));
  fs.writeFileSync(path.join(arcDir, ".pending-reset.json"), JSON.stringify({ resetId: "rst11111", stamp: "2026-12-18T01-00-00-000Z" }));
  fs.writeFileSync(path.join(arcDir, "plan.md"), "# Recovered Plan\n");
  fs.writeFileSync(path.join(arcDir, "stale.tmp"), "ignore-me");
  fs.writeFileSync(path.join(arcDir, "reviews", "plan-round-1.md"), "Archived R1\n");
  fs.writeFileSync(path.join(arcDir, "reviews", "plan-round-2.md"), "Recovered R2\n");
  fs.writeFileSync(path.join(arcDir, "reviews", "plan-round-2.md.dead.part"), "partial");
  // Colliding R1 recreated at target, while R2 is missing at target
  fs.writeFileSync(path.join(wfDir, "reviews", "plan-round-1.md"), "New R1\n");

  // codex-audit --dry-run reads pre-commit archive read-only when primary plan.md is absent
  const settingsPath = path.join(root, "settings.json");
  await saveWorkflowSettings({ reviewPolicies: { plan: "strict_2" } }, { workflowSettingsPath: settingsPath, storeDir: path.join(root, "v4-store") });
  const dryPre = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", wfDir, "--file", path.join(wfDir, "plan.md"), "--dry-run"],
    { env: { ...process.env, MY_WORKFLOW_SETTINGS_PATH: settingsPath, MY_WORKFLOW_STORE_DIR: path.join(root, "v4-store") } }
  );
  assert.equal(dryPre.code, 0, dryPre.stderr);
  assert.equal(fs.existsSync(path.join(wfDir, "plan.md")), false);

  assert.equal(recoverPendingReset(wfDir), true);
  assert.equal(fs.readFileSync(path.join(wfDir, "plan.md"), "utf8"), "# Recovered Plan\n");
  assert.equal(fs.readFileSync(path.join(wfDir, "reviews", "plan-round-1.md"), "utf8"), "New R1\n");
  assert.equal(fs.readFileSync(path.join(wfDir, "reviews", "plan-round-2.md"), "utf8"), "Recovered R2\n");
  assert.equal(fs.existsSync(path.join(wfDir, "reviews", "plan-round-2.md.dead.part")), false);
  assert.equal(fs.existsSync(path.join(wfDir, "stale.tmp")), false);
  assert.equal(fs.existsSync(arcDir), false);
  const conflictDirs = fs.readdirSync(path.join(wfDir, "archive")).filter((n) => n.endsWith("-conflict-rst11111"));
  assert.equal(conflictDirs.length, 1);
  assert.equal(fs.readFileSync(path.join(wfDir, "archive", conflictDirs[0], "reviews", "plan-round-1.md"), "utf8"), "Archived R1\n");

  // 3. Post-commit marker recovery unlinks .pending-reset.json ONLY (never copies fresh state.json into historical archive)
  const wfPost = path.join(root, "wf-post-marker");
  const postArc = path.join(wfPost, "archive", "2026-12-18T02-00-00-000Z-rst22222");
  fs.mkdirSync(postArc, { recursive: true });
  fs.writeFileSync(path.join(wfPost, "state.json"), JSON.stringify({ activeStage: "intake", lastResetId: "rst22222", runStartedAt: "2026-12-18T02:00:00Z" }));
  fs.writeFileSync(path.join(postArc, ".pending-reset.json"), JSON.stringify({ resetId: "rst22222" }));
  fs.writeFileSync(path.join(postArc, "plan.md"), "# Historical Plan\n");
  assert.equal(recoverPendingReset(wfPost), true);
  assert.equal(fs.existsSync(path.join(postArc, ".pending-reset.json")), false);
  assert.equal(fs.existsSync(path.join(postArc, "state.json")), false);
  assert.equal(fs.readFileSync(path.join(postArc, "plan.md"), "utf8"), "# Historical Plan\n");
});

test("v0.4.0 workflow-state: runStartedAt persistence past >100 history events, shortTitle, nextActions", async (t) => {
  const dir = makeTmpDir(t, "mw-v4-runstart-");
  const first = await recordStep(dir, { stage: "intake", note: "Start" });
  const initialRunStart = first.runStartedAt;
  assert.ok(initialRunStart);

  for (let i = 0; i < 105; i++) {
    await recordStep(dir, { stage: "clarify", note: `Step ${i}` });
  }
  const afterMany = readState(dir);
  assert.equal(afterMany.history.length, 100);
  assert.equal(afterMany.runStartedAt, initialRunStart);

  const summary = buildWorkflowSummary(afterMany);
  assert.equal(summary.runStartedAt, initialRunStart);
  assert.equal(summary.planNextAction, "RUN_ROUND_1");
  assert.equal(summary.codeNextAction, "RUN_ROUND_1");
  assert.deepEqual(
    summary.steps.map((s) => s.shortTitle),
    ["需求接收", "澄清与计划", "计划审核", "Swarm 编码", "代码审核", "完成汇报"]
  );

  const resetRes = await resetWorkflowState(dir, { note: "Reset" });
  assert.ok(resetRes.state.runStartedAt);
  assert.ok(Date.parse(resetRes.state.runStartedAt) >= Date.parse(initialRunStart));
});

test("v0.4.0 telemetry: run membership isolation, outcome precedence, confirmed mutations, ETag delete invalidation, digest & insights", async (t) => {
  const tmp = makeTmpDir(t, "mw-v4-tel-");
  const brainRoot = path.join(tmp, "brain");
  const jobsRoot = path.join(tmp, "jobs");
  const settingsPath = path.join(tmp, "settings.json");
  const ctx = { storeDir: path.join(tmp, "store"), workflowSettingsPath: settingsPath, brainRoot };
  const workspace = path.join(tmp, "workspace");
  fs.mkdirSync(brainRoot, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  // Empty snapshot conforms strictly to §4 contract
  const emptySnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, ctx });
  assert.deepEqual(Object.keys(emptySnap.digest).sort(), [
    "activeAgents",
    "archivedAgentCount",
    "codeSummary",
    "currentAgentCount",
    "planSummary",
    "swarmSummary"
  ]);
  assert.equal(emptySnap.plan.shortPath, null);
  assert.equal(emptySnap.plan.truncated, false);
  assert.equal(emptySnap.plan.totalBytes, 0);
  assert.deepEqual(emptySnap.plan.sections, []);

  // Create workspace files for confirmed mutation verification
  const editedOk = path.join(workspace, "ok.js");
  const editedFailed = path.join(workspace, "failed.js");
  const fastEdited = path.join(workspace, "fast.js");
  const deletedLater = path.join(workspace, "ephemeral.js");
  fs.writeFileSync(editedOk, "export const ok = 1;\n");
  fs.writeFileSync(editedFailed, "export const fail = 1;\n");
  fs.writeFileSync(fastEdited, "export const fast = 1;\n");
  fs.writeFileSync(deletedLater, "export const temp = 1;\n");
  const sysGenDir = path.join(workspace, ".system_generated");
  fs.mkdirSync(sysGenDir, { recursive: true });
  fs.writeFileSync(path.join(sysGenDir, "ignored.md"), "ignore\n");

  const convId = uuid(500);
  const convDir = path.join(brainRoot, convId);
  const wfDir = path.join(convDir, "workflow");
  fs.mkdirSync(path.join(wfDir, "reviews"), { recursive: true });
  fs.mkdirSync(path.join(convDir, ".system_generated", "subagents"), { recursive: true });
  fs.mkdirSync(path.join(convDir, ".system_generated", "swarm"), { recursive: true });

  const runStartIso = "2026-12-18T10:00:00Z";
  const oldTimeIso = "2026-12-18T08:00:00Z";

  const wIdleNoDone = uuid(501);
  const wDoneOk = uuid(502);
  const wOldParked = uuid(503);
  const wMonitor = uuid(504);
  const subDeadAudit = uuid(505);
  const subClosedDone = uuid(506);
  const subRecoveredErr = uuid(507);
  const subUnrecErr = uuid(508);

  fs.writeFileSync(
    path.join(wfDir, "plan.md"),
    "# My Plan Title\n\n## Overview\nDetails.\n\n```md\n## Not A Heading\n```\n\n## Verification\nTests.\n"
  );
  fs.writeFileSync(
    path.join(wfDir, "reviews", "plan-round-1.md"),
    [
      "[my-workflow | mode=plan | round=1/2 | policy=strict_2 | verdict=REVISE | next=RUN_ROUND_2 | baseline=none]",
      "[codex task | provider=chatgpt | model=gpt-6.3-astra | effort=high | session=s1]",
      "",
      "## Findings",
      "- [P1] Handle edge case cleanly",
      "1. **Missing test**: Add test coverage",
      "",
      "```",
      "- [P0] Inside code block should be ignored",
      "```",
      "",
      "Plan needs one fix.",
      "VERDICT: REVISE"
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "swarm_coding",
      planRound: 1,
      codeRound: 0,
      lastResetId: "rst-v4",
      runStartedAt: runStartIso,
      activeAudits: {
        "code:1": {
          runId: "dead-audit-run",
          mode: "code",
          round: 1,
          auditPid: 999999,
          runnerPid: null,
          status: "running",
          startedAt: "2026-12-18T10:02:00Z",
          antigravityConversationId: subDeadAudit
        }
      },
      reviews: [
        {
          key: "plan-round-1",
          mode: "plan",
          round: 1,
          file: "reviews/plan-round-1.md",
          verdict: "REVISE",
          updatedAt: "2026-12-18T10:01:00Z",
          sessionId: "s1",
          jobId: null
        }
      ]
    })
  );

  fs.writeFileSync(path.join(convDir, ".system_generated", "swarm", "swarm.json"), JSON.stringify({ version: 1 }));
  fs.writeFileSync(
    path.join(convDir, ".system_generated", "swarm", "plan.json"),
    JSON.stringify({ goal: { title: "v0.4.0 Swarm", line: "Ship readability" } })
  );
  fs.writeFileSync(
    path.join(convDir, ".system_generated", "swarm", "members.json"),
    JSON.stringify({
      title: "v0.4.0 Swarm",
      members: {
        coordinator: { conversation_id: convId, role: "coordinator", wake_mode: "working", killed: false },
        "worker-idle": { conversation_id: wIdleNoDone, role: "worker", wake_mode: "mentions", killed: false },
        "worker-done": { conversation_id: wDoneOk, role: "worker", wake_mode: "mentions", killed: false },
        "worker-old": { conversation_id: wOldParked, role: "worker", wake_mode: "mentions", killed: false },
        monitor: { conversation_id: wMonitor, role: "worker", wake_mode: "mentions", killed: false }
      }
    })
  );
  fs.writeFileSync(
    path.join(convDir, ".system_generated", "swarm", "board.jsonl"),
    [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@worker-old old brief", time: oldTimeIso, kind: "brief" }),
      JSON.stringify({ seq: 2, agent: "worker-old", text: "@coordinator [done] old work", time: oldTimeIso }),
      JSON.stringify({ seq: 3, agent: "coordinator", text: "@worker-idle You have just started. Your assignment: Work on idle check", time: "2026-12-18T10:00:05Z", kind: "brief" }),
      JSON.stringify({ seq: 4, agent: "coordinator", text: "@worker-done Implement edits", time: "2026-12-18T10:00:06Z", kind: "brief" }),
      JSON.stringify({ seq: 5, agent: "coordinator", text: "@monitor Watch stall", time: "2026-12-18T10:00:07Z", kind: "brief" }),
      JSON.stringify({ seq: 6, agent: "worker-done", text: "@coordinator [done] Updated ok.js and fast.js", time: "2026-12-18T10:03:00Z" })
    ].join("\n") + "\n"
  );

  // Worker idle: planner turn ended WITHOUT [done] -> stays waiting/waiting!
  const writeLog = (id, records) => {
    const p = path.join(brainRoot, id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return p;
  };

  writeLog(wIdleNoDone, [
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T10:00:05Z", content: "Do task" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-18T10:01:00Z", content: "Still checking" }
  ]);

  // Worker done: failed edit excluded, .system_generated excluded, confirmed edits + fast_apply included, post_message [done] stripped cleanly
  writeLog(wDoneOk, [
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T10:00:06Z", content: "Edit files" },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-18T10:01:10Z",
      tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify(editedFailed) } }]
    },
    { step_index: 2, type: "GENERIC", status: "ERROR", created_at: "2026-12-18T10:01:11Z", error: "Target mismatch" },
    {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-18T10:01:20Z",
      tool_calls: [
        { name: "edit_file", args: { Path: JSON.stringify(editedOk) } },
        { name: "write_file", args: { Path: JSON.stringify(path.join(sysGenDir, "ignored.md")) } },
        { name: "write_file", args: { Path: JSON.stringify(deletedLater) } },
        {
          name: "mcp_agy-fast_fast_apply_edits",
          args: {
            cwd: JSON.stringify(workspace),
            edits: JSON.stringify([{ path: "fast.js", instructions: "update" }])
          }
        }
      ]
    },
    { step_index: 4, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:01:25Z", content: "OK" },
    { step_index: 5, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:01:26Z", content: "OK" },
    { step_index: 6, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:01:27Z", content: "OK" },
    { step_index: 7, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:01:28Z", content: "OK" },
    {
      step_index: 8,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-18T10:02:55Z",
      tool_calls: [{ name: "post_message", args: { text: JSON.stringify("@coordinator [done] Updated ok.js and fast.js") } }]
    },
    { step_index: 9, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:03:00Z", content: "Posted" }
  ]);

  // Historical parked worker (recent updatedAt, old creationMs) -> MUST be archived!
  writeLog(wOldParked, [
    { step_index: 0, type: "USER_INPUT", created_at: oldTimeIso, content: "Old task" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-18T10:05:00Z", content: "Resumed chatter" }
  ]);
  writeLog(wMonitor, [{ step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T10:00:07Z", content: "Monitor" }]);

  const writeSub = (id, role, stateStr, logRecords) => {
    fs.writeFileSync(
      path.join(convDir, ".system_generated", "subagents", `${id}.json`),
      JSON.stringify({ conversationId: id, subagentDescriptor: { typeName: "worker", role }, state: stateStr })
    );
    writeLog(id, logRecords);
  };

  writeSub(subDeadAudit, "Dead Audit", "SUBAGENT_STATE_ALIVE", [
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T10:02:00Z", content: "Audit" }
  ]);
  writeSub(subClosedDone, "Closed Clean", "SUBAGENT_STATE_CLOSED", [
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T10:01:00Z", content: "Check" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-18T10:01:30Z", content: "Verified cleanly." }
  ]);
  writeSub(subRecoveredErr, "Recovered Sub", "SUBAGENT_STATE_ALIVE", [
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T10:01:00Z", content: "Retry" },
    { step_index: 1, type: "GENERIC", status: "ERROR", created_at: "2026-12-18T10:01:10Z", error: "Transient fail" },
    { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-18T10:01:40Z", content: "Recovered and done." }
  ]);
  writeSub(subUnrecErr, "Unrec Sub", "SUBAGENT_STATE_ALIVE", [
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T10:01:00Z", content: "Run" },
    { step_index: 1, type: "GENERIC", status: "ERROR", created_at: "2026-12-18T10:01:50Z", error: "Fatal fail" }
  ]);

  const snap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  const byId = new Map(snap.agents.map((a) => [a.agentId, a]));

  // Outcome & group assertions
  assert.equal(byId.get("worker-idle").status, "waiting");
  assert.equal(byId.get("worker-idle").outcome, "waiting");
  assert.equal(byId.get("worker-idle").group, "active");

  assert.equal(byId.get("worker-done").status, "done");
  assert.equal(byId.get("worker-done").outcome, "completed");
  assert.equal(byId.get("worker-done").group, "current");
  assert.equal(byId.get("worker-done").resultSummary, "Updated ok.js and fast.js");
  assert.equal(byId.get("worker-done").liveAction.includes("@coordinator"), false);
  assert.equal(byId.get("worker-done").liveAction.includes("[done]"), false);

  // Confirmed mutations: failed.js and .system_generated excluded; ok.js, ephemeral.js, fast.js included
  assert.equal(byId.get("worker-done").touchedFileCount, 3);
  assert.equal(byId.get("worker-done").touchedFiles.includes(editedFailed), false);
  assert.equal(byId.get("worker-done").touchedFiles.includes(editedOk), true);
  assert.equal(byId.get("worker-done").touchedFiles.includes(fastEdited), true);
  assert.equal(byId.get("worker-done").touchedFilesScope, "lifetime");

  // Clean tool chatter in detail steps
  const doneDetail = buildAgentDetail({ brainRoot, jobsRoot, conversationId: convId, agentId: "worker-done" });
  assert.ok(doneDetail.steps.some((s) => s.summary.includes("编辑 ok.js")));
  assert.ok(doneDetail.steps.some((s) => s.summary.includes("发送消息: Updated ok.js and fast.js")));

  // Historical parked & monitor isolated to archived
  assert.equal(byId.get("worker-old").group, "archived");
  assert.equal(byId.get("monitor").group, "archived");
  assert.equal(byId.get("monitor").isAuxiliary, true);

  // Dead running audit -> killed / error
  assert.equal(byId.get(subDeadAudit).status, "killed");
  assert.equal(byId.get(subDeadAudit).outcome, "error");

  // SUBAGENT_STATE_CLOSED with terminal DONE -> done / completed
  assert.equal(byId.get(subClosedDone).status, "done");
  assert.equal(byId.get(subClosedDone).outcome, "completed");

  // Recovered error -> non-error; unrecovered error -> error
  assert.equal(byId.get(subRecoveredErr).outcome, "completed");
  assert.equal(byId.get(subUnrecErr).outcome, "error");

  // Swarm milestones strictly filtered to current run (>= seq 3, non-brief)
  assert.equal(snap.swarm.isCurrentRun, true);
  assert.deepEqual(snap.swarm.milestones.map((m) => m.seq), [6]);
  assert.equal(snap.swarm.boardTail[0].isBrief, true);
  assert.ok(snap.swarm.boardTail[0].preview.length > 0);

  // Plan & Review insights
  assert.equal(snap.plan.shortPath, "workflow/plan.md");
  assert.equal(snap.plan.title, "My Plan Title");
  assert.deepEqual(snap.plan.sections, [
    { id: "sec-0", title: "Overview" },
    { id: "sec-1", title: "Verification" }
  ]);
  assert.equal(snap.reviews[0].meta.provider, "chatgpt");
  assert.equal(snap.reviews[0].meta.model, "gpt-6.3-astra");
  assert.equal(snap.reviews[0].meta.effort, "high");
  assert.equal(snap.reviews[0].meta.elapsed, null);
  assert.equal(snap.reviews[0].meta.tokens, null);
  assert.equal(snap.reviews[0].meta.policy, "strict_2");
  assert.equal(snap.reviews[0].meta.roundLabel, "1/2");
  assert.equal(snap.reviews[0].meta.nextAction, "RUN_ROUND_2");
  assert.deepEqual(snap.reviews[0].findings, [
    { severity: "HIGH", title: "Handle edge case cleanly" },
    { severity: "ISSUE", title: "Missing test: Add test coverage" }
  ]);
  assert.equal(snap.reviews[0].leadSummary, "Plan needs one fix.");

  // Digest accuracy
  assert.equal(snap.digest.activeAgents.length, 1);
  assert.equal(snap.digest.currentAgentCount, 6);
  assert.equal(snap.digest.archivedAgentCount, 2);
  assert.equal(snap.digest.planSummary.latestVerdict, "REVISE");
  assert.equal(snap.digest.planSummary.totalFindings, 2);
  assert.equal(snap.digest.swarmSummary.totalWorkers, 2);
  assert.equal(snap.digest.swarmSummary.completedWorkers, 1);
  assert.equal(snap.digest.swarmSummary.runningWorkers, 0);
  assert.equal("waitingWorkers" in snap.digest.swarmSummary, false);
  assert.equal(snap.digest.swarmSummary.errorWorkers, 0);
  assert.equal(snap.digest.swarmSummary.touchedFileCount, 3);
  assert.deepEqual(Object.keys(snap.digest.activeAgents[0]), ["agentId", "name", "roleLabel", "liveAction"]);
  assert.equal(snap.agents.find((a) => a.agentId === snap.digest.activeAgents[0].agentId).outcome, "waiting");

  // External deletion of a touched file invalidates ETag immediately
  fs.unlinkSync(deletedLater);
  const snapAfterDelete = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, etag: snap.etag, ctx });
  assert.equal(snapAfterDelete.unchanged, undefined);
  assert.notEqual(snapAfterDelete.etag, snap.etag);
  assert.equal(snapAfterDelete.agents.find((a) => a.agentId === "worker-done").touchedFileCount, 2);

  // > 512 KiB truncation + > 2 MiB windowed transcript head startedAt extraction
  const bigPlan = "# Big Plan\n\n## Sec\n" + "A".repeat(MAX_VIEWER_BYTES + 200);
  fs.writeFileSync(path.join(wfDir, "plan.md"), bigPlan);
  const bigSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  assert.equal(bigSnap.plan.truncated, true);
  assert.ok(bigSnap.plan.totalBytes > MAX_VIEWER_BYTES);

  const hugeTranscript = path.join(tmp, "huge.jsonl");
  const headLine = JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T09:00:00Z", content: "<USER_REQUEST>Big Goal</USER_REQUEST>" }) + "\n";
  const tailFiller = JSON.stringify({ step_index: 1, type: "GENERIC", status: "DONE", created_at: "2026-12-18T09:05:00Z", content: "X".repeat(1024) }) + "\n";
  fs.writeFileSync(hugeTranscript, headLine + tailFiller.repeat(2200));
  const parsedHuge = parseTranscript(hugeTranscript);
  assert.equal(parsedHuge.statsScope, "recent-window");
  assert.equal(parsedHuge.startedAt, "2026-12-18T09:00:00Z");
  assert.equal(parsedHuge.prompt, "Big Goal");

  // Direct unit check on parseReviewInsights numbered Codex headings, defensive bloat bullets, nullable meta & parsePlanInsights
  const bareReview = parseReviewInsights("Plain review without headers\nVERDICT: PASS\n");
  assert.deepEqual(bareReview.meta, {
    provider: null,
    model: null,
    effort: null,
    elapsed: null,
    tokens: null,
    policy: null,
    roundLabel: null,
    nextAction: null,
    severity: null,
    escalation: null
  });
  assert.equal(bareReview.cleanBody, "Plain review without headers");

  const realStyleReview = parseReviewInsights(
    [
      "## Adversarial review",
      "### 1. [P1] Reset recovery can strand review files",
      "### 2. [P2] Review metadata is incomplete",
      "## Remaining defensive bloat",
      "- `scripts/lib/telemetry.mjs:1179` — redundant default",
      "VERDICT: REVISE"
    ].join("\n")
  );
  assert.equal(realStyleReview.findings.length, 3);
  assert.deepEqual(realStyleReview.findings[0], { severity: "HIGH", title: "Reset recovery can strand review files" });
  assert.deepEqual(realStyleReview.findings[1], { severity: "MEDIUM", title: "Review metadata is incomplete" });
  assert.equal(realStyleReview.cleanBody.includes("VERDICT:"), false);

  const planOut = parsePlanInsights("# Top\n## A\n## B\n");
  assert.equal(planOut.title, "Top");
  assert.equal(planOut.sections.length, 2);

  // R1+R2 regression checks: unfinished GENERIC RUNNING shifted properly, sibling ERROR not wiped, retry recovery, 30 findings + nested fence, >512KiB board, review-only ETag invalidation
  const regLog = path.join(tmp, "reg-transcript.jsonl");
  const unfinishedFile = path.join(workspace, "unfinished.js");
  const readOnlyFile = path.join(workspace, "readonly.js");
  fs.writeFileSync(unfinishedFile, "u\n");
  fs.writeFileSync(readOnlyFile, "r\n");
  fs.writeFileSync(
    regLog,
    [
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-18T10:00:00Z",
        tool_calls: [
          { name: "write_file", args: { Path: JSON.stringify(unfinishedFile) } },
          { name: "read_file", args: { Path: JSON.stringify(readOnlyFile) } }
        ]
      }),
      JSON.stringify({ step_index: 1, type: "GENERIC", status: "RUNNING", created_at: "2026-12-18T10:00:01Z", content: "writing..." }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:00:02Z", content: "read ok" }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-18T10:00:03Z",
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify(editedOk) } },
          { name: "read_file", args: { Path: JSON.stringify(readOnlyFile) } }
        ]
      }),
      JSON.stringify({ step_index: 4, type: "GENERIC", status: "ERROR", created_at: "2026-12-18T10:00:04Z", error: "fail1" }),
      JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:00:05Z", content: "read ok" }),
      JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", status: "RUNNING", created_at: "2026-12-18T10:00:06Z", content: "still thinking" })
    ].map((x) => x + "\n").join("")
  );
  const parsedReg = parseTranscript(regLog);
  assert.equal(parsedReg.mutatedPaths.includes(unfinishedFile), false);
  assert.equal(parsedReg.hasUnrecoveredError, true); // RUNNING planner does NOT prematurely clear sibling ERROR

  // Successful retry containing tool calls clears previous error cleanly
  const retryOkLog = path.join(tmp, "retry-ok.jsonl");
  fs.writeFileSync(
    retryOkLog,
    [
      JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "ERROR", created_at: "2026-12-18T10:00:00Z", content: "transient error" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-18T10:00:01Z",
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(readOnlyFile) } }]
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:00:02Z", content: "retry succeeded" })
    ].map((x) => x + "\n").join("")
  );
  assert.equal(parseTranscript(retryOkLog).hasUnrecoveredError, false);

  // Nested 4-backtick fence ignores inner 3-backtick fake finding, and 30 findings are NOT truncated at 25
  const thirtyFindings = [
    "````markdown",
    "```",
    "### 1. [P1] Fake finding inside nested fence",
    "````",
    "## Code review findings",
    ...Array.from({ length: 30 }, (_, i) => `### ${i + 1}. [P2] Real finding #${i + 1}`)
  ].join("\n");
  const parsedThirty = parseReviewInsights(thirtyFindings);
  assert.equal(parsedThirty.findings.length, 30);
  assert.equal(parsedThirty.findings[0].title, "Real finding #1");

  // post_message [done] WITHOUT board.jsonl still supplies reportedDoneText, and subsequent ERROR stays unrecovered
  const doneOnlyLog = path.join(tmp, "done-only.jsonl");
  fs.writeFileSync(
    doneOnlyLog,
    [
      JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-18T10:00:00Z", tool_calls: [{ name: "post_message", args: { text: JSON.stringify("@coordinator [done] Completed without board") } }] }),
      JSON.stringify({ step_index: 1, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:00:01Z", content: "ok" }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "ERROR", created_at: "2026-12-18T10:00:02Z", content: "late planner crash" })
    ].map((x) => x + "\n").join("")
  );
  const parsedDoneThenErr = parseTranscript(doneOnlyLog);
  assert.equal(parsedDoneThenErr.reportedDone, true);
  assert.equal(parsedDoneThenErr.reportedDoneText, "@coordinator [done] Completed without board");
  assert.equal(parsedDoneThenErr.hasUnrecoveredError, true);

  // >512 KiB board.jsonl preserves middle post-reset brief + first-brief immutability + review-only job ETag invalidation
  const bigConv = uuid(81);
  const bigConvDir = path.join(brainRoot, bigConv);
  fs.mkdirSync(path.join(bigConvDir, "workflow"), { recursive: true });
  fs.mkdirSync(path.join(bigConvDir, ".system_generated", "swarm"), { recursive: true });
  fs.mkdirSync(path.join(bigConvDir, ".system_generated", "subagents"), { recursive: true });
  const bigRevAgent = uuid(82);
  const revOnlyJobId = "job-rev-only-1";
  const revOnlyJobDir = path.join(jobsRoot, revOnlyJobId);
  const revOnlyFile = path.join(workspace, "rev-only-touched.js");
  fs.writeFileSync(revOnlyFile, "x\n");
  fs.mkdirSync(revOnlyJobDir, { recursive: true });
  fs.writeFileSync(path.join(revOnlyJobDir, "meta.json"), JSON.stringify({ id: revOnlyJobId, status: "completed", cwd: workspace, modifiedFiles: [revOnlyFile] }));
  fs.writeFileSync(
    path.join(bigConvDir, ".system_generated", "subagents", `${bigRevAgent}.json`),
    JSON.stringify({ conversationId: bigRevAgent, subagentDescriptor: { typeName: "codex-reviewer", role: "Rev Only" }, state: "SUBAGENT_STATE_ALIVE" })
  );
  fs.writeFileSync(
    path.join(bigConvDir, "workflow", "state.json"),
    JSON.stringify({
      activeStage: "plan_final",
      planRound: 1,
      runStartedAt: "2026-12-18T12:00:00Z",
      lastResetId: "big-rst",
      activeAudits: {},
      reviews: [{ key: "plan-round-1", mode: "plan", round: 1, file: "reviews/plan-round-1.md", verdict: "PASS", jobId: revOnlyJobId, conversationId: bigRevAgent, updatedAt: "2026-12-18T12:05:00Z" }]
    })
  );
  fs.mkdirSync(path.join(bigConvDir, "workflow", "reviews"), { recursive: true });
  fs.writeFileSync(path.join(bigConvDir, "workflow", "reviews", "plan-round-1.md"), "VERDICT: PASS\n");
  fs.writeFileSync(
    path.join(bigConvDir, ".system_generated", "swarm", "members.json"),
    JSON.stringify({
      title: "Big",
      members: {
        oldw: { conversation_id: uuid(84), role: "worker", killed: true },
        w1: { conversation_id: uuid(83), role: "worker", killed: true }
      }
    })
  );
  const padText = "P".repeat(2000);
  const boardLines = [
    JSON.stringify({ seq: 1, agent: "coordinator", text: "@oldw pre-reset", time: "2026-12-18T10:00:00Z", kind: "brief" })
  ];
  for (let seq = 2; seq <= 140; seq++) {
    boardLines.push(JSON.stringify({ seq, agent: "coordinator", text: `noise ${padText}`, time: "2026-12-18T11:00:00Z" }));
  }
  // Middle entry (~280 KB in of ~600 KB file): @w1's FIRST brief post-reset + @oldw second pre-reset rewrite must NOT rewrite @oldw!
  boardLines.push(JSON.stringify({ seq: 141, agent: "coordinator", text: "@w1 post-reset brief in middle", time: "2026-12-18T12:01:00Z", kind: "brief" }));
  boardLines.push(JSON.stringify({ seq: 142, agent: "coordinator", text: "@oldw later brief ignored", time: "2026-12-18T12:01:05Z", kind: "brief" }));
  for (let seq = 143; seq <= 320; seq++) {
    boardLines.push(JSON.stringify({ seq, agent: "w1", text: seq === 320 ? "@coordinator [done] finished big board" : `tail ${padText}`, time: "2026-12-18T12:02:00Z" }));
  }
  fs.writeFileSync(path.join(bigConvDir, ".system_generated", "swarm", "board.jsonl"), boardLines.join("\n") + "\n");
  const bigBoardSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: bigConv, ctx });
  assert.equal(bigBoardSnap.swarm.isCurrentRun, true);
  assert.equal(bigBoardSnap.agents.find((a) => a.agentId === "w1").group, "current");
  assert.equal(bigBoardSnap.agents.find((a) => a.agentId === "oldw").group, "archived");
  assert.equal(bigBoardSnap.agents.find((a) => a.agentId === bigRevAgent).outcome, "completed");
  assert.equal(bigBoardSnap.agents.find((a) => a.agentId === bigRevAgent).auditVerdict, "PASS");
  assert.equal(bigBoardSnap.agents.find((a) => a.agentId === bigRevAgent).touchedFileCount, 1);
  // Deleting review-only job modified file MUST invalidate ETag immediately
  fs.unlinkSync(revOnlyFile);
  const bigBoardAfterDel = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: bigConv, etag: bigBoardSnap.etag, ctx });
  assert.equal(bigBoardAfterDel.unchanged, undefined);
  assert.notEqual(bigBoardAfterDel.etag, bigBoardSnap.etag);
  assert.equal(bigBoardAfterDel.agents.find((a) => a.agentId === bigRevAgent).touchedFileCount, 0);
});

test("v1.0.0 telemetry & audit: header stripping, primaryModelLabel/shellModel, workspace labels, route ETag & env propagation", async (t) => {
  // 1. cleanAgentMessage strips closed & truncated headers and wrapper lines while keeping real findings/prose
  const noisy = [
    "Duration: 18s",
    "Command exited with code 0.",
    "",
    "Command output:",
    "```markdown",
    "[my-workflow | mode=code | round=1/2 | policy=strict_2 | verdict=REVISE | next=RUN_ROUND_2]",
    "[codex adversarial-review | provider=DeepSeek | model=deepseek-chat",
    "Session ID: sess-abc-123",
    "Verdict: REVISE",
    "Verbatim output:",
    "### 1. [P1] Missing lock around write",
    "Result: Update providers.mjs to hold lock.",
    "VERDICT: REVISE",
    "```"
  ].join("\n");
  const cleaned = cleanAgentMessage(noisy);
  assert.equal(cleaned.includes("[codex"), false);
  assert.equal(cleaned.includes("[my-workflow"), false);
  assert.equal(cleaned.includes("Duration:"), false);
  assert.equal(cleaned.includes("Command exited"), false);
  assert.equal(cleaned.includes("Session ID:"), false);
  assert.equal(cleaned.includes("Verbatim output:"), false);
  assert.equal(cleaned.includes("VERDICT:"), false);
  assert.equal(cleaned.includes("```"), false);
  assert.match(cleaned, /### 1\. \[P1\] Missing lock around write/);
  assert.match(cleaned, /Update providers\.mjs to hold lock\./);

  // Preserve real review prose starting with Duration:, Verdict:, or Session ID:
  const proseWithLabels = cleanAgentMessage(
    [
      "Duration: 12.4s",
      "Duration: token TTL is not checked before refresh",
      "Session ID: sess_99",
      "Session ID: passed unmasked in header query param",
      "Verdict: PASS",
      "Verdict: missing null guard on empty diff"
    ].join("\n")
  );
  assert.match(proseWithLabels, /Duration: token TTL is not checked before refresh/);
  assert.match(proseWithLabels, /Session ID: passed unmasked in header query param/);
  assert.match(proseWithLabels, /Verdict: missing null guard on empty diff/);
  assert.equal(proseWithLabels.includes("12.4s"), false);
  assert.equal(proseWithLabels.includes("sess_99"), false);

  const tmp = makeTmpDir(t, "mw-v1-tel-");
  const brainRoot = path.join(tmp, "brain");
  const jobsRoot = path.join(tmp, "jobs");
  const settingsPath = path.join(tmp, "settings.json");
  const v1Ctx = { storeDir: path.join(tmp, "store"), workflowSettingsPath: settingsPath, brainRoot };
  fs.mkdirSync(brainRoot, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });

  // DONE step with only stripped wrappers -> "命令执行完成"
  const wrapperLog = path.join(tmp, "wrapper-transcript.jsonl");
  fs.writeFileSync(
    wrapperLog,
    [
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-18T11:00:00Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: "node codex-audit.mjs" } }]
      }),
      JSON.stringify({
        step_index: 1,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-18T11:00:05Z",
        content: "Duration: 5s\nCommand exited with code 0.\nCommand output:\n[codex task | model=deepseek-chat"
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-18T11:00:10Z",
        content: "[codex task | provider=DeepSeek | model=deepseek-chat"
      })
    ].join("\n") + "\n"
  );
  const parsedWrap = parseTranscript(wrapperLog);
  assert.equal(parsedWrap.steps[1].summary, "命令执行完成");
  assert.equal(parsedWrap.latestSnippet, "");

  // 2. Exact per-invocation model labels, shellModel, workspace labels, reviewInsight summary & route ETag invalidation
  const convId = uuid(700);
  const convDir = path.join(brainRoot, convId);
  const revSubId = uuid(701);
  const rescueSubId = uuid(702);
  const normSubId = uuid(703);
  const swInheritId = uuid(704);
  const swShareId = uuid(705);
  const swBranchId = uuid(706);

  fs.mkdirSync(path.join(convDir, "workflow", "reviews"), { recursive: true });
  fs.mkdirSync(path.join(convDir, ".system_generated", "subagents"), { recursive: true });
  fs.mkdirSync(path.join(convDir, ".system_generated", "swarm"), { recursive: true });

  fs.writeFileSync(
    path.join(convDir, "workflow", "reviews", "code-round-1.md"),
    [
      "[my-workflow | mode=code | round=1/2 | policy=strict_2 | verdict=REVISE | next=RUN_ROUND_2]",
      "## Findings",
      "### 1. [P1] Real HTTP timeout missing",
      "Add AbortController deadline.",
      "VERDICT: REVISE"
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(convDir, "workflow", "state.json"),
    JSON.stringify({
      activeStage: "code_codex_r2",
      planRound: 1,
      codeRound: 1,
      runStartedAt: "2026-12-18T12:00:00Z",
      activeAudits: {
        "code:1": {
          runId: "r-c1",
          mode: "code",
          round: 1,
          status: "completed",
          jobId: "job-ds-1",
          antigravityConversationId: revSubId,
          route: {
            providerId: "deepseek",
            providerLabel: "DeepSeek",
            baseUrl: "https://api.deepseek.com/v1",
            model: "deepseek-reasoner",
            effort: "high",
            engine: "native_http_chat"
          }
        },
        "code:2": {
          runId: "r-c2",
          mode: "code",
          round: 2,
          auditPid: process.pid,
          status: "running",
          startedAt: "2026-12-18T12:05:00Z",
          antigravityConversationId: rescueSubId,
          route: {
            providerId: "deepseek",
            providerLabel: "DeepSeek",
            baseUrl: "https://api.deepseek.com/v1",
            model: "deepseek-chat",
            effort: "medium",
            engine: "native_http_chat"
          }
        }
      },
      reviews: [
        {
          key: "code-round-1",
          mode: "code",
          round: 1,
          file: "reviews/code-round-1.md",
          verdict: "REVISE",
          jobId: "job-ds-1",
          conversationId: revSubId,
          updatedAt: "2026-12-18T12:02:00Z",
          destination: {
            providerId: "deepseek",
            providerLabel: "DeepSeek",
            baseUrl: "https://api.deepseek.com/v1",
            model: "deepseek-reasoner",
            effort: "high",
            engine: "native_http_chat"
          }
        }
      ]
    })
  );

  const metaPath = path.join(jobsRoot, "job-ds-1", "meta.json");
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  const writeMetaSameLen = (modelName, effortName = "high", eng = "native_http_chat", prov = "deepseek") => {
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        id: "job-ds-1",
        status: "completed",
        phase: "done",
        engine: eng,
        providerId: prov,
        providerLabel: "DeepSeek",
        model: modelName,
        effort: effortName,
        createdAt: "2026-12-18T12:00:00Z",
        finishedAt: "2026-12-18T12:02:00Z"
      })
    );
  };
  writeMetaSameLen("deepseek-r1-v1");
  fs.writeFileSync(path.join(jobsRoot, "job-ds-1", "codex.log"), "");
  fs.writeFileSync(path.join(jobsRoot, "job-ds-1", "output.txt"), "ok");

  const writeSubLog = (id, typeName, role, modelName) => {
    fs.writeFileSync(
      path.join(convDir, ".system_generated", "subagents", `${id}.json`),
      JSON.stringify({ conversationId: id, subagentDescriptor: { typeName, role }, state: "SUBAGENT_STATE_ALIVE" })
    );
    const lp = path.join(brainRoot, id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(lp), { recursive: true });
    fs.writeFileSync(
      lp,
      JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-18T12:01:00Z",
        model: modelName,
        content: "Running"
      }) + "\n"
    );
  };
  writeSubLog(revSubId, "codex-reviewer", "Code Reviewer", "gemini-4-hydrogen-low");
  writeSubLog(rescueSubId, "codex-rescue", "Live Rescue", "gemini-4-hydrogen-medium");
  writeSubLog(normSubId, "explorer", "Plain Explorer", "gemini-4-neon-high");

  fs.writeFileSync(path.join(convDir, ".system_generated", "swarm", "swarm.json"), JSON.stringify({ version: 1 }));
  fs.writeFileSync(
    path.join(convDir, ".system_generated", "swarm", "members.json"),
    JSON.stringify({
      title: "WS Labels",
      members: {
        coordinator: { conversation_id: convId, role: "coordinator" },
        "w-inherit": { conversation_id: swInheritId, role: "worker", workspace_mode: "inherit", model: "gemini-4-neon-high" },
        "w-share": { conversation_id: swShareId, role: "worker", workspace_mode: "share", model: "gemini-4-neon-high" },
        "w-branch": { conversation_id: swBranchId, role: "worker", workspace_mode: "branch", model: "gemini-4-neon-high" }
      }
    })
  );
  fs.writeFileSync(
    path.join(convDir, ".system_generated", "swarm", "board.jsonl"),
    [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@w-inherit go", time: "2026-12-18T12:00:05Z", kind: "brief" }),
      JSON.stringify({ seq: 2, agent: "coordinator", text: "@w-share go", time: "2026-12-18T12:00:05Z", kind: "brief" }),
      JSON.stringify({ seq: 3, agent: "coordinator", text: "@w-branch go", time: "2026-12-18T12:00:05Z", kind: "brief" })
    ].join("\n") + "\n"
  );
  for (const sid of [swInheritId, swShareId, swBranchId]) {
    fs.mkdirSync(path.join(brainRoot, sid, ".system_generated", "logs"), { recursive: true });
    fs.writeFileSync(
      path.join(brainRoot, sid, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-18T12:00:05Z", content: "go" }) + "\n"
    );
  }

  const snap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx: v1Ctx });
  const byId = new Map(snap.agents.map((a) => [a.agentId, a]));

  const revAgent = byId.get(revSubId);
  assert.equal(revAgent.primaryModelLabel, "DeepSeek · deepseek-r1-v1 · high");
  assert.equal(revAgent.isReviewEngineModel, true);
  assert.equal(revAgent.model, "deepseek-r1-v1");
  assert.equal(revAgent.shellModel, "gemini-4-hydrogen-low");
  assert.equal(revAgent.workspaceMode, null);
  assert.equal(revAgent.workspaceLabel, null);
  assert.equal(revAgent.workspaceTooltip, null);
  assert.equal(revAgent.resultSummary, "[HIGH] Real HTTP timeout missing");

  const rescueAgent = byId.get(rescueSubId);
  assert.equal(rescueAgent.primaryModelLabel, "DeepSeek · deepseek-chat · medium");
  assert.equal(rescueAgent.isReviewEngineModel, true);
  assert.equal(rescueAgent.shellModel, "gemini-4-hydrogen-medium");
  assert.equal(rescueAgent.liveAction, "正在审查分析…");

  const normAgent = byId.get(normSubId);
  assert.equal(normAgent.primaryModelLabel, "gemini-4-neon-high");
  assert.equal(normAgent.isReviewEngineModel, false);
  assert.equal(normAgent.shellModel, null);
  assert.equal(normAgent.workspaceMode, null);
  assert.equal(normAgent.workspaceLabel, null);

  assert.equal(byId.get("w-inherit").workspaceMode, "inherit");
  assert.equal(byId.get("w-inherit").workspaceLabel, "共用主目录");
  assert.ok(byId.get("w-inherit").workspaceTooltip);
  assert.equal(byId.get("w-share").workspaceMode, "share");
  assert.equal(byId.get("w-share").workspaceLabel, "独立分支");
  assert.equal(byId.get("w-branch").workspaceMode, "branch");
  assert.equal(byId.get("w-branch").workspaceLabel, "隔离克隆");

  const detail = buildAgentDetail({ brainRoot, jobsRoot, conversationId: convId, agentId: revSubId });
  assert.equal(detail.primaryModelLabel, "DeepSeek · deepseek-r1-v1 · high");
  assert.equal(detail.isReviewEngineModel, true);
  assert.equal(detail.shellModel, "gemini-4-hydrogen-low");
  assert.equal(detail.workspaceLabel, null);
  assert.equal(detail.workspaceTooltip, null);

  // Route ETag invalidation when meta.json model/provider/effort/engine changes
  const snapFixed = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx: v1Ctx });
  writeMetaSameLen("deepseek-r1-v2", "xhigh", "codex_cli", "openrouter");
  const bumpedTime = new Date(Date.now() + 5000);
  fs.utimesSync(metaPath, bumpedTime, bumpedTime);
  const snapModelChanged = buildWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convId,
    etag: snapFixed.etag,
    ctx: v1Ctx
  });
  assert.equal(snapModelChanged.unchanged, undefined);
  assert.notEqual(snapModelChanged.etag, snapFixed.etag);
  assert.equal(snapModelChanged.agents.find((a) => a.agentId === revSubId).model, "deepseek-r1-v2");
  assert.equal(snapModelChanged.agents.find((a) => a.agentId === revSubId).actualEffort, "xhigh");
  assert.equal(snapModelChanged.agents.find((a) => a.agentId === revSubId).actualEngine, "codex_cli");

  // 3. codex-audit propagates full RuntimeContext & MY_WORKFLOW_READ_ROOTS to codex-runner.mjs
  const envRoot = makeTmpDir(t, "mw-audit-env-");
  const wfEnvDir = path.join(envRoot, "state");
  const planDir = path.join(envRoot, "plans");
  const planFile = path.join(planDir, "plan.md");
  const envCodexHome = path.join(envRoot, "codex-home");
  const envStoreDir = path.join(envRoot, "custom-store");
  const envBrainRoot = path.join(envRoot, "custom-brain");
  const envSettings = path.join(envRoot, "wf-settings.json");
  const envDump = path.join(envRoot, "captured-env.json");
  fs.mkdirSync(wfEnvDir, { recursive: true });
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(planFile, "# Env Plan\n");
  const envRunner = path.join(envRoot, "env-runner.mjs");
  fs.writeFileSync(
    envRunner,
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({
  CODEX_HOME: process.env.CODEX_HOME,
  MY_WORKFLOW_STORE_DIR: process.env.MY_WORKFLOW_STORE_DIR,
  MY_WORKFLOW_SETTINGS_PATH: process.env.MY_WORKFLOW_SETTINGS_PATH,
  MY_WORKFLOW_BRAIN_ROOT: process.env.MY_WORKFLOW_BRAIN_ROOT,
  MY_WORKFLOW_READ_ROOTS: JSON.parse(process.env.MY_WORKFLOW_READ_ROOTS || "[]")
}));
process.stdout.write("[codex task | session=sess-env]\\n\\nOK\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\\nVERDICT: PASS\\n");
`
  );
  const envRes = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", wfEnvDir, "--file", planFile],
    {
      env: {
        ...process.env,
        CODEX_HOME: envCodexHome,
        MY_WORKFLOW_STORE_DIR: envStoreDir,
        MY_WORKFLOW_SETTINGS_PATH: envSettings,
        MY_WORKFLOW_BRAIN_ROOT: envBrainRoot,
        MY_WORKFLOW_RUNNER_PATH: envRunner
      }
    }
  );
  assert.equal(envRes.code, 0, envRes.stderr);
  const captured = JSON.parse(fs.readFileSync(envDump, "utf8"));
  assert.equal(captured.CODEX_HOME, path.resolve(envCodexHome));
  assert.equal(captured.MY_WORKFLOW_STORE_DIR, path.resolve(envStoreDir));
  assert.equal(captured.MY_WORKFLOW_SETTINGS_PATH, path.resolve(envSettings));
  assert.equal(captured.MY_WORKFLOW_BRAIN_ROOT, path.resolve(envBrainRoot));
  assert.deepEqual(captured.MY_WORKFLOW_READ_ROOTS, [path.resolve(wfEnvDir), path.resolve(planDir)]);
});

test("v1.1.0 severity: canonical normalization, fail-closed analyzeReviewOutput, INVALID_SEVERITY_FORMAT & telemetry stripping", async (t) => {
  assert.deepEqual(CANONICAL_SEVERITIES, ["CRITICAL", "HIGH", "MEDIUM", "LOW"]);
  assert.deepEqual(BLOCKING_SEVERITIES, ["CRITICAL", "HIGH", "MEDIUM"]);
  assert.equal(normalizeSeverity("P0"), "CRITICAL");
  assert.equal(normalizeSeverity("blocker"), "CRITICAL");
  assert.equal(normalizeSeverity("p1"), "HIGH");
  assert.equal(normalizeSeverity("major"), "HIGH");
  assert.equal(normalizeSeverity("P2"), "MEDIUM");
  assert.equal(normalizeSeverity("warning"), "MEDIUM");
  assert.equal(normalizeSeverity("P3"), "LOW");
  assert.equal(normalizeSeverity("minor"), "LOW");
  assert.equal(normalizeSeverity("info"), "LOW");
  assert.equal(normalizeSeverity("unknown"), null);

  // Missing / malformed / duplicated / out-of-order SEVERITY_SUMMARY -> INVALID_SEVERITY_FORMAT
  assert.equal(analyzeReviewOutput("Body\nVERDICT: PASS\n").errorCode, "INVALID_SEVERITY_FORMAT");
  assert.equal(
    analyzeReviewOutput("SEVERITY_SUMMARY: CRITICAL=0 HIGH=nope MEDIUM=0 LOW=0\nVERDICT: PASS\n").errorCode,
    "INVALID_SEVERITY_FORMAT"
  );
  assert.equal(
    analyzeReviewOutput(
      "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n"
    ).errorCode,
    "INVALID_SEVERITY_FORMAT"
  );
  assert.equal(
    analyzeReviewOutput("SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nTrailing prose\nVERDICT: PASS\n").errorCode,
    "INVALID_SEVERITY_FORMAT"
  );
  assert.equal(
    analyzeReviewOutput(`SEVERITY_SUMMARY: CRITICAL=${"9".repeat(400)} HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n`).errorCode,
    "INVALID_SEVERITY_FORMAT"
  );
  assert.equal(analyzeReviewOutput("SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\n").errorCode, "MISSING_VERDICT");

  // Fenced code blocks ignored; fake summary/verdict inside fences do not trigger duplication
  const fencedOk = analyzeReviewOutput(
    [
      "[my-workflow | mode=plan | round=1/5 | policy=converge_5 | verdict=PASS | next=FINALIZE_NOW | baseline=none | severity=C0/H0/M0/L1]",
      "[codex task | model=gpt-6.2-sol | session=s1]",
      "",
      "```markdown",
      "- [CRITICAL] Fake finding inside fence",
      "SEVERITY_SUMMARY: CRITICAL=9 HIGH=9 MEDIUM=9 LOW=9",
      "VERDICT: REVISE",
      "```",
      "- [LOW] Minor naming polish",
      "",
      "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=1",
      "",
      "VERDICT: PASS"
    ].join("\n")
  );
  assert.equal(fencedOk.ok, true);
  assert.equal(fencedOk.verdict, "PASS");
  assert.deepEqual(fencedOk.counts, { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1 });
  assert.equal(fencedOk.blockingCount, 0);

  // Fail-closed: PASS with blocking finding line or summary > 0 forces REVISE; REVISE with 0s is NEVER promoted to PASS
  const failClosedFromLine = analyzeReviewOutput(
    "- [HIGH] Unchecked boundary\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n"
  );
  assert.equal(failClosedFromLine.ok, true);
  assert.equal(failClosedFromLine.rawVerdict, "PASS");
  assert.equal(failClosedFromLine.verdict, "REVISE");
  assert.equal(failClosedFromLine.counts.HIGH, 1);

  const failClosedFromSummary = analyzeReviewOutput(
    "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=1 LOW=0\nVERDICT: PASS\n"
  );
  assert.equal(failClosedFromSummary.verdict, "REVISE");

  const neverPromoteRevise = analyzeReviewOutput(
    "All clear.\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: REVISE\n"
  );
  assert.equal(neverPromoteRevise.verdict, "REVISE");

  // CLI rejects INVALID_SEVERITY_FORMAT without advancing round or committing review
  const dir = makeTmpDir(t, "mw-sev-cli-");
  const stateDir = path.join(dir, "workflow");
  const codexHome = path.join(dir, "codex-home");
  const settingsPath = path.join(dir, "settings.json");
  const planPath = path.join(stateDir, "plan.md");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(planPath, "# Plan\n");
  const badSevRunner = path.join(dir, "bad-sev-runner.mjs");
  fs.writeFileSync(
    badSevRunner,
    'process.stdout.write("[codex task | session=sess-badsev]\\n\\nMissing summary.\\nVERDICT: PASS\\n");\n'
  );
  const badSevRes = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath],
    {
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        MY_WORKFLOW_SETTINGS_PATH: settingsPath,
        MY_WORKFLOW_RUNNER_PATH: badSevRunner
      }
    }
  );
  assert.equal(badSevRes.code, 1);
  assert.match(badSevRes.stderr, /INVALID_SEVERITY_FORMAT/);
  assert.equal(readState(stateDir).planRound, 0);
  assert.equal(readState(stateDir).reviews.length, 0);

  // telemetry parseReviewInsights strips SEVERITY_SUMMARY, parses severity/escalation meta, normalizes tiers
  const parsed = parseReviewInsights(
    [
      "[my-workflow | mode=plan | round=5/5 | policy=converge_5 | verdict=REVISE | next=FINALIZE_NOW | baseline=abc | severity=C1/H2/M0/L1 | escalation=CONFIRM_WITH_USER]",
      "[codex task | provider=ChatGPT | model=gpt-6.2-sol | effort=high]",
      "",
      "- [P0] State race",
      "- [INFO] Minor wording",
      "",
      "SEVERITY_SUMMARY: CRITICAL=1 HIGH=2 MEDIUM=0 LOW=1",
      "VERDICT: REVISE"
    ].join("\n")
  );
  assert.equal(parsed.meta.severity, "C1/H2/M0/L1");
  assert.equal(parsed.meta.escalation, "CONFIRM_WITH_USER");
  assert.equal(parsed.cleanBody.includes("SEVERITY_SUMMARY"), false);
  assert.equal(parsed.leadSummary.includes("SEVERITY_SUMMARY"), false);
  assert.deepEqual(parsed.findings, [
    { severity: "CRITICAL", title: "State race" },
    { severity: "LOW", title: "Minor wording" }
  ]);
});

test("v1.1.0 workflow: 5-round convergence, phase-frozen activePolicies, escalation gates, orphan cleanup, and MCP schema", async (t) => {
  assert.deepEqual(REVIEW_POLICIES, ["converge_5", "converge_3", "pass_early", "strict_2", "quick_1"]);
  assert.equal(POLICY_SPECS.converge_5.maxRounds, 5);
  assert.equal(POLICY_SPECS.converge_3.maxRounds, 3);

  const dir = makeTmpDir(t, "mw-v11-wf-");
  const stateDir = path.join(dir, "workflow");
  const codexHome = path.join(dir, "codex-home");
  const codexStore = path.join(codexHome, "antigravity-plugin");
  const settingsPath = path.join(dir, "settings.json");
  const brainRoot = path.join(dir, "brain");
  const planPath = path.join(stateDir, "plan.md");
  fs.mkdirSync(path.join(stateDir, "reviews"), { recursive: true });
  fs.mkdirSync(codexStore, { recursive: true });
  fs.writeFileSync(planPath, "# 5-Round Plan\n");

  const wfCtx = { storeDir: codexStore, workflowSettingsPath: settingsPath, brainRoot };
  await saveWorkflowSettings({ reviewPolicies: { plan: "converge_5", code: "converge_3" } }, wfCtx);

  const mockRunner = path.join(dir, "runner-v11.mjs");
  fs.writeFileSync(
    mockRunner,
    `import fs from "node:fs";
import path from "node:path";
const jobsRoot = process.env.TEST_JOBS_ROOT;
const verdictMode = process.env.MOCK_VERDICT || "REVISE";
const roundTag = process.env.MOCK_TAG || "r";
const jobIdIdx = process.argv.indexOf("--job-id");
const jobId = jobIdIdx >= 0 && process.argv[jobIdIdx + 1] ? process.argv[jobIdIdx + 1] : ("task-" + process.pid + "-" + roundTag);
const jDir = path.join(jobsRoot, jobId);
fs.mkdirSync(jDir, { recursive: true });
const line = verdictMode === "PASS"
  ? "Looks solid.\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\\nVERDICT: PASS\\n"
  : "- [HIGH] Issue in " + roundTag + "\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=1 MEDIUM=0 LOW=0\\nVERDICT: REVISE\\n";
fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({
  id: jobId, kind: "task", status: "completed", phase: "done", pid: process.pid,
  cwd: process.cwd(), providerId: "chatgpt", providerLabel: "ChatGPT", engine: "codex_cli",
  model: "gpt-6.2-sol", effort: "high", sessionId: "sess-5r",
  createdAt: new Date().toISOString(), finishedAt: new Date().toISOString()
}));
process.stdout.write("[codex task | session=sess-5r]\\n\\n" + line);
`
  );

  const jobsRoot = path.join(codexStore, "jobs");
  fs.mkdirSync(jobsRoot, { recursive: true });
  const envBase = {
    ...process.env,
    CODEX_HOME: codexHome,
    MY_WORKFLOW_STORE_DIR: codexStore,
    MY_WORKFLOW_SETTINGS_PATH: settingsPath,
    MY_WORKFLOW_BRAIN_ROOT: brainRoot,
    MY_WORKFLOW_RUNNER_PATH: mockRunner,
    TEST_JOBS_ROOT: jobsRoot
  };

  // Orphaned .tmp-* and .bak.* cleaned by beginAudit when zero audits are running
  const orphanTmp = path.join(stateDir, "reviews", ".tmp-orphan-123.md");
  const orphanBak = path.join(stateDir, "reviews", "plan-round-1.md.bak.dead");
  fs.writeFileSync(orphanTmp, "junk");
  fs.writeFileSync(orphanBak, "junk");

  // Run Plan R1 (REVISE) under converge_5 -> freezes activePolicies.plan = "converge_5"
  const p1 = await runNode([AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath], {
    env: { ...envBase, MOCK_VERDICT: "REVISE", MOCK_TAG: "p1" }
  });
  assert.equal(p1.code, 0, p1.stderr);
  assert.match(p1.stdout, /round=1\/5 \| policy=converge_5 \| verdict=REVISE \| next=RUN_ROUND_2 \| baseline=(?:none|[0-9a-f]{40}) \| severity=C0\/H1\/M0\/L0/);
  assert.equal(fs.existsSync(orphanTmp), false);
  assert.equal(fs.existsSync(orphanBak), false);
  assert.equal(readState(stateDir).activePolicies.plan, "converge_5");

  // Mutate global settings mid-phase to quick_1 -> phase-frozen converge_5 MUST still govern R2..R5!
  await saveWorkflowSettings({ reviewPolicies: { plan: "quick_1" } }, wfCtx);
  const p2Dry = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath, "--dry-run"],
    { env: envBase }
  );
  assert.equal(p2Dry.code, 0, p2Dry.stderr);
  const p2DryJson = JSON.parse(p2Dry.stdout);
  assert.equal(p2DryJson.policy, "converge_5");
  assert.equal(p2DryJson.maxPermitted, 5);
  assert.match(p2DryJson.prompt, /- \[CRITICAL\]/);
  assert.match(p2DryJson.prompt, /Round 1 critiques/);

  // Run Plan R2..R5 all REVISE -> R5 emits escalation=CONFIRM_WITH_USER
  for (const r of [2, 3, 4, 5]) {
    const res = await runNode([AUDIT_SCRIPT, "plan", "--round", String(r), "--state-dir", stateDir, "--file", planPath], {
      env: { ...envBase, MOCK_VERDICT: "REVISE", MOCK_TAG: `p${r}` }
    });
    assert.equal(res.code, 0, res.stderr);
    if (r < 5) {
      assert.match(res.stdout, new RegExp(`round=${r}/5 \\| policy=converge_5 \\| verdict=REVISE \\| next=RUN_ROUND_${r + 1}`));
    } else {
      assert.match(res.stdout, /round=5\/5 \| policy=converge_5 \| verdict=REVISE \| next=FINALIZE_NOW .* \| escalation=CONFIRM_WITH_USER/);
    }
  }
  const afterP5 = readState(stateDir);
  assert.equal(afterP5.planRound, 5);
  assert.equal(afterP5.planParentJobId, afterP5.reviews[4].jobId);
  assert.equal(afterP5.planParentJobId.startsWith("task-"), true);
  assert.deepEqual(afterP5.reviews[4].severityCounts, { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0 });

  // Escalation gate blocks code audit and plan_final step without --confirm-disagreements
  const blockedCode = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "1", "--state-dir", stateDir, "--plan", planPath],
    { env: envBase }
  );
  assert.equal(blockedCode.code, 1);
  assert.match(blockedCode.stderr, /PLAN_ESCALATION_CONFIRM_REQUIRED/);

  const blockedFinal = await runNode(
    [AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "plan_final"],
    { env: envBase }
  );
  assert.equal(blockedFinal.code, 1);
  assert.match(blockedFinal.stderr, /PLAN_ESCALATION_CONFIRM_REQUIRED/);

  const blockedFinalFalse = await runNode(
    [AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "plan_final", "--confirm-disagreements=false"],
    { env: envBase }
  );
  assert.equal(blockedFinalFalse.code, 1);
  assert.match(blockedFinalFalse.stderr, /PLAN_ESCALATION_CONFIRM_REQUIRED/);

  const badBoolFlag = await runNode(
    [AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "plan_final", "--confirm-disagreements=maybe"],
    { env: envBase }
  );
  assert.equal(badBoolFlag.code, 1);
  assert.match(badBoolFlag.stderr, /Invalid boolean value/);

  // Confirming disagreements unlocks plan_final and persists escalatedConfirmed: true
  const confirmedFinal = await runNode(
    [AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "plan_final", "--confirm-disagreements"],
    { env: envBase }
  );
  assert.equal(confirmedFinal.code, 0, confirmedFinal.stderr);
  assert.equal(readState(stateDir).finalizedPhases.plan.escalatedConfirmed, true);

  // Dead audit reconciliation + orphaned review cleanup in one recordStep call
  fs.writeFileSync(
    path.join(stateDir, "reviews", ".tmp-dead-step-cleanup.md"),
    "stale"
  );
  const deadState = readState(stateDir);
  deadState.activeAudits["code:9"] = {
    runId: "dead-run",
    auditPid: 999999,
    runnerPid: null,
    mode: "code",
    round: 9,
    status: "running",
    startedAt: new Date().toISOString()
  };
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify(deadState, null, 2));
  await runNode([AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "swarm_coding"], { env: envBase });
  await recordStep(stateDir, { stage: "code_gemini_init", note: "Reconcile dead audit" });
  assert.equal(fs.existsSync(path.join(stateDir, "reviews", ".tmp-dead-step-cleanup.md")), false);
  assert.equal(readState(stateDir).activeAudits["code:9"].status, "interrupted");

  // Code phase under converge_3: R1..R3 all REVISE -> escalation=GEMINI_FINALIZE_AND_DISCLOSE
  for (const r of [1, 2, 3]) {
    const res = await runNode([AUDIT_SCRIPT, "code", "--round", String(r), "--state-dir", stateDir, "--plan", planPath], {
      env: { ...envBase, MOCK_VERDICT: "REVISE", MOCK_TAG: `c${r}` }
    });
    assert.equal(res.code, 0, res.stderr);
    if (r === 3) {
      assert.match(res.stdout, /round=3\/3 \| policy=converge_3 \| verdict=REVISE \| next=FINALIZE_NOW .* \| escalation=GEMINI_FINALIZE_AND_DISCLOSE/);
    }
  }
  const blockedDone = await runNode([AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "done"], { env: envBase });
  assert.equal(blockedDone.code, 1);
  assert.match(blockedDone.stderr, /GEMINI_FINALIZE_AND_DISCLOSE/);

  const geminiFinal = await runNode(
    [AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "code_gemini_final"],
    { env: envBase }
  );
  assert.equal(geminiFinal.code, 0, geminiFinal.stderr);
  const doneOk = await runNode([AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "done"], { env: envBase });
  assert.equal(doneOk.code, 0, doneOk.stderr);

  // Reset clears activePolicies so the next run picks up quick_1
  const resetRes = await resetWorkflowState(stateDir, { note: "Reset after 5-round test" });
  assert.deepEqual(resetRes.state.activePolicies, {});
  assert.equal(evaluateReviewPhase(resetRes.state, "plan", "quick_1").maxPermitted, 1);

  // Legacy unfinished phase recovery: upgraded state.json without activePolicies recovers from plan-round-1.md header
  const legacyDir = makeTmpDir(t, "mw-v11-legacy-policy-");
  fs.mkdirSync(path.join(legacyDir, "reviews"), { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, "reviews", "plan-round-1.md"),
    "[my-workflow | mode=plan | round=1/5 | policy=converge_5 | verdict=REVISE | next=RUN_ROUND_2 | baseline=none]\n- [HIGH] Fix edge\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=1 MEDIUM=0 LOW=0\nVERDICT: REVISE\n"
  );
  fs.writeFileSync(
    path.join(legacyDir, "state.json"),
    JSON.stringify({
      activeStage: "plan_v2",
      planRound: 1,
      reviews: [{ key: "plan-round-1", mode: "plan", round: 1, file: "reviews/plan-round-1.md", verdict: "REVISE" }]
    })
  );
  const recovered = readState(legacyDir);
  assert.equal(recovered.activePolicies.plan, "converge_5");
  await saveWorkflowSettings({ reviewPolicies: { plan: "quick_1" } }, wfCtx);
  // Dashboard buildWorkflowSnapshot uses the same recovered phase policy rather than drifting to quick_1
  const legacyBrain = path.join(dir, "legacy-brain");
  const legacyConv = "66666666-6666-4666-8666-666666666666";
  const legacyConvWf = path.join(legacyBrain, legacyConv, "workflow");
  fs.mkdirSync(path.join(legacyConvWf, "reviews"), { recursive: true });
  fs.writeFileSync(
    path.join(legacyConvWf, "reviews", "plan-round-1.md"),
    "[my-workflow | mode=plan | round=1/5 | policy=converge_5 | verdict=REVISE | next=RUN_ROUND_2 | baseline=none]\n- [HIGH] Fix edge\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=1 MEDIUM=0 LOW=0\nVERDICT: REVISE\n"
  );
  fs.writeFileSync(
    path.join(legacyConvWf, "state.json"),
    JSON.stringify({
      activeStage: "plan_v2",
      planRound: 1,
      reviews: [{ key: "plan-round-1", mode: "plan", round: 1, file: "reviews/plan-round-1.md", verdict: "REVISE" }]
    })
  );
  const dashSnap = buildWorkflowSnapshot({
    brainRoot: legacyBrain,
    jobsRoot,
    conversationId: legacyConv,
    ctx: wfCtx
  });
  assert.equal(dashSnap.workflow.planMax, 5);
  assert.equal(dashSnap.workflow.planNextAction, "RUN_ROUND_2");

  await assert.rejects(
    () => recordStep(legacyDir, { stage: "plan_final", workflowSettings: { ...DEFAULT_WORKFLOW_SETTINGS, reviewPolicies: { plan: "quick_1", code: "converge_5" } } }),
    /ORDER_ERROR/
  );

  // MCP server accepts converge_5 & converge_3 in workflow_app_save_settings
  const htmlPath = path.join(dir, "panel.html");
  const settingsHtmlPath = path.join(dir, "settings.html");
  fs.writeFileSync(htmlPath, "<!doctype html><html><body>p</body></html>");
  fs.writeFileSync(settingsHtmlPath, "<!doctype html><html><body>s</body></html>");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      ...process.env,
      ANTIGRAVITY_APP_DATA_DIR: dir,
      MY_WORKFLOW_BRAIN_ROOT: brainRoot,
      CODEX_HOME: codexHome,
      MY_WORKFLOW_STORE_DIR: codexStore,
      MY_WORKFLOW_HTML_PATH: htmlPath,
      MY_WORKFLOW_SETTINGS_HTML_PATH: settingsHtmlPath,
      MY_WORKFLOW_SETTINGS_PATH: settingsPath
    }
  });
  const client = new Client({ name: "v11-mcp-client", version: "1.1.0" });
  await client.connect(transport);
  t.after(() => client.close());
  const saveConv3 = await client.callTool({
    name: "workflow_app_save_settings",
    arguments: { reviewPolicies: { plan: "converge_3", code: "converge_5" } }
  });
  assert.equal(saveConv3.isError, undefined);
  assert.equal(saveConv3.structuredContent.settings.reviewPolicies.plan, "converge_3");
  assert.equal(saveConv3.structuredContent.settings.reviewPolicies.code, "converge_5");
});

test("v1.2.0 policy labels, global strict_2 normalization, swarm catalog/validator, coding route, locked save & multi-slice gate", async (t) => {
  const dir = makeTmpDir(t, "mw-v12-");
  const codexHome = path.join(dir, "codex-home");
  const storeDir = path.join(codexHome, "antigravity-plugin");
  const settingsPath = path.join(dir, "data", "settings.json");
  const missingBrain = path.join(dir, "nonexistent-brain");
  const ctx = { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot: missingBrain };
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  // 1. Policy exports & historical preservation
  assert.deepEqual(SELECTABLE_REVIEW_POLICIES, ["converge_5", "converge_3", "pass_early", "quick_1"]);
  assert.equal(POLICY_LABELS.pass_early, "2轮智能收敛");
  assert.equal(POLICY_LABELS.strict_2, "2轮强制跑满（旧）");
  assert.equal(POLICY_SPECS.strict_2.earlyPass, false);

  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      version: 1,
      reviewPolicies: { plan: "strict_2", code: "strict_2" },
      swarm: { workerModel: "inherit" },
      codexOverrides: {
        plan: { provider: "follow", model: "follow", effort: "follow" },
        code: { provider: "follow", model: "follow", effort: "follow" }
      }
    })
  );
  const normalizedGlobal = readWorkflowSettings(ctx);
  assert.equal(normalizedGlobal.reviewPolicies.plan, "pass_early");
  assert.equal(normalizedGlobal.reviewPolicies.code, "pass_early");

  // Historical state keeps strict_2 intact
  const histState = normalizeState({
    activePolicies: { plan: "strict_2" },
    finalizedPhases: { plan: { round: 2, maxDisplay: 2, policy: "strict_2", finalizedAt: "2026-01-01T00:00:00Z" } }
  });
  assert.equal(histState.activePolicies.plan, "strict_2");
  assert.equal(histState.finalizedPhases.plan.policy, "strict_2");

  // 2. parseExternalCodingSpec & widened validateSwarmWorkerModel
  assert.equal(parseExternalCodingSpec("gemini-4-neon-high"), null);
  assert.deepEqual(parseExternalCodingSpec("provider:ds/deepseek-chat"), {
    valid: true,
    providerId: "ds",
    modelAlias: "deepseek-chat"
  });
  assert.equal(parseExternalCodingSpec("provider:ds/follow").valid, false);
  assert.equal(parseExternalCodingSpec("provider:/chat").valid, false);
  assert.equal(parseExternalCodingSpec("provider:bad!id/chat").valid, false);

  assert.equal(isValidSwarmWorkerModel("inherit"), true);
  assert.equal(isValidSwarmWorkerModel("gemini-pro-orchestrator-neon"), true);
  assert.equal(isValidSwarmWorkerModel("gemini-helium-high"), true);
  assert.equal(isValidSwarmWorkerModel("claude-opus-5-5-high"), true);
  assert.equal(isValidSwarmWorkerModel("claude-sonnet-5-5-high"), true);
  assert.equal(isValidSwarmWorkerModel("Orchestrator (Neon)"), true);
  assert.equal(isValidSwarmWorkerModel("provider:ds/chat"), true);
  assert.equal(isValidSwarmWorkerModel("coordinator"), false);
  assert.equal(isValidSwarmWorkerModel("coordinator-1"), false);
  assert.equal(isValidSwarmWorkerModel("all"), false);
  assert.equal(isValidSwarmWorkerModel("bad  double"), false);
  assert.ok(SWARM_PRESET_GROUPS.length >= 7);
  assert.ok(SWARM_PRESET_MODELS.includes("gemini-pro-orchestrator-neon"));
  assert.ok(SWARM_PRESET_MODELS.includes("gemini-pro-orchestrator"));
  assert.ok(SWARM_PRESET_MODELS.includes("gemini-helium-high"));
  assert.ok(SWARM_PRESET_MODELS.includes("claude-opus-5-5-high"));
  assert.ok(SWARM_PRESET_MODELS.includes("claude-sonnet-5-5-high"));

  // 3. readSwarmCatalog never returns early when brainRoot is missing & appends external providers
  fs.writeFileSync(
    path.join(storeDir, "providers.json"),
    JSON.stringify({
      version: 2,
      defaultProvider: "chatgpt",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" },
        {
          id: "ds",
          label: "DeepSeek",
          auth: "api_key",
          baseUrl: "https://api.deepseek.com/v1",
          wireApi: "chat",
          models: [
            { alias: "ds-fast", id: "deepseek-chat", efforts: ["low", "xhigh"], effort: "low" },
            { alias: "ds-deep", id: "deepseek-v4-pro", efforts: ["low", "high", "max"], effort: "high" }
          ]
        }
      ]
    })
  );
  const swarmCat = readSwarmCatalog(ctx);
  assert.ok(swarmCat.models.some((m) => m.id === "gemini-helium-high"));
  assert.ok(swarmCat.models.some((m) => m.id === "gemini-pro-orchestrator" && m.label === "Orchestrator (Carbon)"));
  assert.ok(swarmCat.models.some((m) => m.id === "provider:ds/ds-deep" && m.source === "external"));

  // 4. resolveEffectiveCodingRoute complete contract + locked save validation + returnSnapshot
  const inheritRoute = resolveEffectiveCodingRoute({ workflowSettings: DEFAULT_WORKFLOW_SETTINGS, ctx });
  assert.equal(inheritRoute.ok, true);
  assert.equal(inheritRoute.kind, "inherit");
  assert.equal(inheritRoute.engine, "native_swarm");
  assert.equal(inheritRoute.runnerArgs, null);

  const extRoute = resolveEffectiveCodingRoute({
    workflowSettings: { ...DEFAULT_WORKFLOW_SETTINGS, swarm: { workerModel: "provider:ds/ds-deep", workerEffort: "max" } },
    ctx
  });
  assert.equal(extRoute.ok, true);
  assert.equal(extRoute.kind, "external_provider");
  assert.equal(extRoute.engine, "native_http_chat");
  assert.equal(extRoute.effort, "max");
  assert.ok(extRoute.runnerArgs.includes("--expect-provider-id"));
  assert.ok(extRoute.runnerArgs.includes("--expect-model-id"));
  assert.ok(extRoute.runnerArgs.includes("--expect-base-url"));
  assert.ok(extRoute.runnerArgs.includes("--expect-engine"));
  assert.ok(extRoute.runnerArgs.includes("--expect-effort"));

  const missingProvRoute = resolveEffectiveCodingRoute({
    workflowSettings: { ...DEFAULT_WORKFLOW_SETTINGS, swarm: { workerModel: "provider:ghost/m1" } },
    ctx
  });
  assert.equal(missingProvRoute.ok, false);
  assert.equal(missingProvRoute.errorCode, "INVALID_CODING_PROVIDER");

  const missingModelRoute = resolveEffectiveCodingRoute({
    workflowSettings: { ...DEFAULT_WORKFLOW_SETTINGS, swarm: { workerModel: "provider:ds/nonexistent" } },
    ctx
  });
  assert.equal(missingModelRoute.ok, false);
  assert.equal(missingModelRoute.errorCode, "INVALID_CODING_MODEL");

  // Locked save rejects invalid external provider route without writing settings.json
  await assert.rejects(
    () => saveWorkflowSettings({ swarm: { workerModel: "provider:ghost/m1" } }, ctx),
    (err) => err.code === "INVALID_CODING_PROVIDER"
  );
  assert.equal(readWorkflowSettings(ctx).swarm.workerModel, "inherit");

  const snap = await saveWorkflowSettings(
    { swarm: { workerModel: "provider:ds/ds-deep", workerEffort: "max" } },
    ctx,
    { returnSnapshot: true }
  );
  assert.equal(snap.settings.swarm.workerModel, "provider:ds/ds-deep");
  assert.equal(buildSettingsPayload({ ctx, ...snap }).resolvedPreview.coding.effort, "max");

  // 5. Multi-slice persisted coding gate in recordStep & validateAuditEligibility
  const stateDir = path.join(dir, "wf");
  fs.mkdirSync(path.join(stateDir, "reviews"), { recursive: true });
  await beginAudit(stateDir, {
    mode: "plan",
    round: 1,
    runId: "v12-plan-r1",
    policy: "converge_5",
    route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" }
  });
  const tmpRev = path.join(stateDir, "reviews", ".tmp-v12-r1.md");
  fs.writeFileSync(tmpRev, "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n");
  await finishAudit(stateDir, {
    key: "plan:1",
    runId: "v12-plan-r1",
    mode: "plan",
    round: 1,
    exitCode: 0,
    stagedReviewPath: tmpRev,
    verdict: "PASS"
  });

  const initialized = await initCodingPhase(stateDir, {
    kind: "external_provider",
    routeIdentity: {
      providerId: "ds",
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "chat",
      engine: "native_http_chat",
      model: "deepseek-v4-pro",
      modelAlias: "ds-deep",
      effort: "max"
    },
    slices: ["alpha", "beta"],
    workflowSettings: snap.settings
  });
  assert.deepEqual(Object.keys(initialized.codingPhase.slices), ["alpha", "beta"]);

  // Gate rejects advancing to Step 5/6 and rejects code audit eligibility
  await assert.rejects(
    () => recordStep(stateDir, { stage: "code_gemini_init", workflowSettings: snap.settings }),
    (err) => err.code === "CODING_GATE_ERROR"
  );
  assert.throws(
    () => validateAuditEligibility(readState(stateDir), { mode: "code", round: 1, policy: "converge_5", planPolicy: "converge_5" }),
    (err) => err.code === "CODING_GATE_ERROR"
  );

  // Passing only slice alpha still rejects (beta pending)
  const runAt = initialized.codingPhase.runStartedAt;
  const writeMockCodingJob = (jobId, sliceId, allowedFiles, receiptRunAt = runAt) => {
    const jobDir = path.join(storeDir, "jobs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(
      path.join(jobDir, "meta.json"),
      JSON.stringify({
        id: jobId,
        kind: "task",
        providerId: "ds",
        baseUrl: "https://api.deepseek.com/v1",
        engine: "native_http_chat",
        model: "deepseek-v4-pro",
        effort: "max",
        status: "completed",
        exitCode: 0,
        createdAt: new Date(Date.now() + 1000).toISOString(),
        integrationReceipt: {
          runStartedAt: receiptRunAt,
          sliceId,
          allowedFiles,
          jobId,
          integratedAt: new Date().toISOString()
        }
      })
    );
  };
  writeMockCodingJob("job-alpha", "alpha", ["a.js"]);
  writeMockCodingJob("job-beta-bad", "beta", ["b.js"], "wrong-run");
  writeMockCodingJob("job-beta", "beta", ["b.js"]);

  // Omitted ctx is strictly rejected (no bypass)
  await assert.rejects(
    () =>
      recordCodingSliceResult(stateDir, {
        sliceId: "alpha",
        result: "passed",
        jobId: "job-alpha",
        integrationReceipt: { runStartedAt: runAt, sliceId: "alpha", allowedFiles: ["a.js"], jobId: "job-alpha", integratedAt: new Date().toISOString() }
      }),
    (err) => err.code === "CODING_GATE_ERROR"
  );

  await recordCodingSliceResult(stateDir, {
    sliceId: "alpha",
    result: "passed",
    jobId: "job-alpha",
    ctx: { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot: missingBrain }
  });
  await assert.rejects(
    () => recordStep(stateDir, { stage: "code_gemini_init", workflowSettings: snap.settings, ctx: { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot: missingBrain } }),
    (err) => err.code === "CODING_GATE_ERROR"
  );

  // Passing beta with mismatched receipt is rejected immediately under lock
  await assert.rejects(
    () =>
      recordCodingSliceResult(stateDir, {
        sliceId: "beta",
        result: "passed",
        jobId: "job-beta-bad",
        ctx: { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot: missingBrain }
      }),
    (err) => err.code === "CODING_GATE_ERROR"
  );

  // Passing beta with valid matching receipt unlocks Step 5
  await recordCodingSliceResult(stateDir, {
    sliceId: "beta",
    result: "passed",
    jobId: "job-beta",
    ctx: { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot: missingBrain }
  });
  const step5 = await recordStep(stateDir, {
    stage: "code_gemini_init",
    workflowSettings: snap.settings,
    ctx: { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot: missingBrain }
  });
  assert.equal(step5.activeStage, "code_gemini_init");

  // Block skipping Step 4 directly from plan_final when codingPhase is uninitialized
  const skipStateDir = makeTmpDir(t, "mw-v12-skip-step4-");
  await beginAudit(skipStateDir, {
    mode: "plan",
    round: 1,
    runId: "skip-r1",
    policy: "converge_5",
    route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" }
  });
  const skipTmpRev = path.join(skipStateDir, "reviews", ".tmp-skip.md");
  fs.mkdirSync(path.dirname(skipTmpRev), { recursive: true });
  fs.writeFileSync(skipTmpRev, "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n");
  await finishAudit(skipStateDir, {
    key: "plan:1",
    runId: "skip-r1",
    mode: "plan",
    round: 1,
    exitCode: 0,
    stagedReviewPath: skipTmpRev,
    verdict: "PASS"
  });
  await recordStep(skipStateDir, { stage: "plan_final", workflowSettings: snap.settings });
  await assert.rejects(
    () => recordStep(skipStateDir, { stage: "code_gemini_init", workflowSettings: snap.settings }),
    (err) => err.code === "CODING_GATE_ERROR"
  );

  // Reset clears codingPhase
  const resetRes = await resetWorkflowState(stateDir);
  assert.equal(resetRes.state.codingPhase.kind, null);
  assert.deepEqual(resetRes.state.codingPhase.slices, {});

  // 6. CLI codex-audit.mjs step --stage swarm_coding emits codingRoute & fails fast on invalid coding route
  const cliEnv = {
    ...process.env,
    CODEX_HOME: codexHome,
    MY_WORKFLOW_STORE_DIR: storeDir,
    MY_WORKFLOW_SETTINGS_PATH: settingsPath,
    MY_WORKFLOW_BRAIN_ROOT: missingBrain
  };
  await beginAudit(stateDir, {
    mode: "plan",
    round: 1,
    runId: "v12-cli-r1",
    policy: "converge_5",
    route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" }
  });
  const cliTmpRev = path.join(stateDir, "reviews", ".tmp-v12-cli.md");
  fs.mkdirSync(path.dirname(cliTmpRev), { recursive: true });
  fs.writeFileSync(cliTmpRev, "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n");
  await finishAudit(stateDir, {
    key: "plan:1",
    runId: "v12-cli-r1",
    mode: "plan",
    round: 1,
    exitCode: 0,
    stagedReviewPath: cliTmpRev,
    verdict: "PASS"
  });
  const cliStep = await runNode(
    [AUDIT_SCRIPT, "step", "--state-dir", stateDir, "--stage", "swarm_coding", "--slices", "s1,s2"],
    { env: cliEnv }
  );
  assert.equal(cliStep.code, 0, cliStep.stderr);
  const cliJson = JSON.parse(cliStep.stdout);
  assert.equal(cliJson.codingRoute.ok, true);
  assert.equal(cliJson.codingRoute.kind, "external_provider");
  assert.equal(cliJson.codingRoute.providerId, "ds");
  assert.deepEqual(Object.keys(cliJson.codingPhase.slices), ["s1", "s2"]);
});

test("v2.0.0 canonical native families, model-capabilities, DSH efforts[], nullable --expect-effort none & MCP save_provider", async (t) => {
  const root = makeTmpDir(t, "mw-v20-panel-");
  const codexHome = path.join(root, "codex-home");
  const storeDir = path.join(root, "store");
  const settingsPath = path.join(root, "data", "settings.json");
  const brainRoot = path.join(root, "brain");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.mkdirSync(brainRoot, { recursive: true });

  // Version bump across manifests
  assert.equal(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8")).version, "3.3.0");
  assert.equal(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8")).version, "3.3.0");
  assert.equal(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package-lock.json"), "utf8")).version, "3.3.0");
  assert.equal(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package-lock.json"), "utf8")).packages[""].version, "3.3.0");

  // Single canonical native families drive SWARM_PRESET_GROUPS / SWARM_PRESET_MODELS (7 groups: Helium, Hydrogen, Neon, Carbon, Opus 5.5, Sonnet 5.5, Orchestrator/fixed)
  assert.equal(SWARM_NATIVE_FAMILIES.length, 7);
  assert.deepEqual(
    SWARM_PRESET_MODELS,
    SWARM_PRESET_GROUPS.flatMap((g) => g.models)
  );
  assert.ok(SWARM_PRESET_MODELS.includes("gemini-helium-high"));
  assert.ok(SWARM_PRESET_MODELS.includes("claude-opus-5-5-high"));
  assert.ok(SWARM_PRESET_MODELS.includes("claude-sonnet-5-5-high"));
  assert.ok(SWARM_PRESET_MODELS.includes("gemini-pro-orchestrator"));
  assert.ok(SWARM_PRESET_MODELS.includes("gemini-pro-orchestrator-neon"));
  assert.equal(SWARM_PRESET_MODELS.includes("gemini-4-helium-high"), false);

  // Legacy native slug canonicalization in normalizeWorkflowSettings
  const canonHelium = normalizeWorkflowSettings({
    ...DEFAULT_WORKFLOW_SETTINGS,
    swarm: { workerModel: "gemini-4-helium-high", workerEffort: "max" }
  });
  assert.equal(canonHelium.swarm.workerModel, "gemini-helium-high");
  assert.equal(canonHelium.swarm.workerEffort, "follow");
  const canonOrch = normalizeWorkflowSettings({
    ...DEFAULT_WORKFLOW_SETTINGS,
    swarm: { workerModel: "Orchestrator (Carbon)" }
  });
  assert.equal(canonOrch.swarm.workerModel, "gemini-pro-orchestrator");
  const canonOrchNeon = normalizeWorkflowSettings({
    ...DEFAULT_WORKFLOW_SETTINGS,
    swarm: { workerModel: "Orchestrator (Neon)" }
  });
  assert.equal(canonOrchNeon.swarm.workerModel, "gemini-pro-orchestrator-neon");

  // Pure model-capabilities.mjs checks: resolveEndpointWireMapping vs resolveWireEffortForModel vs resolveLegacyHttpWireEffort
  assert.deepEqual(normalizeModelEfforts(["max", "low", "max", "HIGH"]), ["low", "high", "max"]);
  assert.throws(() => normalizeModelEfforts("high"));
  assert.throws(() => normalizeModelEfforts(["turbo"]));
  assert.deepEqual(
    getKnownEndpointCapabilities({ engine: "codex_cli", auth: "chatgpt_oauth", model: "gpt-6.3-astra" }).supportedEfforts,
    ["low", "medium", "high", "xhigh", "max"]
  );
  assert.equal(
    getKnownEndpointCapabilities({ engine: "codex_cli", auth: "api_key", baseUrl: "https://proxy.example.com/v1", model: "gpt-6.3-astra" }).known,
    false
  );
  assert.deepEqual(
    suggestModelEfforts({ engine: "native_http_chat", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-pro" }),
    ["low", "high", "max"]
  );
  assert.deepEqual(
    suggestModelEfforts({ engine: "native_http_chat", baseUrl: "https://custom.proxy/v1", model: "deepseek-v4-pro" }),
    []
  );
  assert.equal(
    resolveEndpointWireMapping({ engine: "native_http_chat", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-pro", effort: "medium" }),
    "high"
  );
  assert.equal(
    resolveEndpointWireMapping({ engine: "native_http_chat", baseUrl: "https://custom.proxy/v1", model: "my-model", effort: "medium" }),
    "medium"
  );
  // Execution-time resolver STRICTLY enforces modelEfforts membership even on known endpoints!
  assert.equal(
    resolveWireEffortForModel({ engine: "native_http_chat", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-pro", effort: "high", modelEfforts: [] }),
    null
  );
  assert.equal(
    resolveWireEffortForModel({ engine: "native_http_chat", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-pro", effort: "max", modelEfforts: ["low", "high"] }),
    null
  );
  assert.equal(
    resolveWireEffortForModel({ engine: "native_http_chat", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-v4-pro", effort: "max", modelEfforts: ["high", "max"] }),
    "xhigh"
  );
  // Legacy v1 detached job resolver returns null for unknown endpoints
  assert.equal(resolveLegacyHttpWireEffort("https://api.deepseek.com/v1", "deepseek-v4-pro", "medium"), "high");
  assert.equal(resolveLegacyHttpWireEffort("https://custom.proxy/v1", "deepseek-v4-pro", "high"), null);
  assert.equal(resolveLegacyHttpWireEffort("https://api.deepseek.com/v1", "deepseek-v4-pro", "follow"), null);
  assert.equal(resolveLegacyHttpWireEffort(null, "deepseek-v4-pro", "high"), null);
  // validateSelectableEfforts rejects un-mappable known-endpoint efforts
  assert.throws(
    () => validateSelectableEfforts({ engine: "native_http_chat", baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-5", efforts: ["low", "max"] }),
    /not supported/
  );
  assert.deepEqual(
    buildEffortWireMap({ engine: "native_http_chat", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-v4-pro", efforts: ["high", "max"] }),
    { high: "high", max: "xhigh" }
  );

  // Legacy v1.2.0 settings (without workerEffort) normalize cleanly & disk serialization omits "follow"
  const normLegacy = normalizeWorkflowSettings({
    version: 1,
    reviewPolicies: { plan: "converge_5", code: "converge_5" },
    swarm: { workerModel: "inherit" },
    codexOverrides: {
      plan: { provider: "follow", model: "follow", effort: "follow" },
      code: { provider: "follow", model: "follow", effort: "follow" }
    },
    updatedAt: null
  });
  assert.equal(normLegacy.swarm.workerEffort, "follow");
  assert.equal(Object.prototype.hasOwnProperty.call(serializeWorkflowSettingsForDisk(normLegacy).swarm, "workerEffort"), false);

  // v2 providers.json: single row per model, wireMap & efforts projected cleanly, nullable effort emits --expect-effort none
  fs.writeFileSync(
    path.join(storeDir, "providers.json"),
    JSON.stringify({
      version: 2,
      defaultProvider: "chatgpt",
      providers: [
        {
          id: "chatgpt",
          label: "ChatGPT",
          aliases: ["pro"],
          auth: "chatgpt_oauth",
          baseUrl: null,
          wireApi: null,
          models: [
            { alias: "sol", id: "gpt-6.2-sol", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" },
            { alias: "astra", id: "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" }
          ]
        },
        {
          id: "deepseek",
          label: "DeepSeek",
          aliases: ["ds"],
          auth: "api_key",
          baseUrl: "https://api.deepseek.com/v1",
          wireApi: "chat",
          models: [
            { alias: "v4pro", id: "deepseek-v4-pro", efforts: ["low", "high", "max"], effort: "high" }
          ]
        },
        {
          id: "custom-noeff",
          label: "Custom No Effort",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://custom.relay.example/v1",
          wireApi: "chat",
          models: [
            { alias: "relay-1", id: "custom-model", efforts: [], effort: null }
          ]
        }
      ]
    })
  );

  const ctx = { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot };
  const codexCat = readCodexCatalog(ctx);
  const swarmCat = readSwarmCatalog(ctx, { codexCatalog: codexCat });
  const v4Item = swarmCat.models.find((m) => m.id === "provider:deepseek/v4pro");
  assert.deepEqual(v4Item.efforts, ["low", "high", "max"]);
  assert.deepEqual(v4Item.supportedEfforts, ["low", "high", "max"]);
  assert.equal(v4Item.wireEffort, "high");
  assert.deepEqual(v4Item.wireMap, { low: "low", high: "high", max: "max" });

  // Custom model with efforts: [] emits null effort, omits --effort, emits --expect-effort none
  const noEffRoute = resolveEffectiveCodingRoute({
    workflowSettings: {
      ...DEFAULT_WORKFLOW_SETTINGS,
      swarm: { workerModel: "provider:custom-noeff/relay-1", workerEffort: "follow" }
    },
    codexCatalog: codexCat,
    ctx
  });
  assert.equal(noEffRoute.ok, true);
  assert.equal(noEffRoute.effort, null);
  assert.equal(noEffRoute.wireEffort, null);
  assert.equal(noEffRoute.runnerArgs.includes("--effort"), false);
  const expectIdx = noEffRoute.runnerArgs.indexOf("--expect-effort");
  assert.ok(expectIdx !== -1);
  assert.equal(noEffRoute.runnerArgs[expectIdx + 1], "none");

  // Unchecked effort rejected cleanly
  await assert.rejects(
    () => saveWorkflowSettings({ swarm: { workerModel: "provider:deepseek/v4pro", workerEffort: "medium" } }, ctx),
    (err) => err.code === "INVALID_CODING_EFFORT"
  );
  await assert.rejects(
    () => saveWorkflowSettings({ swarm: { workerModel: "provider:custom-noeff/relay-1", workerEffort: "high" } }, ctx),
    (err) => err.code === "INVALID_CODING_EFFORT"
  );

  // Real MCP RPC tests: version 2.0.0, workflow_app_save_provider accepts efforts: [], effort: null; rejects dup ID & un-mappable effort
  const htmlPath = path.join(root, "panel.html");
  const settingsHtmlPath = path.join(root, "settings.html");
  fs.writeFileSync(htmlPath, "<html>panel</html>");
  fs.writeFileSync(settingsHtmlPath, "<html>settings</html>");
  const client = new Client({ name: "v20-panel-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      MY_WORKFLOW_STORE_DIR: storeDir,
      MY_WORKFLOW_SETTINGS_PATH: settingsPath,
      MY_WORKFLOW_BRAIN_ROOT: brainRoot,
      MY_WORKFLOW_HTML_PATH: htmlPath,
      MY_WORKFLOW_SETTINGS_HTML_PATH: settingsHtmlPath
    }
  });
  await client.connect(transport);
  t.after(() => client.close());
  assert.equal(client.getServerVersion()?.version, "3.3.0");

  const toolList = await client.listTools();
  assert.equal(toolList.tools.length, 14);

  const saveRes = await client.callTool({
    name: "workflow_app_save_settings",
    arguments: { swarm: { workerModel: "provider:ds/v4pro", workerEffort: "low" } }
  });
  assert.equal(Boolean(saveRes.isError), false);
  assert.equal(saveRes.structuredContent.settings.swarm.workerModel, "provider:deepseek/v4pro");
  assert.equal(saveRes.structuredContent.settings.swarm.workerEffort, "low");

  const saveNoEffProv = await client.callTool({
    name: "workflow_app_save_provider",
    arguments: {
      id: "relay-empty",
      label: "Relay Empty",
      baseUrl: "https://relay.example.com/v1",
      wireApi: "chat",
      retryPolicy: "default",
      models: [{ alias: "m1", id: "model-1", efforts: [], effort: null }]
    }
  });
  assert.equal(Boolean(saveNoEffProv.isError), false);
  assert.equal(saveNoEffProv.structuredContent.id, "relay-empty");

  const dupIdRes = await client.callTool({
    name: "workflow_app_save_provider",
    arguments: {
      id: "relay-dup",
      label: "Relay Dup",
      baseUrl: "https://relay.example.com/v1",
      wireApi: "chat",
      retryPolicy: "default",
      models: [
        { alias: "a1", id: "same-id", efforts: ["high"], effort: "high" },
        { alias: "a2", id: "same-id", efforts: ["low"], effort: "low" }
      ]
    }
  });
  assert.equal(dupIdRes.isError, true);

  const unmappableRes = await client.callTool({
    name: "workflow_app_save_provider",
    arguments: {
      id: "or-bad",
      label: "OR Bad",
      baseUrl: "https://openrouter.ai/api/v1",
      wireApi: "chat",
      retryPolicy: "default",
      models: [{ alias: "gpt5", id: "openai/gpt-5", efforts: ["low", "max"], effort: "low" }]
    }
  });
  assert.equal(unmappableRes.isError, true);
});

test("v2.1.0 .gitattributes, severity rubric, UNINSPECTED_REVIEW 4-state commit gate & lock-safe setModelEffort RPC", async (t) => {
  // 1. .gitattributes rules (enforced in Git checkouts / CI; excluded from runtime sync bundles)
  if (fs.existsSync(path.join(PLUGIN_ROOT, ".git"))) {
    const gitattrs = fs.readFileSync(path.join(PLUGIN_ROOT, ".gitattributes"), "utf8");
    assert.match(gitattrs, /^\* text=auto eol=lf$/m);
    assert.match(gitattrs, /^\*\.png binary$/m);
    assert.match(gitattrs, /^\*\.svg text eol=lf$/m);
  }

  // 2. Canonical 4-tier rubric & blocker-safe Round 2+ anti-inflation rules (Git-agnostic)
  const root = makeTmpDir(t, "mw-v21-audit-");
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  const storeDir = path.join(root, "store");
  const codexHome = path.join(root, "codex-home");
  const settingsPath = path.join(root, "data", "settings.json");
  const brainRoot = path.join(root, "brain");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(path.join(ws, "src", "app.js"), "export const answer = 42;\n", "utf8");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.mkdirSync(brainRoot, { recursive: true });
  const planFile = path.join(stateDir, "plan.md");
  fs.writeFileSync(planFile, "# Plan\nShip v2.1.0 cleanly.\n", "utf8");

  for (const prompt of [
    buildPlanPrompt(1, planFile),
    buildPlanPrompt(2, planFile),
    buildCodePrompt(1, planFile, { isGit: false, baselineSha: null }, "src/app.js", ws),
    buildCodePrompt(2, planFile, { isGit: false, baselineSha: null }, "src/app.js", ws)
  ]) {
    assert.ok(prompt.includes("CRITICAL (blocking):"));
    assert.ok(prompt.includes("HIGH (blocking):"));
    assert.ok(prompt.includes("MEDIUM (blocking):"));
    assert.ok(prompt.includes("LOW (non-blocking):"));
    assert.ok(prompt.includes("CRITICAL, HIGH, or MEDIUM"));
    assert.ok(prompt.includes("anti-defensive"));
    assert.ok(prompt.includes("file:line"));
  }

  // 3. Unit coverage across all detectUninspectedCodeReview branches
  const passBody = "Looks good.\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n";
  assert.equal(
    detectUninspectedCodeReview({ output: "No workspace files were inspected.\n" + passBody, cwd: ws, stateDir }).state,
    "explicit_uninspected"
  );
  assert.equal(
    detectUninspectedCodeReview({
      output: "```md\nNo workspace files were inspected.\n```\n" + passBody,
      cwd: ws,
      stateDir
    }).state,
    "telemetry_absent"
  );
  assert.equal(
    detectUninspectedCodeReview({ output: passBody, jobMeta: null, cwd: ws, stateDir, requireTelemetry: true }).state,
    "missing_telemetry"
  );
  assert.equal(
    detectUninspectedCodeReview({
      output: passBody,
      jobMeta: { engine: "native_http_chat" },
      cwd: ws,
      stateDir,
      requireTelemetry: true
    }).state,
    "missing_telemetry"
  );
  assert.equal(
    detectUninspectedCodeReview({
      output: passBody,
      jobMeta: { engine: "native_http_chat", workspaceInspection: { inspected: false, successfulReads: 0, failedReads: 2, inspectedPaths: [] } },
      cwd: ws,
      stateDir
    }).state,
    "failed_inspection"
  );
  assert.equal(
    detectUninspectedCodeReview({
      output: passBody,
      jobMeta: { engine: "native_http_chat", workspaceInspection: { inspected: false, successfulReads: 0, failedReads: 0, inspectedPaths: [] } },
      cwd: ws,
      stateDir
    }).state,
    "zero_inspection"
  );
  assert.equal(
    detectUninspectedCodeReview({
      output: passBody,
      jobMeta: { engine: "native_http_chat", workspaceInspection: { inspected: true, successfulReads: 1, failedReads: 0, inspectedPaths: ["src/app.js"] } },
      cwd: ws,
      stateDir
    }).uninspected,
    false
  );

  // Codex CLI JSONL cases
  const cliLog = path.join(root, "codex.log");
  const writeEvents = (events) => {
    fs.writeFileSync(cliLog, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  };
  const outsideFile = path.join(root, "outside.txt");
  fs.writeFileSync(outsideFile, "outside content\n", "utf8");

  assert.equal(
    detectUninspectedCodeReview({
      output: passBody,
      jobMeta: { engine: "codex_cli" },
      jobLogPath: path.join(root, "missing.log"),
      cwd: ws,
      stateDir,
      requireTelemetry: true
    }).state,
    "missing_telemetry"
  );

  // Metadata-only & external-only commands MUST be rejected
  writeEvents([
    { type: "item.completed", item: { type: "command_execution", command: "pwd", exit_code: 0, aggregated_output: ws } },
    { type: "item.completed", item: { type: "command_execution", command: "ls -la", exit_code: 0, aggregated_output: "src" } },
    { type: "item.completed", item: { type: "command_execution", command: "dir", exit_code: 0, aggregated_output: "src" } },
    { type: "item.completed", item: { type: "command_execution", command: "echo hi", exit_code: 0, aggregated_output: "hi" } },
    { type: "item.completed", item: { type: "command_execution", command: "git status", exit_code: 0, aggregated_output: "M src/app.js" } },
    { type: "item.completed", item: { type: "command_execution", command: "rg --files", exit_code: 0, aggregated_output: "src/app.js" } },
    { type: "item.completed", item: { type: "command_execution", command: "git diff --name-only", exit_code: 0, aggregated_output: "src/app.js" } },
    { type: "item.completed", item: { type: "command_execution", command: "git diff --name-status", exit_code: 0, aggregated_output: "M src/app.js" } },
    { type: "item.completed", item: { type: "command_execution", command: "git diff --stat", exit_code: 0, aggregated_output: "1 file changed" } },
    { type: "item.completed", item: { type: "command_execution", command: "git show --stat", exit_code: 0, aggregated_output: "1 file changed" } },
    { type: "item.completed", item: { type: "command_execution", command: "git show --name-only", exit_code: 0, aggregated_output: "src/app.js" } },
    { type: "item.completed", item: { type: "command_execution", command: "cat /tmp/outside.txt", exit_code: 0, aggregated_output: "nope" } },
    { type: "item.completed", item: { type: "command_execution", command: 'cat "C:\\outside\\file.txt"', exit_code: 0, aggregated_output: "nope" } },
    { type: "item.completed", item: { type: "command_execution", command: `cat ${JSON.stringify(outsideFile)}`, exit_code: 0, aggregated_output: "outside content" } },
    { type: "item.completed", item: { type: "command_execution", command: `cat ${JSON.stringify(planFile)}`, exit_code: 0, aggregated_output: "# Plan" } },
    { type: "item.completed", item: { type: "command_execution", command: `rg needle ${JSON.stringify(outsideFile)}`, exit_code: 0, aggregated_output: "needle" } },
    { type: "item.completed", item: { type: "command_execution", command: `cd ${JSON.stringify(root)} && rg outside`, exit_code: 0, aggregated_output: "outside" } },
    { type: "item.completed", item: { type: "command_execution", command: `git -C ${JSON.stringify(root)} diff`, exit_code: 0, aggregated_output: "diff --git a/x b/x\n@@ -1 +1 @@\n" } },
    { type: "item.completed", item: { type: "command_execution", command: "git diff", exit_code: 0, aggregated_output: "warning: LF will be replaced by CRLF" } },
    { type: "item.completed", item: { type: "command_execution", command: `node -e "fs.readFileSync('/tmp/outside.txt','utf8')"`, exit_code: 0, aggregated_output: "nope" } },
    { type: "item.completed", item: { type: "file_read", path: planFile } }
  ]);
  assert.equal(
    detectUninspectedCodeReview({ output: passBody, jobMeta: { engine: "codex_cli" }, jobLogPath: cliLog, cwd: ws, stateDir }).state,
    "zero_inspection"
  );

  // Failed workspace read -> failed_inspection
  writeEvents([
    { type: "item.completed", item: { type: "command_execution", command: "cat src/app.js", exit_code: 1, aggregated_output: "err" } }
  ]);
  assert.equal(
    detectUninspectedCodeReview({ output: passBody, jobMeta: { engine: "codex_cli" }, jobLogPath: cliLog, cwd: ws, stateDir }).state,
    "failed_inspection"
  );

  // Valid workspace content reads -> inspected
  for (const ev of [
    { type: "item.completed", item: { type: "command_execution", command: 'bash -lc "sed -n \'1,5p\' src/app.js"', exit_code: 0, aggregated_output: "export const answer = 42;" } },
    { type: "item.completed", item: { type: "command_execution", command: "cd src && cat ../src/app.js", exit_code: 0, aggregated_output: "export const answer = 42;" } },
    { type: "item.completed", item: { type: "command_execution", command: "git diff", exit_code: 0, aggregated_output: "diff --git a/src/app.js b/src/app.js\n@@ -1 +1 @@\n+export const answer = 42;" } },
    { type: "item.completed", item: { type: "command_execution", command: "rg answer src/app.js", exit_code: 0, aggregated_output: "1:export const answer = 42;" } },
    { type: "item.completed", item: { type: "command_execution", command: 'node -e "console.log(fs.readFileSync(\'src/app.js\',\'utf8\'))"', exit_code: 0, aggregated_output: "42" } },
    { type: "item.completed", item: { type: "file_read", path: "src/app.js" } }
  ]) {
    writeEvents([ev]);
    const res = detectUninspectedCodeReview({ output: passBody, jobMeta: { engine: "codex_cli" }, jobLogPath: cliLog, cwd: ws, stateDir });
    assert.equal(res.uninspected, false, `Expected inspected for ${JSON.stringify(ev)}`);
    assert.equal(res.state, "inspected");
  }

  // 4. End-to-end codex-audit.mjs commit gate (rejected round does NOT commit; retry succeeds)
  const fakeRunner = path.join(root, "fake-audit-runner.mjs");
  fs.writeFileSync(
    fakeRunner,
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const mode = process.env.FAKE_AUDIT_CASE;',
      'const jobsDir = path.join(process.env.MY_WORKFLOW_STORE_DIR, "jobs");',
      'if (mode === "explicit_no_job") {',
      '  process.stdout.write("No workspace files were inspected.\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\\nVERDICT: PASS\\n");',
      '  process.exit(0);',
      '}',
      'if (mode === "missing_telemetry") {',
      '  process.stdout.write("[codex task | session=sess-missing]\\n\\nLooks good.\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\\nVERDICT: PASS\\n");',
      '  process.exit(0);',
      '}',
      'const jobIdIdx = process.argv.indexOf("--job-id");',
      'const id = jobIdIdx >= 0 && process.argv[jobIdIdx + 1] ? process.argv[jobIdIdx + 1] : `job-${mode}`;',
      'const dir = path.join(jobsDir, id);',
      'fs.mkdirSync(dir, { recursive: true });',
      'if (mode === "plan_ok") {',
      '  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, pid: process.pid, engine: "native_http_chat" }));',
      '} else if (mode === "http_failed") {',
      '  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, pid: process.pid, engine: "native_http_chat", workspaceInspection: { inspected: false, successfulReads: 0, failedReads: 1, inspectedPaths: [] } }));',
      '} else if (mode === "cli_zero") {',
      '  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, pid: process.pid, engine: "codex_cli" }));',
      '  fs.writeFileSync(path.join(dir, "codex.log"), [JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "rg --files", exit_code: 0, aggregated_output: "src/app.js" } }), JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cat /tmp/outside.txt", exit_code: 0, aggregated_output: "x" } })].join("\\n") + "\\n");',
      '} else if (mode === "cli_ok") {',
      '  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, pid: process.pid, engine: "codex_cli" }));',
      '  fs.writeFileSync(path.join(dir, "codex.log"), JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cat src/app.js", exit_code: 0, aggregated_output: "export const answer = 42;" } }) + "\\n");',
      '}',
      'process.stdout.write("[codex task | session=sess-" + mode + "]\\n\\nLooks good.\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\\nVERDICT: PASS\\n");'
    ].join("\n"),
    "utf8"
  );
  const runAuditCli = (args, extraEnv = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, "scripts", "codex-audit.mjs"), ...args], {
        cwd: ws,
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          MY_WORKFLOW_STORE_DIR: storeDir,
          MY_WORKFLOW_SETTINGS_PATH: settingsPath,
          MY_WORKFLOW_BRAIN_ROOT: brainRoot,
          MY_WORKFLOW_RUNNER_PATH: fakeRunner,
          ...extraEnv
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    });

  // Drive workflow to code review cleanly
  assert.equal((await runAuditCli(["step", "--state-dir", stateDir, "--stage", "intake"])).status, 0);
  assert.equal((await runAuditCli(["step", "--state-dir", stateDir, "--stage", "clarify"])).status, 0);
  assert.equal((await runAuditCli(["step", "--state-dir", stateDir, "--stage", "plan_v1"])).status, 0);
  assert.equal((await runAuditCli(["plan", "--round", "1", "--state-dir", stateDir, "--file", planFile], { FAKE_AUDIT_CASE: "plan_ok" })).status, 0);
  assert.equal((await runAuditCli(["step", "--state-dir", stateDir, "--stage", "swarm_coding", "--slices", "s1"])).status, 0);

  for (const [badCase, envExtra] of [
    ["explicit_no_job", {}],
    ["missing_telemetry", { MY_WORKFLOW_REQUIRE_TELEMETRY: "1" }],
    ["http_failed", {}],
    ["cli_zero", {}]
  ]) {
    const res = await runAuditCli(["code", "--round", "1", "--state-dir", stateDir, "--plan", planFile, "--files", "src/app.js"], {
      FAKE_AUDIT_CASE: badCase,
      ...envExtra
    });
    assert.equal(res.status, 1, `Expected exit 1 for ${badCase}`);
    assert.match(res.stderr, /UNINSPECTED_REVIEW/);
    if (badCase === "missing_telemetry") {
      assert.match(res.stderr, /\[missing_telemetry\]/);
    }
    const st = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
    assert.equal(st.codeRound, 0, `${badCase} must not burn codeRound`);
    assert.equal(st.reviews.some((r) => r.mode === "code"), false);
  }

  const okRetry = await runAuditCli(["code", "--round", "1", "--state-dir", stateDir, "--plan", planFile, "--files", "src/app.js"], { FAKE_AUDIT_CASE: "cli_ok" });
  assert.equal(okRetry.status, 0, okRetry.stderr);
  const finalSt = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(finalSt.codeRound, 1);
  assert.equal(finalSt.reviews.find((r) => r.mode === "code" && r.round === 1)?.verdict, "PASS");

  // 5. Real MCP workflow_app_save_provider targeted setModelEffort (lock-safe, preserves concurrent edits & 0600 credentials)
  const htmlPath = path.join(root, "panel.html");
  const settingsHtmlPath = path.join(root, "settings.html");
  fs.writeFileSync(htmlPath, "<html>panel</html>");
  fs.writeFileSync(settingsHtmlPath, "<html>settings</html>");
  const client = new Client({ name: "v21-effort-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      MY_WORKFLOW_STORE_DIR: storeDir,
      MY_WORKFLOW_SETTINGS_PATH: settingsPath,
      MY_WORKFLOW_BRAIN_ROOT: brainRoot,
      MY_WORKFLOW_HTML_PATH: htmlPath,
      MY_WORKFLOW_SETTINGS_HTML_PATH: settingsHtmlPath
    }
  });
  await client.connect(transport);
  t.after(() => client.close());
  assert.equal((await client.listTools()).tools.length, 14);

  const created = await client.callTool({
    name: "workflow_app_save_provider",
    arguments: {
      id: "effort-relay",
      label: "Effort Relay",
      baseUrl: "https://relay-a.example/v1",
      wireApi: "chat",
      retryPolicy: "default",
      apiKey: "sk-live-secret-v21",
      models: [
        { alias: "m1", id: "model-1", efforts: ["low", "high"], effort: "high" },
        { alias: "m2", id: "model-2", efforts: ["medium", "max"], effort: "max" }
      ]
    }
  });
  assert.equal(Boolean(created.isError), false);
  const credsPath = path.join(storeDir, "credentials.json");
  const credsBefore = fs.readFileSync(credsPath, "utf8");
  const credsModeBefore = fs.statSync(credsPath).mode & 0o777;

  // Simulate concurrent external update to baseUrl & sibling model m2 before targeted pill click lands
  const provPath = path.join(storeDir, "providers.json");
  const diskProv = JSON.parse(fs.readFileSync(provPath, "utf8"));
  const targetEntry = diskProv.providers.find((p) => p.id === "effort-relay");
  targetEntry.baseUrl = "https://relay-b.example/v1";
  targetEntry.models.find((m) => m.alias === "m2").effort = "medium";
  fs.writeFileSync(provPath, JSON.stringify(diskProv, null, 2) + "\n", "utf8");

  const targeted = await client.callTool({
    name: "workflow_app_save_provider",
    arguments: {
      id: "effort-relay",
      setModelEffort: { alias: "m1", effort: "low" }
    }
  });
  assert.equal(Boolean(targeted.isError), false);
  const diskAfter = JSON.parse(fs.readFileSync(provPath, "utf8"));
  assert.equal(diskAfter.version, 2);
  const updatedEntry = diskAfter.providers.find((p) => p.id === "effort-relay");
  assert.equal(updatedEntry.baseUrl, "https://relay-b.example/v1");
  assert.equal(updatedEntry.models.find((m) => m.alias === "m1").effort, "low");
  assert.equal(updatedEntry.models.find((m) => m.alias === "m2").effort, "medium");
  assert.equal(fs.readFileSync(credsPath, "utf8"), credsBefore);
  assert.equal(fs.statSync(credsPath).mode & 0o777, credsModeBefore);
  assert.equal(fs.existsSync(path.join(storeDir, "provider.tx.json")), false);

  // Validation guards: chatgpt, unknown alias, disabled effort, mixed payload, missing full-save fields
  for (const badArgs of [
    { id: "chatgpt", setModelEffort: { alias: "astra", effort: "low" } },
    { id: "effort-relay", setModelEffort: { alias: "missing", effort: "low" } },
    { id: "effort-relay", setModelEffort: { alias: "m1", effort: "xhigh" } },
    { id: "effort-relay", baseUrl: "https://evil.example/v1", setModelEffort: { alias: "m1", effort: "high" } },
    { id: "effort-relay" }
  ]) {
    const errRes = await client.callTool({ name: "workflow_app_save_provider", arguments: badArgs });
    assert.equal(errRes.isError, true, `Expected error for ${JSON.stringify(badArgs)}`);
  }
});

test("v3.3.0 manifests and lockfile versions are all 3.3.0", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
  const plugin = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package-lock.json"), "utf8"));
  assert.equal(pkg.version, "3.3.0");
  assert.equal(plugin.version, "3.3.0");
  assert.equal(lock.version, "3.3.0");
  assert.equal(lock.packages?.[""]?.version, "3.3.0");
});

test("v2.4.0 containment, missing-dir readState, legacy traversal block, junction alias rejection, and buildAgentDetail ctx-only", (t) => {
  const root = makeTmpDir(t, "mw-v24-contain-");
  const brainRoot = path.join(root, "brain");
  const storeDir = path.join(root, "store");
  const jobsRoot = path.join(storeDir, "jobs");
  const settingsPath = path.join(root, "settings.json");
  fs.mkdirSync(brainRoot, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });

  // 1. readState on non-existent stateDir returns normalizeState({}) without throwing ENOENT
  const missingStateDir = path.join(root, "does-not-exist", "workflow");
  assert.deepEqual(readState(missingStateDir), normalizeState({}));

  // 2. Traversal rec.file blocked in BOTH readState legacy recovery AND buildConversationWorkflowSnapshot
  const convA = uuid(101);
  const convB = uuid(102);
  const agentA = uuid(201);
  const wfA = path.join(brainRoot, convA, "workflow");
  const wfB = path.join(brainRoot, convB, "workflow");
  fs.mkdirSync(path.join(wfA, "reviews"), { recursive: true });
  fs.mkdirSync(path.join(wfB, "reviews"), { recursive: true });

  fs.writeFileSync(
    path.join(wfB, "reviews", "plan-round-1.md"),
    "[my-workflow | mode=plan | round=1 | policy=quick_1 | verdict=PASS]\nSECRET_FROM_CONV_B\n"
  );
  const traversalRel = `../../${convB}/workflow/reviews/plan-round-1.md`;
  fs.writeFileSync(
    path.join(wfA, "state.json"),
    JSON.stringify({
      activeStage: "plan_codex_r1",
      planRound: 1,
      activePolicies: {},
      reviews: [
        {
          mode: "plan",
          round: 1,
          verdict: "PASS",
          file: traversalRel,
          updatedAt: "2026-12-20T01:00:00.000Z"
        }
      ],
      activeAudits: {
        "plan-r1": {
          mode: "plan",
          round: 1,
          status: "completed",
          antigravityConversationId: agentA
        }
      }
    })
  );
  fs.mkdirSync(path.join(brainRoot, convA, ".system_generated", "subagents"), { recursive: true });
  fs.mkdirSync(path.join(brainRoot, agentA, ".system_generated", "logs"), { recursive: true });
  fs.writeFileSync(
    path.join(brainRoot, convA, ".system_generated", "subagents", `${agentA}.json`),
    JSON.stringify({ conversationId: agentA, subagentDescriptor: { typeName: "codex-reviewer", role: "Plan R1" }, state: "SUBAGENT_STATE_DONE" })
  );
  fs.writeFileSync(
    path.join(brainRoot, agentA, ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Reviewed" }) + "\n"
  );

  // Legacy recovery must skip traversal rec.file instead of reading convB's policy header
  const recovered = readState(wfA);
  assert.equal(recovered.activePolicies.plan, undefined);

  // Snapshot must omit traversal review, NOT correlate its verdict onto agents, and not throw in collectConversationAgents
  const ctx = { brainRoot, storeDir, workflowSettingsPath: settingsPath };
  const snapA = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convA, ctx });
  assert.equal(snapA.hasWorkflow, true);
  assert.equal(snapA.reviews.length, 0);
  assert.equal(JSON.stringify(snapA).includes("SECRET_FROM_CONV_B"), false);
  assert.equal(snapA.agents.length, 1);
  assert.equal(snapA.agents[0].auditVerdict, null, "rejected review must not leak verdict onto correlated agent");
  assert.notEqual(snapA.workflow.planNextAction, "FINALIZE_NOW");
  assert.equal(snapA.workflow.planBadge.includes("PASS"), false);

  // 3. buildAgentDetail({ ctx, conversationId, agentId }) omitting raw brainRoot/jobsRoot
  const detail = buildAgentDetail({ ctx, conversationId: convA, agentId: agentA });
  assert.equal(detail.conversationId, convA);
  assert.equal(detail.agentId, agentA);
  assert.equal(detail.latestOutput, "Reviewed");

  // 4. Directory junction / symlink containment rejections BEFORE any archive discovery read
  const dirLinkType = process.platform === "win32" ? "junction" : "dir";
  const convTarget = uuid(301);
  const targetWf = path.join(brainRoot, convTarget, "workflow");
  const targetArchiveEntry = path.join(targetWf, "archive", "2026-reset");
  fs.mkdirSync(targetArchiveEntry, { recursive: true });
  fs.writeFileSync(path.join(targetWf, "state.json"), JSON.stringify({ activeStage: "done" }));
  fs.writeFileSync(path.join(targetArchiveEntry, ".pending-reset.json"), JSON.stringify({ resetId: "r-evil" }));
  fs.writeFileSync(path.join(targetArchiveEntry, "plan.md"), "# Secret Plan\n");

  // 4a. <brainRoot>/<convAlias> -> <brainRoot>/<convTarget>
  const convAlias = uuid(302);
  fs.symlinkSync(path.join(brainRoot, convTarget), path.join(brainRoot, convAlias), dirLinkType);
  assert.throws(() => resolveConversationRoot(brainRoot, convAlias));
  assert.throws(() => inspectConversationWorkflowPresence(brainRoot, convAlias));

  // 4b. <convWfAlias>/workflow -> <convTarget>/workflow
  const convWfAlias = uuid(303);
  fs.mkdirSync(path.join(brainRoot, convWfAlias), { recursive: true });
  fs.symlinkSync(targetWf, path.join(brainRoot, convWfAlias, "workflow"), dirLinkType);
  assert.throws(() => inspectConversationWorkflowPresence(brainRoot, convWfAlias));

  // 4c. <convArchAlias>/workflow/archive -> <convTarget>/workflow/archive
  const convArchAlias = uuid(304);
  fs.mkdirSync(path.join(brainRoot, convArchAlias, "workflow"), { recursive: true });
  fs.symlinkSync(path.join(targetWf, "archive"), path.join(brainRoot, convArchAlias, "workflow", "archive"), dirLinkType);
  assert.throws(() => resolvePreCommitResetDir(path.join(brainRoot, convArchAlias, "workflow")));
  assert.throws(() => inspectConversationWorkflowPresence(brainRoot, convArchAlias));
  fs.writeFileSync(
    path.join(brainRoot, convArchAlias, "workflow", "state.json"),
    JSON.stringify({ activeStage: "plan_codex_r1", planRound: 1, activePolicies: {} })
  );
  assert.throws(() => readState(path.join(brainRoot, convArchAlias, "workflow")));

  // 4d. <convEntryAlias>/workflow/archive/linked-entry -> <convTarget>/workflow/archive/2026-reset
  // Entry symlink/junction inside archive/ is skipped cleanly without reading sibling's marker/plan
  const convEntryAlias = uuid(305);
  fs.mkdirSync(path.join(brainRoot, convEntryAlias, "workflow", "archive"), { recursive: true });
  fs.symlinkSync(
    targetArchiveEntry,
    path.join(brainRoot, convEntryAlias, "workflow", "archive", "linked-entry"),
    dirLinkType
  );
  const entryPresence = inspectConversationWorkflowPresence(brainRoot, convEntryAlias);
  assert.equal(entryPresence.hasWorkflow, false);
  assert.equal(entryPresence.preCommitResetName, null);

  // 4e. <convStateAlias>/workflow/state.json -> <convTarget>/workflow/state.json (when OS permits file symlinks)
  const convStateAlias = uuid(306);
  fs.mkdirSync(path.join(brainRoot, convStateAlias, "workflow"), { recursive: true });
  let fileLinkCreated = false;
  try {
    fs.symlinkSync(
      path.join(targetWf, "state.json"),
      path.join(brainRoot, convStateAlias, "workflow", "state.json"),
      "file"
    );
    fileLinkCreated = true;
  } catch (err) {
    if (err?.code !== "EPERM") throw err;
  }
  if (fileLinkCreated) {
    assert.throws(() => readState(path.join(brainRoot, convStateAlias, "workflow")), /containment/i);
    assert.throws(() => inspectConversationWorkflowPresence(brainRoot, convStateAlias));
  }
});

test("v2.4.0 inspectConversationWorkflowPresence agrees between Sidecar snapshot and my_workflow_panel", async (t) => {
  const root = makeTmpDir(t, "mw-v24-presence-");
  const appData = path.join(root, "appData");
  const brainRoot = path.join(appData, "brain");
  const storeDir = path.join(root, "store");
  const jobsRoot = path.join(storeDir, "jobs");
  const settingsPath = path.join(root, "settings.json");
  const settingsHtmlPath = path.join(root, "settings.html");
  fs.writeFileSync(settingsHtmlPath, "<html>settings</html>");

  const convState = uuid(401);
  const convPlanOnly = uuid(402);
  const convPreCommit = uuid(403);
  const convEmpty = uuid(404);

  fs.mkdirSync(path.join(brainRoot, convState, "workflow"), { recursive: true });
  fs.writeFileSync(path.join(brainRoot, convState, "workflow", "state.json"), JSON.stringify({ activeStage: "plan_v1" }));

  fs.mkdirSync(path.join(brainRoot, convPlanOnly, "workflow"), { recursive: true });
  fs.writeFileSync(path.join(brainRoot, convPlanOnly, "workflow", "plan.md"), "# Plan Only\n");

  const pendingDir = path.join(brainRoot, convPreCommit, "workflow", "archive", "2026-pre-commit");
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.writeFileSync(path.join(pendingDir, ".pending-reset.json"), JSON.stringify({ resetId: "reset-pre-1" }));
  fs.writeFileSync(path.join(pendingDir, "plan.md"), "# Staged Plan\n");

  fs.mkdirSync(path.join(brainRoot, convEmpty), { recursive: true });

  const ctx = { brainRoot, storeDir, workflowSettingsPath: settingsPath };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      ...process.env,
      ANTIGRAVITY_APP_DATA_DIR: appData,
      MY_WORKFLOW_STORE_DIR: storeDir,
      MY_WORKFLOW_SETTINGS_PATH: settingsPath,
      MY_WORKFLOW_SETTINGS_HTML_PATH: settingsHtmlPath
    }
  });
  const client = new Client({ name: "v24-presence-test", version: "1.0.0" });
  await client.connect(transport);
  t.after(() => client.close());

  for (const [convId, expectedHasWorkflow] of [
    [convState, true],
    [convPlanOnly, true],
    [convPreCommit, true],
    [convEmpty, false]
  ]) {
    const snap = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
    const mcpRes = await client.callTool({ name: "my_workflow_panel", arguments: { conversationId: convId } });
    assert.equal(snap.hasWorkflow, expectedHasWorkflow, `snapshot mismatch for ${convId}`);
    assert.equal(mcpRes.structuredContent.hasWorkflow, expectedHasWorkflow, `MCP mismatch for ${convId}`);
    assert.equal(snap.hasWorkflow, mcpRes.structuredContent.hasWorkflow);
  }
});

test("v2.4.0 fingerprint invalidation: child dir, state.json creation, owner transcript title, settings/tx, and audit PID liveness", async (t) => {
  const root = makeTmpDir(t, "mw-v24-fp-");
  const brainRoot = path.join(root, "brain");
  const storeDir = path.join(root, "store");
  const jobsRoot = path.join(storeDir, "jobs");
  const settingsPath = path.join(root, "settings.json");
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  const ctx = { brainRoot, storeDir, workflowSettingsPath: settingsPath };

  // (b) state.json appearing in an empty conversation flips hasWorkflow false -> true and invalidates ETag
  const convEmpty = uuid(501);
  fs.mkdirSync(path.join(brainRoot, convEmpty), { recursive: true });
  const s0 = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convEmpty, ctx });
  assert.equal(s0.hasWorkflow, false);
  assert.equal(s0.reason, "no_workflow");

  fs.mkdirSync(path.join(brainRoot, convEmpty, "workflow"), { recursive: true });
  fs.writeFileSync(path.join(brainRoot, convEmpty, "workflow", "state.json"), JSON.stringify({ activeStage: "intake" }));
  const s1 = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convEmpty, etag: s0.etag, ctx });
  assert.equal(s1.hasWorkflow, true);
  assert.equal(s1.unchanged, undefined);
  assert.notEqual(s1.etag, s0.etag);

  // (a) child conversation directory appearing before transcript flips canOpenConversation false -> true & changes ETag
  const childId = uuid(502);
  fs.mkdirSync(path.join(brainRoot, convEmpty, ".system_generated", "subagents"), { recursive: true });
  fs.writeFileSync(
    path.join(brainRoot, convEmpty, ".system_generated", "subagents", `${childId}.json`),
    JSON.stringify({ conversationId: childId, subagentDescriptor: { typeName: "explorer", role: "Helper" }, state: "SUBAGENT_STATE_ALIVE" })
  );
  const s2 = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convEmpty, etag: s1.etag, ctx });
  assert.equal(s2.agents[0].canOpenConversation, false);

  fs.mkdirSync(path.join(brainRoot, childId), { recursive: true });
  const s3 = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convEmpty, etag: s2.etag, ctx });
  assert.equal(s3.unchanged, undefined);
  assert.notEqual(s3.etag, s2.etag);
  assert.equal(s3.agents[0].canOpenConversation, true);

  // (c) owning conversation transcript.jsonl title change invalidates ETag
  const ownerLog = path.join(brainRoot, convEmpty, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(ownerLog), { recursive: true });
  fs.writeFileSync(ownerLog, JSON.stringify({ type: "USER_INPUT", content: "Original Title" }) + "\n");
  const s4 = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convEmpty, etag: s3.etag, ctx });
  assert.notEqual(s4.etag, s3.etag);

  fs.writeFileSync(ownerLog, JSON.stringify({ type: "USER_INPUT", content: "Renamed Title Longer" }) + "\n");
  const s5 = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convEmpty, etag: s4.etag, ctx });
  assert.notEqual(s5.etag, s4.etag);

  // (d) workflow settings and provider.tx.json changes invalidate ETag
  await saveWorkflowSettings({ reviewPolicies: { plan: "quick_1" } }, ctx);
  const s6 = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convEmpty, etag: s5.etag, ctx });
  assert.notEqual(s6.etag, s5.etag);

  fs.writeFileSync(path.join(storeDir, "provider.tx.json"), JSON.stringify({ version: 1, phase: "applying" }));
  const s7 = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convEmpty, etag: s6.etag, ctx });
  assert.notEqual(s7.etag, s6.etag);
  fs.rmSync(path.join(storeDir, "provider.tx.json"), { force: true });

  // (e) audit process liveness changing independently of any file content/mtime change invalidates ETag
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], { stdio: "ignore" });
  const exitPromise = new Promise((resolve) => sleeper.once("close", resolve));
  t.after(async () => {
    if (sleeper.exitCode === null && sleeper.signalCode === null) {
      sleeper.kill("SIGTERM");
      await exitPromise;
    }
  });

  const statePath = path.join(brainRoot, convEmpty, "workflow", "state.json");
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      activeStage: "plan_codex_r1",
      planRound: 0,
      activeAudits: {
        "plan-r1": {
          mode: "plan",
          round: 1,
          status: "running",
          auditPid: sleeper.pid,
          antigravityConversationId: childId
        }
      }
    })
  );
  const stateStatBefore = fs.statSync(statePath);
  const liveSnap = buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convEmpty, ctx });

  sleeper.kill("SIGTERM");
  await exitPromise;
  const stateStatAfter = fs.statSync(statePath);
  assert.equal(stateStatAfter.mtimeMs, stateStatBefore.mtimeMs);
  assert.equal(stateStatAfter.size, stateStatBefore.size);

  const deadSnap = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convEmpty,
    etag: liveSnap.etag,
    ctx
  });
  assert.equal(deadSnap.unchanged, undefined);
  assert.notEqual(deadSnap.etag, liveSnap.etag);

  // (f) swarm.json creation & removal invalidates ETag
  const swarmJsonPath = path.join(brainRoot, convEmpty, ".system_generated", "swarm", "swarm.json");
  fs.mkdirSync(path.dirname(swarmJsonPath), { recursive: true });
  fs.writeFileSync(swarmJsonPath, JSON.stringify({ backend: "local", swarm_id: "sw-1" }));
  const swarmCreatedSnap = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convEmpty,
    etag: deadSnap.etag,
    ctx
  });
  assert.equal(swarmCreatedSnap.unchanged, undefined);
  assert.notEqual(swarmCreatedSnap.etag, deadSnap.etag);
  assert.ok(swarmCreatedSnap.swarm);

  fs.rmSync(swarmJsonPath, { force: true });
  const swarmRemovedSnap = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convEmpty,
    etag: swarmCreatedSnap.etag,
    ctx
  });
  assert.equal(swarmRemovedSnap.unchanged, undefined);
  assert.notEqual(swarmRemovedSnap.etag, swarmCreatedSnap.etag);
  assert.equal(swarmRemovedSnap.swarm, null);
});

test("v2.4.0 sidecar server-core handlers and resolveSidecarAppDataDir (Windows + POSIX)", (t) => {
  // resolveSidecarAppDataDir
  assert.equal(
    resolveSidecarAppDataDir({ ANTIGRAVITY_SIDECAR_APP_DATA_DIR: "/explicit/app" }),
    "/explicit/app"
  );
  assert.equal(
    resolveSidecarAppDataDir({
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: "C:\\Users\\user\\.gemini\\antigravity\\sidecar_data\\my-workflow\\workflow_panel\\data"
    }),
    "C:\\Users\\user\\.gemini\\antigravity"
  );
  assert.equal(
    resolveSidecarAppDataDir({
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: "/home/user/.gemini/antigravity/sidecar_data/my-workflow/workflow_panel/data"
    }),
    "/home/user/.gemini/antigravity"
  );
  assert.equal(resolveSidecarAppDataDir({ ANTIGRAVITY_APP_DATA_DIR: "/fallback/app" }), "/fallback/app");
  assert.equal(resolveSidecarAppDataDir({}), null);

  const root = makeTmpDir(t, "mw-v24-sidecar-");
  const appData = path.join(root, "appData");
  const brainRoot = path.join(appData, "brain");
  const storeDir = path.join(root, "store");
  const jobsRoot = path.join(storeDir, "jobs");
  const settingsPath = path.join(root, "settings.json");
  const htmlPath = path.join(root, "panel.html");
  fs.writeFileSync(htmlPath, '<html><head><script src="/preload.js"></script></head><body>ok</body></html>');

  const convEmpty = uuid(601);
  const convActive = uuid(602);
  const agentId = uuid(603);
  fs.mkdirSync(path.join(brainRoot, convEmpty), { recursive: true });
  fs.mkdirSync(path.join(brainRoot, convActive, "workflow"), { recursive: true });
  fs.mkdirSync(path.join(brainRoot, convActive, ".system_generated", "subagents"), { recursive: true });
  fs.mkdirSync(path.join(brainRoot, agentId, ".system_generated", "logs"), { recursive: true });
  fs.writeFileSync(path.join(brainRoot, convActive, "workflow", "state.json"), JSON.stringify({ activeStage: "plan_v1" }));
  fs.writeFileSync(
    path.join(brainRoot, convActive, ".system_generated", "subagents", `${agentId}.json`),
    JSON.stringify({ conversationId: agentId, subagentDescriptor: { typeName: "explorer", role: "Scan" }, state: "SUBAGENT_STATE_DONE" })
  );
  fs.writeFileSync(
    path.join(brainRoot, agentId, ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "All clear" }) + "\n"
  );

  const ctx = { brainRoot, storeDir, workflowSettingsPath: settingsPath };
  const handlers = createSidecarHandlers({ appDataDir: appData, brainRoot, jobsRoot, workflowSettingsPath: settingsPath, htmlPath, ctx });

  assert.match(handlers.getPageHtml(), /\/preload\.js/);
  assert.deepEqual(handlers.handleSnapshot({}), {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      "X-My-Workflow-Version": "3.3.0"
    },
    body: {
      conversationId: null,
      hasWorkflow: false,
      reason: "no_conversation",
      appearance: DEFAULT_WORKFLOW_SETTINGS.appearance,
      serverVersion: "3.3.0"
    }
  });
  assert.equal(handlers.handleSnapshot({ conversationId: "bad-id" }).status, 400);
  assert.equal(handlers.handleSnapshot({ conversationId: 42 }).status, 400);
  assert.equal(handlers.handleSnapshot({ conversationId: { id: convActive } }).status, 400);
  assert.equal(handlers.handleSnapshot({ conversationId: [convActive] }).status, 400);

  const emptyRes = handlers.handleSnapshot({ conversationId: convEmpty });
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.body.hasWorkflow, false);
  assert.equal(emptyRes.body.reason, "no_workflow");

  const activeRes = handlers.handleSnapshot({ conversationId: convActive });
  assert.equal(activeRes.status, 200);
  assert.equal(activeRes.body.hasWorkflow, true);
  assert.equal(activeRes.body.conversationId, convActive);

  const unchangedRes = handlers.handleSnapshot({ conversationId: convActive, etag: activeRes.body.etag });
  assert.equal(unchangedRes.status, 200);
  assert.equal(unchangedRes.body.unchanged, true);
  assert.equal(unchangedRes.body.etag, activeRes.body.etag);

  assert.equal(handlers.handleAgentDetail({ conversationId: "bad", agentId }).status, 400);
  assert.equal(handlers.handleAgentDetail({ conversationId: convActive, agentId: "../evil" }).status, 400);
  assert.equal(handlers.handleAgentDetail({ conversationId: uuid(699), agentId }).status, 404);
  assert.equal(handlers.handleAgentDetail({ conversationId: convActive, agentId: uuid(698) }).status, 404);

  const detailRes = handlers.handleAgentDetail({ conversationId: convActive, agentId });
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.latestOutput, "All clear");

  // 500 on snapshot retry exhaustion
  const failingHandlers = createSidecarHandlers({
    appDataDir: appData,
    brainRoot,
    jobsRoot,
    workflowSettingsPath: settingsPath,
    htmlPath,
    ctx,
    buildSnapshotImpl: () => {
      throw new Error("Snapshot retry exhausted");
    }
  });
  const err500 = failingHandlers.handleSnapshot({ conversationId: convActive });
  assert.equal(err500.status, 500);
  assert.match(err500.body.error, /retry exhausted/i);
});

test("v2.5.0 cancelling lifecycle, spawnAndAttachAuditRunner rollback, completeCancelAudit STILL_ALIVE, and Swarm resetBoundary", async (t) => {
  const root = makeTmpDir(t, "mw-v25-wf-");
  const convDir = path.join(root, uuid(910));
  const stateDir = path.join(convDir, "workflow");
  const swarmDir = path.join(convDir, ".system_generated", "swarm");
  const subDir = path.join(convDir, ".system_generated", "subagents");
  const storeDir = path.join(root, "store");
  const jobsRoot = path.join(storeDir, "jobs");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });

  const ctx = {
    codexHome: path.join(root, "codex-home"),
    storeDir,
    workflowSettingsPath: path.join(root, "settings.json"),
    brainRoot: root
  };
  const route = {
    providerId: "chatgpt",
    providerLabel: "ChatGPT",
    baseUrl: null,
    model: "gpt-6.2-sol",
    effort: "high",
    engine: "codex_cli"
  };

  // 1. Start audit + pre-allocate job
  const jobId = "task-wf-cancel-job";
  createJob(
    {
      id: jobId,
      kind: "task",
      status: "running",
      cwd: root,
      pid: 999997,
      childWinJobName: "Local\\MyWorkflowJob-wf-live"
    },
    ctx
  );
  await beginAudit(stateDir, {
    mode: "plan",
    round: 1,
    runId: "run-v25-1",
    policy: "strict_2",
    route,
    jobId,
    jobsRoot
  });

  // 2. spawnAndAttachAuditRunner write failure rolls back barrier & kills child
  let barrierAborted = false;
  let childKilled = false;
  let barrierReleased = false;
  await assert.rejects(
    () =>
      spawnAndAttachAuditRunner(stateDir, "plan:1", "run-v25-1", {
        jobId,
        jobsRoot,
        spawnFn: () => ({
          child: null,
          runnerPid: 888888,
          runnerPgid: 888888,
          runnerWinJobName: null,
          abortCommitBarrier: () => {
            barrierAborted = true;
          },
          releaseCommitBarrier: () => {
            barrierReleased = true;
          }
        }),
        persistImpl: () => {
          throw new Error("simulated state write error");
        },
        killOnAbort: () => {
          childKilled = true;
        }
      }),
    /simulated state write error/
  );
  assert.equal(barrierAborted, true);
  assert.equal(childKilled, true);
  assert.equal(barrierReleased, false);

  // 3. beginCancelAudit transitions to cancelling and keeps concurrency lock
  const bc = await beginCancelAudit(stateDir, { key: "plan:1", runId: "run-v25-1", jobsRoot });
  assert.equal(bc.ok, true);
  assert.equal(bc.audit.status, "cancelling");
  assert.equal(readState(stateDir).stageRunning, true);

  // spawnAndAttachAuditRunner refuses to spawn when status is cancelling
  const skippedSpawn = await spawnAndAttachAuditRunner(stateDir, "plan:1", "run-v25-1", {
    jobId,
    jobsRoot,
    spawnFn: () => {
      throw new Error("must not spawn while cancelling");
    }
  });
  assert.equal(skippedSpawn.spawned, false);

  // resetWorkflowState blocks while cancelling
  await assert.rejects(() => resetWorkflowState(stateDir, { jobsRoot }), (err) => err?.code === "CONCURRENT_ERROR");

  // 4. completeCancelAudit rejects STILL_ALIVE while managed job child is alive
  const stillAliveRes = await completeCancelAudit(stateDir, {
    key: "plan:1",
    runId: "run-v25-1",
    jobsRoot,
    aliveOpts: { platform: "win32", winJobAliveImpl: () => true, pidAliveImpl: () => false }
  });
  assert.equal(stillAliveRes.ok, false);
  assert.equal(stillAliveRes.reason, "STILL_ALIVE");
  assert.equal(readState(stateDir).activeAudits["plan:1"].status, "cancelling");

  // 5. completeCancelAudit commits once all managed targets are dead & is idempotent on repeat
  const cc1 = await completeCancelAudit(stateDir, {
    key: "plan:1",
    runId: "run-v25-1",
    jobsRoot,
    aliveOpts: { platform: "win32", winJobAliveImpl: () => false, pidAliveImpl: () => false }
  });
  assert.equal(cc1.ok, true);
  assert.equal(cc1.audit.status, "cancelled");
  assert.equal(
    readState(stateDir).history.filter((h) => h.event === "audit_cancelled" && h.runId === "run-v25-1").length,
    1
  );
  const cc2 = await completeCancelAudit(stateDir, {
    key: "plan:1",
    runId: "run-v25-1",
    jobsRoot,
    aliveOpts: { platform: "win32", winJobAliveImpl: () => false, pidAliveImpl: () => false }
  });
  assert.equal(cc2.ok, true);
  assert.equal(cc2.alreadyCancelled, true);
  assert.equal(
    readState(stateDir).history.filter((h) => h.event === "audit_cancelled" && h.runId === "run-v25-1").length,
    1
  );

  // 6. reconcileDeadAudits transitions dead cancelling -> cancelled with single history event
  const deadCancelState = normalizeState({
    activeAudits: {
      "code:1": {
        runId: "run-dead-cancel",
        auditPid: 999995,
        runnerPid: null,
        jobId: null,
        mode: "code",
        round: 1,
        status: "cancelling",
        startedAt: "2026-12-21T00:00:00.000Z"
      }
    },
    history: []
  });
  reconcileDeadAudits(deadCancelState, "2026-12-21T00:01:00.000Z", { jobsRoot });
  reconcileDeadAudits(deadCancelState, "2026-12-21T00:02:00.000Z", { jobsRoot });
  assert.equal(deadCancelState.activeAudits["code:1"].status, "cancelled");
  assert.equal(deadCancelState.history.filter((h) => h.event === "audit_cancelled").length, 1);

  // 7. resetWorkflowState enforces all non-coordinator Swarm members are killed before persisting resetBoundary
  const oldMonitorConv = uuid(911);
  const oldSubConv = uuid(912);
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Old Swarm Title",
      members: {
        coordinator: { role: "coordinator", conversation_id: uuid(910), killed: false },
        monitor: { role: "worker", conversation_id: oldMonitorConv, killed: false, phase: "WAITING" }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@monitor old brief right before reset", time: new Date().toISOString() }),
      JSON.stringify({ seq: 2, agent: "monitor", text: "@coordinator [done] old done", time: new Date().toISOString() })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(subDir, `${oldSubConv}.json`),
    JSON.stringify({ conversationId: oldSubConv, state: "SUBAGENT_STATE_DONE" }),
    "utf8"
  );
  await assert.rejects(() => resetWorkflowState(stateDir, { jobsRoot }), (err) => err?.code === "CONCURRENT_ERROR");

  // Once old Swarm member is killed, reset succeeds and writes exact resetBoundary
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Old Swarm Title",
      members: {
        coordinator: { role: "coordinator", conversation_id: uuid(910), killed: false },
        monitor: { role: "worker", conversation_id: oldMonitorConv, killed: true, phase: "KILLED" }
      }
    }),
    "utf8"
  );
  const resetRes = await resetWorkflowState(stateDir, { note: "Round 2", jobsRoot });
  assert.equal(resetRes.ok, true);
  assert.deepEqual(resetRes.state.resetBoundary, {
    boardSeq: 2,
    memberConvIds: [oldMonitorConv],
    subagentConvIds: [oldSubConv]
  });
});

test("v2.5.0 telemetry resetBoundary isolation, title precedence, archives, liveAudit & codex.log ETag", async (t) => {
  const root = makeTmpDir(t, "mw-v25-tel-");
  const brainRoot = path.join(root, "brain");
  const storeDir = path.join(root, "store");
  const jobsRoot = path.join(storeDir, "jobs");
  const settingsPath = path.join(root, "settings.json");
  const convId = uuid(920);
  const oldMonitorConv = uuid(921);
  const newMonitorConv = uuid(922);
  const convDir = path.join(brainRoot, convId);
  const wfDir = path.join(convDir, "workflow");
  const swarmDir = path.join(convDir, ".system_generated", "swarm");
  const logsDir = path.join(convDir, ".system_generated", "logs");
  fs.mkdirSync(path.join(wfDir, "reviews"), { recursive: true });
  fs.mkdirSync(path.join(wfDir, "archive"), { recursive: true });
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(path.join(brainRoot, oldMonitorConv, ".system_generated", "logs"), { recursive: true });
  fs.mkdirSync(path.join(brainRoot, newMonitorConv, ".system_generated", "logs"), { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });

  const ctx = { brainRoot, storeDir, workflowSettingsPath: settingsPath };
  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>Transcript Fallback Title</USER_REQUEST>" }) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(brainRoot, oldMonitorConv, ".system_generated", "logs", "transcript.jsonl"), "", "utf8");
  fs.writeFileSync(path.join(brainRoot, newMonitorConv, ".system_generated", "logs", "transcript.jsonl"), "", "utf8");

  // 1. Archive filter excludes .tmp-*, *-conflict-*, and uncommitted marker dirs
  const committedId = "2026-12-20T10-00-00-000Z-abc12345";
  const committedDir = path.join(wfDir, "archive", committedId);
  const tmpDir = path.join(wfDir, "archive", ".tmp-deadbeef");
  const conflictDir = path.join(wfDir, "archive", "2026-12-20T10-00-00-000Z-conflict-deadbeef");
  const pendingId = "2026-12-20T11-00-00-000Z-pending1";
  const pendingDir = path.join(wfDir, "archive", pendingId);
  fs.mkdirSync(path.join(committedDir, "reviews"), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(conflictDir, { recursive: true });
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.mkdirSync(path.join(tmpDir, "reviews"), { recursive: true });
  fs.mkdirSync(path.join(conflictDir, "reviews"), { recursive: true });
  fs.mkdirSync(path.join(pendingDir, "reviews"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "reviews", "tmp.md"), "tmp\n", "utf8");
  fs.writeFileSync(path.join(conflictDir, "reviews", "conflict.md"), "conflict\n", "utf8");
  fs.writeFileSync(path.join(pendingDir, ".pending-reset.json"), JSON.stringify({ resetId: "pending1" }), "utf8");
  fs.writeFileSync(path.join(pendingDir, "reviews", "pending.md"), "pending\n", "utf8");

  assert.equal(isCommittedArchiveDirName(committedId), true);
  assert.equal(isCommittedArchiveDirName(".tmp-deadbeef"), false);
  assert.equal(isCommittedArchiveDirName("2026-12-20T10-00-00-000Z-conflict-deadbeef"), false);
  assert.equal(isSafeArchiveId("../escape"), false);
  assert.equal(ARCHIVE_ID_RE.test(committedId), true);

  // Archive has state.json referencing reviews/plan-round-1.md, which does NOT exist in archive (only in live!)
  fs.writeFileSync(
    path.join(committedDir, "state.json"),
    JSON.stringify({
      activeStage: "plan_final",
      planRound: 1,
      reviews: [{ key: "plan-round-1", mode: "plan", round: 1, file: "reviews/plan-round-1.md", verdict: "PASS" }],
      updatedAt: "2026-12-20T10:00:00.000Z"
    }),
    "utf8"
  );
  fs.writeFileSync(path.join(committedDir, "plan.md"), "# Archived Plan H1\n", "utf8");
  fs.writeFileSync(path.join(wfDir, "reviews", "plan-round-1.md"), "LIVE REVIEW MUST NOT LEAK", "utf8");

  // 2. Live state has resetBoundary isolating oldMonitorConv and boardSeq <= 5; no plan.md yet so title falls back to transcript (NOT old Swarm title!)
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Old Swarm Title",
      members: {
        coordinator: { role: "coordinator", conversation_id: convId, killed: false },
        monitor: { role: "worker", conversation_id: oldMonitorConv, killed: true, phase: "KILLED" }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 5, agent: "coordinator", text: "@monitor pre-reset 1s brief", time: new Date().toISOString() }),
      JSON.stringify({ seq: 6, agent: "coordinator", text: "unaddressed coord chatter", time: new Date().toISOString() }),
      JSON.stringify({ seq: 7, agent: "coordinator", text: "@old-only old mention", time: new Date().toISOString() })
    ].join("\n") + "\n",
    "utf8"
  );
  const liveJobId = "task-cli-live-audit";
  const liveJobDir = path.join(jobsRoot, liveJobId);
  fs.mkdirSync(liveJobDir, { recursive: true });
  fs.writeFileSync(
    path.join(liveJobDir, "meta.json"),
    JSON.stringify({
      id: liveJobId,
      status: "running",
      phase: "codex working",
      model: "gpt-6.2-sol",
      effort: "high",
      providerLabel: "ChatGPT",
      createdAt: "2026-12-21T00:00:00.000Z"
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(liveJobDir, "codex.log"),
    JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm test" } }) + "\n",
    "utf8"
  );

  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "plan_codex_r1",
      planRound: 0,
      resetBoundary: { boardSeq: 5, memberConvIds: [oldMonitorConv], subagentConvIds: [] },
      activeAudits: {
        "plan:1": {
          runId: "cli-run-1",
          auditPid: process.pid,
          runnerPid: null,
          jobId: liveJobId,
          mode: "plan",
          round: 1,
          status: "running",
          startedAt: "2026-12-21T00:00:00.000Z",
          route: { providerId: "chatgpt", providerLabel: "ChatGPT", model: "gpt-6.2-sol", effort: "high", engine: "codex_cli" }
        }
      }
    }),
    "utf8"
  );

  assert.deepEqual(
    listCommittedArchiveEntries(wfDir).map((a) => a.archiveId),
    [committedId]
  );

  const liveSnap1 = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convId,
    versionTag: "2.5.0",
    ctx
  });
  assert.equal(liveSnap1.readOnlyArchive, false);
  assert.equal(liveSnap1.selectedArchiveId, null);
  assert.equal(liveSnap1.archives.length, 1);
  assert.equal(liveSnap1.archives[0].id, committedId);
  assert.equal(liveSnap1.archives[0].archiveId, committedId);
  assert.equal(liveSnap1.archives[0].title, "Archived Plan H1");
  assert.equal(liveSnap1.archives[0].stageLabel, "计划定稿");
  assert.equal(liveSnap1.swarm, null); // swarmIsCurrentRun === false
  assert.equal(liveSnap1.conversations[0].title, "Transcript Fallback Title");

  // Synthesized audit card + liveAudit + liveActivity
  const synth = liveSnap1.agents.find((a) => a.agentId === "audit_plan_r1");
  assert.ok(synth);
  assert.equal(synth.kind, "audit");
  assert.equal(synth.canCancelAudit, true);
  assert.equal(synth.auditRunId, "cli-run-1");
  assert.match(synth.liveAction, /npm test/);
  assert.ok(liveSnap1.liveAudit);
  assert.equal(liveSnap1.liveAudit.key, "plan:1");
  assert.equal(liveSnap1.liveAudit.modelLabel, "ChatGPT · gpt-6.2-sol · high");
  assert.equal(liveSnap1.liveAudit.agentId, "audit_plan_r1");
  assert.match(liveSnap1.liveAudit.liveActivity, /npm test/);

  const auditDetail = buildAgentDetail({ brainRoot, jobsRoot, conversationId: convId, agentId: "audit_plan_r1", ctx });
  assert.equal(auditDetail.agentId, "audit_plan_r1");
  assert.match(auditDetail.codexJob.liveActivity, /npm test/);

  // Updating codex.log invalidates ETag immediately
  fs.writeFileSync(
    path.join(liveJobDir, "codex.log"),
    JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "node --test" } }) + "\n",
    "utf8"
  );
  const liveSnap2 = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convId,
    etag: liveSnap1.etag,
    versionTag: "2.5.0",
    ctx
  });
  assert.equal(Boolean(liveSnap2.unchanged), false);
  assert.notEqual(liveSnap2.etag, liveSnap1.etag);
  assert.match(liveSnap2.liveAudit.liveActivity, /node --test/);

  // Reused worker name `monitor` with new conversation_id + plan.md H1 wins title
  fs.writeFileSync(path.join(wfDir, "plan.md"), "# Current Run Plan H1\n", "utf8");
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Current Swarm Title",
      members: {
        coordinator: { role: "coordinator", conversation_id: convId, killed: false },
        monitor: { role: "worker", conversation_id: newMonitorConv, killed: false, phase: "WORKING" }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 5, agent: "coordinator", text: "@monitor pre-reset 1s brief", time: new Date().toISOString() }),
      JSON.stringify({ seq: 6, agent: "coordinator", text: "unaddressed coord chatter", time: new Date().toISOString() }),
      JSON.stringify({ seq: 7, agent: "coordinator", text: "@monitor new round brief", time: new Date().toISOString() }),
      JSON.stringify({ seq: 8, agent: "monitor", text: "@coordinator checking", time: new Date().toISOString() }),
      JSON.stringify({ seq: 9, agent: "coordinator", text: "@all notice", time: new Date().toISOString() })
    ].join("\n") + "\n",
    "utf8"
  );
  const liveSnap3 = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convId,
    versionTag: "2.5.0",
    ctx
  });
  assert.equal(liveSnap3.conversations[0].title, "Current Run Plan H1");
  assert.ok(liveSnap3.swarm);
  assert.equal(liveSnap3.swarm.isCurrentRun, true);
  assert.deepEqual(
    liveSnap3.swarm.boardTail.map((e) => e.seq),
    [7, 8, 9]
  );

  // Archive snapshot: isomorphic shape, zero leak from live reviews/plan-round-1.md, file-level + versionTag ETag
  assert.throws(
    () => buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, archiveId: "../bad", ctx }),
    (err) => err?.code === "INVALID_ARCHIVE_ID"
  );
  assert.throws(
    () => buildConversationWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, archiveId: pendingId, ctx }),
    (err) => err?.code === "ARCHIVE_NOT_FOUND"
  );
  const archSnap1 = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convId,
    archiveId: committedId,
    versionTag: "2.5.0",
    ctx
  });
  assert.equal(archSnap1.readOnlyArchive, true);
  assert.equal(archSnap1.selectedArchiveId, committedId);
  assert.equal(archSnap1.hasWorkflow, true);
  assert.equal(archSnap1.liveAudit, null);
  assert.deepEqual(archSnap1.agents, []);
  assert.equal(archSnap1.swarm, null);
  assert.equal(archSnap1.plan.title, "Archived Plan H1");
  // Live review file must NOT leak into archive snapshot!
  assert.equal(archSnap1.reviews[0].content, "");
  assert.equal(archSnap1.reviews[0].path, null);

  // versionTag change invalidates archive ETag
  const archSnapVer = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convId,
    archiveId: committedId,
    etag: archSnap1.etag,
    versionTag: "2.6.0",
    ctx
  });
  assert.equal(Boolean(archSnapVer.unchanged), false);
  assert.notEqual(archSnapVer.etag, archSnap1.etag);

  // Adding review inside archive invalidates archive ETag and serves archived content
  fs.writeFileSync(path.join(committedDir, "reviews", "plan-round-1.md"), "ARCHIVED REVIEW BODY", "utf8");
  const archSnap2 = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot,
    conversationId: convId,
    archiveId: committedId,
    etag: archSnap1.etag,
    versionTag: "2.5.0",
    ctx
  });
  assert.equal(Boolean(archSnap2.unchanged), false);
  assert.equal(archSnap2.reviews[0].content, "ARCHIVED REVIEW BODY");
});

test("v2.5.0 R1 regressions: JOB_INTEGRATING restore, reconciled archive state, dead liveAudit, unified jobsRoot, and archive eligibility", async (t) => {
  const dir = makeTmpDir(t, "mw-v25-r1-reg-");
  const brainRoot = path.join(dir, "brain");
  const defaultStoreDir = path.join(dir, "default-store");
  const customJobsRoot = path.join(dir, "custom-jobs");
  const settingsPath = path.join(dir, "settings.json");
  const convId = "99999999-9999-4999-8999-999999999999";
  const wfDir = path.join(brainRoot, convId, "workflow");
  fs.mkdirSync(wfDir, { recursive: true });
  fs.mkdirSync(customJobsRoot, { recursive: true });
  fs.writeFileSync(path.join(wfDir, "plan.md"), "# Plan R1 Reg\nBody.\n", "utf8");

  const ctx = { brainRoot, storeDir: defaultStoreDir, workflowSettingsPath: settingsPath };
  await saveWorkflowSettings({ reviewPolicies: { plan: "converge_3", code: "converge_3" } }, ctx);

  // 1. Pre-allocated jobId registered before beginAudit & discarded on ORDER_ERROR (zero orphan job dirs)
  const earlyCode = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "1", "--state-dir", wfDir, "--plan", path.join(wfDir, "plan.md")],
    {
      env: {
        ...process.env,
        MY_WORKFLOW_STORE_DIR: defaultStoreDir,
        MY_WORKFLOW_SETTINGS_PATH: settingsPath,
        MY_WORKFLOW_BRAIN_ROOT: brainRoot
      }
    }
  );
  assert.equal(earlyCode.code, 1);
  assert.match(earlyCode.stderr, /ORDER_ERROR/);
  const defaultJobsDir = path.join(defaultStoreDir, "jobs");
  const remainingJobs = fs.existsSync(defaultJobsDir) ? fs.readdirSync(defaultJobsDir) : [];
  assert.deepEqual(remainingJobs, [], "Guard failure before audit launch must discard preallocated queued job");

  // 2. JOB_INTEGRATING restores audit from cancelling -> running & passes custom jobsRoot to cancelJobImpl
  const intJobId = "task-integrating-reg";
  const intJobDir = path.join(customJobsRoot, intJobId);
  fs.mkdirSync(intJobDir, { recursive: true });
  fs.writeFileSync(
    path.join(intJobDir, "meta.json"),
    JSON.stringify({
      id: intJobId,
      kind: "task",
      status: "running",
      phase: "integrating staged changes",
      pid: process.pid,
      cwd: dir,
      createdAt: new Date().toISOString()
    }),
    "utf8"
  );
  await beginAudit(wfDir, {
    mode: "plan",
    round: 1,
    runId: "run-int-1",
    jobId: intJobId,
    policy: "converge_3",
    route: {
      providerId: "chatgpt",
      providerLabel: "ChatGPT",
      engine: "codex_cli",
      model: "gpt-6.2-sol",
      effort: "high"
    },
    jobsRoot: customJobsRoot
  });

  let cancelOptsSeen = null;
  const handlers = createSidecarHandlers({
    brainRoot,
    jobsRoot: customJobsRoot,
    workflowSettingsPath: settingsPath,
    ctx,
    cancelJobImpl: async (jobId, passedCtx, passedOpts) => {
      assert.equal("jobsRoot" in passedCtx, false, "jobsRoot override must never pollute strict runtime ctx");
      cancelOptsSeen = passedOpts;
      assert.equal(jobId, intJobId);
      const err = new Error("integrating");
      err.code = "JOB_INTEGRATING";
      throw err;
    }
  });
  const intRes = await handlers.handleCancelAudit({
    conversationId: convId,
    auditKey: "plan:1",
    runId: "run-int-1"
  });
  assert.equal(intRes.status, 409);
  assert.equal(intRes.body.code, "JOB_INTEGRATING");
  assert.equal(cancelOptsSeen?.jobsRoot, path.resolve(customJobsRoot));

  // Real unmocked handleCancelAudit with custom jobsRoot must succeed with 200 (never 500 from strict ctx validation)
  const unmockedHandlers = createSidecarHandlers({
    brainRoot,
    jobsRoot: customJobsRoot,
    workflowSettingsPath: settingsPath,
    ctx
  });
  const queuedCustomId = "task-custom-store-queued";
  fs.mkdirSync(path.join(customJobsRoot, queuedCustomId), { recursive: true });
  fs.writeFileSync(
    path.join(customJobsRoot, queuedCustomId, "meta.json"),
    JSON.stringify({
      id: queuedCustomId,
      kind: "task",
      status: "queued",
      phase: "queued",
      ownerPid: process.pid,
      cwd: dir,
      createdAt: new Date().toISOString()
    }),
    "utf8"
  );
  const rawBeforeCustomCancel = JSON.parse(fs.readFileSync(path.join(wfDir, "state.json"), "utf8"));
  rawBeforeCustomCancel.activeAudits["code:1"] = {
    runId: "run-custom-unmocked",
    auditPid: 999996,
    runnerPid: null,
    runnerPgid: null,
    runnerWinJobName: null,
    jobId: queuedCustomId,
    mode: "code",
    round: 1,
    policy: "converge_3",
    startedAt: new Date().toISOString(),
    status: "running"
  };
  fs.writeFileSync(path.join(wfDir, "state.json"), JSON.stringify(rawBeforeCustomCancel, null, 2), "utf8");
  const realCancelRes = await unmockedHandlers.handleCancelAudit({
    conversationId: convId,
    auditKey: "code:1",
    runId: "run-custom-unmocked"
  });
  assert.equal(realCancelRes.status, 200, JSON.stringify(realCancelRes.body));
  assert.equal(realCancelRes.body.cancelled, true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(customJobsRoot, queuedCustomId, "meta.json"), "utf8")).status,
    "cancelled"
  );
  // Audit state must be restored to running so subsequent finishAudit succeeds
  assert.equal(readState(wfDir).activeAudits["plan:1"].status, "running");

  const stagedPath = path.join(wfDir, "reviews", ".tmp-plan-round-1-run-int-1.md");
  fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
  fs.writeFileSync(stagedPath, "PASS body\nVERDICT: PASS\n", "utf8");
  const finRes = await finishAudit(wfDir, {
    key: "plan:1",
    runId: "run-int-1",
    mode: "plan",
    round: 1,
    exitCode: 0,
    stagedReviewPath: stagedPath,
    verdict: "PASS",
    policy: "converge_3",
    jobId: intJobId,
    jobsRoot: customJobsRoot
  });
  assert.equal(finRes.committed, true);

  // 3. Dead running audit must NOT surface as liveAudit or canCancelAudit
  const rawState = JSON.parse(fs.readFileSync(path.join(wfDir, "state.json"), "utf8"));
  rawState.activeAudits["plan:2"] = {
    runId: "run-dead-live-check",
    auditPid: 999997,
    runnerPid: null,
    runnerPgid: null,
    runnerWinJobName: null,
    jobId: null,
    mode: "plan",
    round: 2,
    policy: "converge_3",
    startedAt: "2026-12-21T10:00:00.000Z",
    status: "running"
  };
  fs.writeFileSync(path.join(wfDir, "state.json"), JSON.stringify(rawState, null, 2), "utf8");

  const deadSnap = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot: customJobsRoot,
    conversationId: convId,
    versionTag: "2.5.0",
    ctx
  });
  assert.equal(deadSnap.liveAudit, null, "Dead running audit must never populate liveAudit");
  const deadAgent = deadSnap.agents.find((a) => a.auditRunId === "run-dead-live-check");
  assert.ok(deadAgent);
  assert.equal(deadAgent.canCancelAudit, false, "Dead running audit agent card must not be cancellable");

  // 4. R2 #5: Dead cancelling audit (after 504 timeout + delayed exit) MUST remain visible in liveAudit & cancellable for retry until terminal commit
  rawState.activeAudits["plan:2"].status = "cancelling";
  rawState.activeAudits["plan:2"].cancelReason = "cancelled by user";
  fs.writeFileSync(path.join(wfDir, "state.json"), JSON.stringify(rawState, null, 2), "utf8");
  const cancellingDeadSnap = buildConversationWorkflowSnapshot({
    brainRoot,
    jobsRoot: customJobsRoot,
    conversationId: convId,
    versionTag: "2.5.0",
    ctx
  });
  assert.ok(cancellingDeadSnap.liveAudit, "Dead cancelling audit must stay visible in liveAudit until retry commits terminal cancelled");
  assert.equal(cancellingDeadSnap.liveAudit.status, "cancelling");
  assert.equal(cancellingDeadSnap.liveAudit.isLive, false);
  assert.equal(cancellingDeadSnap.liveAudit.canCancel, true);
  const cancellingAgent = cancellingDeadSnap.agents.find((a) => a.auditRunId === "run-dead-live-check");
  assert.equal(cancellingAgent?.canCancelAudit, true);

  // 5. resetWorkflowState archives reconciled cancelling -> cancelled + audit_cancelled history event
  const resetOut = await resetWorkflowState(wfDir, { note: "Fresh round", jobsRoot: customJobsRoot });
  const archivedState = JSON.parse(fs.readFileSync(path.join(resetOut.archiveDir, "state.json"), "utf8"));
  assert.equal(archivedState.activeAudits["plan:2"].status, "cancelled");
  assert.equal(
    archivedState.history.some((h) => h.event === "audit_cancelled" && h.runId === "run-dead-live-check"),
    true,
    "Archived state must preserve reconciled audit_cancelled history"
  );

  // 5. Consistent committed archive eligibility: empty archive dir rejected by both enumeration and replay
  const emptyArchId = "2026-12-20T00-00-00-000Z-empty123";
  fs.mkdirSync(path.join(wfDir, "archive", emptyArchId), { recursive: true });
  assert.equal(resolveCommittedArchiveEntry(wfDir, emptyArchId), null);
  assert.equal(listCommittedArchiveEntries(wfDir).some((a) => a.archiveId === emptyArchId), false);
  assert.throws(
    () =>
      buildConversationWorkflowSnapshot({
        brainRoot,
        jobsRoot: customJobsRoot,
        conversationId: convId,
        archiveId: emptyArchId,
        ctx
      }),
    (err) => err?.code === "ARCHIVE_NOT_FOUND"
  );
  // abortCancelAudit returns false on non-cancelling state
  const noopAbort = await abortCancelAudit(wfDir, { key: "plan:1", runId: "missing", jobsRoot: customJobsRoot });
  assert.equal(noopAbort.restored, false);
});

test("v2.5.0 incremental plan: snapshots, unified diff, planContextComplete R1->R2->R3, strict resume fallback, and joint rollback", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const crypto = await import("node:crypto");
  const root = makeTmpDir(t, "mw-inc-plan-");
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "workflow");
  const codexHome = path.join(root, "codex-home");
  const storeDir = path.join(root, "store");
  const jobsRoot = path.join(storeDir, "jobs");
  const settingsPath = path.join(root, "settings.json");
  const brainRoot = path.join(root, "brain");
  const planPath = path.join(stateDir, "plan.md");
  for (const d of [ws, path.join(stateDir, "reviews"), codexHome, jobsRoot, brainRoot]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Configure native_http_chat provider and codex_cli provider
  fs.writeFileSync(
    path.join(storeDir, "providers.json"),
    JSON.stringify({
      version: 2,
      defaultProvider: "ds",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" },
        {
          id: "ds",
          label: "DeepSeek",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://api.deepseek.example/v1",
          wireApi: "chat",
          models: [{ alias: "chat", id: "deepseek-v4-pro", efforts: ["low", "medium", "high"], effort: "high" }]
        }
      ]
    })
  );
  const wfCtx = { storeDir, workflowSettingsPath: settingsPath, brainRoot, codexHome };
  await saveWorkflowSettings(
    {
      reviewPolicies: { plan: "converge_3", code: "converge_3" },
      codexOverrides: { plan: { provider: "ds", model: "chat", effort: "high" } }
    },
    wfCtx
  );

  const mockRunner = path.join(root, "mock-plan-runner.mjs");
  fs.writeFileSync(
    mockRunner,
    `import fs from "node:fs";
import path from "node:path";
const jobsRoot = process.env.TEST_JOBS_ROOT;
const args = process.argv.slice(2);
const val = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
};
const jobId = val("--job-id");
const providerId = val("--provider");
const rawModel = val("--model");
const model = rawModel === "chat" ? "deepseek-v4-pro" : rawModel === "sol" ? "gpt-6.2-sol" : rawModel;
const effort = val("--effort");
const engine = providerId === "ds" ? "native_http_chat" : "codex_cli";
const baseUrl = providerId === "ds" ? "https://api.deepseek.example/v1" : null;
const prompt = args[args.length - 1] || "";
const logDir = path.join(jobsRoot, jobId);
fs.mkdirSync(logDir, { recursive: true });
let workspaceInspection;
if (engine === "native_http_chat") {
  const snapMatch = prompt.match(/^Read the full plan document directly from:\\s*(.+)$/m);
  const snapCandidate = snapMatch ? snapMatch[1].trim() : "";
  const snapReal = snapCandidate && fs.existsSync(snapCandidate) ? fs.realpathSync(snapCandidate) : null;
  workspaceInspection = {
    inspected: false,
    successfulReads: 0,
    failedReads: 0,
    inspectedPaths: [],
    readFiles: snapReal ? [snapReal] : [],
    fullyReadFiles: snapReal ? [snapReal] : []
  };
}
fs.writeFileSync(path.join(logDir, "meta.json"), JSON.stringify({
  id: jobId,
  kind: "task",
  status: "completed",
  phase: "done",
  pid: process.pid,
  cwd: process.cwd(),
  providerId,
  providerLabel: providerId,
  baseUrl,
  engine,
  model,
  effort,
  sessionId: "sess-plan-inc",
  ...(workspaceInspection ? { workspaceInspection } : {}),
  createdAt: new Date().toISOString(),
  finishedAt: new Date().toISOString()
}));
if (engine === "native_http_chat" && process.env.SKIP_SESSION !== "1") {
  fs.writeFileSync(path.join(logDir, "session.json"), JSON.stringify({
    version: 1,
    jobId,
    sessionId: "sess-plan-inc",
    providerId,
    baseUrl,
    model,
    kind: "task",
    cwd: process.cwd(),
    messages: [{ role: "user", content: prompt }, { role: "assistant", content: "ok" }]
  }));
}
if (process.env.RECORD_EFFORT_FILE) {
  fs.appendFileSync(process.env.RECORD_EFFORT_FILE, JSON.stringify({ jobId, effort, promptLen: prompt.length }) + "\\n");
}
const verdict = process.env.MOCK_VERDICT === "PASS"
  ? "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\\nVERDICT: PASS"
  : "- [HIGH] Refine step\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=1 MEDIUM=0 LOW=0\\nVERDICT: REVISE";
process.stdout.write("[codex task | session=sess-plan-inc]\\n\\nReview ok.\\n" + verdict + "\\n");
`
  );

  const effortLog = path.join(root, "efforts.jsonl");
  const envBase = {
    ...process.env,
    CODEX_HOME: codexHome,
    MY_WORKFLOW_STORE_DIR: storeDir,
    MY_WORKFLOW_SETTINGS_PATH: settingsPath,
    MY_WORKFLOW_BRAIN_ROOT: brainRoot,
    MY_WORKFLOW_RUNNER_PATH: mockRunner,
    TEST_JOBS_ROOT: jobsRoot,
    RECORD_EFFORT_FILE: effortLog
  };

  // R1: normal plan -> inlined, snapshot saved, planSha256 recorded, planContextComplete=true
  const planV1 = "# Plan v1\nStep 1: Keep effort constant.\nStep 2: Build safely.\n";
  fs.writeFileSync(planPath, planV1, "utf8");
  const shaV1 = crypto.createHash("sha256").update(planV1, "utf8").digest("hex");
  const r1 = await runNode([AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath], {
    cwd: ws,
    env: envBase
  });
  assert.equal(r1.code, 0, r1.stderr);
  const st1 = readState(stateDir);
  assert.equal(st1.reviews[0].planSnapshotFile, "reviews/plan-snapshot-r1.md");
  assert.equal(st1.reviews[0].planSha256, shaV1);
  assert.equal(st1.reviews[0].planContextComplete, true);
  assert.equal(fs.readFileSync(path.join(stateDir, "reviews", "plan-snapshot-r1.md"), "utf8"), planV1);

  // R2 dry-run with small edit: unified diff inlined, SEVERITY_RESUME_REMINDER used, zero writes to stateDir
  const planV2Small = "# Plan v1\nStep 1: Keep effort strictly constant.\nStep 2: Build safely.\n";
  fs.writeFileSync(planPath, planV2Small, "utf8");
  const reviewsBeforeDry = fs.readdirSync(path.join(stateDir, "reviews")).sort();
  const r2Dry = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath, "--dry-run"],
    { cwd: ws, env: envBase }
  );
  assert.equal(r2Dry.code, 0, r2Dry.stderr);
  assert.deepEqual(fs.readdirSync(path.join(stateDir, "reviews")).sort(), reviewsBeforeDry);
  const r2DryJson = JSON.parse(r2Dry.stdout);
  assert.equal(r2DryJson.incrementalMode, "plan_diff");
  assert.equal(r2DryJson.r1ContextMode, "resume");
  assert.equal(r2DryJson.planInlinedInPrompt, true);
  assert.equal(r2DryJson.planContextComplete, true);
  assert.equal(r2DryJson.route.effort, "high");
  assert.match(r2DryJson.prompt, /Output contract reminder \(resumed Round 2\+\):/);
  assert.equal(r2DryJson.prompt.includes("Canonical 4-tier severity rubric:"), false);
  assert.match(r2DryJson.prompt, /-Step 1: Keep effort constant\./);
  assert.match(r2DryJson.prompt, /\+Step 1: Keep effort strictly constant\./);

  // Cross-engine fallback: switching to codex_cli rejects resume of native_http_chat session
  await saveWorkflowSettings({ codexOverrides: { plan: { provider: "chatgpt", model: "follow", effort: "follow" } } }, wfCtx);
  const r2Cross = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath, "--provider", "chatgpt", "--dry-run"],
    { cwd: ws, env: envBase }
  );
  assert.equal(r2Cross.code, 0, r2Cross.stderr);
  assert.equal(JSON.parse(r2Cross.stdout).destinationMatch, false);
  assert.equal(JSON.parse(r2Cross.stdout).r1ContextMode, "inline");
  await saveWorkflowSettings({ codexOverrides: { plan: { provider: "ds", model: "chat", effort: "high" } } }, wfCtx);

  // Corrupt & missing HTTP session.json fallback cleanly to fresh session
  const r1SessPath = path.join(jobsRoot, st1.reviews[0].jobId, "session.json");
  const origSess = fs.readFileSync(r1SessPath, "utf8");
  fs.writeFileSync(r1SessPath, "{corrupt json", "utf8");
  const r2Corrupt = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath, "--dry-run"],
    { cwd: ws, env: envBase }
  );
  assert.equal(r2Corrupt.code, 0, r2Corrupt.stderr);
  assert.equal(JSON.parse(r2Corrupt.stdout).destinationMatch, false);
  assert.equal(JSON.parse(r2Corrupt.stdout).r1ContextMode, "inline");

  fs.unlinkSync(r1SessPath);
  const r2MissingSess = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath, "--dry-run"],
    { cwd: ws, env: envBase }
  );
  assert.equal(r2MissingSess.code, 0, r2MissingSess.stderr);
  assert.equal(JSON.parse(r2MissingSess.stdout).destinationMatch, false);
  fs.writeFileSync(r1SessPath, origSess, "utf8");

  // R2 live run with huge plan (>18000 chars) falls back to file_ref -> records planContextComplete=false
  const planV2Huge = "# Plan v2 Huge\n" + "H".repeat(20_000) + "\n";
  fs.writeFileSync(planPath, planV2Huge, "utf8");
  const r2Huge = await runNode([AUDIT_SCRIPT, "plan", "--round", "2", "--state-dir", stateDir, "--file", planPath], {
    cwd: ws,
    env: envBase
  });
  assert.equal(r2Huge.code, 0, r2Huge.stderr);
  const st2 = readState(stateDir);
  assert.equal(st2.reviews[1].planSnapshotFile, "reviews/plan-snapshot-r2.md");
  assert.equal(st2.reviews[1].planContextComplete, false);

  // R3 with compact plan: prevReview.planContextComplete === false MUST rebuild full context (NO plan_diff!)
  const planV3 = "# Plan v3 Compact\nShort enough to inline.\n";
  fs.writeFileSync(planPath, planV3, "utf8");
  const r3Dry = await runNode(
    [AUDIT_SCRIPT, "plan", "--round", "3", "--state-dir", stateDir, "--file", planPath, "--dry-run"],
    { cwd: ws, env: envBase }
  );
  assert.equal(r3Dry.code, 0, r3Dry.stderr);
  const r3DryJson = JSON.parse(r3Dry.stdout);
  assert.equal(r3DryJson.r1ContextMode, "resume");
  assert.equal(r3DryJson.incrementalMode, "full");
  assert.equal(r3DryJson.planInlinedInPrompt, true);
  assert.equal(r3DryJson.planContextComplete, true);
  assert.match(r3DryJson.prompt, /Short enough to inline\./);
  assert.equal(r3DryJson.route.effort, "high");

  const r3Live = await runNode([AUDIT_SCRIPT, "plan", "--round", "3", "--state-dir", stateDir, "--file", planPath], {
    cwd: ws,
    env: { ...envBase, MOCK_VERDICT: "PASS" }
  });
  assert.equal(r3Live.code, 0, r3Live.stderr);
  assert.equal(readState(stateDir).reviews[2].planContextComplete, true);

  // Effort stayed strictly unchanged across all 3 rounds
  const efforts = fs.readFileSync(effortLog, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(efforts.length, 3);
  assert.deepEqual(efforts.map((e) => e.effort), ["high", "high", "high"]);

  // Joint rollback & staged snapshot cleanup on finishAudit failure / missing staged snapshot
  const rbDir = makeTmpDir(t, "mw-joint-rb-");
  const rbReviews = path.join(rbDir, "reviews");
  fs.mkdirSync(rbReviews, { recursive: true });
  const prevRev = path.join(rbReviews, "plan-round-1.md");
  const prevSnap = path.join(rbReviews, "plan-snapshot-r1.md");
  fs.writeFileSync(prevRev, "OLD REVIEW\n");
  fs.writeFileSync(prevSnap, "OLD SNAP\n");
  await beginAudit(rbDir, {
    mode: "plan",
    round: 1,
    runId: "rb-1",
    policy: "strict_2",
    route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli", effort: "high" },
    jobsRoot
  });
  const stagedRev = path.join(rbReviews, ".tmp-plan-round-1-rb-1.md");
  fs.writeFileSync(stagedRev, "NEW REVIEW\n");
  await assert.rejects(
    () =>
      finishAudit(rbDir, {
        key: "plan:1",
        runId: "rb-1",
        mode: "plan",
        round: 1,
        exitCode: 0,
        stagedReviewPath: stagedRev,
        stagedPlanSnapshotPath: path.join(rbReviews, "does-not-exist-snap.md"),
        verdict: "PASS",
        jobsRoot
      }),
    /Missing staged plan snapshot/
  );
  assert.equal(fs.readFileSync(prevRev, "utf8"), "OLD REVIEW\n");
  assert.equal(fs.readFileSync(prevSnap, "utf8"), "OLD SNAP\n");
  assert.equal(readState(rbDir).planRound, 0);

  // Real mid-commit joint rollback: Move 0 replaces plan-round-1.md, Move 1 fails on non-empty backup dir -> Move 0 rolls back!
  const stagedSnapMid = path.join(rbReviews, ".tmp-plan-snapshot-r1-rb-1-mid.md");
  fs.writeFileSync(stagedSnapMid, "NEW SNAP MID\n");
  const blockingSnapBakDir = `${prevSnap}.bak.rb-1`;
  fs.mkdirSync(blockingSnapBakDir, { recursive: true });
  fs.writeFileSync(path.join(blockingSnapBakDir, "blocker.txt"), "block-rename");
  await assert.rejects(() =>
    finishAudit(rbDir, {
      key: "plan:1",
      runId: "rb-1",
      mode: "plan",
      round: 1,
      exitCode: 0,
      stagedReviewPath: stagedRev,
      stagedPlanSnapshotPath: stagedSnapMid,
      verdict: "PASS",
      jobsRoot
    })
  );
  fs.rmSync(blockingSnapBakDir, { recursive: true, force: true });
  assert.equal(fs.readFileSync(prevRev, "utf8"), "OLD REVIEW\n");
  assert.equal(fs.readFileSync(prevSnap, "utf8"), "OLD SNAP\n");
  assert.equal(fs.readFileSync(stagedRev, "utf8"), "NEW REVIEW\n");
  assert.equal(readState(rbDir).planRound, 0);
  fs.rmSync(stagedSnapMid, { force: true });

  // Failed finishAudit cleans up both staged review & staged snapshot
  const stagedSnap = path.join(rbReviews, ".tmp-plan-snapshot-r1-rb-1.md");
  fs.writeFileSync(stagedSnap, "NEW SNAP\n");
  const failFin = await finishAudit(rbDir, {
    key: "plan:1",
    runId: "rb-1",
    mode: "plan",
    round: 1,
    exitCode: 1,
    stagedReviewPath: stagedRev,
    stagedPlanSnapshotPath: stagedSnap,
    jobsRoot
  });
  assert.equal(failFin.committed, false);
  assert.equal(fs.existsSync(stagedRev), false);
  assert.equal(fs.existsSync(stagedSnap), false);
  assert.equal(spawnSync("git", ["--version"]).status, 0);
});

test("v2.5.0 incremental code: two-tree snapshot, dry-run isolation, 3 branches, stability guard, and CLI resume retry", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const gitCheck = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (gitCheck.status !== 0) return;

  const root = makeTmpDir(t, "mw-inc-code-");
  const repo = path.join(root, "repo");
  const stateDir = path.join(root, "workflow");
  const codexHome = path.join(root, "codex-home");
  const storeDir = path.join(root, "store");
  const jobsRoot = path.join(storeDir, "jobs");
  const settingsPath = path.join(root, "settings.json");
  const brainRoot = path.join(root, "brain");
  const planPath = path.join(stateDir, "plan.md");
  for (const d of [repo, path.join(stateDir, "reviews"), codexHome, jobsRoot, brainRoot]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const runGit = (args, cwd = repo) => {
    const res = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return (res.stdout || "").trim();
  };
  runGit(["init"]);
  runGit(["config", "user.email", "test@example.com"]);
  runGit(["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, ".gitignore"), "*.log\n", "utf8");
  fs.writeFileSync(path.join(repo, "tracked.js"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "deleted.js"), "export const gone = true;\n", "utf8");
  fs.writeFileSync(path.join(repo, "ignored-tracked.log"), "track-v1\n", "utf8");
  runGit(["add", ".gitignore", "tracked.js", "deleted.js"]);
  runGit(["add", "-f", "ignored-tracked.log"]);
  runGit(["commit", "-m", "init"]);

  const listObjFiles = (objDir) => {
    const files = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else files.push(path.relative(objDir, p));
      }
    };
    if (fs.existsSync(objDir)) walk(objDir);
    return files.sort();
  };

  // Dry-run captureWorkspaceTreeSha + computeTwoTreeChanges covers tracked, gitignored-tracked, deleted, untracked, spaces, with ZERO .git/objects write
  const realObjDir = path.join(repo, ".git", "objects");
  const realIndexPath = path.join(repo, ".git", "index");
  const objsBefore = listObjFiles(realObjDir);
  const indexBefore = fs.readFileSync(realIndexPath);
  const snap1 = captureWorkspaceTreeSha(repo, { dryRun: true });
  assert.match(snap1.treeSha, /^[0-9a-f]{40}$/);
  assert.ok(snap1.tempObjectDir);
  const tree1 = snap1.treeSha;
  snap1.cleanup();
  assert.equal(fs.existsSync(snap1.tempObjectDir), false);
  assert.deepEqual(listObjFiles(realObjDir), objsBefore);
  assert.equal(Buffer.compare(fs.readFileSync(realIndexPath), indexBefore), 0);

  fs.writeFileSync(path.join(repo, "tracked.js"), "export const v = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "ignored-tracked.log"), "track-v2\n", "utf8");
  fs.unlinkSync(path.join(repo, "deleted.js"));
  fs.writeFileSync(path.join(repo, "file with spaces.js"), "export const sp = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "untracked-ignored.log"), "should-not-appear\n", "utf8");
  const snap2 = captureWorkspaceTreeSha(repo, { dryRun: true });
  try {
    const delta = computeTwoTreeChanges(tree1, snap2.treeSha, repo, { tempObjectDir: snap2.tempObjectDir });
    assert.equal(delta.empty, false);
    assert.deepEqual(delta.changedFiles.sort(), [
      "deleted.js",
      "file with spaces.js",
      "ignored-tracked.log",
      "tracked.js"
    ]);
  } finally {
    snap2.cleanup();
  }
  assert.deepEqual(listObjFiles(realObjDir), objsBefore);
  assert.equal(Buffer.compare(fs.readFileSync(realIndexPath), indexBefore), 0);

  // Full CLI Code R1 -> R2 workflow
  fs.writeFileSync(
    path.join(storeDir, "providers.json"),
    JSON.stringify({
      version: 2,
      defaultProvider: "chatgpt",
      providers: [
        { id: "chatgpt", label: "ChatGPT", aliases: ["pro"], auth: "chatgpt_oauth" },
        {
          id: "ds",
          label: "DeepSeek",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://api.deepseek.example/v1",
          wireApi: "chat",
          models: [{ alias: "chat", id: "deepseek-v4-pro", efforts: ["high"], effort: "high" }]
        }
      ]
    })
  );
  const wfCtx = { storeDir, workflowSettingsPath: settingsPath, brainRoot, codexHome };
  await saveWorkflowSettings({ reviewPolicies: { plan: "quick_1", code: "converge_3" } }, wfCtx);
  const planBody = "# Finalized Plan\nShip incremental code reviews cleanly.\n";
  fs.writeFileSync(planPath, planBody, "utf8");

  const callsFile = path.join(root, "runner-calls.jsonl");
  const mockRunner = path.join(root, "mock-code-runner.mjs");
  fs.writeFileSync(
    mockRunner,
    `import fs from "node:fs";
import path from "node:path";
const jobsRoot = process.env.TEST_JOBS_ROOT;
const callsFile = process.env.CALLS_FILE;
const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : null; };
const jobId = val("--job-id");
const isResume = args.includes("--resume");
const providerId = val("--provider");
const rawModel = val("--model");
const model = rawModel === "chat" ? "deepseek-v4-pro" : rawModel === "sol" ? "gpt-6.2-sol" : rawModel;
const effort = val("--effort");
const prompt = args[args.length - 1] || "";
const callIdx = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").trim().split(/\\r?\\n/).filter(Boolean).length + 1 : 1;
fs.appendFileSync(callsFile, JSON.stringify({ callIdx, jobId, isResume, hasParent: args.includes("--parent-job"), effort, prompt }) + "\\n");

const jDir = path.join(jobsRoot, jobId);
fs.mkdirSync(jDir, { recursive: true });
const mode = process.env.MOCK_SCENARIO || "inspect_diff";
if (mode === "mutate_file") {
  fs.appendFileSync(path.join(process.cwd(), "tracked.js"), "// mutated\\n");
}
if (mode === "mutate_tracked_in_statedir") {
  fs.appendFileSync(path.join(process.cwd(), "Docs", "guide.md"), "mutated during review\\n");
}
if (mode === "break_git") {
  fs.renameSync(path.join(process.cwd(), ".git", "HEAD"), path.join(process.cwd(), ".git", "HEAD.hidden"));
}
if (mode === "resume_loss_once" && callIdx === 1) {
  fs.writeFileSync(path.join(jDir, "codex.log"), "");
  fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({ id: jobId, status: "failed", exitCode: 1 }));
  process.stderr.write("Error: session not found for resume\\n");
  process.exit(1);
}
if (mode === "resume_loss_always") {
  fs.writeFileSync(path.join(jDir, "codex.log"), "");
  fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({ id: jobId, status: "failed", exitCode: 1 }));
  process.stderr.write("Error: no rollout found for thread\\n");
  process.exit(1);
}
if (mode === "resume_loss_after_activity" && callIdx === 1) {
  fs.writeFileSync(path.join(jDir, "codex.log"), JSON.stringify({ type: "item.completed", item: { type: "file_read", path: "tracked.js" } }) + "\\n");
  fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({ id: jobId, status: "failed", exitCode: 1 }));
  process.stderr.write("Error: session not found\\n");
  process.exit(1);
}
if (mode === "resume_loss_after_reasoning_started" && callIdx === 1) {
  fs.writeFileSync(path.join(jDir, "codex.log"), JSON.stringify({ type: "item.started", item: { type: "reasoning", id: "r1" } }) + "\\n");
  fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({ id: jobId, status: "failed", exitCode: 1 }));
  process.stderr.write("Error: session not found\\n");
  process.exit(1);
}
if (mode === "resume_loss_after_read_file_completed" && callIdx === 1) {
  fs.writeFileSync(path.join(jDir, "codex.log"), JSON.stringify({ type: "item.completed", item: { type: "read_file", path: "tracked.js" } }) + "\\n");
  fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({ id: jobId, status: "failed", exitCode: 1 }));
  process.stderr.write("Error: session not found\\n");
  process.exit(1);
}
if (mode === "cancel_before_retry" && callIdx === 1) {
  const stPath = process.env.CANCEL_STATE_PATH;
  const st = JSON.parse(fs.readFileSync(stPath, "utf8"));
  for (const e of Object.values(st.activeAudits)) {
    if (e.status === "running") e.status = "cancelling";
  }
  fs.writeFileSync(stPath, JSON.stringify(st, null, 2));
  fs.writeFileSync(path.join(jDir, "codex.log"), "");
  process.stderr.write("Error: session not found\\n");
  process.exit(1);
}

const logLines = mode === "inspect_read"
  ? [JSON.stringify({ type: "item.completed", item: { type: "file_read", path: "tracked.js" } })]
  : [JSON.stringify({
      type: "item.completed",
      item: {
        type: "command_execution",
        command: "git diff 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222",
        exit_code: 0,
        aggregated_output: "diff --git a/tracked.js b/tracked.js\\n@@ -1 +1 @@\\n-old\\n+new\\n"
      }
    })];
fs.writeFileSync(path.join(jDir, "codex.log"), logLines.join("\\n") + "\\n");
const engine = providerId === "ds" ? "native_http_chat" : "codex_cli";
fs.writeFileSync(path.join(jDir, "meta.json"), JSON.stringify({
  id: jobId, kind: "task", status: "completed", phase: "done", pid: process.pid, cwd: process.cwd(),
  providerId, providerLabel: providerId, baseUrl: engine === "native_http_chat" ? "https://api.deepseek.example/v1" : null,
  engine, model, effort, sessionId: "sess-code-inc", createdAt: new Date().toISOString(), finishedAt: new Date().toISOString()
}));
const verdict = process.env.MOCK_VERDICT === "PASS"
  ? "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\\nVERDICT: PASS"
  : "- [HIGH] Fix tracked.js:1\\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=1 MEDIUM=0 LOW=0\\nVERDICT: REVISE";
process.stdout.write("[codex task | session=sess-code-inc]\\n\\nChecked.\\n" + verdict + "\\n");
`
  );

  const envBase = {
    ...process.env,
    CODEX_HOME: codexHome,
    MY_WORKFLOW_STORE_DIR: storeDir,
    MY_WORKFLOW_SETTINGS_PATH: settingsPath,
    MY_WORKFLOW_BRAIN_ROOT: brainRoot,
    MY_WORKFLOW_RUNNER_PATH: mockRunner,
    TEST_JOBS_ROOT: jobsRoot,
    CALLS_FILE: callsFile
  };

  // Finalize plan R1 quickly
  const p1 = await runNode([AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", stateDir, "--file", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_VERDICT: "PASS" }
  });
  assert.equal(p1.code, 0, p1.stderr);

  // Code R1 (REVISE) -> commits real reviewTreeSha + planSha256 + planContextComplete=true
  const c1 = await runNode([AUDIT_SCRIPT, "code", "--round", "1", "--state-dir", stateDir, "--plan", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_VERDICT: "REVISE" }
  });
  assert.equal(c1.code, 0, c1.stderr);
  const stC1 = readState(stateDir);
  const c1Rec = stC1.reviews.find((r) => r.mode === "code" && r.round === 1);
  assert.match(c1Rec.reviewTreeSha, /^[0-9a-f]{40}$/);
  assert.match(c1Rec.planSha256, /^[0-9a-f]{64}$/);
  assert.equal(c1Rec.planContextComplete, true);

  // Branch 3 (empty delta) when prevVerdict === REVISE
  const emptyReviseDry = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath, "--dry-run"],
    { cwd: repo, env: envBase }
  );
  assert.equal(emptyReviseDry.code, 0, emptyReviseDry.stderr);
  const emptyReviseJson = JSON.parse(emptyReviseDry.stdout);
  assert.equal(emptyReviseJson.incrementalMode, "code_empty_delta");
  assert.match(emptyReviseJson.prompt, /Do NOT rely on the empty incremental diff/);
  assert.match(emptyReviseJson.prompt, /Round 1 returned REVISE/);

  // Branch 3 (empty delta) when prevVerdict === PASS (under strict_2 where earlyPass=false so R2 is still eligible)
  await mutateState(stateDir, (s) => {
    s.activePolicies.code = "strict_2";
    s.reviews.find((r) => r.mode === "code" && r.round === 1).verdict = "PASS";
  });
  await saveWorkflowSettings({ reviewPolicies: { plan: "quick_1", code: "strict_2" } }, wfCtx);
  const emptyPassDry = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath, "--dry-run"],
    { cwd: repo, env: envBase }
  );
  assert.equal(emptyPassDry.code, 0, emptyPassDry.stderr);
  const emptyPassJson = JSON.parse(emptyPassDry.stdout);
  assert.equal(emptyPassJson.incrementalMode, "code_empty_delta");
  assert.match(emptyPassJson.prompt, /independent verification pass/);
  await mutateState(stateDir, (s) => {
    s.activePolicies.code = "converge_3";
    s.reviews.find((r) => r.mode === "code" && r.round === 1).verdict = "REVISE";
  });
  await saveWorkflowSettings({ reviewPolicies: { plan: "quick_1", code: "converge_3" } }, wfCtx);

  // Branch 2 (non-empty two-tree delta) + dry-run leaves real .git/objects untouched
  fs.writeFileSync(path.join(repo, "tracked.js"), "export const v = 3;\n", "utf8");
  const objsBeforeR2Dry = listObjFiles(realObjDir);
  const c2Dry = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath, "--dry-run"],
    { cwd: repo, env: envBase }
  );
  assert.equal(c2Dry.code, 0, c2Dry.stderr);
  assert.deepEqual(listObjFiles(realObjDir), objsBeforeR2Dry);
  const c2DryJson = JSON.parse(c2Dry.stdout);
  assert.equal(c2DryJson.incrementalMode, "code_tree_diff");
  assert.equal(c2DryJson.prevReviewTreeSha, c1Rec.reviewTreeSha);
  assert.notEqual(c2DryJson.currentTreeSha, c1Rec.reviewTreeSha);
  assert.match(c2DryJson.prompt, new RegExp(`git diff ${c1Rec.reviewTreeSha} ${c2DryJson.currentTreeSha}`));
  assert.equal(c2DryJson.prompt.includes("Ship incremental code reviews cleanly."), false);

  // planSha256 change forces full fallback (incrementalMode === "full")
  fs.writeFileSync(planPath, "# Finalized Plan\nUpdated requirement!\n", "utf8");
  const planChangedDry = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath, "--dry-run"],
    { cwd: repo, env: envBase }
  );
  assert.equal(planChangedDry.code, 0, planChangedDry.stderr);
  const planChangedJson = JSON.parse(planChangedDry.stdout);
  assert.equal(planChangedJson.incrementalMode, "full");
  assert.match(planChangedJson.prompt, /Updated requirement!/);
  fs.writeFileSync(planPath, planBody, "utf8");

  // planSha256 matched BUT planContextComplete === false (HTTP chat) keeps code_tree_diff AND re-inlines plan body
  const c1JobId = c1Rec.jobId;
  const httpSessPath = path.join(jobsRoot, c1JobId, "session.json");
  fs.writeFileSync(
    httpSessPath,
    JSON.stringify({
      version: 1,
      jobId: c1JobId,
      sessionId: "sess-code-inc",
      providerId: "ds",
      baseUrl: "https://api.deepseek.example/v1",
      model: "deepseek-v4-pro",
      kind: "task",
      cwd: path.resolve(repo),
      messages: [{ role: "user", content: "r1" }, { role: "assistant", content: "ok" }]
    })
  );
  const savedC1Dest = structuredClone(c1Rec.destination);
  const savedC1Meta = fs.readFileSync(path.join(jobsRoot, c1JobId, "meta.json"), "utf8");
  fs.writeFileSync(
    path.join(jobsRoot, c1JobId, "meta.json"),
    JSON.stringify({
      ...JSON.parse(savedC1Meta),
      providerId: "ds",
      baseUrl: "https://api.deepseek.example/v1",
      engine: "native_http_chat",
      model: "deepseek-v4-pro"
    })
  );
  await mutateState(stateDir, (s) => {
    const r = s.reviews.find((x) => x.mode === "code" && x.round === 1);
    r.planContextComplete = false;
    r.destination = {
      providerId: "ds",
      providerLabel: "DeepSeek",
      baseUrl: "https://api.deepseek.example/v1",
      model: "deepseek-v4-pro",
      effort: "high",
      engine: "native_http_chat",
      cwd: path.resolve(repo)
    };
  });
  const httpIncompleteDry = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath, "--provider", "ds", "--dry-run"],
    { cwd: repo, env: envBase }
  );
  assert.equal(httpIncompleteDry.code, 0, httpIncompleteDry.stderr);
  const httpIncompleteJson = JSON.parse(httpIncompleteDry.stdout);
  assert.equal(httpIncompleteJson.incrementalMode, "code_tree_diff");
  assert.match(httpIncompleteJson.prompt, /Ship incremental code reviews cleanly\./);
  assert.match(httpIncompleteJson.prompt, /git_diff\(\{ base_ref:/);
  // Restore codex_cli C1 review & job metadata
  fs.writeFileSync(path.join(jobsRoot, c1JobId, "meta.json"), savedC1Meta, "utf8");
  fs.unlinkSync(httpSessPath);
  await mutateState(stateDir, (s) => {
    const r = s.reviews.find((x) => x.mode === "code" && x.round === 1);
    r.planContextComplete = true;
    r.destination = savedC1Dest;
  });

  // Branch 1 (delta === null) on Git repo -> resume_compact with baselineSha
  const savedTreeSha = c1Rec.reviewTreeSha;
  await mutateState(stateDir, (s) => {
    s.reviews.find((r) => r.mode === "code" && r.round === 1).reviewTreeSha = "0".repeat(40);
  });
  const nullGitDry = await runNode(
    [AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath, "--dry-run"],
    { cwd: repo, env: envBase }
  );
  assert.equal(nullGitDry.code, 0, nullGitDry.stderr);
  const nullGitJson = JSON.parse(nullGitDry.stdout);
  assert.equal(nullGitJson.incrementalMode, "resume_compact");
  assert.match(nullGitJson.prompt, /git diff --stat/);
  await mutateState(stateDir, (s) => {
    s.reviews.find((r) => r.mode === "code" && r.round === 1).reviewTreeSha = savedTreeSha;
  });

  // Branch 1 (delta === null) on non-Git workspace -> resume_compact without git diff instruction
  const nonGitPrompt = buildCodePrompt(2, planPath, { isGit: false, baselineSha: null }, "a.js", root, {
    r1ContextMode: "resume",
    planText: planBody,
    planHashMatched: true,
    prevPlanContextComplete: true,
    delta: null
  });
  assert.match(nonGitPrompt, /Git repository: no/);
  assert.equal(nonGitPrompt.includes("git diff"), false);

  // Stability guard 1: mutating a workspace file during review rejects without advancing codeRound
  const mutRes = await runNode([AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_SCENARIO: "mutate_file" }
  });
  assert.equal(mutRes.code, 1);
  assert.match(mutRes.stderr, /WORKSPACE_MUTATED_DURING_REVIEW/);
  assert.equal(readState(stateDir).codeRound, 1);

  // Stability guard 2: postSnap.treeSha === null rejects without advancing codeRound
  const breakRes = await runNode([AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_SCENARIO: "break_git" }
  });
  fs.renameSync(path.join(repo, ".git", "HEAD.hidden"), path.join(repo, ".git", "HEAD"));
  assert.equal(breakRes.code, 1);
  assert.match(breakRes.stderr, /WORKSPACE_MUTATED_DURING_REVIEW.*post=null/);
  assert.equal(readState(stateDir).codeRound, 1);

  // Codex CLI resume-loss retry guards:
  const resetCalls = () => fs.rmSync(callsFile, { force: true });
  const readCalls = () =>
    fs.existsSync(callsFile)
      ? fs.readFileSync(callsFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
      : [];

  // (a) Execution activity present -> NO retry
  resetCalls();
  const actRes = await runNode([AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_SCENARIO: "resume_loss_after_activity" }
  });
  assert.equal(actRes.code, 1);
  assert.equal(readCalls().length, 1);
  assert.equal(readState(stateDir).codeRound, 1);

  // (a2) Reasoning item.started alone counts as execution activity -> NO retry
  resetCalls();
  const actReasoningRes = await runNode([AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_SCENARIO: "resume_loss_after_reasoning_started" }
  });
  assert.equal(actReasoningRes.code, 1);
  assert.equal(readCalls().length, 1);
  assert.equal(readState(stateDir).codeRound, 1);

  // (a3) Completed read_file item.completed counts as execution activity -> NO retry
  resetCalls();
  const actReadFileRes = await runNode([AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_SCENARIO: "resume_loss_after_read_file_completed" }
  });
  assert.equal(actReadFileRes.code, 1);
  assert.equal(readCalls().length, 1);
  assert.equal(readState(stateDir).codeRound, 1);

  // (b) Cancelled before retry -> exits 130, NO retry, no orphaned queued job
  resetCalls();
  const cancelRes = await runNode([AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_SCENARIO: "cancel_before_retry", CANCEL_STATE_PATH: path.join(stateDir, "state.json") }
  });
  assert.equal(cancelRes.code, 130);
  assert.match(cancelRes.stderr, /AUDIT_CANCELLED/);
  assert.equal(readCalls().length, 1);
  assert.equal(readState(stateDir).codeRound, 1);

  // (c) Persistent resume loss -> retries AT MOST ONCE (total calls === 2)
  resetCalls();
  const alwaysRes = await runNode([AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_SCENARIO: "resume_loss_always" }
  });
  assert.equal(alwaysRes.code, 1);
  assert.equal(readCalls().length, 2);
  assert.notEqual(readCalls()[0].jobId, readCalls()[1].jobId);
  assert.equal(readCalls()[1].isResume, false);
  assert.equal(readCalls()[1].hasParent, false);
  assert.equal(readState(stateDir).codeRound, 1);

  // (d) Zero-activity resume loss once -> retries with fresh retryJobId, full prompt, commits codeRound=2!
  resetCalls();
  const retryOk = await runNode([AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", stateDir, "--plan", planPath], {
    cwd: repo,
    env: { ...envBase, MOCK_SCENARIO: "resume_loss_once", MOCK_VERDICT: "PASS" }
  });
  assert.equal(retryOk.code, 0, retryOk.stderr);
  const okCalls = readCalls();
  assert.equal(okCalls.length, 2);
  assert.equal(okCalls[0].isResume, true);
  assert.equal(okCalls[1].isResume, false);
  assert.equal(okCalls[1].hasParent, false);
  assert.match(okCalls[1].prompt, /Canonical 4-tier severity rubric:/);
  assert.match(okCalls[1].prompt, /Ship incremental code reviews cleanly\./);
  assert.notEqual(okCalls[0].jobId, okCalls[1].jobId);
  const stC2 = readState(stateDir);
  assert.equal(stC2.codeRound, 2);
  assert.equal(stC2.reviews.find((r) => r.mode === "code" && r.round === 2).jobId, okCalls[1].jobId);

  // Normal code audit exit cleans up any temporary code plan file (finally runs before exit)
  const reviewEntries = fs.readdirSync(path.join(stateDir, "reviews"));
  assert.equal(reviewEntries.some((f) => f.startsWith(".tmp-code-plan-")), false);

  // Workspace-local tracked stateDir with uppercase name (Docs/) excludes ONLY workflow artifacts (preserving case on Windows)
  // while keeping tracked project files visible in snapshots AND inspection validation!
  const trackedStateDir = path.join(repo, "Docs");
  fs.mkdirSync(path.join(trackedStateDir, "reviews"), { recursive: true });
  const trackedDoc = path.join(trackedStateDir, "guide.md");
  fs.writeFileSync(trackedDoc, "# Guide v1\n", "utf8");
  runGit(["add", "Docs/guide.md"]);
  runGit(["commit", "-m", "add tracked Docs"]);
  const localPlanPath = path.join(trackedStateDir, "plan.md");
  fs.writeFileSync(localPlanPath, "# Local State Plan\nVerify artifact-only exclusions keep tracked Docs visible.\n", "utf8");
  const localP1 = await runNode([AUDIT_SCRIPT, "plan", "--round", "1", "--state-dir", trackedStateDir, "--file", localPlanPath], {
    cwd: repo,
    env: { ...envBase, MOCK_VERDICT: "PASS" }
  });
  assert.equal(localP1.code, 0, localP1.stderr);
  // 1) Normal code audit inside uppercase tracked stateDir does NOT trigger WORKSPACE_MUTATED_DURING_REVIEW
  const localC1 = await runNode([AUDIT_SCRIPT, "code", "--round", "1", "--state-dir", trackedStateDir, "--plan", localPlanPath], {
    cwd: repo,
    env: { ...envBase, MOCK_VERDICT: "REVISE" }
  });
  assert.equal(localC1.code, 0, localC1.stderr);
  const localC1Tree = readState(trackedStateDir).reviews.find((r) => r.mode === "code" && r.round === 1).reviewTreeSha;
  assert.match(localC1Tree, /^[0-9a-f]{40}$/);
  // 2) Mutating tracked Docs/guide.md during review STILL triggers WORKSPACE_MUTATED_DURING_REVIEW!
  const localMut = await runNode([AUDIT_SCRIPT, "code", "--round", "2", "--state-dir", trackedStateDir, "--plan", localPlanPath], {
    cwd: repo,
    env: { ...envBase, MOCK_SCENARIO: "mutate_tracked_in_statedir", MOCK_VERDICT: "PASS" }
  });
  assert.equal(localMut.code, 1);
  assert.match(localMut.stderr, /WORKSPACE_MUTATED_DURING_REVIEW/);
  // 3) Two-tree incremental diff detects the edit to Docs/guide.md while excluding workflow artifacts!
  const localSnap2 = captureWorkspaceTreeSha(repo, { dryRun: true, stateDir: trackedStateDir });
  try {
    const docDelta = computeTwoTreeChanges(localC1Tree, localSnap2.treeSha, repo, { tempObjectDir: localSnap2.tempObjectDir });
    assert.equal(docDelta.empty, false);
    assert.ok(docDelta.changedFiles.includes("Docs/guide.md"));
    assert.equal(docDelta.changedFiles.some((f) => f.endsWith("state.json") || f.includes("code-round-")), false);
  } finally {
    localSnap2.cleanup();
  }
  // 4) Inspection validation accepts reading tracked Docs/guide.md inside stateDir, while rejecting Docs/state.json!
  const docReadLog = path.join(root, "doc-read.log");
  fs.writeFileSync(
    docReadLog,
    JSON.stringify({ type: "item.completed", item: { type: "read_file", path: "Docs/guide.md" } }) + "\n"
  );
  assert.equal(
    detectUninspectedCodeReview({
      output: "Ok.\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n",
      jobMeta: { engine: "codex_cli" },
      jobLogPath: docReadLog,
      cwd: repo,
      stateDir: trackedStateDir
    }).state,
    "inspected"
  );
  const stateReadLog = path.join(root, "state-read.log");
  fs.writeFileSync(
    stateReadLog,
    JSON.stringify({ type: "item.completed", item: { type: "read_file", path: "Docs/state.json" } }) + "\n"
  );
  assert.equal(
    detectUninspectedCodeReview({
      output: "Ok.\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n",
      jobMeta: { engine: "codex_cli" },
      jobLogPath: stateReadLog,
      cwd: repo,
      stateDir: trackedStateDir
    }).state,
    "zero_inspection"
  );
  fs.rmSync(path.join(trackedStateDir, "reviews"), { recursive: true, force: true });
  fs.rmSync(path.join(trackedStateDir, "state.json"), { force: true });
  fs.rmSync(localPlanPath, { force: true });

  // detectUninspectedCodeReview accepts two-tree git diff output
  const diffLog = path.join(root, "two-tree-diff.log");
  fs.writeFileSync(
    diffLog,
    JSON.stringify({
      type: "item.completed",
      item: {
        type: "command_execution",
        command: `git diff ${"a".repeat(40)} ${"b".repeat(40)}`,
        exit_code: 0,
        aggregated_output: "diff --git a/tracked.js b/tracked.js\n@@ -1 +1 @@\n-old\n+new\n"
      }
    }) + "\n"
  );
  assert.equal(
    detectUninspectedCodeReview({
      output: "Ok.\nSEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n",
      jobMeta: { engine: "codex_cli" },
      jobLogPath: diffLog,
      cwd: repo,
      stateDir
    }).state,
    "inspected"
  );
});

test("v3.0.0 appearance settings, Sidecar ETag invalidation across all 4 snapshot states, and 14-tool MCP handshake", async (t) => {
  const root = makeTmpDir(t, "mw-v30-panel-");
  const codexHome = path.join(root, "codex");
  const storeDir = path.join(root, "store");
  const settingsPath = path.join(root, "data", "settings.json");
  const brainRoot = path.join(root, "brain");
  const jobsRoot = path.join(storeDir, "jobs");
  const htmlPath = path.join(root, "panel.html");
  const settingsHtmlPath = path.join(root, "settings.html");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.mkdirSync(brainRoot, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  fs.writeFileSync(htmlPath, "<html>panel</html>");
  fs.writeFileSync(settingsHtmlPath, "<html>settings</html>");

  // 1. v2.x settings without appearance normalize cleanly & serialize with defaults
  const v2Legacy = {
    version: 1,
    reviewPolicies: { plan: "converge_5", code: "converge_5" },
    swarm: { workerModel: "inherit", workerEffort: "follow" },
    codexOverrides: {
      plan: { provider: "follow", model: "follow", effort: "follow" },
      code: { provider: "follow", model: "follow", effort: "follow" }
    },
    updatedAt: null
  };
  const norm = normalizeWorkflowSettings(v2Legacy);
  assert.deepEqual(norm.appearance, { surfaceMaterial: "matte", backgroundEffect: "none", palette: "slate" });
  assert.deepEqual(serializeWorkflowSettingsForDisk(norm).appearance, norm.appearance);
  assert.throws(() => normalizeWorkflowSettings({ ...v2Legacy, appearance: { palette: "neon" } }));
  assert.throws(() => normalizeWorkflowSettings({ ...v2Legacy, appearance: { extraKey: true } }));

  const ctx = { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot };

  // 2. Partial appearance patch persists & invalidates Sidecar /api/snapshot ETag across live, archive, no_workflow, no_conversation
  const convId = uuid(901);
  const convEmpty = uuid(902);
  const wfDir = path.join(brainRoot, convId, "workflow");
  const archDir = path.join(wfDir, "archive", "2026-12-20T00-00-00-000Z-a1");
  fs.mkdirSync(archDir, { recursive: true });
  fs.mkdirSync(path.join(brainRoot, convEmpty), { recursive: true });
  fs.writeFileSync(path.join(wfDir, "state.json"), JSON.stringify({ activeStage: "plan_v1" }));
  fs.writeFileSync(path.join(archDir, "state.json"), JSON.stringify({ activeStage: "done" }));
  fs.writeFileSync(path.join(archDir, "plan.md"), "# Archived Plan\n");

  const handlers = createSidecarHandlers({ brainRoot, jobsRoot, workflowSettingsPath: settingsPath, htmlPath, ctx });
  const liveBefore = handlers.handleSnapshot({ conversationId: convId });
  assert.deepEqual(liveBefore.body.appearance, { surfaceMaterial: "matte", backgroundEffect: "none", palette: "slate" });
  const noConvBefore = handlers.handleSnapshot({});
  assert.deepEqual(noConvBefore.body.appearance, { surfaceMaterial: "matte", backgroundEffect: "none", palette: "slate" });
  const noWfBefore = handlers.handleSnapshot({ conversationId: convEmpty });
  assert.deepEqual(noWfBefore.body.appearance, { surfaceMaterial: "matte", backgroundEffect: "none", palette: "slate" });

  await saveWorkflowSettings({ appearance: { surfaceMaterial: "liquid-glass", palette: "mauve" } }, ctx);
  const liveAfter = handlers.handleSnapshot({ conversationId: convId, etag: liveBefore.body.etag, notModified: "1" });
  assert.equal(liveAfter.status, 200);
  assert.notEqual(liveAfter.body.etag, liveBefore.body.etag);
  assert.deepEqual(liveAfter.body.appearance, {
    surfaceMaterial: "liquid-glass",
    backgroundEffect: "none",
    palette: "mauve"
  });
  const archAfter = handlers.handleSnapshot({ conversationId: convId, archiveId: "2026-12-20T00-00-00-000Z-a1" });
  assert.deepEqual(archAfter.body.appearance, liveAfter.body.appearance);
  const noWfAfter = handlers.handleSnapshot({ conversationId: convEmpty });
  assert.deepEqual(noWfAfter.body.appearance, liveAfter.body.appearance);
  const noConvAfter = handlers.handleSnapshot({});
  assert.deepEqual(noConvAfter.body.appearance, liveAfter.body.appearance);

  // resetToDefaults mutually exclusive with appearance and resets appearance back to defaults
  await assert.rejects(() => saveWorkflowSettings({ resetToDefaults: true, appearance: { palette: "sand" } }, ctx));
  const reset = await saveWorkflowSettings({ resetToDefaults: true }, ctx);
  assert.deepEqual(reset.appearance, { surfaceMaterial: "matte", backgroundEffect: "none", palette: "slate" });

  // 3. 14-tool MCP handshake (version 3.3.0) & new app-only tools workflow_app_update / workflow_app_storage
  const client = new Client({ name: "v30-mcp-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      MY_WORKFLOW_STORE_DIR: storeDir,
      MY_WORKFLOW_SETTINGS_PATH: settingsPath,
      MY_WORKFLOW_BRAIN_ROOT: brainRoot,
      MY_WORKFLOW_HTML_PATH: htmlPath,
      MY_WORKFLOW_SETTINGS_HTML_PATH: settingsHtmlPath
    }
  });
  await client.connect(transport);
  t.after(() => client.close());
  assert.equal(client.getServerVersion()?.version, "3.3.0");

  const listed = await client.listTools();
  assert.equal(listed.tools.length, 14);
  const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.get("workflow_app_update")?._meta?.ui?.visibility, ["app"]);
  assert.deepEqual(byName.get("workflow_app_storage")?._meta?.ui?.visibility, ["app"]);

  // workflow_app_save_settings accepts appearance and rejects resetToDefaults + appearance
  const savedApp = await client.callTool({
    name: "workflow_app_save_settings",
    arguments: { appearance: { backgroundEffect: "topo-contour", palette: "sand" } }
  });
  assert.equal(Boolean(savedApp.isError), false);
  assert.deepEqual(savedApp.structuredContent.settings.appearance, {
    surfaceMaterial: "matte",
    backgroundEffect: "topo-contour",
    palette: "sand"
  });
  const badReset = await client.callTool({
    name: "workflow_app_save_settings",
    arguments: { resetToDefaults: true, appearance: { palette: "mauve" } }
  });
  assert.equal(badReset.isError, true);

  // workflow_app_storage scan + dryRun clean + policy-XOR-items validation
  const scanRes = await client.callTool({
    name: "workflow_app_storage",
    arguments: { action: "scan" }
  });
  assert.equal(Boolean(scanRes.isError), false);
  assert.equal(typeof scanRes.structuredContent.totals?.totalBytes, "number");

  const badClean = await client.callTool({
    name: "workflow_app_storage",
    arguments: { action: "clean", policy: { clearCaches: true }, items: { clearCaches: true } }
  });
  assert.equal(badClean.isError, true);

  const dryClean = await client.callTool({
    name: "workflow_app_storage",
    arguments: { action: "clean", dryRun: true, policy: { clearCaches: true } }
  });
  assert.equal(Boolean(dryClean.isError), false);
  assert.equal(dryClean.structuredContent.dryRun, true);
});

// =============================================================================
// v3.1.0 Multi-Round Swarm Isolation, Startup Matrix & Authoritative Digest
// =============================================================================

async function seedPassedPlanState(wfDir, { runId = "v31-plan-r1" } = {}) {
  fs.mkdirSync(path.join(wfDir, "reviews"), { recursive: true });
  await beginAudit(wfDir, {
    mode: "plan",
    round: 1,
    runId,
    policy: "converge_5",
    route: { providerId: "chatgpt", model: "gpt-6.2-sol", engine: "codex_cli" }
  });
  const tmpRev = path.join(wfDir, "reviews", `.tmp-${runId}.md`);
  fs.writeFileSync(tmpRev, "SEVERITY_SUMMARY: CRITICAL=0 HIGH=0 MEDIUM=0 LOW=0\nVERDICT: PASS\n", "utf8");
  await finishAudit(wfDir, {
    key: "plan:1",
    runId,
    mode: "plan",
    round: 1,
    exitCode: 0,
    stagedReviewPath: tmpRev,
    verdict: "PASS"
  });
}

function writeTranscriptLines(brainRoot, convId, records) {
  const p = path.join(brainRoot, convId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  return p;
}

test("v3.1.0 consecutive initCodingPhase rounds guard live workers, preserve runStartedAt, isolate reused role names, and validate tagged [done]", async (t) => {
  assert.equal(cleanAgentMessage("@coordinator [done] [run:abc-123] Clean summary").includes("[run:abc-123]"), false);
  assert.match(cleanAgentMessage("@coordinator [done] [run:abc-123] Clean summary"), /Clean summary/);

  for (const [idx, kind] of ["inherit", "native_swarm"].entries()) {
    const root = makeTmpDir(t, `mw-v31-swarm-${kind}-`);
    const codexHome = path.join(root, "codex");
    const storeDir = path.join(root, "store");
    const settingsPath = path.join(root, "data", "settings.json");
    const brainRoot = path.join(root, "brain");
    const jobsRoot = path.join(storeDir, "jobs");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(jobsRoot, { recursive: true });
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.mkdirSync(brainRoot, { recursive: true });
    const ctx = { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot };

    const workerModel = kind === "inherit" ? "inherit" : "gemini-4-hydrogen-high";
    const saved = await saveWorkflowSettings({ swarm: { workerModel, workerEffort: "follow" } }, ctx);

    const convId = uuid(930 + idx * 10);
    const convR1 = uuid(931 + idx * 10);
    const convR2 = uuid(932 + idx * 10);
    const convMonitor = uuid(933 + idx * 10);
    const wfDir = path.join(brainRoot, convId, "workflow");
    const swarmDir = path.join(brainRoot, convId, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });

    await seedPassedPlanState(wfDir, { runId: `v31-${kind}-p1` });

    // Round 1 starts cleanly with no prior workers
    const r1 = await initCodingPhase(wfDir, { kind, slices: ["backend"], workflowSettings: saved });
    assert.ok(r1.codingPhase.codingRunId);
    assert.ok(r1.codingPhase.startedAt);
    assert.ok(r1.codingPhase.runStartedAt);
    const r1RunStartedAt = r1.codingPhase.runStartedAt;
    const oldBriefIso = new Date(Date.parse(r1RunStartedAt) - 3600_000).toISOString();

    // Seed live round-1 worker `backend-core` with an old pre-run brief (no resetBoundary)
    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        title: `Round 1 ${kind}`,
        members: {
          coordinator: { role: "coordinator", conversation_id: convId, killed: false },
          "backend-core": { role: "worker", conversation_id: convR1, killed: false, phase: "WORKING" }
        }
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(swarmDir, "board.jsonl"),
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@backend-core pre-upgrade old brief", time: oldBriefIso, kind: "brief" }) + "\n",
      "utf8"
    );
    writeTranscriptLines(brainRoot, convR1, [
      { step_index: 0, type: "USER_INPUT", created_at: oldBriefIso, content: "old task" }
    ]);

    // Round 2 MUST reject with ORDER_ERROR while non-auxiliary worker is alive
    await assert.rejects(
      () => initCodingPhase(wfDir, { kind, slices: ["backend-r2"], workflowSettings: saved }),
      (err) => err?.code === "ORDER_ERROR"
    );

    // Kill prior non-aux worker while leaving auxiliary monitor alive -> round 2 succeeds
    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        title: `Round 1 ${kind}`,
        members: {
          coordinator: { role: "coordinator", conversation_id: convId, killed: false },
          "backend-core": { role: "worker", conversation_id: convR1, killed: true, phase: "KILLED" },
          monitor: { role: "worker", conversation_id: convMonitor, killed: false, phase: "WAITING" }
        }
      }),
      "utf8"
    );
    await new Promise((r) => setTimeout(r, 15));

    const r2 = await initCodingPhase(wfDir, { kind, slices: ["backend-r2"], workflowSettings: saved });
    assert.equal(r2.codingPhase.runStartedAt, r1RunStartedAt, `${kind}: runStartedAt must stay stable across coding rounds`);
    assert.notEqual(r2.codingPhase.codingRunId, r1.codingPhase.codingRunId, `${kind}: codingRunId must rotate`);
    assert.notEqual(r2.codingPhase.startedAt, r1.codingPhase.startedAt, `${kind}: startedAt must refresh`);
    assert.equal(r2.codingPhase.swarmBoundary.boardSeq, 1);
    assert.ok(r2.codingPhase.swarmBoundary.memberConvIds.includes(convR1));
    assert.equal(r2.codingPhase.swarmBoundary.memberConvIdByName["backend-core"], convR1);
    assert.equal(r2.resetBoundary, null);

    // Upgraded state (no resetBoundary): reuse `backend-core` with convR2 after boundary
    const r2TimeIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        title: `Round 2 ${kind}`,
        members: {
          coordinator: { role: "coordinator", conversation_id: convId, killed: false },
          "backend-core": { role: "worker", conversation_id: convR2, killed: false, phase: "WAITING" }
        }
      }),
      "utf8"
    );
    writeTranscriptLines(brainRoot, convR2, [
      { step_index: 0, type: "USER_INPUT", created_at: r2TimeIso, content: "Round 2 task" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: r2TimeIso, content: "Still awaiting confirmation" }
    ]);

    // Negative path: late untagged bare [done] MUST NOT complete reused role convR2
    const boardNegLines = [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@backend-core pre-upgrade old brief", time: oldBriefIso, kind: "brief" }),
      JSON.stringify({ seq: 2, agent: "coordinator", text: "@backend-core Round 2 brief", time: r2TimeIso, kind: "brief" }),
      JSON.stringify({ seq: 3, agent: "backend-core", text: "@coordinator [done] late round 1 message", time: r2TimeIso })
    ];
    fs.writeFileSync(path.join(swarmDir, "board.jsonl"), boardNegLines.join("\n") + "\n", "utf8");

    const snapNeg = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
    assert.ok(snapNeg.swarm, `${kind}: swarm should be active for round 2`);
    assert.equal(snapNeg.swarm.runId, r2.codingPhase.codingRunId);
    assert.equal(snapNeg.swarm.isStarting, false);
    assert.ok(snapNeg.swarm.memberConvIds.includes(convR2));
    assert.equal(snapNeg.swarm.memberConvIds.includes(convR1), false);
    const negAgent = snapNeg.agents.find((a) => a.conversationId === convR2);
    assert.ok(negAgent, `${kind}: reused role convR2 must not be archived by old pre-run brief`);
    assert.notEqual(negAgent.group, "archived");
    assert.equal(negAgent.swarmRunId, snapNeg.swarm.runId);
    assert.equal(negAgent.outcome, "waiting", `${kind}: untagged bare [done] must not mark reused role completed`);

    // Positive path: tagged [done] [run:<codingRunId>] (no transcript reportedDone) DOES mark convR2 completed and strips tag
    const boardPosLines = [
      ...boardNegLines,
      JSON.stringify({
        seq: 4,
        agent: "backend-core",
        text: `@coordinator [done] [run:${r2.codingPhase.codingRunId}] Finished round 2 cleanly`,
        time: new Date().toISOString()
      })
    ];
    fs.writeFileSync(path.join(swarmDir, "board.jsonl"), boardPosLines.join("\n") + "\n", "utf8");

    const snapPos = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
    const posAgent = snapPos.agents.find((a) => a.conversationId === convR2);
    assert.ok(posAgent);
    assert.equal(posAgent.outcome, "completed", `${kind}: tagged [run:<codingRunId>] [done] must complete reused role`);
    assert.equal(posAgent.status, "done");
    assert.match(posAgent.resultSummary, /Finished round 2 cleanly/);
    assert.equal(posAgent.resultSummary.includes("[run:"), false);
    assert.equal(posAgent.resultSummary.includes(r2.codingPhase.codingRunId), false);
  }
});

test("v3.1.0 startup phase matrix: inherit and native_swarm activate snap.swarm on startup signal, external_provider never does", async (t) => {
  const root = makeTmpDir(t, "mw-v31-startup-");
  const codexHome = path.join(root, "codex");
  const storeDir = path.join(root, "store");
  const settingsPath = path.join(root, "data", "settings.json");
  const brainRoot = path.join(root, "brain");
  const jobsRoot = path.join(storeDir, "jobs");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.mkdirSync(brainRoot, { recursive: true });
  fs.writeFileSync(
    path.join(storeDir, "providers.json"),
    JSON.stringify({
      version: 2,
      defaultProvider: "chatgpt",
      providers: [
        { id: "chatgpt", label: "ChatGPT", auth: "chatgpt_oauth" },
        {
          id: "ds",
          label: "DeepSeek",
          auth: "api_key",
          baseUrl: "https://api.deepseek.com/v1",
          wireApi: "chat",
          models: [{ alias: "ds-deep", id: "deepseek-v4-pro", efforts: ["high"], effort: "high" }]
        }
      ]
    }),
    "utf8"
  );
  const ctx = { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot };

  const setupStartupConv = async (num, kind, workerModel) => {
    const convId = uuid(num);
    const wfDir = path.join(brainRoot, convId, "workflow");
    const swarmDir = path.join(brainRoot, convId, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });
    const saved = await saveWorkflowSettings({ swarm: { workerModel, workerEffort: "follow" } }, ctx);
    await seedPassedPlanState(wfDir, { runId: `v31-start-${num}` });
    await initCodingPhase(wfDir, {
      kind,
      routeIdentity:
        kind === "external_provider"
          ? { providerId: "ds", baseUrl: "https://api.deepseek.com/v1", wireApi: "chat", engine: "native_http_chat", model: "deepseek-v4-pro", modelAlias: "ds-deep", effort: "high" }
          : null,
      slices: ["s1"],
      workflowSettings: saved
    });
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        title: `Startup ${kind}`,
        members: { coordinator: { role: "coordinator", conversation_id: convId, killed: false } }
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(swarmDir, "plan.json"),
      JSON.stringify({ goal: { title: `Goal ${kind}`, line: "Preparing workers" } }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(swarmDir, "board.jsonl"),
      JSON.stringify({ seq: 1, agent: "coordinator", text: "Preparing swarm slice plan", time: nowIso }) + "\n",
      "utf8"
    );
    return convId;
  };

  for (const [num, kind, workerModel] of [
    [951, "inherit", "inherit"],
    [952, "native_swarm", "gemini-4-hydrogen-high"]
  ]) {
    const convId = await setupStartupConv(num, kind, workerModel);
    const snap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
    assert.ok(snap.swarm, `${kind} in swarm_coding with startup signal must emit snap.swarm`);
    assert.equal(snap.swarm.isStarting, true);
    assert.deepEqual(snap.swarm.memberConvIds, []);
    assert.ok(Array.isArray(snap.swarm.startupMilestones));
    assert.ok(snap.swarm.startupMilestones.length >= 1, `${kind}: startupMilestones must carry coordinator startup message`);
  }

  const extConv = await setupStartupConv(953, "external_provider", "provider:ds/ds-deep");
  const extSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: extConv, ctx });
  assert.equal(extSnap.swarm, null, "external_provider must never activate snap.swarm even with recent plan.json and coordinator message");

  // Legacy state (codingPhase.kind === null) checks resolveEffectiveCodingRoute({ workflowSettings }).kind
  const legacyExtConv = uuid(954);
  const legacyWf = path.join(brainRoot, legacyExtConv, "workflow");
  const legacySwarm = path.join(brainRoot, legacyExtConv, ".system_generated", "swarm");
  fs.mkdirSync(legacyWf, { recursive: true });
  fs.mkdirSync(legacySwarm, { recursive: true });
  const runStartIso = new Date(Date.now() - 10_000).toISOString();
  fs.writeFileSync(path.join(legacyWf, "state.json"), JSON.stringify({ activeStage: "swarm_coding", runStartedAt: runStartIso }), "utf8");
  fs.writeFileSync(path.join(legacySwarm, "members.json"), JSON.stringify({ title: "Legacy", members: { coordinator: { role: "coordinator", conversation_id: legacyExtConv, killed: false } } }), "utf8");
  fs.writeFileSync(path.join(legacySwarm, "plan.json"), JSON.stringify({ goal: { title: "Legacy Goal", line: "External" } }), "utf8");
  fs.writeFileSync(path.join(legacySwarm, "board.jsonl"), JSON.stringify({ seq: 1, agent: "coordinator", text: "@w1 legacy brief", time: new Date().toISOString(), kind: "brief" }) + "\n", "utf8");

  await saveWorkflowSettings({ swarm: { workerModel: "provider:ds/ds-deep", workerEffort: "high" } }, ctx);
  const legacyExtSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: legacyExtConv, ctx });
  assert.equal(legacyExtSnap.swarm, null, "legacy kind===null state with external_provider route must keep swarm null");

  await saveWorkflowSettings({ swarm: { workerModel: "inherit", workerEffort: "follow" } }, ctx);
  const legacyInheritSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: legacyExtConv, ctx });
  assert.ok(legacyInheritSnap.swarm, "legacy kind===null state with inherit route and brief must emit startup swarm");
  assert.equal(legacyInheritSnap.swarm.isStarting, true);
  assert.deepEqual(legacyInheritSnap.swarm.memberConvIds, []);
});

test("v3.1.0 buildDigest uses authoritative severityCounts when review body is truncated and falls back to findings.length when null", (t) => {
  const root = makeTmpDir(t, "mw-v31-digest-");
  const codexHome = path.join(root, "codex");
  const storeDir = path.join(root, "store");
  const settingsPath = path.join(root, "data", "settings.json");
  const brainRoot = path.join(root, "brain");
  const jobsRoot = path.join(storeDir, "jobs");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const ctx = { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot };

  const convId = uuid(960);
  const wfDir = path.join(brainRoot, convId, "workflow");
  fs.mkdirSync(path.join(wfDir, "reviews"), { recursive: true });

  const filler = "A".repeat(MAX_VIEWER_BYTES + 1024);
  fs.writeFileSync(
    path.join(wfDir, "reviews", "plan-round-1.md"),
    `${filler}\n\n## Findings\n- **Late finding 1**: cut off by truncation\n- **Late finding 2**: cut off by truncation\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(wfDir, "reviews", "code-round-1.md"),
    `${filler}\n\n## Findings\n- **Late code finding**: cut off by truncation\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "code_codex_r1",
      planRound: 1,
      codeRound: 1,
      reviews: [
        {
          key: "plan-round-1",
          mode: "plan",
          round: 1,
          file: "reviews/plan-round-1.md",
          verdict: "REVISE",
          severityCounts: { CRITICAL: 1, HIGH: 2, MEDIUM: 1, LOW: 3 },
          updatedAt: "2026-12-22T01:00:00.000Z"
        },
        {
          key: "code-round-1",
          mode: "code",
          round: 1,
          file: "reviews/code-round-1.md",
          verdict: "REVISE",
          severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 1 },
          updatedAt: "2026-12-22T01:05:00.000Z"
        }
      ]
    }),
    "utf8"
  );

  const truncSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  const truncPlanRev = truncSnap.reviews.find((r) => r.mode === "plan");
  assert.equal(truncPlanRev.truncated, true);
  assert.equal(truncPlanRev.findings.length, 0);
  assert.equal(truncSnap.digest.planSummary.roundCount, 1);
  assert.deepEqual(truncSnap.digest.planSummary.latestSeverityCounts, { CRITICAL: 1, HIGH: 2, MEDIUM: 1, LOW: 3 });
  assert.equal(truncSnap.digest.planSummary.latestFindingsCount, 7);
  assert.equal(truncSnap.digest.planSummary.latestBlockingCount, 4);
  assert.equal(truncSnap.digest.codeSummary.roundCount, 1);
  assert.equal(truncSnap.digest.codeSummary.latestFindingsCount, 4);
  assert.equal(truncSnap.digest.codeSummary.latestBlockingCount, 3);

  // Legacy review record (severityCounts === null) falls back to parsed findings.length
  fs.writeFileSync(
    path.join(wfDir, "reviews", "plan-round-1.md"),
    "## Findings\n- **First defect**: concrete issue\n- **Second nit**: minor note\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "plan_codex_r1",
      planRound: 1,
      codeRound: 0,
      reviews: [
        {
          key: "plan-round-1",
          mode: "plan",
          round: 1,
          file: "reviews/plan-round-1.md",
          verdict: "REVISE",
          severityCounts: null,
          updatedAt: "2026-12-22T01:00:00.000Z"
        }
      ]
    }),
    "utf8"
  );
  const legacySnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  assert.equal(legacySnap.reviews[0].findings.length, 2);
  assert.equal(legacySnap.digest.planSummary.latestSeverityCounts, null);
  assert.equal(legacySnap.digest.planSummary.latestFindingsCount, 2);
  assert.equal(legacySnap.digest.planSummary.latestBlockingCount, null);
});

test("v3.1.0 R1 regressions: board-only startup, legacy post-reset startup, monitor-only non-starting, and retained monitor brief", async (t) => {
  const root = makeTmpDir(t, "mw-v31-r1-");
  const codexHome = path.join(root, "codex");
  const storeDir = path.join(root, "store");
  const settingsPath = path.join(root, "data", "settings.json");
  const brainRoot = path.join(root, "brain");
  const jobsRoot = path.join(storeDir, "jobs");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(jobsRoot, { recursive: true });
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const ctx = { codexHome, storeDir, workflowSettingsPath: settingsPath, brainRoot };
  const convId = uuid(970);
  const wfDir = path.join(brainRoot, convId, "workflow");
  const swarmDir = path.join(brainRoot, convId, ".system_generated", "swarm");
  fs.mkdirSync(wfDir, { recursive: true });
  fs.mkdirSync(swarmDir, { recursive: true });

  // 1. Coordinator-only board.jsonl (no swarm.json, members.json, or plan.json) activates starting Swarm
  const startedAt = "2026-12-22T10:00:00.000Z";
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    JSON.stringify({
      seq: 1,
      agent: "coordinator",
      text: "Starting native swarm slices",
      time: "2026-12-22T10:00:01.000Z"
    }) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "swarm_coding",
      runStartedAt: "2026-12-22T09:50:00.000Z",
      codingPhase: {
        kind: "native_swarm",
        runStartedAt: "2026-12-22T09:50:00.000Z",
        codingRunId: "run-board-only",
        startedAt,
        swarmBoundary: { boardSeq: 0, memberConvIds: [], memberConvIdByName: {} },
        slices: { s1: { status: "pending", jobId: null, updatedAt: startedAt } },
        updatedAt: startedAt
      }
    }),
    "utf8"
  );
  const boardOnlySnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  assert.ok(boardOnlySnap.swarm, "board.jsonl-only startup must emit snap.swarm");
  assert.equal(boardOnlySnap.swarm.isCurrentRun, true);
  assert.equal(boardOnlySnap.swarm.isStarting, true);
  assert.equal(boardOnlySnap.swarm.startupMilestones.length, 1);

  // 2. Legacy state (codingPhase.kind === null) WITH resetBoundary detects post-boundary coordinator brief
  const oldWorkerConv = uuid(241);
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 3, agent: "coordinator", text: "@old-w pre-reset brief", time: "2026-12-22T09:00:00.000Z", kind: "brief" }),
      JSON.stringify({ seq: 4, agent: "coordinator", text: "@new-w post-reset brief", time: "2026-12-22T10:05:00.000Z", kind: "brief" })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "swarm_coding",
      runStartedAt: "2026-12-22T10:04:00.000Z",
      resetBoundary: { boardSeq: 3, memberConvIds: [oldWorkerConv], subagentConvIds: [] }
    }),
    "utf8"
  );
  const legacyResetSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  assert.ok(legacyResetSnap.swarm, "legacy post-reset brief must activate startup swarm");
  assert.equal(legacyResetSnap.swarm.isCurrentRun, true);
  assert.equal(legacyResetSnap.swarm.isStarting, true);
  assert.equal(legacyResetSnap.swarm.startupMilestones.length, 1);
  assert.equal(legacyResetSnap.swarm.startupMilestones[0].seq, 4);

  // 3. Auxiliary monitor-only outside swarm_coding must NOT mark isStarting === true
  const newMonitorConv = uuid(242);
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Monitor Only",
      members: {
        coordinator: { role: "coordinator", conversation_id: convId, killed: false },
        monitor: { role: "worker", conversation_id: newMonitorConv, killed: false, phase: "WORKING" }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "plan_codex_r1",
      runStartedAt: "2026-12-22T10:04:00.000Z",
      resetBoundary: { boardSeq: 3, memberConvIds: [oldWorkerConv], subagentConvIds: [] }
    }),
    "utf8"
  );
  const monitorOnlySnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  assert.ok(monitorOnlySnap.swarm);
  assert.equal(monitorOnlySnap.swarm.isCurrentRun, true);
  assert.equal(monitorOnlySnap.swarm.isStarting, false, "monitor-only outside swarm_coding must not set isStarting=true");

  // 4. Retained existing monitor across coding rounds keeps its original brief (not falsely dropped when transcript has no startedAtMs)
  const retainedMonConv = uuid(243);
  const round2WorkerConv = uuid(244);
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Round 2 Swarm",
      members: {
        coordinator: { role: "coordinator", conversation_id: convId, killed: false },
        monitor: { role: "worker", conversation_id: retainedMonConv, killed: false, phase: "WORKING" },
        "worker-b": { role: "worker", conversation_id: round2WorkerConv, killed: false, phase: "WORKING" }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@monitor watch workflow", time: "2026-12-22T10:05:00.000Z", kind: "brief" }),
      JSON.stringify({ seq: 5, agent: "coordinator", text: "@worker-b implement slice", time: "2026-12-22T10:15:00.000Z", kind: "brief" })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "swarm_coding",
      runStartedAt: "2026-12-22T10:04:00.000Z",
      codingPhase: {
        kind: "native_swarm",
        runStartedAt: "2026-12-22T10:04:00.000Z",
        codingRunId: "run-2",
        startedAt: "2026-12-22T10:14:00.000Z",
        swarmBoundary: { boardSeq: 4, memberConvIds: [retainedMonConv], memberConvIdByName: { monitor: retainedMonConv } },
        slices: { s2: { status: "pending", jobId: null, updatedAt: "2026-12-22T10:14:00.000Z" } },
        updatedAt: "2026-12-22T10:14:00.000Z"
      }
    }),
    "utf8"
  );
  const retainedSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  const monAgent = retainedSnap.agents.find((a) => a.agentId === "monitor");
  assert.ok(monAgent);
  assert.equal(monAgent.group, "active", "retained monitor without transcript must keep its original workflow brief and stay active");
  assert.match(monAgent.taskGoal, /watch workflow/);
  assert.deepEqual(retainedSnap.swarm.memberConvIds, [round2WorkerConv]);

  // 5. Retained monitor when BOTH resetBoundary AND codingPhase.swarmBoundary exist still recovers its post-reset brief & taskGoal
  const preResetMonConv = uuid(245);
  const postResetMonConv = uuid(246);
  const round2WorkerConvB = uuid(247);
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Reset + Coding Round 2 Swarm",
      members: {
        coordinator: { role: "coordinator", conversation_id: convId, killed: false },
        monitor: { role: "worker", conversation_id: postResetMonConv, killed: false, phase: "WORKING" },
        "worker-c": { role: "worker", conversation_id: round2WorkerConvB, killed: false, phase: "WORKING" }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 2, agent: "coordinator", text: "@monitor pre-reset stale brief", time: "2026-12-22T09:00:00.000Z", kind: "brief" }),
      JSON.stringify({ seq: 4, agent: "coordinator", text: "@monitor post-reset workflow monitor goal", time: "2026-12-22T10:06:00.000Z", kind: "brief" }),
      JSON.stringify({ seq: 8, agent: "coordinator", text: "@worker-c round-2 slice task", time: "2026-12-22T10:20:00.000Z", kind: "brief" })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "swarm_coding",
      runStartedAt: "2026-12-22T10:04:00.000Z",
      resetBoundary: { boardSeq: 3, memberConvIds: [preResetMonConv], subagentConvIds: [] },
      codingPhase: {
        kind: "native_swarm",
        runStartedAt: "2026-12-22T10:04:00.000Z",
        codingRunId: "run-3",
        startedAt: "2026-12-22T10:19:00.000Z",
        swarmBoundary: { boardSeq: 6, memberConvIds: [postResetMonConv], memberConvIdByName: { monitor: postResetMonConv } },
        slices: { s3: { status: "pending", jobId: null, updatedAt: "2026-12-22T10:19:00.000Z" } },
        updatedAt: "2026-12-22T10:19:00.000Z"
      }
    }),
    "utf8"
  );
  const bothBoundariesSnap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  const retainedMonB = bothBoundariesSnap.agents.find((a) => a.agentId === "monitor");
  assert.ok(retainedMonB);
  assert.equal(retainedMonB.group, "active");
  assert.match(retainedMonB.taskGoal, /post-reset workflow monitor goal/);
  assert.equal(retainedMonB.taskGoal.includes("pre-reset stale brief"), false);
  assert.deepEqual(bothBoundariesSnap.swarm.memberConvIds, [round2WorkerConvB]);

  // 6. Reused worker name across R1 -> R2 -> R3 after reset must NOT inherit R1's brief over R2's own transcript task
  const r2ReusedConv = uuid(248);
  const r3WorkerConv = uuid(249);
  const r2LogDir = path.join(brainRoot, r2ReusedConv, ".system_generated", "logs");
  fs.mkdirSync(r2LogDir, { recursive: true });
  fs.writeFileSync(
    path.join(r2LogDir, "transcript.jsonl"),
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-22T10:15:00.000Z",
      content: "Round 2 real transcript task for worker-x"
    }) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Round 3 Swarm",
      members: {
        coordinator: { role: "coordinator", conversation_id: convId, killed: false },
        "worker-x": { role: "worker", conversation_id: r2ReusedConv, killed: true, phase: "KILLED" },
        "worker-y": { role: "worker", conversation_id: r3WorkerConv, killed: false, phase: "WORKING" }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 4, agent: "coordinator", text: "@worker-x Round 1 stale brief text", time: "2026-12-22T10:06:00.000Z", kind: "brief" }),
      JSON.stringify({ seq: 7, agent: "coordinator", text: "@worker-x Round 2 brief text", time: "2026-12-22T10:15:00.000Z", kind: "brief" }),
      JSON.stringify({ seq: 11, agent: "coordinator", text: "@worker-y Round 3 active task", time: "2026-12-22T10:25:00.000Z", kind: "brief" })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(wfDir, "state.json"),
    JSON.stringify({
      activeStage: "swarm_coding",
      runStartedAt: "2026-12-22T10:04:00.000Z",
      resetBoundary: { boardSeq: 3, memberConvIds: [preResetMonConv], subagentConvIds: [] },
      codingPhase: {
        kind: "native_swarm",
        runStartedAt: "2026-12-22T10:04:00.000Z",
        codingRunId: "run-4",
        startedAt: "2026-12-22T10:24:00.000Z",
        swarmBoundary: { boardSeq: 9, memberConvIds: [r2ReusedConv], memberConvIdByName: { "worker-x": r2ReusedConv } },
        slices: { s4: { status: "pending", jobId: null, updatedAt: "2026-12-22T10:24:00.000Z" } },
        updatedAt: "2026-12-22T10:24:00.000Z"
      }
    }),
    "utf8"
  );
  const r3Snap = buildWorkflowSnapshot({ brainRoot, jobsRoot, conversationId: convId, ctx });
  const r2OldWorker = r3Snap.agents.find((a) => a.agentId === "worker-x");
  assert.ok(r2OldWorker);
  assert.equal(r2OldWorker.taskGoal.includes("Round 1 stale brief text"), false, "R2 worker must not inherit R1's brief");
  assert.match(r2OldWorker.taskGoal, /Round 2 real transcript task for worker-x/);
});
