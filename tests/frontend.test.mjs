import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CLIENT_VERSION,
  SidecarHttpError,
  cleanTaskDisplayTitle,
  createPanelController,
  createPanelRenderer,
  createSidecarTransport,
  formatElapsedSince,
  syncSidecarTheme,
  uriToDisplayPath
} from "../mcp/ui/app.js";
import { extractMarkdownOutline, parseMarkdownBlocks, renderMarkdownNodes } from "../mcp/ui/markdown.js";
import {
  assertSettingsPayload,
  buildCodingPickerModel,
  computeLiveSliderBindingKey,
  connectSettingsApp,
  createSettingsController,
  createSettingsRenderer,
  fmtBytes,
  fmtTokenCell,
  formatModelOptionLabel,
  isSelectableExternalModel,
  rebaseTargetSettings,
  resolveTargetNativeFamilyEffort,
  syncSettingsTheme,
  THIRD_PARTY_ICON_ATTRIBUTION
} from "../mcp/ui/settings.js";
import { renderVendorIcon, resolveVendorIconKey } from "../mcp/ui/settings/icons.js";
import { renderModelPickerPopover } from "../mcp/ui/settings/picker.js";
import {
  OPTICAL_LED_PALETTES,
  PX_ICONS,
  buildCornerReticles,
  buildPxIcon,
  createOpticalMeterManager,
  formatDisplayVersion,
  hash2d,
  paintOpticalLedMeter
} from "../mcp/ui/visual-primitives.js";
import { resolveQuotaMeterTone } from "../mcp/ui/settings/render-usage.js";
import {
  SLIDER_KNOB_INSET_PX,
  SLIDER_TRACK_HEIGHT_PX,
  SLIDER_VENDOR_PALETTES,
  computeDotMatrixLayout,
  computeEffortValueStyle,
  effortVisualState,
  getSliderVendorPalette,
  hysteresisIndex,
  indexFromRatio,
  knobTranslateXPx,
  paintDotMatrixSliderFrame,
  ratioFromIndex,
  resolveSliderVendor,
  stepCatchupMotion
} from "../mcp/ui/settings/slider-engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function makeSnapshot({
  convId = "11111111-1111-4111-8111-111111111111",
  etag = "etag-1",
  agentStatus = "running",
  agentOutcome = null,
  agentId = "agent-1",
  stepNumber = 4,
  runStartedAt = "2026-12-18T07:40:00.000Z"
} = {}) {
  const outcome = agentOutcome || (agentStatus === "done" ? "completed" : agentStatus === "killed" ? "closed" : agentStatus);
  return {
    etag,
    generatedAt: "2026-12-18T07:50:00.000Z",
    conversationId: convId,
    hasWorkflow: true,
    conversations: [
      {
        id: convId,
        title: `Conv ${convId.slice(0, 4)}`,
        updatedAt: "2026-12-18T07:50:00.000Z",
        stepNumber,
        stageLabel: "Swarm 编码",
        isRunning: agentStatus === "running"
      }
    ],
    workflow: {
      stepNumber,
      activeStage: "swarm_coding",
      stageLabel: "Swarm 编码",
      note: "Executing workers",
      isRunning: agentStatus === "running",
      baselineSha: "abc1234",
      runStartedAt,
      planRound: 2,
      codeRound: 0,
      planMax: 2,
      codeMax: 2,
      planBadge: "Plan 2/2",
      codeBadge: "Code 0/2",
      planNextAction: null,
      codeNextAction: null,
      steps: [
        { number: 1, title: "1. 需求接收", shortTitle: "需求接收", status: "done", detail: "" },
        { number: 2, title: "2. 澄清与初版计划", shortTitle: "澄清与计划", status: "done", detail: "" },
        { number: 3, title: "3. 计划审核", shortTitle: "计划审核", status: "done", detail: "" },
        { number: 4, title: "4. Swarm 编码", shortTitle: "Swarm 编码", status: "active", detail: "" },
        { number: 5, title: "5. 代码审核与精修", shortTitle: "代码审核", status: "pending", detail: "" },
        { number: 6, title: "6. 完成汇报", shortTitle: "完成汇报", status: "pending", detail: "" }
      ]
    },
    digest: {
      activeAgents: agentStatus === "running"
        ? [{ agentId, name: "frontend-panel-ui", roleLabel: "Swarm", liveAction: "Writing app.js" }]
        : [],
      currentAgentCount: 1,
      archivedAgentCount: 0,
      planSummary: {
        badge: "Plan 2/2",
        roundCount: 2,
        verdictTrail: ["REVISE", "PASS"],
        totalFindings: 1,
        latestFindingsCount: 1,
        latestBlockingCount: 0,
        latestSeverityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1 },
        latestVerdict: "PASS",
        targetTab: "reviews"
      },
      swarmSummary: {
        totalWorkers: 1,
        completedWorkers: outcome === "completed" ? 1 : 0,
        runningWorkers: outcome === "running" ? 1 : 0,
        errorWorkers: outcome === "error" ? 1 : 0,
        touchedFiles: [],
        touchedFileCount: 0,
        targetTab: "agents"
      },
      codeSummary: {
        badge: "Code 0/2",
        roundCount: 0,
        verdictTrail: [],
        latestFindingsCount: 0,
        latestBlockingCount: null,
        latestSeverityCounts: null,
        latestVerdict: null,
        targetTab: "reviews"
      }
    },
    agents: [
      {
        agentId,
        conversationId: convId,
        kind: "swarm",
        name: "frontend-panel-ui",
        typeName: "frontend-panel-ui",
        status: agentStatus,
        outcome,
        group: outcome === "running" || outcome === "waiting" ? "active" : "current",
        isAuxiliary: false,
        roleLabel: "Swarm",
        auditVerdict: null,
        model: "gemini-4-hydrogen-high",
        workspaceMode: "inherit",
        startedAt: "2026-12-18T07:46:00.000Z",
        updatedAt: "2026-12-18T07:50:00.000Z",
        stepCount: 5,
        totalTokens: 4200,
        statsScope: "lifetime",
        currentAction: agentStatus === "running" ? "Writing app.js" : "Completed",
        liveAction: agentStatus === "running" ? "Writing app.js" : "",
        taskGoal: "Build readable panel",
        resultSummary: outcome === "completed" ? "Updated panel UI" : "",
        touchedFiles: [],
        touchedFileCount: 0,
        touchedFilesScope: "lifetime",
        codexJobId: null
      }
    ],
    swarm: null,
    plan: {
      exists: true,
      path: "C:/tmp/workflow/plan.md",
      shortPath: "workflow/plan.md",
      title: "Plan",
      updatedAt: "2026-12-18T07:45:00.000Z",
      truncated: false,
      totalBytes: 6,
      sections: [],
      content: "# Plan"
    },
    reviews: []
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTransport({
  getConversationId = () => "11111111-1111-4111-8111-111111111111",
  fetchSnapshot,
  fetchAgentDetail = async () => ({}),
  cancelAudit = async () => ({ ok: true, cancelled: true }),
  canOpenConversation = () => false,
  openConversation = async () => ({ ok: true }),
  openAuxPaneFile = async () => ({ ok: true })
} = {}) {
  return {
    getConversationId,
    fetchSnapshot,
    fetchAgentDetail,
    cancelAudit,
    canOpenConversation,
    openConversation,
    openAuxPaneFile
  };
}

test("createSidecarTransport enforces host-only conversationId, standalone URL fallback, background header, and adaptive polling", async () => {
  const convA = "11111111-1111-4111-8111-111111111111";
  const convX = "99999999-9999-4999-8999-999999999999";

  // Host mode: window.sidecar exists with empty conversationId -> MUST ignore ?conversationId=X
  const hostWinEmpty = { sidecar: { conversationId: "" }, location: { search: `?conversationId=${convX}` } };
  assert.equal(createSidecarTransport({ win: hostWinEmpty }).getConversationId(), "");

  // Host mode: window.sidecar.conversationId wins over ?conversationId=X
  const hostWinBound = { sidecar: { conversationId: convA }, location: { search: `?conversationId=${convX}` } };
  assert.equal(createSidecarTransport({ win: hostWinBound }).getConversationId(), convA);

  // Standalone mode: !window.sidecar -> uses ?conversationId=X
  const standaloneWin = { location: { search: `?conversationId=${convX}` } };
  assert.equal(createSidecarTransport({ win: standaloneWin }).getConversationId(), convX);

  // Background poll header & non-2xx SidecarHttpError
  const fetchCalls = [];
  const fetchWin = {
    sidecar: {
      conversationId: convA,
      async fetch(url, opts) {
        fetchCalls.push({ url, opts });
        return { ok: true, status: 200, async json() { return makeSnapshot({ convId: convA, etag: "etag-connect" }); } };
      }
    }
  };
  const transport = createSidecarTransport({ win: fetchWin });
  const timers = [];
  const ctrl = createPanelController({
    transport,
    setTimer: (_fn, ms) => {
      timers.push(ms);
      return timers.length;
    },
    clearTimer: () => {}
  });
  ctrl.start();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, `/api/snapshot?conversationId=${convA}`);
  assert.equal(fetchCalls[0].opts, undefined);
  assert.equal(ctrl.state.etag, "etag-connect");
  assert.equal(ctrl.state.hasWorkflow, true);
  assert.deepEqual(timers, [250, 1500]);

  await transport.fetchSnapshot({ conversationId: convA, etag: "etag-connect", backgroundPoll: true });
  assert.equal(fetchCalls[1].opts?.headers?.["X-Sidecar-Background-Poll"], "1");
  ctrl.dispose();

  // Adaptive intervals: no_workflow -> 2500ms, no_conversation -> 3000ms (alongside 250ms independent conv watch)
  const emptyTimers = [];
  const emptyCtrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => convA,
      fetchSnapshot: async () => ({ conversationId: convA, hasWorkflow: false, reason: "no_workflow", etag: "e-empty" })
    }),
    setTimer: (_fn, ms) => {
      emptyTimers.push(ms);
      return emptyTimers.length;
    },
    clearTimer: () => {}
  });
  emptyCtrl.start();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(emptyCtrl.state.hasWorkflow, false);
  assert.equal(emptyCtrl.state.emptyReason, "no_workflow");
  assert.deepEqual(emptyTimers, [250, 2500]);
  emptyCtrl.dispose();

  const idleTimers = [];
  let idleFetched = 0;
  const idleCtrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => "",
      fetchSnapshot: async (args) => {
        idleFetched += 1;
        assert.equal(args.conversationId, "");
        return {
          conversationId: null,
          hasWorkflow: false,
          reason: "no_conversation",
          appearance: { surfaceMaterial: "liquid-glass", backgroundEffect: "topo-contour", palette: "mauve" }
        };
      }
    }),
    setTimer: (_fn, ms) => {
      idleTimers.push(ms);
      return idleTimers.length;
    },
    clearTimer: () => {}
  });
  idleCtrl.start();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(idleFetched, 1);
  assert.equal(idleCtrl.state.emptyReason, "no_conversation");
  assert.deepEqual(idleCtrl.state.appearance, {
    surfaceMaterial: "liquid-glass",
    backgroundEffect: "topo-contour",
    palette: "mauve"
  });
  assert.deepEqual(idleTimers, [250, 3000]);
  idleCtrl.dispose();
});

test("overlapping refreshes in the same conversation discard older delayed response", async () => {
  const convId = "11111111-1111-4111-8111-111111111111";
  const slowBg = deferred();
  const fastFg = deferred();
  let callNum = 0;

  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => convId,
      fetchSnapshot: async () => {
        callNum += 1;
        if (callNum === 1) return makeSnapshot({ convId, etag: "etag-1" });
        if (callNum === 2) return slowBg.promise;
        if (callNum === 3) return fastFg.promise;
        throw new Error("Unexpected call");
      }
    }),
    setTimer: () => 1,
    clearTimer: () => {}
  });
  await ctrl.refreshSnapshot({ force: true });

  const bgPromise = ctrl.refreshSnapshot({ force: false, silent: true });
  const fgPromise = ctrl.refreshSnapshot({ force: true, silent: false });

  fastFg.resolve(makeSnapshot({ convId, etag: "etag-3", stepNumber: 5 }));
  assert.equal(await fgPromise, true);
  assert.equal(ctrl.state.etag, "etag-3");

  slowBg.resolve(makeSnapshot({ convId, etag: "etag-2-stale", stepNumber: 3 }));
  assert.equal(await bgPromise, false);
  assert.equal(ctrl.state.etag, "etag-3");
  assert.equal(ctrl.state.snapshot.workflow.stepNumber, 5);

  ctrl.dispose();
});

test("v2.4.0 async conversation switch discards stale snapshot/detail/nav and runs consecutive poll cycles for B without stalling", async () => {
  const convA = "11111111-1111-4111-8111-111111111111";
  const convB = "22222222-2222-4222-8222-222222222222";
  const convC = "33333333-3333-4333-8333-333333333333";
  const timers = [];
  const nextTimer = (fn, ms) => {
    const t = { fn, ms, cleared: false };
    timers.push(t);
    return timers.length;
  };
  const clearTimer = (id) => {
    if (timers[id - 1]) timers[id - 1].cleared = true;
  };
  const activeTimers = () => timers.filter((t) => !t.cleared);

  // 1. Delayed A snapshot arriving AFTER window.sidecar.conversationId switched to B
  const delayedA = deferred();
  const delayedDetailB = deferred();
  let bPollCount = 0;
  let failNextB = false;
  let openFileCalls = 0;
  let openConvCalls = 0;

  const win = { sidecar: { conversationId: convA } };
  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => win.sidecar.conversationId,
      fetchSnapshot: async ({ conversationId }) => {
        if (conversationId === convA) return delayedA.promise;
        if (conversationId === convB) {
          bPollCount += 1;
          if (failNextB) {
            failNextB = false;
            throw new SidecarHttpError(500, "Transient 500");
          }
          return makeSnapshot({ convId: convB, etag: `etag-b-${bPollCount}` });
        }
        return makeSnapshot({ convId: conversationId, etag: `etag-${conversationId.slice(0, 4)}` });
      },
      fetchAgentDetail: async ({ conversationId, agentId }) => {
        if (conversationId === convB && agentId === "slow-agent") {
          return delayedDetailB.promise;
        }
        return { conversationId, agentId, latestOutput: "ok", steps: [], fileUris: [] };
      },
      canOpenConversation: () => true,
      openConversation: async () => {
        openConvCalls += 1;
        return { ok: true };
      },
      openAuxPaneFile: async () => {
        openFileCalls += 1;
        return { ok: true };
      }
    }),
    setTimer: nextTimer,
    clearTimer
  });

  ctrl.start();
  ctrl.showToast("stale toast from A", 0);
  assert.equal(ctrl.state.toast, "stale toast from A");

  // Switch host conversation A -> B BEFORE delayedA resolves
  win.sidecar.conversationId = convB;
  delayedA.resolve(makeSnapshot({ convId: convA, etag: "stale-a" }));
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(ctrl.state.conversationId, convB);
  assert.equal(ctrl.state.toast, "");
  assert.equal(ctrl.state.snapshot?.conversationId, convB);
  assert.notEqual(ctrl.state.etag, "stale-a");

  // Verify 3 consecutive subsequent poll cycles for B complete without stalling (including a 500 error recovery tick!)
  const startBCount = bPollCount;
  for (let i = 0; i < 3; i++) {
    if (i === 1) failNextB = true;
    const t = activeTimers().find((entry) => entry.ms === 1500);
    assert.ok(t, `Expected active poll timer on cycle ${i + 1}`);
    t.cleared = true;
    t.fn();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(bPollCount, startBCount + 3);
  assert.equal(ctrl.state.snapshot?.conversationId, convB);
  assert.ok(activeTimers().some((entry) => entry.ms === 1500), "Polling must stay scheduled after 500 error recovery");

  // 1b. Independent convWatchTimer detects host switch EVEN WHILE a slow snapshot request is still pending!
  const stuckC = deferred();
  const watchTimers = [];
  const nextWatchTimer = (fn, ms) => {
    const t = { fn, ms, cleared: false };
    watchTimers.push(t);
    return watchTimers.length;
  };
  const clearWatchTimer = (id) => {
    if (watchTimers[id - 1]) watchTimers[id - 1].cleared = true;
  };
  const watchWin = { sidecar: { conversationId: convC } };
  let watchAFetches = 0;
  const watchCtrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => watchWin.sidecar.conversationId,
      fetchSnapshot: async ({ conversationId }) => {
        if (conversationId === convC) return stuckC.promise;
        watchAFetches += 1;
        return makeSnapshot({ convId: conversationId, etag: `etag-watch-${watchAFetches}` });
      }
    }),
    setTimer: nextWatchTimer,
    clearTimer: clearWatchTimer
  });
  watchCtrl.start();
  watchCtrl.showToast("pending toast in C", 0);
  // Host switches C -> A while stuckC has NEVER resolved yet
  watchWin.sidecar.conversationId = convA;
  const watchTick = watchTimers.find((t) => !t.cleared && t.ms === 250);
  assert.ok(watchTick, "Independent conversation watch timer must be active while request is pending");
  watchTick.cleared = true;
  watchTick.fn();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(watchCtrl.state.conversationId, convA);
  assert.equal(watchCtrl.state.toast, "");
  assert.equal(watchCtrl.state.snapshot?.conversationId, convA);
  assert.equal(watchAFetches, 1);
  // Resolving stuckC later does NOT overwrite A
  stuckC.resolve(makeSnapshot({ convId: convC, etag: "late-c" }));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(watchCtrl.state.conversationId, convA);
  assert.equal(watchCtrl.state.snapshot?.conversationId, convA);
  watchCtrl.dispose();

  // 1c. Delayed navigation failure from A does NOT restore A's toast after switching to B
  const slowNavFile = deferred();
  const slowNavConv = deferred();
  const navWin = { sidecar: { conversationId: convA } };
  const navCtrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => navWin.sidecar.conversationId,
      fetchSnapshot: async ({ conversationId }) => makeSnapshot({ convId: conversationId, etag: `e-${conversationId.slice(0, 4)}` }),
      canOpenConversation: () => true,
      openAuxPaneFile: () => slowNavFile.promise,
      openConversation: () => slowNavConv.promise
    }),
    setTimer: () => 1,
    clearTimer: () => {}
  });
  navCtrl.start();
  await new Promise((r) => setTimeout(r, 0));
  const navFilePromise = navCtrl.openFileUri("file:///C:/secret-A/plan.md");
  navWin.sidecar.conversationId = convB;
  navCtrl.syncConversation();
  await new Promise((r) => setTimeout(r, 0));
  slowNavFile.resolve({ isError: true });
  assert.equal(await navFilePromise, false);
  assert.equal(navCtrl.state.conversationId, convB);
  assert.equal(navCtrl.state.toast, "", "Delayed file-open failure from A must not show toast in B");

  const navConvPromise = navCtrl.openConversation(convA);
  navWin.sidecar.conversationId = convC;
  navCtrl.syncConversation();
  await new Promise((r) => setTimeout(r, 0));
  slowNavConv.reject(new Error("host nav boom"));
  assert.equal(await navConvPromise, false);
  assert.equal(navCtrl.state.conversationId, convC);
  assert.equal(navCtrl.state.toast, "", "Delayed openConversation error from B must not show toast in C");

  // 1d. A -> start nav -> B -> return to A -> delayed nav failure MUST still be discarded via convGen!
  const roundTripFile = deferred();
  const roundTripConv = deferred();
  let rtFileUsed = false;
  let rtConvUsed = false;
  const rtWin = { sidecar: { conversationId: convA } };
  const rtCtrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => rtWin.sidecar.conversationId,
      fetchSnapshot: async ({ conversationId }) => makeSnapshot({ convId: conversationId, etag: `rt-${conversationId.slice(0, 4)}` }),
      canOpenConversation: () => true,
      openAuxPaneFile: () => {
        rtFileUsed = true;
        return roundTripFile.promise;
      },
      openConversation: () => {
        rtConvUsed = true;
        return roundTripConv.promise;
      }
    }),
    setTimer: () => 1,
    clearTimer: () => {}
  });
  rtCtrl.start();
  await new Promise((r) => setTimeout(r, 0));
  const rtFilePromise = rtCtrl.openFileUri("file:///C:/roundtrip/plan.md");
  const rtConvPromise = rtCtrl.openConversation(convB);
  assert.equal(rtFileUsed, true);
  assert.equal(rtConvUsed, true);
  // Switch A -> B -> back to A
  rtWin.sidecar.conversationId = convB;
  rtCtrl.syncConversation();
  rtWin.sidecar.conversationId = convA;
  rtCtrl.syncConversation();
  await new Promise((r) => setTimeout(r, 0));
  roundTripFile.resolve({ isError: true });
  roundTripConv.reject(new Error("stale roundtrip failure"));
  assert.equal(await rtFilePromise, false);
  assert.equal(await rtConvPromise, false);
  assert.equal(rtCtrl.state.conversationId, convA);
  assert.equal(rtCtrl.state.toast, "", "Round-trip A->B->A convGen guard must discard stale nav toasts");
  rtCtrl.dispose();
  navCtrl.dispose();

  // 2. Switch detected during fetchAgentDetail discards stale B detail and restarts polling for C
  win.sidecar.conversationId = convB;
  const detailPromise = ctrl.toggleAgent("slow-agent");
  win.sidecar.conversationId = convC;
  delayedDetailB.resolve({ conversationId: convB, agentId: "slow-agent", latestOutput: "STALE_B" });
  await detailPromise;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ctrl.state.conversationId, convC);
  assert.equal(ctrl.state.expandedAgentId, null);
  assert.equal(ctrl.state.agentDetails[ctrl.detailKey(convB, "slow-agent")], undefined);
  assert.equal(ctrl.state.snapshot?.conversationId, convC);

  // 3. Switch detected during openFileUri and openConversation cancels stale navigation & switches cleanly
  win.sidecar.conversationId = convA;
  assert.equal(await ctrl.openFileUri("file:///C:/repo/plan.md"), false);
  assert.equal(openFileCalls, 0);
  assert.equal(ctrl.state.conversationId, convA);

  win.sidecar.conversationId = convB;
  assert.equal(await ctrl.openConversation(convA), false);
  assert.equal(openConvCalls, 0);
  assert.equal(ctrl.state.conversationId, convB);

  ctrl.dispose();
});

test("failed detail refresh retries on subsequent unchanged snapshot poll, and 404 collapses drawer cleanly without stopping poll", async () => {
  const convId = "11111111-1111-4111-8111-111111111111";
  const agentId = "frontend-panel-ui";
  let currentStatus = "running";
  let currentEtag = "etag-1";
  let detailCalls = 0;
  let return404 = false;
  const timers = [];

  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => convId,
      fetchSnapshot: async ({ etag }) => {
        if (etag === currentEtag) {
          return { conversationId: convId, hasWorkflow: true, unchanged: true, etag: currentEtag };
        }
        return makeSnapshot({ convId, etag: currentEtag, agentId, agentStatus: currentStatus });
      },
      fetchAgentDetail: async () => {
        detailCalls += 1;
        if (return404) {
          throw new SidecarHttpError(404, "Unknown or unauthorized agent for this conversation.");
        }
        if (detailCalls === 2) {
          throw new Error("Transient IO read error");
        }
        return {
          conversationId: convId,
          agentId,
          prompt: "Build UI",
          latestOutput: currentStatus === "running" ? "Working..." : "FINAL_DONE_OUTPUT",
          steps: [],
          codexJob: null,
          fileUris: []
        };
      }
    }),
    setTimer: (_fn, ms) => {
      timers.push(ms);
      return timers.length;
    },
    clearTimer: () => {}
  });
  await ctrl.refreshSnapshot({ force: true });
  await ctrl.toggleAgent(agentId);
  assert.equal(ctrl.state.agentDetails[ctrl.detailKey(convId, agentId)].latestOutput, "Working...");

  // Transition to done -> detail call #2 fails transiently
  currentStatus = "done";
  currentEtag = "etag-2";
  await ctrl.refreshSnapshot({ force: false, silent: true });
  assert.equal(detailCalls, 2);
  assert.equal(ctrl.state.loadedDetailEtag, "etag-1");

  // Next poll returns unchanged:true for etag-2, preserving snapshot and retrying detail automatically!
  await ctrl.refreshSnapshot({ force: false, silent: true });
  assert.equal(detailCalls, 3);
  assert.equal(ctrl.state.loadedDetailEtag, "etag-2");
  assert.equal(ctrl.state.snapshot.conversationId, convId);
  assert.equal(ctrl.state.agentDetails[ctrl.detailKey(convId, agentId)].latestOutput, "FINAL_DONE_OUTPUT");

  // 404 collapses drawer, clears cached detail, and keeps polling alive
  return404 = true;
  currentEtag = "etag-3";
  await ctrl.runPollTick({ force: true });
  assert.equal(ctrl.state.expandedAgentId, null);
  assert.equal(ctrl.state.agentDetails[ctrl.detailKey(convId, agentId)], undefined);
  assert.match(ctrl.state.toast, /已不存在/);
  assert.ok(timers.length >= 1);

  ctrl.dispose();
});

test("openFileUri shows copyable toast fallback on isError or host throw", async () => {
  const ctrlErr = createPanelController({
    transport: makeTransport({
      getConversationId: () => "",
      openAuxPaneFile: async () => ({ isError: true })
    }),
    setTimer: () => 1,
    clearTimer: () => {}
  });

  const ok1 = await ctrlErr.openFileUri("file:///C:/repo/plan.md");
  assert.equal(ok1, false);
  assert.match(ctrlErr.state.toast, /C:\/repo\/plan\.md/);
  assert.equal(ctrlErr.state.toastCopyText, "C:/repo/plan.md");
  ctrlErr.dispose();

  const ctrlThrow = createPanelController({
    transport: makeTransport({
      getConversationId: () => "",
      openAuxPaneFile: async () => {
        throw new Error("Method not found");
      }
    }),
    setTimer: () => 1,
    clearTimer: () => {}
  });

  const ok2 = await ctrlThrow.openFileUri("file:///C:/repo/app.js");
  assert.equal(ok2, false);
  assert.match(ctrlThrow.state.toast, /C:\/repo\/app\.js/);
  ctrlThrow.dispose();
});

function makeSettingsPayload(overrides = {}) {
  const settings = {
    version: 1,
    reviewPolicies: {
      plan: overrides.planPolicy || "converge_5",
      code: overrides.codePolicy || "converge_5"
    },
    swarm: {
      workerModel: overrides.workerModel || "inherit"
    },
    codexOverrides: {
      plan: {
        provider: overrides.planProvider || "follow",
        model: overrides.planModel || "follow",
        effort: overrides.planEffort || "follow"
      },
      code: {
        provider: overrides.codeProvider || "follow",
        model: overrides.codeModel || "follow",
        effort: overrides.codeEffort || "follow"
      }
    },
    updatedAt: overrides.updatedAt || "2026-12-18T08:00:00.000Z"
  };
  return {
    settings,
    swarmCatalog: {
      models: [
        { id: "inherit", label: "inherit（跟随主模型）" },
        { id: "gemini-4-hydrogen-high", label: "gemini-4-hydrogen-high" },
        { id: "gemini-4-neon-high", label: "gemini-4-neon-high" }
      ]
    },
    codexCatalog: {
      defaultProvider: "chatgpt",
      defaultEffort: "high",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      providers: [
        {
          id: "chatgpt",
          label: "ChatGPT",
          aliases: ["pro"],
          auth: "chatgpt_oauth",
          wireApi: null,
          engine: "codex_cli",
          models: [
            { id: "gpt-6.2-sol", alias: "sol", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" },
            { id: "gpt-6.3-astra", alias: "astra", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" }
          ]
        },
        {
          id: "custom-proxy",
          label: "Custom Proxy",
          aliases: [],
          auth: "api_key",
          baseUrl: "https://proxy.example/v1",
          wireApi: "responses",
          engine: "codex_cli",
          models: [{ id: "deepseek-r1", alias: "r1", efforts: [], effort: null }]
        }
      ]
    },
    resolvedPreview: {
      plan: overrides.planPreview || { ok: true, providerId: "chatgpt", providerLabel: "ChatGPT", model: "gpt-6.2-sol", effort: "high" },
      coding: overrides.codingPreview || {
        ok: true,
        kind: "inherit",
        engine: "native_swarm",
        workerModel: overrides.workerModel || "inherit",
        swarmModelParam: null,
        providerId: null,
        providerLabel: "Antigravity 原生",
        baseUrl: null,
        wireApi: null,
        model: null,
        modelAlias: null,
        effort: null,
        runnerArgs: null,
        errorCode: null,
        warning: null
      },
      code: overrides.codePreview || { ok: true, providerId: "chatgpt", providerLabel: "ChatGPT", model: "gpt-6.2-sol", effort: "high" }
    }
  };
}

test("connectSettingsApp registers handlers before connect and loads workflow_app_get_settings", async () => {
  const events = [];
  const calls = [];
  let themeApplied = null;
  let varsApplied = null;

  const mockApp = {
    async connect() {
      assert.equal(typeof this.ontoolinput, "function");
      assert.equal(typeof this.ontoolresult, "function");
      assert.equal(typeof this.onhostcontextchanged, "function");
      events.push("connect");
    },
    getHostContext() {
      return { theme: "dark", styles: { variables: { "--color-text-primary": "#f1f5f9" } } };
    },
    async callServerTool(req) {
      events.push(req.name);
      calls.push(req);
      return { structuredContent: makeSettingsPayload() };
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await connectSettingsApp({
    app: mockApp,
    controller: ctrl,
    applyTheme: (t) => {
      themeApplied = t;
    },
    applyVariables: (v) => {
      varsApplied = v;
    }
  });

  assert.deepEqual(events, ["connect", "workflow_app_get_settings"]);
  assert.equal(calls.length, 1);
  assert.equal(themeApplied, "dark");
  assert.deepEqual(varsApplied, { "--color-text-primary": "#f1f5f9" });
  assert.equal(ctrl.state.loading, false);
  assert.equal(ctrl.state.savedSettings.reviewPolicies.plan, "converge_5");
  assert.equal(ctrl.getSaveStatus().key, "saved");
  ctrl.dispose();
});

test("serialized save queue sends A -> B sequentially and coalesces concurrent edits", async () => {
  const firstGate = deferred();
  const secondStarted = deferred();
  const secondGate = deferred();
  const saveRequests = [];
  let serverState = { planPolicy: "pass_early", codePolicy: "strict_2", workerModel: "inherit" };

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        return { structuredContent: makeSettingsPayload(serverState) };
      }
      if (req.name === "workflow_app_save_settings") {
        saveRequests.push(structuredClone(req.arguments));
        if (saveRequests.length === 1) return firstGate.promise;
        if (saveRequests.length === 2) {
          secondStarted.resolve();
          return secondGate.promise;
        }
        throw new Error("Unexpected third save call");
      }
      throw new Error(`Unknown tool: ${req.name}`);
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  // Trigger A (starts immediately) and B1 + B2 while A is in-flight
  const pA = ctrl.updateReviewPolicy("plan", "strict_2");
  assert.equal(saveRequests.length, 1);
  assert.deepEqual(saveRequests[0], { reviewPolicies: { plan: "strict_2" } });

  const pB1 = ctrl.updateReviewPolicy("code", "quick_1");
  const pB2 = ctrl.updateSwarmWorkerModel("gemini-4-neon-high");
  // Second request MUST NOT be dispatched while first is still pending
  assert.equal(saveRequests.length, 1);
  assert.equal(ctrl.getSaveStatus().key, "saving");

  serverState = { ...serverState, planPolicy: "strict_2" };
  firstGate.resolve({ structuredContent: makeSettingsPayload(serverState) });
  await secondStarted.promise;

  // Now second coalesced request is dispatched AFTER first resolved
  assert.equal(saveRequests.length, 2);
  assert.deepEqual(saveRequests[1], {
    reviewPolicies: { code: "quick_1" },
    swarm: { workerModel: "gemini-4-neon-high", workerEffort: "follow" }
  });
  // Draft must still reflect B1 + B2 while B is in-flight
  assert.equal(ctrl.state.draftSettings.reviewPolicies.code, "quick_1");
  assert.equal(ctrl.state.draftSettings.swarm.workerModel, "gemini-4-neon-high");

  serverState = { ...serverState, codePolicy: "quick_1", workerModel: "gemini-4-neon-high" };
  secondGate.resolve({ structuredContent: makeSettingsPayload(serverState) });
  const [okA, okB1, okB2] = await Promise.all([pA, pB1, pB2]);
  assert.equal(okA, true);
  assert.equal(okB1, true);
  assert.equal(okB2, true);
  assert.equal(ctrl.isDirty(), false);
  assert.equal(ctrl.getSaveStatus().key, "saved");
  ctrl.dispose();
});

test("failed save keeps draftSettings dirty, surfaces unsaved status, and retrySave persists cleanly", async () => {
  let shouldFail = true;
  const saveArgs = [];

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        return { structuredContent: makeSettingsPayload({ planPolicy: "pass_early" }) };
      }
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        if (shouldFail) {
          return { isError: true, content: [{ text: "settings.lock timeout" }] };
        }
        return { structuredContent: makeSettingsPayload({ planPolicy: "strict_2" }) };
      }
      throw new Error(`Unknown tool: ${req.name}`);
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  const ok1 = await ctrl.updateReviewPolicy("plan", "strict_2");
  assert.equal(ok1, false);
  assert.equal(ctrl.state.draftSettings.reviewPolicies.plan, "strict_2");
  assert.equal(ctrl.state.savedSettings.reviewPolicies.plan, "pass_early");
  assert.equal(ctrl.isDirty(), true);
  assert.equal(ctrl.getSaveStatus().key, "unsaved");
  assert.equal(ctrl.getSaveStatus().label, "保存失败");
  assert.match(ctrl.state.saveError, /settings\.lock timeout/);

  shouldFail = false;
  const ok2 = await ctrl.retrySave();
  assert.equal(ok2, true);
  assert.equal(saveArgs.length, 2);
  assert.deepEqual(saveArgs[1], { reviewPolicies: { plan: "strict_2" } });
  assert.equal(ctrl.state.savedSettings.reviewPolicies.plan, "strict_2");
  assert.equal(ctrl.isDirty(), false);
  assert.equal(ctrl.state.saveError, null);
  assert.equal(ctrl.getSaveStatus().key, "saved");
  ctrl.dispose();
});

test("switching provider auto-resets incompatible model to follow in the same save", async () => {
  const saveArgs = [];
  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        return {
          structuredContent: makeSettingsPayload({
            planProvider: "chatgpt",
            planModel: "gpt-6.2-sol",
            planEffort: "high"
          })
        };
      }
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        return {
          structuredContent: makeSettingsPayload({
            planProvider: req.arguments.codexOverrides.plan.provider,
            planModel: req.arguments.codexOverrides.plan.model || "gpt-6.2-sol",
            planEffort: "high"
          })
        };
      }
      throw new Error(`Unknown tool: ${req.name}`);
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  // Switch plan provider from chatgpt (gpt-6.2-sol) to custom-proxy (only deepseek-r1)
  const ok = await ctrl.updateCodexOverride("plan", "provider", "custom-proxy");
  assert.equal(ok, true);
  assert.equal(saveArgs.length, 1);
  assert.deepEqual(saveArgs[0], {
    codexOverrides: {
      plan: { provider: "custom-proxy", model: "follow", effort: "follow" }
    }
  });
  assert.equal(ctrl.state.draftSettings.codexOverrides.plan.provider, "custom-proxy");
  assert.equal(ctrl.state.draftSettings.codexOverrides.plan.model, "follow");
  ctrl.dispose();
});

test("resetToDefaults clears pending edits in queue and sends { resetToDefaults: true }", async () => {
  const firstGate = deferred();
  const saveArgs = [];

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        return { structuredContent: makeSettingsPayload({ planPolicy: "strict_2" }) };
      }
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        if (saveArgs.length === 1) return firstGate.promise;
        return { structuredContent: makeSettingsPayload() };
      }
      throw new Error(`Unknown tool: ${req.name}`);
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  const p1 = ctrl.updateReviewPolicy("plan", "quick_1");
  // Queue a patch while p1 is in-flight, then immediately call resetToDefaults
  const p2 = ctrl.updateSwarmWorkerModel("gemini-4-neon-high");
  const pReset = ctrl.resetToDefaults();

  firstGate.resolve({ structuredContent: makeSettingsPayload({ planPolicy: "quick_1" }) });
  await Promise.all([p1, p2, pReset]);

  assert.equal(saveArgs.length, 2);
  assert.deepEqual(saveArgs[0], { reviewPolicies: { plan: "quick_1" } });
  assert.deepEqual(saveArgs[1], { resetToDefaults: true });
  assert.equal(ctrl.state.savedSettings.reviewPolicies.plan, "converge_5");
  assert.equal(ctrl.state.savedSettings.swarm.workerModel, "inherit");
  assert.equal(ctrl.isDirty(), false);
  ctrl.dispose();
});

test("custom Swarm model selection waits for apply and trims model ID", async () => {
  const saveArgs = [];
  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        return { structuredContent: makeSettingsPayload() };
      }
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        return {
          structuredContent: makeSettingsPayload({ workerModel: req.arguments.swarm.workerModel })
        };
      }
      throw new Error(`Unknown tool: ${req.name}`);
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  await ctrl.selectSwarmPreset("__custom__");
  assert.equal(ctrl.state.customSwarmMode, true);
  assert.equal(saveArgs.length, 0);

  ctrl.setCustomSwarmInput("  gemini-4-custom-x  ");
  const ok = await ctrl.applyCustomSwarmModel();
  assert.equal(ok, true);
  assert.deepEqual(saveArgs, [{ swarm: { workerModel: "gemini-4-custom-x", workerEffort: "follow" } }]);
  assert.equal(ctrl.state.savedSettings.swarm.workerModel, "gemini-4-custom-x");
  ctrl.dispose();
});

test("sidecars/workflow_panel/dist/panel.html and mcp/dist/settings.html exist, are non-empty, < 10 MiB, and mcp/dist/panel.html is removed", () => {
  const panelPath = path.join(rootDir, "sidecars", "workflow_panel", "dist", "panel.html");
  assert.equal(fs.existsSync(panelPath), true, "sidecars/workflow_panel/dist/panel.html must exist");
  const panelStat = fs.statSync(panelPath);
  assert.ok(panelStat.size > 1024, "panel.html should contain bundled CSS and JS");
  assert.ok(panelStat.size < 10 * 1024 * 1024, `panel.html must be < 10 MiB, got ${panelStat.size}`);
  const panelContent = fs.readFileSync(panelPath, "utf8");
  assert.match(panelContent, /<script src="\/preload\.js"><\/script>/);
  assert.equal(panelContent.includes("@modelcontextprotocol/ext-apps"), false);
  assert.match(panelContent, /<style>.*<\/style>/s);
  assert.match(panelContent, /<script>.*<\/script>/s);

  const settingsPath = path.join(rootDir, "mcp", "dist", "settings.html");
  assert.equal(fs.existsSync(settingsPath), true, "mcp/dist/settings.html must exist");
  const settingsStat = fs.statSync(settingsPath);
  assert.ok(settingsStat.size > 1024, "settings.html should contain bundled CSS and JS");
  assert.ok(settingsStat.size < 10 * 1024 * 1024, `settings.html must be < 10 MiB, got ${settingsStat.size}`);
  const settingsContent = fs.readFileSync(settingsPath, "utf8");
  assert.equal(settingsContent.includes("/preload.js"), false);
  assert.match(settingsContent, /<style>.*<\/style>/s);
  assert.match(settingsContent, /<script>.*<\/script>/s);

  assert.equal(fs.existsSync(path.join(rootDir, "mcp", "dist", "panel.html")), false, "obsolete mcp/dist/panel.html must not exist");
});

test("failed resetToDefaults is preserved ahead of subsequent edit", async () => {
  let failResetOnce = true;
  const saveCalls = [];
  let serverState = { planPolicy: "strict_2", codePolicy: "quick_1", workerModel: "gemini-4-neon-high" };

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        return { structuredContent: makeSettingsPayload(serverState) };
      }
      if (req.name === "workflow_app_save_settings") {
        saveCalls.push(structuredClone(req.arguments));
        if (req.arguments.resetToDefaults) {
          if (failResetOnce) {
            failResetOnce = false;
            return { isError: true, content: [{ text: "transient reset error" }] };
          }
          serverState = { planPolicy: "pass_early", codePolicy: "strict_2", workerModel: "inherit" };
          return { structuredContent: makeSettingsPayload(serverState) };
        }
        serverState = { ...serverState, planPolicy: req.arguments.reviewPolicies.plan };
        return { structuredContent: makeSettingsPayload(serverState) };
      }
      throw new Error(`Unknown tool: ${req.name}`);
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  const okReset = await ctrl.resetToDefaults();
  assert.equal(okReset, false);
  assert.equal(ctrl.isDirty(), true);

  const okFollowup = await ctrl.updateReviewPolicy("plan", "strict_2");
  assert.equal(okFollowup, true);
  assert.deepEqual(saveCalls, [
    { resetToDefaults: true },
    { resetToDefaults: true },
    { reviewPolicies: { plan: "strict_2" } }
  ]);
  assert.equal(ctrl.state.savedSettings.reviewPolicies.plan, "strict_2");
  assert.equal(ctrl.state.savedSettings.reviewPolicies.code, "strict_2");
  assert.equal(ctrl.state.savedSettings.swarm.workerModel, "inherit");
  assert.equal(ctrl.isDirty(), false);
  ctrl.dispose();
});

test("superseded loadSettings resolving after a newer save does not overwrite saved or draft settings", async () => {
  const initialLoad = deferred();
  const staleLoad = deferred();
  let getCount = 0;

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        getCount += 1;
        return getCount === 1 ? initialLoad.promise : staleLoad.promise;
      }
      if (req.name === "workflow_app_save_settings") {
        return { structuredContent: makeSettingsPayload({ planPolicy: "strict_2" }) };
      }
      throw new Error(`Unknown tool: ${req.name}`);
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  const pInit = ctrl.loadSettings();
  initialLoad.resolve({ structuredContent: makeSettingsPayload({ planPolicy: "pass_early" }) });
  assert.equal(await pInit, true);

  const pStale = ctrl.loadSettings({ silent: true });
  const pSave = ctrl.updateReviewPolicy("plan", "strict_2");
  assert.equal(await pSave, true);

  staleLoad.resolve({ structuredContent: makeSettingsPayload({ planPolicy: "pass_early" }) });
  assert.equal(await pStale, false);
  assert.equal(ctrl.state.savedSettings.reviewPolicies.plan, "strict_2");
  assert.equal(ctrl.state.draftSettings.reviewPolicies.plan, "strict_2");
  ctrl.dispose();
});

test("malformed SettingsPayload is rejected at loadSettings boundary", async () => {
  const mockApp = {
    async callServerTool() {
      return { structuredContent: { settings: { version: 1, reviewPolicies: null } } };
    }
  };
  const ctrl = createSettingsController({ app: mockApp });
  const ok = await ctrl.loadSettings();
  assert.equal(ok, false);
  assert.match(ctrl.state.loadError, /Invalid settings payload structure/);
  assert.equal(ctrl.state.savedSettings, null);
  ctrl.dispose();
});

test("resetToDefaults after failed initial load submits reset without null catalog crash and populates catalogs", async () => {
  let failLoad = true;
  const saveArgs = [];
  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        if (failLoad) return { isError: true, content: [{ text: "Corrupt settings.json" }] };
        return { structuredContent: makeSettingsPayload() };
      }
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        return { structuredContent: makeSettingsPayload() };
      }
      throw new Error(`Unknown tool: ${req.name}`);
    }
  };
  const ctrl = createSettingsController({ app: mockApp });
  assert.equal(await ctrl.loadSettings(), false);
  assert.equal(ctrl.state.codexCatalog, null);

  const ok = await ctrl.resetToDefaults();
  assert.equal(ok, true);
  assert.deepEqual(saveArgs, [{ resetToDefaults: true }]);
  assert.equal(ctrl.state.savedSettings.reviewPolicies.plan, "converge_5");
  assert.ok(ctrl.state.codexCatalog);
  ctrl.dispose();
});

test("unrelated save completion preserves active custom Swarm editing mode and input", async () => {
  const policyGate = deferred();
  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        return { structuredContent: makeSettingsPayload({ planPolicy: "pass_early", workerModel: "inherit" }) };
      }
      if (req.name === "workflow_app_save_settings") {
        return policyGate.promise;
      }
      throw new Error(`Unknown tool: ${req.name}`);
    }
  };
  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  const pPolicy = ctrl.updateReviewPolicy("plan", "strict_2");
  await ctrl.selectSwarmPreset("__custom__");
  ctrl.setCustomSwarmInput("gemini-4-custom-wip");
  assert.equal(ctrl.state.customSwarmMode, true);

  policyGate.resolve({ structuredContent: makeSettingsPayload({ planPolicy: "strict_2", workerModel: "inherit" }) });
  assert.equal(await pPolicy, true);
  assert.equal(ctrl.state.customSwarmMode, true);
  assert.equal(ctrl.state.customSwarmInput, "gemini-4-custom-wip");
  ctrl.dispose();
});

// ---------- Markdown Parser & Safe Renderer Tests ----------

test("markdown parser handles CRLF, fenced #/## headings, unclosed fences, and duplicate ## IDs", () => {
  const md = [
    "# Main Title\r",
    "## Scope\r",
    "```js\r",
    "# Not a heading\r",
    "## Also not a heading\r",
    "```\r",
    "## Scope\r",
    "- **Bold** `code` item\r",
    "> Quote line\r",
    "---\r",
    "```bash\r",
    "## Unclosed EOF heading"
  ].join("\n");

  const blocks = parseMarkdownBlocks(md);
  const headings = blocks.filter((b) => b.type === "heading");
  assert.deepEqual(headings, [
    { type: "heading", level: 1, id: null, text: "Main Title" },
    { type: "heading", level: 2, id: "sec-0", text: "Scope" },
    { type: "heading", level: 2, id: "sec-1", text: "Scope" }
  ]);
  assert.equal(blocks.filter((b) => b.type === "code").length, 2);
  assert.equal(blocks.at(-1).text, "## Unclosed EOF heading");

  const outline = extractMarkdownOutline(md);
  assert.equal(outline.title, "Main Title");
  assert.deepEqual(outline.sections, [
    { id: "sec-0", title: "Scope" },
    { id: "sec-1", title: "Scope" }
  ]);
});

function createMockDocument() {
  let docRef;
  class MockNode {
    constructor(nodeType, tagName = "") {
      this.nodeType = nodeType;
      this.tagName = tagName.toUpperCase();
      this.attrs = {};
      this.children = [];
      this.parentNode = null;
      this._textContent = "";
      this.className = "";
      this.id = "";
      this.open = false;
      this.isModal = false;
      this.returnValue = "";
      this.selected = false;
      this.checked = false;
      this.disabled = false;
      this.readOnly = false;
      this.required = false;
      this.autofocus = false;
      this.value = "";
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollCalls = [];
      this._listeners = new Map();
      this._popoverOpen = false;
      this.lastShowPopoverOpts = undefined;
      this._styles = new Map();
      this.style = {
        setProperty: (k, v) => this._styles.set(k, String(v)),
        getPropertyValue: (k) => this._styles.get(k) || "",
        removeProperty: (k) => this._styles.delete(k)
      };
    }
    set innerHTML(_v) {
      throw new Error("innerHTML assignment is forbidden");
    }
    get textContent() {
      if (this.nodeType === 3) return this._textContent;
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this._textContent = String(v ?? "");
      this.children = [];
    }
    get hidden() {
      if (!Object.prototype.hasOwnProperty.call(this.attrs, "hidden")) return false;
      return this.attrs.hidden === "until-found" ? "until-found" : true;
    }
    set hidden(v) {
      if (v === "until-found") {
        this.attrs.hidden = "until-found";
      } else if (v) {
        this.attrs.hidden = "";
      } else {
        delete this.attrs.hidden;
      }
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === "id") this.id = String(v);
      if (k === "class") this.className = String(v);
      if (k === "open") this.open = true;
    }
    getAttribute(k) {
      if (k === "class") return this.className;
      if (k === "id") return this.id;
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    hasAttribute(k) {
      if (k === "class") return Boolean(this.className);
      if (k === "id") return Boolean(this.id);
      return Object.prototype.hasOwnProperty.call(this.attrs, k);
    }
    removeAttribute(k) {
      delete this.attrs[k];
      if (k === "open") this.open = false;
    }
    toggleAttribute(k, force) {
      const shouldSet = force === undefined ? !this.hasAttribute(k) : Boolean(force);
      if (shouldSet) this.setAttribute(k, "");
      else this.removeAttribute(k);
      return shouldSet;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(ev) {
      const event = typeof ev === "string" ? { type: ev } : ev;
      if (!event.target) event.target = this;
      if (!event.currentTarget) event.currentTarget = this;
      const list = this._listeners.get(event.type) || [];
      for (const fn of [...list]) fn(event);
      const handler = this[`on${event.type}`];
      if (typeof handler === "function") handler(event);
    }
    showModal() {
      this.open = true;
      this.isModal = true;
      this.setAttribute("open", "");
    }
    showPopover(opts) {
      this._popoverOpen = true;
      this.lastShowPopoverOpts = opts;
      this.dispatchEvent({ type: "toggle", newState: "open", oldState: "closed", currentTarget: this });
    }
    hidePopover() {
      this._popoverOpen = false;
      this.dispatchEvent({ type: "toggle", newState: "closed", oldState: "open", currentTarget: this });
    }
    matches(sel) {
      if (sel === ":popover-open") return Boolean(this._popoverOpen);
      return false;
    }
    close(returnVal) {
      if (returnVal !== undefined) this.returnValue = String(returnVal);
      this.open = false;
      this.isModal = false;
      this.removeAttribute("open");
      this.dispatchEvent({ type: "close" });
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      }
    }
    after(...items) {
      if (!this.parentNode) return;
      const siblings = this.parentNode.children;
      let idx = siblings.indexOf(this);
      if (idx < 0) return;
      for (const item of items) {
        if (item == null) continue;
        const nodes = item.nodeType === 11 ? [...item.children] : [typeof item === "string" ? Object.assign(new MockNode(3), { _textContent: item }) : item];
        for (const node of nodes) {
          node.parentNode = this.parentNode;
          siblings.splice(++idx, 0, node);
        }
      }
    }
    focus() {
      if (this.disabled) return;
      if (docRef) docRef.activeElement = this;
    }
    append(...items) {
      for (const item of items) {
        if (item == null) continue;
        if (item.nodeType === 11) {
          for (const fragChild of [...item.children]) {
            this.appendChild(fragChild);
          }
        } else if (typeof item === "string") {
          this.appendChild(new MockNode(3));
          this.children[this.children.length - 1]._textContent = item;
        } else {
          this.appendChild(item);
        }
      }
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      if (this.tagName === "SELECT" && child.tagName === "OPTION") {
        if (child.selected || !this.value) {
          this.value = child.value;
        }
      }
      return child;
    }
    replaceChildren(...items) {
      if (docRef?.activeElement) {
        let cur = docRef.activeElement;
        while (cur) {
          if (cur === this) {
            docRef.activeElement = null;
            break;
          }
          cur = cur.parentNode;
        }
      }
      for (const prev of this.children) prev.parentNode = null;
      this.children = [];
      this.append(...items);
    }
    scrollIntoView(opts) {
      this.scrollCalls.push(opts);
    }
    querySelectorAll(selector) {
      const results = [];
      const idMatch = /^#([a-zA-Z0-9_-]+)$/.exec(selector);
      const attrMatch = /^(?:([a-zA-Z0-9_-]+))?\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
      const clsMatch = /^\.([a-zA-Z0-9_-]+)$/.exec(selector);
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.nodeType === 1) {
            if (idMatch) {
              if (ch.id === idMatch[1]) results.push(ch);
            } else if (attrMatch) {
              const tagOk = !attrMatch[1] || ch.tagName === attrMatch[1].toUpperCase();
              const val = ch.getAttribute(attrMatch[2]);
              if (
                tagOk &&
                val !== null &&
                (attrMatch[3] === undefined || val === attrMatch[3].replace(/\\(.)/g, "$1"))
              ) {
                results.push(ch);
              }
            } else if (clsMatch) {
              if (ch.className.split(/\s+/).includes(clsMatch[1])) results.push(ch);
            } else if (ch.tagName === selector.toUpperCase()) {
              results.push(ch);
            }
            walk(ch);
          }
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  docRef = {
    body: new MockNode(1, "body"),
    createElement(tag) {
      return new MockNode(1, tag);
    },
    createElementNS(ns, tag) {
      const n = new MockNode(1, tag);
      n.namespaceURI = ns;
      return n;
    },
    createTextNode(text) {
      const n = new MockNode(3);
      n._textContent = String(text ?? "");
      return n;
    },
    createDocumentFragment() {
      return new MockNode(11);
    },
    activeElement: null
  };
  return docRef;
}

test("renderMarkdownNodes renders XSS payloads harmlessly as text without innerHTML", () => {
  const doc = createMockDocument();
  const nodes = renderMarkdownNodes(
    '## <script>alert(1)</script>\n\nParagraph <img src=x onerror=alert(2)> and **<svg onload=alert(3)>**\n\n```\n<script>bad()</script>\n```',
    doc
  );
  const root = doc.createElement("div");
  root.append(...nodes);

  assert.equal(root.querySelectorAll("script").length, 0);
  assert.equal(root.querySelectorAll("img").length, 0);
  assert.equal(root.querySelectorAll("svg").length, 0);
  const h2 = root.querySelector("h2");
  assert.equal(h2.getAttribute("data-section-id"), "sec-0");
  assert.match(h2.textContent, /<script>alert\(1\)<\/script>/);
});

// ---------- DOM-Level Panel Renderer + Controller Integration Tests ----------

test("DOM panel renders Stage Digest, scoped disclosures across polls, conversation switch reset, and post-render chapter jump", async (t) => {
  const prevDoc = globalThis.document;
  const mockDoc = createMockDocument();
  globalThis.document = mockDoc;
  t.after(() => {
    globalThis.document = prevDoc;
  });

  const convA = "11111111-1111-4111-8111-111111111111";
  const convB = "22222222-2222-4222-8222-222222222222";

  function buildRichSnap(convId, etag, runStartedAt) {
    const snap = makeSnapshot({ convId, etag, agentStatus: "done", agentOutcome: "completed", runStartedAt });
    snap.digest.currentAgentCount = 1;
    snap.digest.archivedAgentCount = 1;
    snap.agents.push({
      agentId: "monitor",
      conversationId: convId,
      kind: "swarm",
      name: "monitor",
      typeName: "monitor",
      status: "waiting",
      outcome: "waiting",
      group: "archived",
      isAuxiliary: true,
      roleLabel: "巡检",
      auditVerdict: null,
      model: "gemini-4-hydrogen-high",
      workspaceMode: "inherit",
      startedAt: "2026-12-18T07:30:00.000Z",
      updatedAt: "2026-12-18T07:40:00.000Z",
      stepCount: 2,
      totalTokens: 500,
      statsScope: "lifetime",
      currentAction: "等待触发",
      liveAction: "等待触发",
      taskGoal: "Monitor swarm",
      resultSummary: "",
      touchedFiles: [],
      touchedFileCount: 0,
      touchedFilesScope: "lifetime",
      codexJobId: null
    });
    snap.agents[0].touchedFiles = ["C:/repo/mcp/ui/app%25#v1.js"];
    snap.agents[0].touchedFileCount = 1;
    snap.agents[0].swarmRunId = "run-rich-1";
    snap.agents[1].swarmRunId = null;
    snap.digest.swarmSummary.touchedFiles = ["C:/repo/mcp/ui/app%25#v1.js"];
    snap.digest.swarmSummary.touchedFileCount = 1;
    snap.swarm = {
      runId: "run-rich-1",
      isStarting: false,
      memberConvIds: [convId],
      memberAgentIds: [snap.agents[0].agentId],
      startupMilestones: [],
      title: "v0.4.0",
      goalTitle: "Readability",
      goalLine: "Upgrade panel",
      isCurrentRun: true,
      milestones: [{ seq: 2, agent: "frontend", summary: "Built UI", time: "07:50" }],
      boardTail: [
        {
          seq: 1,
          agent: "coordinator",
          text: "@frontend Very long 8KB brief...",
          time: "07:45",
          kind: "brief",
          isBrief: true,
          preview: "任务指派: frontend"
        }
      ]
    };
    snap.plan = {
      exists: true,
      path: "C:/repo/workflow/plan.md",
      shortPath: "workflow/plan.md",
      title: "My Plan",
      updatedAt: "2026-12-18T07:45:00.000Z",
      truncated: true,
      totalBytes: 600 * 1024,
      sections: [
        { id: "sec-0", title: "Overview" },
        { id: "sec-1", title: "Verification" }
      ],
      content: "# My Plan\n\n## Overview\nIntro\n\n## Verification\nRun tests"
    };
    snap.reviews = [
      {
        key: "plan-r1",
        mode: "plan",
        round: 1,
        verdict: "PASS",
        updatedAt: "2026-12-18T07:44:00.000Z",
        sessionId: null,
        jobId: "job-plan-1",
        truncated: false,
        totalBytes: 120,
        content: "Looks good",
        meta: { provider: "ChatGPT", model: "gpt-6.2-sol", effort: "high", elapsed: null, tokens: null, policy: null, roundLabel: null, nextAction: null },
        leadSummary: "Plan approved",
        findings: [],
        cleanBody: "Plan approved cleanly."
      },
      {
        key: "code-r1",
        mode: "code",
        round: 1,
        verdict: "REVISE",
        updatedAt: "2026-12-18T07:49:00.000Z",
        sessionId: null,
        jobId: "job-code-1",
        truncated: false,
        totalBytes: 240,
        content: "Fix spacing",
        meta: { provider: "ChatGPT", model: "gpt-6.2-sol", effort: null, elapsed: "12s", tokens: null, policy: null, roundLabel: null, nextAction: "修复后重审" },
        leadSummary: "One issue found",
        findings: [{ severity: "P1", title: "Fix button nesting" }],
        cleanBody: "Detailed body"
      }
    ];
    return snap;
  }

  let currentConvId = convA;
  let currentSnap = buildRichSnap(convA, "etag-a1", "2026-12-18T07:40:00.000Z");
  const rootEl = mockDoc.createElement("div");
  let renderFn = () => {};
  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => currentConvId,
      fetchSnapshot: async ({ conversationId }) =>
        conversationId === convB ? buildRichSnap(convB, "etag-b1", "2026-12-18T08:00:00.000Z") : currentSnap
    }),
    setTimer: () => 1,
    clearTimer: () => {},
    onRender: () => renderFn()
  });
  renderFn = createPanelRenderer({ rootEl, controller: ctrl });

  await ctrl.refreshSnapshot({ force: true });

  // 1. Stage Digest & compact pipeline & Swarm top card
  assert.ok(rootEl.querySelector(".digest-card"));
  assert.equal(rootEl.querySelectorAll(".digest-tile").length, 3);
  assert.ok(rootEl.querySelector(".swarm-panel"));
  assert.equal(rootEl.querySelector(".tab-count").textContent, "1");

  // 2. Sibling file chips live OUTSIDE <button class="agent-header">
  const headerBtn = rootEl.querySelector(".agent-header");
  assert.equal(headerBtn.querySelectorAll(".file-chip").length, 0);
  const filesFooter = rootEl.querySelector(".agent-files-footer");
  assert.equal(filesFooter.querySelectorAll(".file-chip").length, 1);

  // 3. No headings inside <summary>, and disclosure state survives 1500ms ETag polls
  const archivedDetails = rootEl.querySelector(".archived-group");
  const summaryEl = archivedDetails.querySelector("summary");
  assert.equal(summaryEl.querySelectorAll("h1").length + summaryEl.querySelectorAll("h2").length + summaryEl.querySelectorAll("h3").length, 0);
  assert.equal(archivedDetails.open, false);

  archivedDetails.open = true;
  archivedDetails.ontoggle({ currentTarget: archivedDetails });
  currentSnap = buildRichSnap(convA, "etag-a2", "2026-12-18T07:40:00.000Z");
  await ctrl.refreshSnapshot({ force: false, silent: true });
  assert.equal(rootEl.querySelector(".archived-group").open, true);

  // 4. Jump to Plan section scrolls post-render and clears pendingScrollTargetId
  ctrl.jumpToTab("plan", "sec-1");
  assert.equal(ctrl.state.activeTab, "plan");
  assert.equal(ctrl.state.pendingScrollTargetId, null);
  const sec1 = rootEl.querySelector('[data-section-id="sec-1"]');
  assert.ok(sec1);
  assert.deepEqual(sec1.scrollCalls, [{ block: "start" }]);
  assert.ok(rootEl.querySelector(".truncation-banner"));

  // 5. Reviews tab sorts code before plan, skips null metadata, defaults review-body open iff findings.length === 0
  ctrl.setTab("reviews");
  const reviewHeads = rootEl.querySelectorAll(".doc-card");
  assert.equal(reviewHeads.length, 2);
  assert.match(reviewHeads[0].textContent, /代码审核 · R1/);
  assert.match(reviewHeads[1].textContent, /计划审核 · R1/);
  const reviewDisclosures = rootEl.querySelectorAll(".review-body-disclosure");
  assert.equal(reviewDisclosures[0].open, false); // has 1 finding -> closed by default
  assert.equal(reviewDisclosures[1].open, true);  // has 0 findings -> open by default

  // 6. Conversation switch resets openDisclosures cleanly
  currentConvId = convB;
  ctrl.syncConversation();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(ctrl.state.openDisclosures, {});

  ctrl.dispose();
});

test("all mcp/ui/**/*.js files contain zero innerHTML usage", () => {
  const uiDir = path.join(rootDir, "mcp", "ui");
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) files.push(full);
    }
  }
  walk(uiDir);
  assert.ok(files.length >= 10, `Expected modular UI files under mcp/ui/, found ${files.length}`);
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const rel = path.relative(rootDir, file).replace(/\\/g, "/");
    assert.equal(/\.innerHTML\b/.test(src), false, `${rel} must never use innerHTML`);
  }
});

test("digest renders waiting dot, waiting-only swarm label, array verdictTrail, and encodes %/# file URIs safely", async (t) => {
  const prevDoc = globalThis.document;
  const mockDoc = createMockDocument();
  globalThis.document = mockDoc;
  t.after(() => {
    globalThis.document = prevDoc;
  });

  const convId = "33333333-3333-4333-8333-333333333333";
  const snap = makeSnapshot({ convId, etag: "etag-wait", agentStatus: "waiting", agentOutcome: "waiting" });
  snap.digest.activeAgents = [
    { agentId: snap.agents[0].agentId, name: "worker-wait", roleLabel: "Swarm 编码", liveAction: "等待指令" }
  ];
  snap.agents[0].touchedFiles = ["C:/repo/file%name#1.js", "\\\\fileserver\\share\\doc #2.md"];
  snap.agents[0].touchedFileCount = 2;

  const openedUris = [];
  const rootEl = mockDoc.createElement("div");
  let renderFn = () => {};
  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => convId,
      fetchSnapshot: async () => snap,
      openAuxPaneFile: async (uri) => {
        openedUris.push(uri);
        return { ok: true };
      }
    }),
    setTimer: () => 1,
    clearTimer: () => {},
    onRender: () => renderFn()
  });
  renderFn = createPanelRenderer({ rootEl, controller: ctrl });
  await ctrl.refreshSnapshot({ force: true });
  renderFn();

  const liveItem = rootEl.querySelector(".digest-live-item");
  assert.ok(liveItem);
  const liveDot = liveItem.querySelector(".status-dot");
  assert.ok(liveDot);
  assert.match(liveDot.className, /\bwaiting\b/);
  assert.equal(/\brunning\b/.test(liveDot.className), false);

  const tiles = rootEl.querySelectorAll(".digest-tile");
  assert.match(tiles[0].textContent, /第 2 轮已通过 · 含 1 项建议/);
  assert.match(tiles[0].getAttribute("title") || "", /R1 REVISE → R2 PASS/);
  assert.match(tiles[1].textContent, /1 等待/);
  assert.equal(tiles[1].textContent.includes("协作完成"), false);
  assert.match(tiles[2].textContent, /待审核/);

  const filesFooter = rootEl.querySelector(".agent-files-footer");
  assert.ok(filesFooter);
  const chips = filesFooter.querySelectorAll(".file-chip");
  assert.equal(chips.length, 2);
  await chips[0].onclick({ stopPropagation() {}, currentTarget: chips[0] });
  await chips[1].onclick({ stopPropagation() {}, currentTarget: chips[1] });
  assert.equal(openedUris[0], "file:///C:/repo/file%25name%231.js");
  assert.equal(openedUris[1], "file://fileserver/share/doc%20%232.md");
  assert.equal(uriToDisplayPath("file://fileserver/share/doc%20%232.md"), "//fileserver/share/doc #2.md");
  ctrl.dispose();
});

// ---------- Right Panel Engine Chips, Workspace Labels & Drawer Shell Model ----------

test("right panel renders primaryModelLabel with engine prefixes, omits null subagent workspaceLabel, and renders shellModel in drawer", async (t) => {
  const prevDoc = globalThis.document;
  const mockDoc = createMockDocument();
  globalThis.document = mockDoc;
  t.after(() => {
    globalThis.document = prevDoc;
  });

  const convId = "44444444-4444-4444-8444-444444444444";
  const snap = makeSnapshot({ convId, etag: "etag-chips", agentStatus: "done", agentOutcome: "completed" });
  snap.agents = [
    {
      ...snap.agents[0],
      agentId: "sub-reviewer",
      kind: "subagent",
      name: "codex-reviewer",
      typeName: "codex-reviewer",
      model: "deepseek-chat",
      primaryModelLabel: "DeepSeek · deepseek-chat · high",
      isReviewEngineModel: true,
      shellModel: "gemini-4-hydrogen-high",
      workspaceMode: null,
      workspaceLabel: null,
      workspaceTooltip: null
    },
    {
      ...snap.agents[0],
      agentId: "sub-rescue",
      kind: "subagent",
      name: "codex-rescue",
      typeName: "codex-rescue",
      model: "gpt-6.3-astra",
      primaryModelLabel: "ChatGPT · gpt-6.3-astra · xhigh",
      isReviewEngineModel: true,
      shellModel: "gemini-4-neon-high",
      workspaceMode: null,
      workspaceLabel: null,
      workspaceTooltip: null
    },
    {
      ...snap.agents[0],
      agentId: "swarm-worker-1",
      kind: "swarm",
      name: "backend-api",
      typeName: "backend-api",
      model: "gemini-4-neon-high",
      primaryModelLabel: "gemini-4-neon-high",
      isReviewEngineModel: false,
      shellModel: null,
      workspaceMode: "share",
      workspaceLabel: "独立分支",
      workspaceTooltip: "Swarm 独立分支工作副本"
    }
  ];

  const rootEl = mockDoc.createElement("div");
  let renderFn = () => {};
  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => convId,
      fetchSnapshot: async () => snap,
      fetchAgentDetail: async ({ agentId }) => ({
        conversationId: convId,
        agentId,
        prompt: "Review code",
        latestOutput: "VERDICT: PASS",
        steps: [],
        codexJob: null,
        shellModel: "gemini-4-hydrogen-high",
        fileUris: []
      })
    }),
    setTimer: () => 1,
    clearTimer: () => {},
    onRender: () => renderFn()
  });
  renderFn = createPanelRenderer({ rootEl, controller: ctrl });
  await ctrl.refreshSnapshot({ force: true });

  const cards = rootEl.querySelectorAll(".agent-card");
  assert.equal(cards.length, 3);

  const reviewerChips = cards[0].querySelectorAll(".meta-chip");
  assert.equal(reviewerChips.length, 1);
  assert.match(reviewerChips[0].className, /\bmodel-engine\b/);
  assert.equal(reviewerChips[0].textContent, "审查引擎 DeepSeek · deepseek-chat · high");
  assert.equal(cards[0].textContent.includes("inherit"), false);

  const rescueChips = cards[1].querySelectorAll(".meta-chip");
  assert.equal(rescueChips.length, 1);
  assert.match(rescueChips[0].className, /\bmodel-engine\b/);
  assert.equal(rescueChips[0].textContent, "执行引擎 ChatGPT · gpt-6.3-astra · xhigh");

  const swarmChips = cards[2].querySelectorAll(".meta-chip");
  assert.equal(swarmChips.length, 2);
  assert.equal(swarmChips[0].textContent, "gemini-4-neon-high");
  assert.equal(swarmChips[1].textContent, "独立分支");
  assert.equal(swarmChips[1].getAttribute("title"), "Swarm 独立分支工作副本");

  await ctrl.toggleAgent("sub-reviewer");
  const drawerNote = rootEl.querySelector(".drawer-shell-note");
  assert.ok(drawerNote);
  assert.equal(drawerNote.textContent, "转发壳子代理模型: gemini-4-hydrogen-high");
  ctrl.dispose();
});

// ---------- 3-Tab Control Center, Accessible Tabs, <dialog>, <progress> & Seq Guard ----------

function makeRichSettingsPayload(overrides = {}) {
  const base = makeSettingsPayload(overrides);
  base.codexCatalog.providers = [
    {
      id: "chatgpt",
      label: "ChatGPT",
      aliases: ["pro"],
      auth: "chatgpt_oauth",
      wireApi: null,
      engine: "codex_cli",
      models: [
        { id: "gpt-6.2-sol", alias: "sol", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" },
        { id: "gpt-6.3-astra", alias: "astra", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" }
      ]
    },
    {
      id: "deepseek",
      label: "DeepSeek",
      aliases: [],
      auth: "api_key",
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "chat",
      engine: "native_http_chat",
      models: [{ id: "deepseek-chat", alias: "deepseek-chat", efforts: ["low", "high", "max"], effort: "high" }]
    }
  ];
  base.providerPresets = [
    { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", wireApi: "chat", retryPolicy: "default", models: [{ alias: "deepseek-chat", id: "deepseek-chat", effort: "high" }] },
    { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", wireApi: "chat", retryPolicy: "default", models: [{ alias: "r1", id: "deepseek/deepseek-r1", effort: "high" }] },
    { id: "siliconflow", label: "SiliconFlow", baseUrl: "https://api.siliconflow.cn/v1", wireApi: "chat", retryPolicy: "default", models: [{ alias: "v3", id: "deepseek-ai/DeepSeek-V3", effort: "high" }] },
    { id: "openai", label: "OpenAI API", baseUrl: "https://api.openai.com/v1", wireApi: "responses", retryPolicy: "default", models: [{ alias: "sol", id: "gpt-6.2-sol", effort: "high" }] },
    { id: "custom-chat", label: "自定义 Chat API", baseUrl: "https://api.example.com/v1", wireApi: "chat", retryPolicy: "default", models: [{ alias: "default", id: "gpt-4o-mini", effort: "high" }] }
  ];
  return base;
}

function makeUsageSnapshot(providerId = "chatgpt", { defaultProvider = "chatgpt" } = {}) {
  const isOAuth = providerId === "chatgpt";
  return {
    etag: `usage-etag-${providerId}`,
    viewedProvider: providerId,
    defaultProvider,
    fetchedAt: "2026-12-18T12:00:00.000Z",
    metricsStatus: isOAuth ? "oauth_live" : "local_only",
    providers: [
      { id: "chatgpt", label: "ChatGPT", auth: "chatgpt_oauth", wireApi: null, engine: "codex_cli", models: [{ id: "gpt-6.2-sol", alias: "sol" }] },
      { id: "deepseek", label: "DeepSeek", auth: "api_key", baseUrl: "https://api.deepseek.com/v1", wireApi: "chat", engine: "native_http_chat", keyConfigured: true, maskedKey: "sk-deep••••1234", models: [{ id: "deepseek-chat", alias: "deepseek-chat" }] }
    ],
    account: { label: "Tester", planDisplay: "Pro" },
    rateLimits: {
      windows: isOAuth
        ? [
            { label: "5h", remainingPercent: 82, usedPercent: 18, resetsAt: "2026-12-18T15:00:00.000Z" },
            { label: "7d", remainingPercent: 64, usedPercent: 36, resetsAt: "2026-12-24T00:00:00.000Z" }
          ]
        : [],
      resetVouchers: isOAuth ? 1 : 0
    },
    tokenStats: { todayTokens: 12000, todaySessions: 2, weekTokens: 50000, totalTokens: 150000, totalSessions: 14 },
    billing: isOAuth ? null : { spend: 12.34, currency: "USD" },
    settings: {
      taskModel: "gpt-6.3-astra",
      reviewModel: "gpt-6.2-sol",
      defaultEffort: "high",
      transportMode: "ws-first",
      antiDefensive: true,
      mergeRemote: false,
      remoteHost: ""
    },
    recentRequests: [
      {
        id: "job-123",
        source: "plugin",
        hostBadge: "本地",
        providerLabel: isOAuth ? "ChatGPT" : "DeepSeek",
        model: isOAuth ? "gpt-6.2-sol" : "deepseek-chat",
        engine: isOAuth ? "codex_cli" : "native_http_chat",
        status: "completed",
        summary: "Code review R1",
        tokens: 4500,
        elapsed: "9s",
        timestamp: "2026-12-18T11:55:00.000Z"
      }
    ]
  };
}

test("3-tab Control Center obeys accessible tabs, keyboard arrows, beforematch, and host initialTab", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const mockApp = {
    async connect() {},
    getHostContext() {
      return {};
    },
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: makeRichSettingsPayload() };
      if (req.name === "workflow_app_usage_refresh") return { structuredContent: makeUsageSnapshot("chatgpt") };
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await connectSettingsApp({ app: mockApp, controller: ctrl, applyTheme: () => {}, applyVariables: () => {} });

  const tablist = rootEl.querySelector('[role="tablist"]');
  assert.ok(tablist);
  assert.equal(tablist.getAttribute("focusgroup"), "tablist nomemory");
  assert.equal(tablist.getAttribute("aria-label"), "My Workflow 总控中心");

  const tabs = rootEl.querySelectorAll('[role="tab"]');
  assert.equal(tabs.length, 3);
  for (const t of tabs) {
    assert.equal(t.getAttribute("aria-controls"), null, "aria-controls must not be set");
  }
  assert.equal(tabs[0].getAttribute("aria-selected"), "true");
  assert.equal(tabs[0].hasAttribute("focusgroupstart"), true);
  assert.equal(tabs[1].getAttribute("aria-selected"), "false");
  assert.equal(tabs[1].hasAttribute("focusgroupstart"), false);

  const panels = rootEl.querySelectorAll('[role="tabpanel"]');
  assert.equal(panels.length, 3);
  assert.equal(panels[0].hidden, false);
  assert.equal(panels[1].getAttribute("hidden"), "until-found");
  assert.equal(panels[2].getAttribute("hidden"), "until-found");

  // Keyboard ArrowRight switches to providers and moves focusgroupstart
  let prevented = false;
  tabs[0].onkeydown({ key: "ArrowRight", preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(ctrl.state.activeTab, "providers");
  const updatedTabs = rootEl.querySelectorAll('[role="tab"]');
  assert.equal(updatedTabs[1].getAttribute("aria-selected"), "true");
  assert.equal(updatedTabs[1].hasAttribute("focusgroupstart"), true);
  assert.equal(updatedTabs[0].hasAttribute("focusgroupstart"), false);
  assert.equal(doc.activeElement, updatedTabs[1]);

  // End -> ArrowLeft -> Home
  updatedTabs[1].onkeydown({ key: "End", preventDefault() {} });
  assert.equal(ctrl.state.activeTab, "usage");
  rootEl.querySelectorAll('[role="tab"]')[2].onkeydown({ key: "ArrowRight", preventDefault() {} });
  assert.equal(ctrl.state.activeTab, "orchestration");

  // beforematch on hidden usage panel activates usage tab
  const usagePanel = rootEl.querySelector("#cc-panel-usage");
  usagePanel.dispatchEvent({ type: "beforematch" });
  assert.equal(ctrl.state.activeTab, "usage");

  // Host toolResult initialTab switches tab
  await ctrl.handleToolResult({ structuredContent: { surface: "settings", initialTab: "providers" } });
  assert.equal(ctrl.state.activeTab, "providers");
  ctrl.dispose();
});

test("Tab 2 renders privacy notice, 5 presets, engine badges, and native <dialog> CRUD + delete confirmation", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const calls = [];
  let payload = makeRichSettingsPayload();

  const mockApp = {
    async callServerTool(req) {
      calls.push(req);
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_test_provider") {
        return {
          structuredContent: {
            ok: true,
            status: 200,
            latencyMs: 42,
            engine: "native_http_chat",
            capabilities: { modelsEndpoint: "ok", chatCompletions: "ok", toolCalling: "ok", modelTested: "deepseek-chat" }
          }
        };
      }
      if (req.name === "workflow_app_save_provider") {
        payload = makeRichSettingsPayload();
        return { structuredContent: { id: req.arguments.id, settingsPayload: payload } };
      }
      if (req.name === "workflow_app_delete_provider") {
        payload = makeRichSettingsPayload();
        payload.codexCatalog.providers = payload.codexCatalog.providers.filter((p) => p.id !== req.arguments.id);
        return { structuredContent: { defaultProvider: "chatgpt", settingsPayload: payload } };
      }
      if (req.name === "workflow_app_set_default_provider") {
        payload = makeRichSettingsPayload();
        payload.codexCatalog.defaultProvider = req.arguments.id;
        return { structuredContent: { defaultProvider: req.arguments.id, settingsPayload: payload } };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();
  ctrl.setActiveTab("providers");

  let providersPanel = rootEl.querySelector("#cc-panel-providers");
  assert.match(providersPanel.querySelector(".privacy-notice").textContent, /0600 凭据库/);
  assert.equal(providersPanel.querySelector(".preset-grid").querySelectorAll(".btn").length, 5);
  assert.match(providersPanel.textContent, /原生 HTTP · 只读工具/);
  assert.match(providersPanel.textContent, /Codex CLI/);

  // Probe connectivity displays capability statuses
  await providersPanel.querySelector('[data-focus-key="provider:test:deepseek"]').onclick();
  providersPanel = rootEl.querySelector("#cc-panel-providers");
  const probeBox = providersPanel.querySelector(".probe-result");
  assert.ok(probeBox);
  assert.match(probeBox.textContent, /模型列表: ok/);
  assert.match(probeBox.textContent, /工具调用: ok/);
  assert.match(probeBox.textContent, /42 ms/);

  // Set default provider
  await providersPanel.querySelector('[data-focus-key="provider:default:deepseek"]').onclick();
  assert.ok(calls.some((c) => c.name === "workflow_app_set_default_provider" && c.arguments.id === "deepseek"));
  providersPanel = rootEl.querySelector("#cc-panel-providers");

  // Open provider editor via preset button -> native modal <dialog> & save
  providersPanel.querySelector('[data-focus-key="preset:openrouter"]').onclick();
  const editorDlg = doc.body.querySelector("dialog");
  assert.ok(editorDlg);
  assert.equal(editorDlg.open, true);
  assert.equal(editorDlg.isModal, true);
  assert.equal(editorDlg.getAttribute("role"), null);
  assert.equal(editorDlg.getAttribute("aria-modal"), null);
  assert.ok(editorDlg.querySelector("h1"));
  const editorForm = editorDlg.querySelector("form");
  editorForm.onsubmit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.some((c) => c.name === "workflow_app_save_provider" && c.arguments.id === "openrouter"));
  assert.equal(editorDlg.open, false);
  assert.equal(editorDlg.returnValue, "");

  // Open delete confirmation dialog -> Cancel has autofocus; close("confirm") deletes & resets returnValue
  providersPanel = rootEl.querySelector("#cc-panel-providers");
  providersPanel.querySelector('[data-focus-key="provider:delete:deepseek"]').onclick();
  const delDlg = doc.body.querySelector("dialog");
  assert.ok(delDlg);
  assert.equal(delDlg.open, true);
  const cancelBtn = delDlg.querySelector('button[value="cancel"]');
  assert.equal(cancelBtn.autofocus, true);
  delDlg.close("confirm");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(delDlg.returnValue, "");
  assert.ok(calls.some((c) => c.name === "workflow_app_delete_provider" && c.arguments.id === "deepseek"));
  ctrl.dispose();
});

test("Tab 3 renders <progress> 5h/7d bars, API stats/spend, job detail <dialog>, and rejects out-of-order refresh", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const firstRefresh = deferred();
  const secondRefresh = deferred();
  let refreshCalls = 0;

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: makeRichSettingsPayload() };
      if (req.name === "workflow_app_usage_refresh") {
        refreshCalls += 1;
        if (refreshCalls === 1) return firstRefresh.promise;
        if (refreshCalls === 2) return secondRefresh.promise;
        return { structuredContent: makeUsageSnapshot(req.arguments.provider || "chatgpt") };
      }
      if (req.name === "workflow_app_job_detail") {
        return {
          structuredContent: {
            jobId: req.arguments.jobId,
            meta: { engine: "codex_cli", sessionId: "sess-1" },
            output: "Redacted job tail output",
            isRunning: false,
            activity: "Completed",
            truncated: false,
            fileUris: []
          }
        };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // Trigger two overlapping refreshes in Tab 3: older chatgpt (#1) then newer deepseek (#2)
  ctrl.setActiveTab("usage", { skipAutoUsage: true });
  const pOlder = ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: true });
  const pNewer = ctrl.refreshUsage({ provider: "deepseek", forceRefresh: true });
  assert.equal(refreshCalls, 2);

  // Newer (#2) resolves first with deepseek
  secondRefresh.resolve({ structuredContent: makeUsageSnapshot("deepseek") });
  assert.equal(await pNewer, true);
  assert.equal(ctrl.state.usageSnapshot.viewedProvider, "deepseek");

  // Older (#1) resolves later with chatgpt -> MUST be rejected!
  firstRefresh.resolve({ structuredContent: makeUsageSnapshot("chatgpt") });
  assert.equal(await pOlder, false);
  assert.equal(ctrl.state.usageSnapshot.viewedProvider, "deepseek");

  const usagePanel = rootEl.querySelector("#cc-panel-usage");
  assert.match(usagePanel.textContent, /local_only/);
  assert.match(usagePanel.textContent, /USD 12\.34/);

  // Toggle job <details> inline -> loads redacted job detail inline (no modal dialog)
  const reqDetails = usagePanel.querySelector('[data-job-id="job-123"]');
  assert.equal(reqDetails.tagName, "DETAILS");
  reqDetails.open = true;
  reqDetails.ontoggle({ currentTarget: reqDetails });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(doc.body.querySelector("dialog"), null);
  const refreshedDetails = rootEl.querySelector("#cc-panel-usage").querySelector('[data-job-id="job-123"]');
  assert.equal(refreshedDetails.open, true);
  assert.match(refreshedDetails.textContent, /Redacted job tail output/);

  // Switch to chatgpt -> renders native <progress max="100" value="..."> bars
  await ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: true });
  const bars = rootEl.querySelectorAll("progress");
  assert.equal(bars.length, 2);
  assert.equal(bars[0].getAttribute("max"), "100");
  assert.equal(bars[0].getAttribute("value"), "82");
  assert.equal(bars[0].className, "sr-only");
  assert.ok(bars[0].getAttribute("aria-label"));
  assert.equal(bars[0].getAttribute("tabindex"), null);
  assert.equal(bars[1].getAttribute("value"), "64");
  ctrl.dispose();
});

test("Tab 2 global default runtime card saves via workflow_app_save_runtime_settings and ignores usageViewedProvider", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const runtimeSaves = [];
  let payload = makeRichSettingsPayload();

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_usage_refresh") {
        return { structuredContent: makeUsageSnapshot(req.arguments.provider || "chatgpt") };
      }
      if (req.name === "workflow_app_save_runtime_settings") {
        runtimeSaves.push(req.arguments);
        const snap = makeUsageSnapshot("chatgpt");
        snap.settings = { ...snap.settings, ...req.arguments };
        return { structuredContent: snap };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();
  // View a non-default provider ("deepseek") in Usage while defaultProvider remains "chatgpt"
  await ctrl.refreshUsage({ provider: "deepseek", forceRefresh: false });
  assert.equal(ctrl.state.usageViewedProvider, "deepseek");

  ctrl.setActiveTab("providers");

  const orchPanel = rootEl.querySelector("#cc-panel-orchestration");
  const providersPanel = rootEl.querySelector("#cc-panel-providers");
  assert.equal(orchPanel.querySelector('[data-focus-key="runtime:transport"]'), null);
  const transportBtn = providersPanel.querySelector('[data-focus-key="runtime:transport"]');
  assert.ok(transportBtn);
  assert.match(providersPanel.textContent, /全局默认模型与运行参数/);

  await transportBtn.onclick();
  assert.equal(runtimeSaves.length, 1);
  assert.deepEqual(runtimeSaves[0], { transportMode: "stream-only", provider: "chatgpt" });
  assert.equal(ctrl.state.usageSnapshot.settings.transportMode, "stream-only");

  // Editing taskModel while usageViewedProvider is still "deepseek" must still target defaultProvider ("chatgpt")
  ctrl.state.usageViewedProvider = "deepseek";
  const taskSelect = rootEl.querySelector("#cc-panel-providers").querySelector('[data-focus-key="runtime:taskModel"]');
  assert.ok(taskSelect);
  await taskSelect.onchange({ target: { value: "gpt-6.2-sol" } });
  assert.equal(runtimeSaves.length, 2);
  assert.deepEqual(runtimeSaves[1], { provider: "chatgpt", taskModel: "gpt-6.2-sol" });
  ctrl.dispose();
});

test("R2 frontend regressions: strict wireApi/engine validation and concurrent refreshUsage never sticks runtimeSaving", async () => {
  const missingEngine = makeSettingsPayload();
  delete missingEngine.codexCatalog.providers[0].engine;
  assert.throws(() => assertSettingsPayload(missingEngine), /Invalid codexCatalog/);

  const missingWireApi = makeSettingsPayload();
  delete missingWireApi.codexCatalog.providers[1].wireApi;
  assert.throws(() => assertSettingsPayload(missingWireApi), /Invalid codexCatalog/);

  const badOauthWire = makeSettingsPayload();
  badOauthWire.codexCatalog.providers[0].wireApi = "chat";
  assert.throws(() => assertSettingsPayload(badOauthWire), /Invalid codexCatalog/);

  const refreshGate1 = deferred();
  const refreshGate2 = deferred();
  const saveGate = deferred();
  let refreshCount = 0;
  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: makeRichSettingsPayload() };
      if (req.name === "workflow_app_usage_refresh") {
        refreshCount++;
        return refreshCount === 1 ? refreshGate1.promise : refreshGate2.promise;
      }
      if (req.name === "workflow_app_save_runtime_settings") return saveGate.promise;
      return { structuredContent: {} };
    }
  };
  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  const refreshPromise1 = ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: true });
  const savePromise = ctrl.saveRuntimeSettings({ transportMode: "stream-only", provider: "chatgpt" });
  const refreshPromise2 = ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: true });
  assert.equal(ctrl.state.runtimeSaving, true);

  // Earlier refresh resolving before save completes must not clear or corrupt runtimeSaving
  const midSnap = makeUsageSnapshot("chatgpt");
  midSnap.settings.transportMode = "ws-first";
  refreshGate1.resolve({ structuredContent: midSnap });
  assert.equal(await refreshPromise1, false);
  assert.equal(ctrl.state.runtimeSaving, true);

  // Save resolves cleanly, updates snapshot, and bumps usageRequestSeq so stale refresh2 is discarded
  const savedSnap = makeUsageSnapshot("chatgpt");
  savedSnap.settings.transportMode = "stream-only";
  saveGate.resolve({ structuredContent: savedSnap });
  assert.equal(await savePromise, true);
  assert.equal(ctrl.state.runtimeSaving, false);
  assert.equal(ctrl.state.usageSnapshot.settings.transportMode, "stream-only");

  const staleAfterSave = makeUsageSnapshot("chatgpt");
  staleAfterSave.settings.transportMode = "ws-first";
  refreshGate2.resolve({ structuredContent: staleAfterSave });
  assert.equal(await refreshPromise2, false);
  assert.equal(ctrl.state.usageSnapshot.settings.transportMode, "stream-only");
  ctrl.dispose();
});

test("Tab 1 orchestration renders 3 chronological stage cards without .step-strip and keeps accessible <summary>", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: makeRichSettingsPayload() };
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  const orchPanel = rootEl.querySelector("#cc-panel-orchestration");
  assert.equal(orchPanel.querySelectorAll(".step-strip").length, 0);
  assert.equal(orchPanel.querySelector('[data-focus-key="runtime:transport"]'), null);

  const stageCards = orchPanel.querySelectorAll(".stage-card");
  assert.equal(stageCards.length, 3);
  assert.match(stageCards[0].textContent, /Step 3/);
  assert.match(stageCards[0].textContent, /计划审核/);
  assert.match(stageCards[1].textContent, /Step 4/);
  assert.match(stageCards[1].textContent, /Swarm 并行编码/);
  assert.match(stageCards[2].textContent, /Step 5/);
  assert.match(stageCards[2].textContent, /代码审核/);
  assert.ok(orchPanel.querySelector(".policy-note"));

  const pickers = orchPanel.querySelectorAll(".model-picker-trigger");
  assert.equal(pickers.length, 3);
  for (const trigger of pickers) {
    const targetId = trigger.getAttribute("popovertarget");
    assert.ok(targetId, "trigger must declare popovertarget");
    assert.equal(trigger.getAttribute("commandfor"), null, "must not mix commandfor with popovertarget");
    assert.equal(trigger.getAttribute("role"), null);
    assert.equal(trigger.getAttribute("aria-haspopup"), null);
    const pop = orchPanel.querySelector(`#${targetId}`);
    assert.ok(pop);
    assert.equal(pop.getAttribute("popover"), "auto");
    assert.equal(pop.getAttribute("role"), null);
  }
  ctrl.dispose();
});

test("v2.1.0 Step 3/5 popover ignores stale detached toggle and forces warning display", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  let payload = makeRichSettingsPayload({
    planProvider: "deepseek",
    planModel: "deepseek-chat",
    planEffort: "high"
  });
  payload.resolvedPreview.plan = {
    ok: true,
    providerId: "deepseek",
    providerLabel: "DeepSeek",
    model: "deepseek-chat",
    effort: "high",
    engine: "native_http_chat",
    baseUrl: "https://api.deepseek.com/v1"
  };

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_save_settings") {
        payload = structuredClone(payload);
        if (req.arguments.reviewPolicies?.plan) {
          payload.settings.reviewPolicies.plan = req.arguments.reviewPolicies.plan;
        }
        return { structuredContent: payload };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // Open Step 3 popover -> rerender restores open state
  const oldPop = rootEl.querySelector("#cc-picker-plan");
  oldPop.showPopover();
  await ctrl.updateReviewPolicy("plan", "strict_2");
  const newPop = rootEl.querySelector("#cc-picker-plan");
  assert.equal(newPop._popoverOpen, true);

  // Stale detached popover firing closed toggle MUST be ignored via _renderToken
  oldPop.dispatchEvent({ type: "toggle", newState: "closed", currentTarget: oldPop });
  renderFn();
  assert.equal(rootEl.querySelector("#cc-picker-plan")._popoverOpen, true);

  // Real user light-dismiss clears openPopoverId
  const curPop = rootEl.querySelector("#cc-picker-plan");
  curPop.dispatchEvent({ type: "toggle", newState: "closed", currentTarget: curPop });
  renderFn();
  assert.equal(rootEl.querySelector("#cc-picker-plan")._popoverOpen, false);

  // Warning displays on both trigger and route bar
  payload.resolvedPreview.plan = {
    ok: false,
    providerId: "deepseek",
    providerLabel: "DeepSeek",
    model: "deepseek-chat",
    warning: "API Key 缺失"
  };
  await ctrl.loadSettings({ silent: true });
  assert.match(rootEl.querySelector('[data-stage-preview="plan"]').textContent, /API Key 缺失/);
  assert.match(rootEl.querySelector('[data-focus-key="codex:plan:picker"]').className, /\bhas-warning\b/);
  ctrl.dispose();
});

test("resetCodexStageOverride handles failed save, discardUnsaved, retrySave, and resetToDefaults", async () => {
  let failSave = true;
  const saveArgs = [];
  const basePayload = makeRichSettingsPayload({
    planProvider: "deepseek",
    planModel: "deepseek-chat",
    planEffort: "high"
  });

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: structuredClone(basePayload) };
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        if (failSave) return { isError: true, content: [{ text: "lock busy" }] };
        return { structuredContent: makeRichSettingsPayload() };
      }
      return { structuredContent: {} };
    }
  };

  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  const resetBtn = rootEl.querySelector('[data-focus-key="codex:plan:reset"]');
  assert.ok(resetBtn);

  const ok1 = await ctrl.resetCodexStageOverride("plan");
  assert.equal(ok1, false);
  assert.deepEqual(ctrl.state.draftSettings.codexOverrides.plan, {
    provider: "follow",
    model: "follow",
    effort: "follow"
  });
  assert.equal(ctrl.isDirty(), true);
  assert.equal(ctrl.getSaveStatus().key, "unsaved");

  // discardUnsaved reverts draft back to saved settings
  ctrl.discardUnsaved();
  assert.equal(ctrl.state.draftSettings.codexOverrides.plan.provider, "deepseek");

  // Retry after failed resetCodexStageOverride persists cleanly
  const ok2 = await ctrl.resetCodexStageOverride("plan");
  assert.equal(ok2, false);
  failSave = false;
  const ok3 = await ctrl.retrySave();
  assert.equal(ok3, true);
  assert.deepEqual(saveArgs.at(-1), {
    codexOverrides: { plan: { provider: "follow", model: "follow", effort: "follow" } }
  });
  assert.equal(ctrl.isDirty(), false);

  await ctrl.resetToDefaults();
  assert.equal(ctrl.state.draftSettings.codexOverrides.plan.provider, "follow");
  ctrl.dispose();
});

test("initialTab providers auto-refreshes, single-flight silent refresh prevents race, and saveRuntimeSettings clears usageLoading", async () => {
  const silentRefreshGate = deferred();
  const saveGate = deferred();
  const usageCalls = [];

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") {
        return { structuredContent: makeRichSettingsPayload() };
      }
      if (req.name === "workflow_app_usage_refresh") {
        usageCalls.push(req.arguments);
        if (usageCalls.length === 1) return silentRefreshGate.promise;
        return { structuredContent: makeUsageSnapshot("chatgpt") };
      }
      if (req.name === "workflow_app_save_runtime_settings") {
        return saveGate.promise;
      }
      return { structuredContent: {} };
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  // Start silent refresh (usageLoading remains false, usageInFlight is true)
  const pSilent = ctrl.refreshUsage({ forceRefresh: false, silent: true });
  assert.equal(ctrl.state.usageLoading, false);
  assert.equal(usageCalls.length, 1);

  // Switching to providers or receiving initialTab: "providers" while silent refresh is in-flight must NOT fire a duplicate refresh
  ctrl.setActiveTab("providers");
  assert.equal(usageCalls.length, 1);
  await ctrl.handleToolResult({ structuredContent: { initialTab: "providers" } });
  assert.equal(usageCalls.length, 1);

  // saveRuntimeSettings resolves first -> bumps usageRequestSeq++, clears usageInFlight & usageLoading
  const savedSnap = makeUsageSnapshot("chatgpt");
  savedSnap.settings.transportMode = "stream-only";
  const pSave = ctrl.saveRuntimeSettings({ transportMode: "stream-only" });
  saveGate.resolve({ structuredContent: savedSnap });
  assert.equal(await pSave, true);
  assert.equal(ctrl.state.usageLoading, false);
  assert.equal(ctrl.state.usageSnapshot.settings.transportMode, "stream-only");

  // Stale silent refresh resolves later -> ignored
  silentRefreshGate.resolve({ structuredContent: makeUsageSnapshot("chatgpt") });
  assert.equal(await pSilent, false);
  assert.equal(ctrl.state.usageSnapshot.settings.transportMode, "stream-only");

  // New controller receiving initialTab: "providers" with no snapshot and nothing in flight auto-refreshes once
  const ctrl2 = createSettingsController({ app: mockApp });
  await ctrl2.handleToolResult({ structuredContent: { initialTab: "providers" } });
  assert.equal(ctrl2.state.activeTab, "providers");
  assert.equal(usageCalls.length, 2);
  assert.ok(ctrl2.state.usageSnapshot);

  ctrl.dispose();
  ctrl2.dispose();
});

test("R1 fixes: setDefaultProvider invalidates stale usageSnapshot, warning <details> resists collapse, un-loaded runtime card disabled, malformed usage fails cleanly", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  let payload = makeRichSettingsPayload();
  let returnMalformedUsage = false;
  let returnMalformedSave = false;
  const calls = [];
  const delayedLoadGate = deferred();
  let delayNextGetSettings = false;

  const mockApp = {
    async callServerTool(req) {
      calls.push(req);
      if (req.name === "workflow_app_get_settings") {
        if (delayNextGetSettings) {
          delayNextGetSettings = false;
          return delayedLoadGate.promise;
        }
        return { structuredContent: payload };
      }
      if (req.name === "workflow_app_usage_refresh") {
        if (returnMalformedUsage) return { structuredContent: { invalid: true } };
        return {
          structuredContent: makeUsageSnapshot(req.arguments.provider || payload.codexCatalog.defaultProvider, {
            defaultProvider: payload.codexCatalog.defaultProvider
          })
        };
      }
      if (req.name === "workflow_app_save_runtime_settings") {
        if (returnMalformedSave) return { structuredContent: { unchanged: true } };
        const snap = makeUsageSnapshot(req.arguments.provider || payload.codexCatalog.defaultProvider, {
          defaultProvider: payload.codexCatalog.defaultProvider
        });
        snap.settings = { ...snap.settings, ...req.arguments };
        return { structuredContent: snap };
      }
      if (req.name === "workflow_app_set_default_provider") {
        if (req.arguments.id === "fail-default") {
          return { isError: true, content: [{ text: "set default denied" }] };
        }
        payload = makeRichSettingsPayload();
        payload.codexCatalog.defaultProvider = req.arguments.id;
        return { structuredContent: { defaultProvider: req.arguments.id, settingsPayload: payload } };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // Before usageSnapshot loads: Tab 2 shows loading/retry hint, not fabricated toggles
  ctrl.setActiveTab("providers", { skipAutoUsage: true });
  let providersPanel = rootEl.querySelector("#cc-panel-providers");
  assert.equal(providersPanel.querySelector('[data-focus-key="runtime:transport"]'), null);

  // Startup mount-style concurrent ensureUsageLoaded + handleToolResult fires only 1 refresh
  const startupP1 = ctrl.ensureUsageLoaded({ silent: true });
  const startupP2 = ctrl.handleToolResult({ structuredContent: { initialTab: "providers" } });
  await Promise.all([startupP1, startupP2]);
  const usageRefreshes = calls.filter((c) => c.name === "workflow_app_usage_refresh");
  assert.equal(usageRefreshes.length, 1);
  providersPanel = rootEl.querySelector("#cc-panel-providers");
  assert.ok(providersPanel.querySelector('[data-focus-key="runtime:transport"]'));

  // Older in-flight loadSettings resolving after setDefaultProvider("deepseek") MUST NOT overwrite defaultProvider
  delayNextGetSettings = true;
  const staleLoadPromise = ctrl.loadSettings({ silent: true });
  await ctrl.setDefaultProvider("deepseek");
  await new Promise((r) => setTimeout(r, 0));
  const oldPayload = makeRichSettingsPayload();
  oldPayload.codexCatalog.defaultProvider = "chatgpt";
  delayedLoadGate.resolve({ structuredContent: oldPayload });
  assert.equal(await staleLoadPromise, false);
  assert.equal(ctrl.state.codexCatalog.defaultProvider, "deepseek");
  assert.equal(ctrl.state.usageSnapshot.defaultProvider, "deepseek");

  providersPanel = rootEl.querySelector("#cc-panel-providers");
  await providersPanel.querySelector('[data-focus-key="runtime:transport"]').onclick();
  assert.equal(calls.filter((c) => c.name === "workflow_app_save_runtime_settings").at(-1).arguments.provider, "deepseek");

  // External snap.defaultProvider ("chatgpt") takes priority over stale codexCatalog default on runtime card
  const externalSnap = makeUsageSnapshot("chatgpt", { defaultProvider: "chatgpt" });
  ctrl.state.usageSnapshot = externalSnap;
  renderFn();
  assert.equal(ctrl.state.usageSnapshot.defaultProvider, "chatgpt");
  providersPanel = rootEl.querySelector("#cc-panel-providers");
  await providersPanel.querySelector('[data-focus-key="runtime:transport"]').onclick();
  assert.equal(calls.filter((c) => c.name === "workflow_app_save_runtime_settings").at(-1).arguments.provider, "chatgpt");

  // Failed setDefaultProvider surfaces .error-banner cleanly without unhandled rejection
  assert.equal(await ctrl.setDefaultProvider("fail-default"), null);
  assert.match(rootEl.querySelector("#cc-panel-providers").textContent, /set default denied/);

  // Malformed usage refresh, unchanged-with-null-snapshot, and runtime save surface error instead of accepting junk
  ctrl.state.usageSnapshot = null;
  returnMalformedUsage = true;
  assert.equal(await ctrl.refreshUsage({ forceRefresh: true }), false);
  assert.match(ctrl.state.usageError, /Invalid UsageSnapshot/);
  returnMalformedSave = true;
  assert.equal(await ctrl.saveRuntimeSettings({ transportMode: "ws-first" }), false);
  assert.match(ctrl.state.runtimeSaveError, /未获取到有效的运行时设置响应/);

  // Warning state reflects clearly on trigger button and route bar
  payload = makeRichSettingsPayload({
    planProvider: "missing-gw",
    planPreview: {
      ok: false,
      errorCode: "INVALID_PROVIDER_OVERRIDE",
      warning: "所选线路 \"missing-gw\" 不存在或已被删除，请恢复跟随默认或先在「模型与线路」中添加。"
    }
  });
  await ctrl.loadSettings();
  ctrl.setActiveTab("orchestration");
  const planTrigger = rootEl.querySelector('[data-focus-key="codex:plan:picker"]');
  assert.match(planTrigger.className, /\bhas-warning\b/);
  assert.match(rootEl.querySelector('[data-stage-preview="plan"]').textContent, /missing-gw/);
  ctrl.dispose();
});

// ---------- v1.1.0 Feature Tests ----------

test("v2.0.0 Tab 1 shows 4 plain-Chinese review policies, un-migrated strict_2 displays pass_early, clean formatModelOptionLabel (zero arrows/变体), and model-scoped effort dropdown", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const payload = makeRichSettingsPayload({
    planPolicy: "strict_2",
    codePolicy: "converge_3",
    planProvider: "deepseek",
    planModel: "ds-v4",
    planEffort: "follow"
  });
  payload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "ds-v4", efforts: ["low", "high", "max"], effort: "high" },
    { id: "deepseek-flash", alias: "deepseek-flash", efforts: [], effort: null }
  ];
  payload.resolvedPreview.plan = {
    ok: true,
    providerId: "deepseek",
    providerLabel: "DeepSeek",
    model: "deepseek-v4-pro",
    modelAlias: "ds-v4",
    effort: "high",
    engine: "native_http_chat",
    baseUrl: "https://api.deepseek.com/v1"
  };

  assert.equal(formatModelOptionLabel({ id: "deepseek-v4-pro", alias: "ds-v4", effort: "high" }), "deepseek-v4-pro (ds-v4) [high]");
  assert.equal(formatModelOptionLabel({ id: "deepseek-flash", alias: "deepseek-flash", effort: null }), "deepseek-flash");
  assert.equal(formatModelOptionLabel({ id: "gpt-6.2-sol", alias: "sol" }), "gpt-6.2-sol");
  assert.equal(formatModelOptionLabel({ id: "gpt-6.3-astra", alias: "astra", effort: "high" }), "gpt-6.3-astra [high]");
  assert.equal(formatModelOptionLabel({ id: "gemini-pro-orchestrator", alias: "gemini-pro-orchestrator" }), "Orchestrator (Carbon)");
  assert.equal(formatModelOptionLabel({ id: "gemini-pro-orchestrator-neon", alias: "gemini-pro-orchestrator-neon" }), "Orchestrator (Neon)");
  assert.equal(formatModelOptionLabel({ id: "deepseek-v4-pro", alias: "ds-v4", effort: "high" }).includes("→"), false);
  assert.equal(formatModelOptionLabel({ id: "deepseek-v4-pro", alias: "ds-v4", effort: "high" }).includes("变体:"), false);

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      return { structuredContent: {} };
    }
  };
  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  const orchPanel = rootEl.querySelector("#cc-panel-orchestration");
  const policyGroup = orchPanel.querySelector("#cc-policy-plan");
  assert.ok(policyGroup);
  assert.equal(policyGroup.getAttribute("role"), "radiogroup");
  const policyRadios = policyGroup.querySelectorAll('[role="radio"]');
  assert.deepEqual(
    policyRadios.map((b) => ({
      value: b.getAttribute("data-policy-value"),
      label: b.textContent,
      focusKey: b.getAttribute("data-focus-key")
    })),
    [
      { value: "converge_5", label: "5轮智能收敛", focusKey: "policy:plan:converge_5" },
      { value: "converge_3", label: "3轮智能收敛", focusKey: "policy:plan:converge_3" },
      { value: "pass_early", label: "2轮智能收敛", focusKey: "policy:plan:pass_early" },
      { value: "quick_1", label: "1轮快速模式", focusKey: "policy:plan:quick_1" }
    ]
  );
  const checkedPlanRadio = policyGroup.querySelector('[aria-checked="true"]');
  assert.equal(
    checkedPlanRadio?.getAttribute("data-policy-value"),
    "pass_early",
    "un-migrated strict_2 must display pass_early checked"
  );
  assert.equal(checkedPlanRadio?.getAttribute("tabindex"), "0");
  assert.ok(
    policyRadios
      .filter((b) => b !== checkedPlanRadio)
      .every((b) => b.getAttribute("aria-checked") === "false" && b.getAttribute("tabindex") === "-1")
  );

  const planPop = orchPanel.querySelector("#cc-picker-plan");
  const planSlider = planPop.querySelector(".effort-range-slider");
  assert.ok(planSlider);
  assert.equal(planSlider.disabled, false);
  assert.equal(planSlider.getAttribute("min"), "0");
  assert.equal(planSlider.getAttribute("max"), "3");
  assert.equal(planPop.querySelector(".picker-slider-ticks"), null, "v2.2.0 must remove redundant tick button row");
  assert.deepEqual(
    planPop.querySelectorAll(".effort-capsule-dot").map((b) => b.getAttribute("data-effort-value")),
    ["follow", "low", "high", "max"]
  );
  assert.equal(planSlider.getAttribute("aria-valuetext"), "跟随模型默认 (high)");

  const optTexts = planPop.querySelectorAll(".picker-option-label").map((o) => o.textContent);
  assert.ok(optTexts.includes("deepseek-v4-pro"));
  assert.ok(optTexts.includes("deepseek-flash"));
  assert.ok(optTexts.every((t) => !t.includes("→") && !t.includes("变体:")));

  assert.equal(orchPanel.querySelector('[data-stage-preview="plan"]'), null, "non-warning card must omit redundant static preview block");
  const planHead = orchPanel.querySelector("#stage-card-plan").querySelector(".stage-card-head");
  assert.match(planHead.textContent, /deepseek-v4-pro \(ds-v4\)/);

  // Selecting a model with efforts: [] replaces slider with 1-line note
  ctrl.state.draftSettings.codexOverrides.plan.model = "deepseek-flash";
  renderFn();
  const disabledPop = rootEl.querySelector("#cc-panel-orchestration").querySelector("#cc-picker-plan");
  assert.equal(disabledPop.querySelector(".effort-range-slider"), null);
  assert.match(disabledPop.querySelector(".picker-slider-note").textContent, /该模型未启用推理等级参数/);

  // When model is "follow", Step 3 slider scopes to the effective default model's checked efforts
  ctrl.state.draftSettings.codexOverrides.plan.model = "follow";
  renderFn();
  const followPop = rootEl.querySelector("#cc-panel-orchestration").querySelector("#cc-picker-plan");
  const followSlider = followPop.querySelector(".effort-range-slider");
  assert.ok(followSlider);
  assert.equal(followSlider.disabled, false);
  assert.deepEqual(
    followPop.querySelectorAll(".effort-capsule-dot").map((b) => b.getAttribute("data-effort-value")),
    ["follow", "low", "high", "max"]
  );
  ctrl.dispose();
});

test("v2.0.0 DSH Provider Editor: 1-row-per-model <fieldset>/<legend>, dynamic 默认强度, 0 checked -> efforts:[]/effort:null, 自动推荐, un-mappable disable, duplicate ID reject, picker seeding", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const savedProviders = [];
  const payload = makeRichSettingsPayload();
  payload.codexCatalog.providers[1].baseUrl = "https://api.deepseek.com/v1";
  payload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "deepseek-v4-pro", efforts: ["low", "high", "max"], effort: "high" }
  ];
  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_fetch_models") {
        return { structuredContent: { models: ["deepseek-v4-pro", "deepseek-flash", "custom-no-effort"] } };
      }
      if (req.name === "workflow_app_save_provider") {
        savedProviders.push(structuredClone(req.arguments));
        return { structuredContent: { id: req.arguments.id, settingsPayload: payload } };
      }
      return { structuredContent: {} };
    }
  };
  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();
  ctrl.setActiveTab("providers", { skipAutoUsage: true });

  const providersPanel = rootEl.querySelector("#cc-panel-providers");
  providersPanel.querySelector('[data-focus-key="provider:edit:deepseek"]').onclick();

  const dlg = doc.body.querySelector("dialog");
  assert.ok(dlg);

  // Explicit <label for> / id pairing and autocorrect="off" on technical identifier inputs
  for (const name of ["id", "aliases", "baseUrl", "alias", "upstream"]) {
    const inp = dlg.querySelector(`input[name="${name}"]`);
    assert.ok(inp, `input[name=${name}] must exist`);
    assert.ok(inp.id, `input[name=${name}] must have id`);
    assert.equal(inp.getAttribute("autocorrect"), "off");
    assert.equal(inp.getAttribute("autocapitalize"), "none");
    assert.equal(inp.getAttribute("spellcheck"), "false");
    const lbl = dlg.querySelector(`label[for="${inp.id}"]`);
    assert.ok(lbl, `label[for=${inp.id}] must exist`);
  }

  // No "+ 变体" button anywhere
  assert.equal(dlg.querySelectorAll("button").some((b) => b.textContent.includes("变体")), false);

  const firstRow = dlg.querySelector(".model-row");
  const fsEl = firstRow.querySelector("fieldset");
  assert.ok(fsEl, "Each row must use semantic <fieldset class='effort-pills'>");
  assert.ok(fsEl.className.split(/\s+/).includes("effort-pills"));
  assert.equal(fsEl.querySelector("legend").textContent, "支持的思考强度");
  assert.equal(firstRow._fields.effortChecks.length, 5);
  assert.deepEqual(firstRow._fields.getCheckedEfforts(), ["low", "high", "max"]);
  // 默认强度 dropdown lists ONLY checked efforts
  assert.deepEqual(
    firstRow._fields.effField.querySelectorAll("option").map((o) => o.value),
    ["low", "high", "max"]
  );
  assert.equal(firstRow._fields.effField.value, "high");

  // Dynamic aria-label updates on alias edit
  assert.equal(firstRow._fields.removeBtn.getAttribute("aria-label"), "移除模型 deepseek-v4-pro");
  firstRow._fields.aliasField.value = "ds-main";
  firstRow._fields.aliasField.oninput();
  assert.equal(firstRow._fields.removeBtn.getAttribute("aria-label"), "移除模型 ds-main");
  assert.equal(firstRow._fields.suggestBtn.getAttribute("aria-label"), "为模型 ds-main 自动推荐思考强度");

  // Unchecking all efforts disables 默认强度 with "未传推理参数" hint
  for (const item of firstRow._fields.effortChecks) {
    item.cb.checked = false;
    item.cb.onchange();
  }
  assert.equal(firstRow._fields.effField.disabled, true);
  assert.equal(firstRow._fields.effField.querySelector("option").textContent, "未传推理参数");
  assert.match(firstRow._fields.hintEl.textContent, /未传推理参数/);

  // 「自动推荐」 restores DeepSeek's ["low", "high", "max"] with default "high"
  firstRow._fields.suggestBtn.onclick();
  assert.deepEqual(firstRow._fields.getCheckedEfforts(), ["low", "high", "max"]);
  assert.equal(firstRow._fields.effField.disabled, false);
  assert.equal(firstRow._fields.effField.value, "high");

  // "获取可用模型" picker has NO pickerEffort header and seeds 1 row per model via suggestModelEfforts
  const fetchBtn = dlg.querySelectorAll("button").find((b) => b.textContent === "获取可用模型");
  fetchBtn.onclick();
  await new Promise((r) => setTimeout(r, 0));
  const picker = dlg.querySelector(".model-picker");
  assert.equal(picker.hidden, false);
  assert.equal(picker.querySelector('select[name="pickerEffort"]'), null);
  const cbs = picker.querySelectorAll('input[type="checkbox"]');
  assert.equal(cbs.length, 3);
  assert.equal(cbs[0].disabled, true, "Already-added upstream model ID must be disabled in picker");
  assert.match(picker.textContent, /deepseek-v4-pro（已添加）/);

  cbs[1].checked = true; // deepseek-flash (known -> low,high,max)
  cbs[2].checked = true; // custom-no-effort (unknown -> [])
  picker.querySelectorAll("button").find((b) => b.textContent === "添加选中模型").onclick();

  const rowsAfterPick = dlg.querySelectorAll(".model-row");
  assert.equal(rowsAfterPick.length, 3);
  assert.deepEqual(rowsAfterPick[1]._fields.getCheckedEfforts(), ["low", "high", "max"]);
  assert.equal(rowsAfterPick[1]._fields.effField.value, "high");
  assert.deepEqual(rowsAfterPick[2]._fields.getCheckedEfforts(), []);
  assert.equal(rowsAfterPick[2]._fields.effField.disabled, true);

  // Save emits { alias, id, efforts, effort } including { efforts: [], effort: null }
  const form = dlg.querySelector("form");
  form.onsubmit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(savedProviders.length, 1);
  assert.deepEqual(savedProviders[0].models, [
    { alias: "ds-main", id: "deepseek-v4-pro", efforts: ["low", "high", "max"], effort: "high" },
    { alias: "deepseek-flash", id: "deepseek-flash", efforts: ["low", "high", "max"], effort: "high" },
    { alias: "custom-no-effort", id: "custom-no-effort", efforts: [], effort: null }
  ]);

  // Open new editor with OpenRouter -> typing openai/gpt-5 disables un-mappable xhigh/max; duplicate ID rejected inline
  providersPanel.querySelector('[data-focus-key="preset:openrouter"]').onclick();
  const dlg2 = doc.body.querySelector("dialog");
  const orRow = dlg2.querySelector(".model-row");
  orRow._fields.idField.value = "openai/gpt-5";
  orRow._fields.idField.oninput();
  const xhighCb = orRow._fields.effortChecks.find((c) => c.ef === "xhigh").cb;
  const maxCb = orRow._fields.effortChecks.find((c) => c.ef === "max").cb;
  assert.equal(xhighCb.disabled, true);
  assert.equal(maxCb.disabled, true);
  assert.match(orRow._fields.hintEl.textContent, /当前端点不支持: xhigh, max/);

  // Add duplicate upstream ID -> inline rejection, NO saveProvider call
  const addModelBtn = dlg2.querySelectorAll("button").find((b) => b.textContent === "添加模型");
  assert.ok(addModelBtn, "Add model button must render with label 添加模型");
  assert.equal(addModelBtn.querySelector(".hw-px-icon")?.tagName, "SVG", "Add model button must prepend pixel plus icon");
  addModelBtn.onclick();
  const orRows = dlg2.querySelectorAll(".model-row");
  const dupRow = orRows[orRows.length - 1];
  dupRow._fields.aliasField.value = "gpt-5-dup";
  dupRow._fields.idField.value = "openai/gpt-5";
  dlg2.querySelector("form").onsubmit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(savedProviders.length, 1, "Duplicate upstream ID must be rejected inline");
  assert.match(dlg2.querySelector("output").textContent, /上游模型 ID 重复/);
  dlg2.close("cancel");
  ctrl.dispose();
});

test("v1.1.0 Tab 2 offers 'follow' effort on API default provider vs ChatGPT efforts and updated WS label", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const runtimeSaves = [];
  let payload = makeRichSettingsPayload();
  payload.codexCatalog.defaultProvider = "deepseek";
  payload.codexCatalog.providers[1].models = [
    { id: "deepseek-chat", alias: "ds-fast", efforts: ["low"], effort: "low" },
    { id: "deepseek-reasoner", alias: "ds-deep", efforts: ["xhigh"], effort: "xhigh" }
  ];

  const apiSnap = makeUsageSnapshot("deepseek", { defaultProvider: "deepseek" });
  apiSnap.providers[1].models = payload.codexCatalog.providers[1].models;
  apiSnap.settings.providerModels = { deepseek: { taskModel: "ds-fast", reviewModel: "ds-deep" } };

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_usage_refresh") return { structuredContent: apiSnap };
      if (req.name === "workflow_app_save_runtime_settings") {
        runtimeSaves.push(req.arguments);
        return { structuredContent: apiSnap };
      }
      return { structuredContent: {} };
    }
  };
  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();
  await ctrl.refreshUsage({ provider: "deepseek", forceRefresh: false });
  ctrl.setActiveTab("providers", { skipAutoUsage: true });

  const providersPanel = rootEl.querySelector("#cc-panel-providers");
  const transportBtn = providersPanel.querySelector('[data-focus-key="runtime:transport"]');
  assert.equal(transportBtn.textContent, "传输: WS 优先 (失败回退 Stream)");

  const taskSelect = providersPanel.querySelector('[data-focus-key="runtime:taskModel"]');
  assert.ok(taskSelect.querySelectorAll("option").some((o) => o.textContent === "deepseek-chat (ds-fast) [low]" && o.value === "ds-fast"));

  const effortSelect = providersPanel.querySelector('[data-focus-key="runtime:effort"]');
  const effortOpts = effortSelect.querySelectorAll("option").map((o) => o.value);
  assert.equal(effortOpts[0], "follow");
  assert.equal(effortSelect.value, "follow");
  await effortSelect.onchange({ target: { value: "xhigh" } });
  assert.deepEqual(runtimeSaves[0], { provider: "deepseek", defaultEffort: "xhigh" });

  // Switch to ChatGPT OAuth -> "follow" is NOT offered
  const oauthSnap = makeUsageSnapshot("chatgpt", { defaultProvider: "chatgpt" });
  ctrl.state.usageSnapshot = oauthSnap;
  renderFn();
  const oauthEffortOpts = rootEl.querySelector("#cc-panel-providers").querySelector('[data-focus-key="runtime:effort"]').querySelectorAll("option").map((o) => o.value);
  assert.equal(oauthEffortOpts.includes("follow"), false);

  // Deleted API alias triggers UI modelMissing warning (matches backend INVALID_MODEL_OVERRIDE)
  payload.settings.codexOverrides.plan = { provider: "deepseek", model: "deepseek-chat", effort: "follow" };
  ctrl.state.savedSettings = structuredClone(payload.settings);
  ctrl.state.draftSettings = structuredClone(payload.settings);
  ctrl.setActiveTab("orchestration", { skipAutoUsage: true });
  renderFn();
  const planPreviewText = rootEl.querySelector('#cc-panel-orchestration').querySelector('[data-stage-preview="plan"]').textContent;
  assert.match(planPreviewText, /不支持模型 deepseek-chat/);

  // Legacy "follow" and spaced aliases are omitted from Tab 1 Step 3 popover options
  payload.settings.codexOverrides.plan = { provider: "deepseek", model: "follow", effort: "follow" };
  payload.codexCatalog.providers[1].models.push(
    { alias: "follow", id: "legacy-follow-id", efforts: ["high"], effort: "high" },
    { alias: "legacy spaced", id: "legacy-spaced-id", efforts: ["high"], effort: "high" }
  );
  ctrl.state.savedSettings = structuredClone(payload.settings);
  ctrl.state.draftSettings = structuredClone(payload.settings);
  renderFn();
  const planOptVals = rootEl
    .querySelector("#cc-picker-plan")
    .querySelectorAll(".picker-option")
    .map((b) => b.getAttribute("data-picker-value"));
  assert.equal(planOptVals.filter((v) => v === "pin:deepseek:follow").length, 1);
  assert.equal(planOptVals.some((v) => v.includes("legacy spaced")), false);
  ctrl.dispose();
});

test("v1.1.0 Right Panel renders 4-tier CRITICAL/HIGH/MEDIUM/LOW severity badges, 5-round verdictTrail, and escalation pills", async (t) => {
  const prevDoc = globalThis.document;
  const mockDoc = createMockDocument();
  globalThis.document = mockDoc;
  t.after(() => {
    globalThis.document = prevDoc;
  });

  const convId = "55555555-5555-4555-8555-555555555555";
  const snap = makeSnapshot({ convId, etag: "etag-v110" });
  snap.digest.planSummary = {
    badge: "Plan 5/5",
    roundCount: 5,
    verdictTrail: ["REVISE", "REVISE", "REVISE", "REVISE", "PASS"],
    totalFindings: 0,
    latestFindingsCount: 0,
    latestBlockingCount: 0,
    latestSeverityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 },
    latestVerdict: "PASS",
    targetTab: "reviews"
  };
  snap.reviews = [
    {
      key: "plan-r5",
      mode: "plan",
      round: 5,
      verdict: "REVISE",
      updatedAt: "2026-12-18T08:00:00.000Z",
      jobId: "job-p5",
      truncated: false,
      totalBytes: 200,
      meta: { provider: "DeepSeek", model: "deepseek-reasoner", effort: "high", escalation: "CONFIRM_WITH_USER" },
      leadSummary: "Escalation needed",
      findings: [
        { severity: "CRITICAL", title: "Data loss risk" },
        { severity: "P1", title: "Missing lock" },
        { severity: "MEDIUM", title: "Minor validation gap" },
        { severity: "P3", title: "Doc typo" }
      ],
      cleanBody: "Body"
    },
    {
      key: "code-r5",
      mode: "code",
      round: 5,
      verdict: "REVISE",
      updatedAt: "2026-12-18T08:05:00.000Z",
      jobId: "job-c5",
      truncated: false,
      totalBytes: 200,
      meta: { provider: "ChatGPT", model: "gpt-6.3-astra", effort: "xhigh", escalation: "GEMINI_FINALIZE_AND_DISCLOSE" },
      leadSummary: "Main model final fix",
      findings: [{ severity: "HIGH", title: "Edge case" }],
      cleanBody: "Body"
    }
  ];

  const rootEl = mockDoc.createElement("div");
  let renderFn = () => {};
  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => snap.conversationId,
      fetchSnapshot: async () => snap
    }),
    setTimer: () => 1,
    clearTimer: () => {},
    onRender: () => renderFn()
  });
  renderFn = createPanelRenderer({ rootEl, controller: ctrl });
  await ctrl.refreshSnapshot({ force: true });

  const tiles = rootEl.querySelectorAll(".digest-tile");
  assert.match(tiles[0].textContent, /第 5 轮已通过/);
  assert.match(tiles[0].getAttribute("title") || "", /R1 REVISE → R2 REVISE → R3 REVISE → R4 REVISE → R5 PASS/);

  ctrl.setTab("reviews");
  const cards = rootEl.querySelectorAll(".doc-card");
  assert.equal(cards.length, 2);
  assert.match(cards[0].textContent, /已达轮次上限 · 主模型终修/);
  assert.match(cards[1].textContent, /已达轮次上限 · 待确认分歧/);

  const badges = cards[1].querySelectorAll(".badge");
  const critBadges = badges.filter((b) => b.className.split(/\s+/).includes("crit"));
  const errBadges = badges.filter((b) => b.className.split(/\s+/).includes("err"));
  const warnBadges = badges.filter((b) => b.className.split(/\s+/).includes("warn"));
  const blueBadges = badges.filter((b) => b.className.split(/\s+/).includes("blue"));
  assert.equal(critBadges.length, 1);
  assert.equal(critBadges[0].textContent, "CRITICAL");
  assert.equal(errBadges.length, 1);
  assert.equal(errBadges[0].textContent, "HIGH");
  assert.ok(warnBadges.some((b) => b.textContent === "MEDIUM"));
  assert.ok(blueBadges.some((b) => b.textContent === "LOW"));
  ctrl.dispose();
});

// ---------- v1.2.0 Feature Tests ----------

test("v1.2.0 assertSettingsPayload requires resolvedPreview.coding and accepts optional swarmCatalog metadata", () => {
  const missingCoding = makeSettingsPayload();
  delete missingCoding.resolvedPreview.coding;
  assert.throws(() => assertSettingsPayload(missingCoding), /Invalid resolvedPreview/);

  const withMeta = makeSettingsPayload();
  withMeta.swarmCatalog.models.push({
    id: "provider:deepseek/ds-fast",
    label: "ds-fast",
    group: "外部线路 · DeepSeek",
    kind: "external_provider",
    providerId: "deepseek",
    providerLabel: "DeepSeek",
    modelId: "deepseek-chat",
    modelAlias: "ds-fast",
    effort: "low",
    engine: "native_http_chat",
    supportedEfforts: []
  });
  assert.doesNotThrow(() => assertSettingsPayload(withMeta));

  const badGroup = makeSettingsPayload();
  badGroup.swarmCatalog.models[0].group = 123;
  assert.throws(() => assertSettingsPayload(badGroup), /Invalid swarmCatalog/);
});

test("v1.2.0 topology rail renders vendor themes, saving chip, click focusStageCard with reduced-motion scroll and aria-current", async (t) => {
  const prevWin = globalThis.window;
  let reducedMotion = true;
  globalThis.window = {
    matchMedia: () => ({ matches: reducedMotion }),
    scrollX: 0,
    scrollY: 0,
    scrollTo() {}
  };
  t.after(() => {
    globalThis.window = prevWin;
  });

  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const saveGate = deferred();
  const payload = makeRichSettingsPayload({
    planPreview: {
      ok: true,
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      model: "deepseek-reasoner",
      modelAlias: "deepseek-reasoner",
      effort: "xhigh",
      engine: "native_http_chat",
      baseUrl: "https://api.deepseek.com/v1"
    },
    codingPreview: {
      ok: true,
      kind: "inherit",
      engine: "native_swarm",
      workerModel: "inherit",
      providerId: null,
      providerLabel: "Antigravity 原生",
      model: null,
      modelAlias: null,
      effort: null,
      warning: null
    },
    codePreview: {
      ok: true,
      providerId: "chatgpt",
      providerLabel: "ChatGPT",
      model: "gpt-6.2-sol",
      modelAlias: "sol",
      effort: "high",
      engine: "codex_cli"
    }
  });

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_save_settings") return saveGate.promise;
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  const nav = rootEl.querySelector(".topology-card");
  assert.ok(nav);
  assert.equal(nav.tagName, "NAV");
  assert.equal(nav.getAttribute("aria-label"), "当前分工");
  const items = nav.querySelector(".topology-track").querySelectorAll("li");
  assert.equal(items.length, 4);

  const anchor = items[0].querySelector(".topo-node");
  assert.match(anchor.className, /\bvendor-gemini\b/);
  assert.match(anchor.textContent, /Gemini 主控/);
  assert.match(anchor.textContent, /澄清 · 定稿 · 终审/);

  const planBtn = nav.querySelector('[data-topo-stage="plan"]');
  const codingBtn = nav.querySelector('[data-topo-stage="coding"]');
  const codeBtn = nav.querySelector('[data-topo-stage="code"]');
  assert.match(planBtn.className, /\bvendor-deepseek\b/);
  assert.match(codingBtn.className, /\bvendor-antigravity\b/);
  assert.match(codingBtn.textContent, /原生 Swarm/);
  assert.match(codeBtn.className, /\bvendor-openai\b/);
  assert.match(codeBtn.textContent, /gpt-6\.2-sol \[high\]/);

  // Clicking coding node sets focusedStage, aria-current="step", .is-focused, scrolls (auto for reduced motion), focuses swarm:select
  codingBtn.onclick();
  assert.equal(ctrl.state.focusedStage, "coding");
  assert.equal(rootEl.querySelector('[data-topo-stage="coding"]').getAttribute("aria-current"), "step");
  assert.equal(rootEl.querySelector('[data-topo-stage="plan"]').getAttribute("aria-current"), null);
  const codingCard = rootEl.querySelector("#stage-card-coding");
  assert.match(codingCard.className, /\bis-focused\b/);
  assert.deepEqual(codingCard.scrollCalls, [{ behavior: "auto", block: "nearest" }]);
  assert.equal(doc.activeElement, rootEl.querySelector('[data-focus-key="swarm:select"]'));

  // With reduced motion off, scrollIntoView uses smooth
  reducedMotion = false;
  rootEl.querySelector('[data-topo-stage="code"]').onclick();
  assert.equal(ctrl.state.focusedStage, "code");
  assert.deepEqual(rootEl.querySelector("#stage-card-code").scrollCalls, [{ behavior: "smooth", block: "nearest" }]);
  assert.equal(doc.activeElement, rootEl.querySelector("#cc-policy-code").querySelector('[aria-checked="true"]'));

  // Saving chip appears while save is in-flight
  const savePromise = ctrl.updateReviewPolicy("plan", "quick_1");
  assert.equal(rootEl.querySelector(".topology-saving-chip").textContent, "保存中…");
  saveGate.resolve({ structuredContent: payload });
  await savePromise;
  assert.equal(rootEl.querySelector(".topology-saving-chip"), null);

  // Warning & custom vendor classes
  payload.resolvedPreview.plan = { ok: false, errorCode: "INVALID_PROVIDER", warning: "线路不可用" };
  payload.resolvedPreview.coding = { ok: true, kind: "external_provider", providerId: "openrouter", providerLabel: "OpenRouter", model: "openai/gpt-4o", effort: "high", engine: "native_http_chat" };
  await ctrl.loadSettings({ silent: true });
  assert.match(rootEl.querySelector('[data-topo-stage="plan"]').className, /\bvendor-warn\b/);
  assert.match(rootEl.querySelector('[data-topo-stage="coding"]').className, /\bvendor-custom\b/);
  assert.match(rootEl.querySelector('[data-topo-stage="coding"]').textContent, /HTTP 写码/);
  ctrl.dispose();
});

test("v1.2.0 Step 4 renders <optgroup>, external .stage-route-bar with warning + reset, custom input attrs, and paired labels on Tab 1 & Tab 2", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const saveCalls = [];
  let payload = makeRichSettingsPayload({
    workerModel: "provider:deepseek/ds-v4",
    codingPreview: {
      ok: false,
      kind: "external_provider",
      engine: "native_http_chat",
      workerModel: "provider:deepseek/ds-v4",
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "chat",
      model: "deepseek-v4-pro",
      modelAlias: "ds-v4",
      effort: "xhigh",
      errorCode: "INVALID_CODING_MODEL",
      warning: "所选写码模型已删除"
    }
  });
  payload.settings.swarm.workerEffort = "xhigh";
  payload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "ds-v4", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high", wireMap: { low: "low", medium: "high", high: "high", xhigh: "high", max: "max" } }
  ];
  payload.swarmCatalog.models = [
    { id: "inherit", label: "跟随主模型", group: "默认" },
    { id: "gemini-helium-high", label: "gemini-helium-high", group: "Antigravity 原生 · Gemini Helium" },
    {
      id: "provider:deepseek/ds-v4",
      label: "deepseek-v4-pro (ds-v4)",
      group: "外部线路 · DeepSeek",
      kind: "external_provider",
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      modelId: "deepseek-v4-pro",
      modelAlias: "ds-v4",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      effort: "high",
      wireMap: { low: "low", medium: "high", high: "high", xhigh: "high", max: "max" },
      engine: "native_http_chat",
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"]
    }
  ];

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_usage_refresh") return { structuredContent: makeUsageSnapshot("chatgpt") };
      if (req.name === "workflow_app_save_settings") {
        saveCalls.push(structuredClone(req.arguments));
        payload = structuredClone(payload);
        if (req.arguments.swarm?.workerModel === "inherit") {
          payload.settings.swarm.workerModel = "inherit";
          payload.resolvedPreview.coding = {
            ok: true,
            kind: "inherit",
            engine: "native_swarm",
            workerModel: "inherit",
            providerId: null,
            providerLabel: "Antigravity 原生",
            warning: null
          };
        }
        return { structuredContent: payload };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  const orchPanel = rootEl.querySelector("#cc-panel-orchestration");
  const codingPop = orchPanel.querySelector("#cc-picker-coding");
  const groupHeaders = codingPop.querySelectorAll(".picker-group-header").map((h) => h.textContent);
  assert.deepEqual(groupHeaders, [
    "默认",
    "Antigravity 原生",
    "外部线路 · ChatGPT",
    "外部线路 · DeepSeek"
  ]);
  const dsOpt = codingPop.querySelector('[data-picker-value="ext:deepseek/deepseek-v4-pro"]');
  assert.ok(dsOpt);
  assert.equal(dsOpt.querySelector(".picker-option-label").textContent, "deepseek-v4-pro");
  const effortSlider = codingPop.querySelector(".effort-range-slider");
  assert.ok(effortSlider);
  assert.equal(effortSlider.getAttribute("aria-valuetext"), "xhigh · 实际 high");

  const routeBar = orchPanel.querySelector('[data-stage-preview="coding"]');
  assert.ok(routeBar);
  assert.match(routeBar.className, /\bhas-warning\b/);
  assert.match(routeBar.textContent, /DeepSeek/);
  assert.match(routeBar.textContent, /deepseek-v4-pro \(ds-v4\)/);
  assert.match(routeBar.textContent, /xhigh/);
  assert.match(routeBar.textContent, /HTTP 写码/);
  assert.match(routeBar.textContent, /https:\/\/api\.deepseek\.com\/v1/);
  assert.match(routeBar.textContent, /所选写码模型已删除/);

  // Custom model input sits inside <details class="picker-more"> with autocorrect/autocapitalize/spellcheck off and paired label
  await ctrl.selectSwarmPreset("__custom__");
  const moreDetails = rootEl.querySelector(".picker-more");
  assert.ok(moreDetails);
  assert.equal(moreDetails.open, true);
  const customInp = rootEl.querySelector('[data-focus-key="swarm:custom-input"]');
  assert.ok(customInp);
  assert.equal(customInp.getAttribute("autocorrect"), "off");
  assert.equal(customInp.getAttribute("autocapitalize"), "none");
  assert.equal(customInp.getAttribute("spellcheck"), "false");
  assert.ok(rootEl.querySelector(`label[for="${customInp.id}"]`));

  // Verify ALL Tab 1 form controls have paired <label for> / id
  for (const ctrlEl of [
    ...rootEl.querySelector("#cc-panel-orchestration").querySelectorAll("select"),
    ...rootEl.querySelector("#cc-panel-orchestration").querySelectorAll("input")
  ]) {
    assert.ok(ctrlEl.id, `Tab 1 control ${ctrlEl.tagName} must have id`);
    assert.ok(rootEl.querySelector(`label[for="${ctrlEl.id}"]`), `Tab 1 control #${ctrlEl.id} must have paired <label for>`);
  }

  // Click reset button -> calls updateSwarmCodingSelection("inherit", "follow")
  const resetBtn = rootEl.querySelector('[data-focus-key="swarm:reset"]');
  assert.ok(resetBtn);
  assert.equal(resetBtn.textContent, "恢复跟随主模型");
  await resetBtn.onclick();
  assert.deepEqual(saveCalls, [{ swarm: { workerModel: "inherit", workerEffort: "follow" } }]);
  assert.equal(rootEl.querySelector('[data-stage-preview="coding"]'), null);

  // Verify ALL Tab 2 runtime card controls have paired <label for> / id
  await ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: false });
  ctrl.setActiveTab("providers", { skipAutoUsage: true });
  const provPanel = rootEl.querySelector("#cc-panel-providers");
  for (const sel of provPanel.querySelectorAll("select")) {
    assert.ok(sel.id, `Tab 2 select must have id`);
    assert.ok(provPanel.querySelector(`label[for="${sel.id}"]`), `Tab 2 select #${sel.id} must have paired <label for>`);
  }
  ctrl.dispose();
});

test("v1.2.0 Right Panel maps all 5 meta.policy values via POLICY_LABELS including legacy strict_2", async (t) => {
  const prevDoc = globalThis.document;
  const mockDoc = createMockDocument();
  globalThis.document = mockDoc;
  t.after(() => {
    globalThis.document = prevDoc;
  });

  const convId = "66666666-6666-4666-8666-666666666666";
  const snap = makeSnapshot({ convId, etag: "etag-v120" });
  const expected = [
    ["converge_5", "5轮智能收敛"],
    ["converge_3", "3轮智能收敛"],
    ["pass_early", "2轮智能收敛"],
    ["strict_2", "2轮强制跑满（旧）"],
    ["quick_1", "1轮快速模式"]
  ];
  snap.reviews = expected.map(([policy], idx) => ({
    key: `plan-r${idx + 1}`,
    mode: "plan",
    round: idx + 1,
    verdict: "PASS",
    updatedAt: `2026-12-19T08:0${idx}:00.000Z`,
    jobId: `job-pol-${idx + 1}`,
    truncated: false,
    totalBytes: 120,
    meta: { provider: "ChatGPT", model: "gpt-6.2-sol", effort: "high", policy },
    leadSummary: `Policy ${policy}`,
    findings: [],
    cleanBody: "OK"
  }));

  const rootEl = mockDoc.createElement("div");
  let renderFn = () => {};
  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => snap.conversationId,
      fetchSnapshot: async () => snap
    }),
    setTimer: () => 1,
    clearTimer: () => {},
    onRender: () => renderFn()
  });
  renderFn = createPanelRenderer({ rootEl, controller: ctrl });
  await ctrl.refreshSnapshot({ force: true });
  ctrl.setTab("reviews");

  const text = rootEl.textContent;
  for (const [raw, label] of expected) {
    assert.ok(text.includes(label), `Expected policy label "${label}" for "${raw}"`);
    assert.equal(text.includes(`策略 ${raw}`), false, `Raw policy text "策略 ${raw}" must not appear`);
  }
  ctrl.dispose();
});

// ---------- v1.3.0 Verification Matrix Tests ----------

test("v2.0.0 buildCodingPickerModel: 1-row-per-model, efforts:[] hides Level 2 with note, wireMap annotations only when different, Orchestrator display labels, and broken specs", () => {
  const payload = makeRichSettingsPayload({
    workerModel: "provider:pro/sol"
  });
  payload.settings.swarm.workerEffort = "xhigh";
  payload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "deepseek-v4-pro", efforts: ["low", "medium", "high", "max"], effort: "high", wireMap: { low: "low", medium: "high", high: "high", max: "max" } },
    { id: "deepseek-no-eff", alias: "deepseek-no-eff", efforts: [], effort: null },
    { id: "legacy-model", alias: "follow", efforts: ["high"], effort: "high" },
    { id: "legacy-model", alias: "bad alias", efforts: ["high"], effort: "high" }
  ];
  payload.swarmCatalog.models = [
    { id: "inherit", label: "跟随主模型 (inherit)", group: "默认", kind: "inherit", familyId: "inherit", supportedEfforts: [] },
    { id: "gemini-helium-low", label: "gemini-helium-low", group: "Antigravity 原生模型", kind: "native_swarm", familyId: "gemini-helium", familyLabel: "Gemini Helium", effort: "low", supportedEfforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-helium-high", label: "gemini-helium-high", group: "Antigravity 原生模型", kind: "native_swarm", familyId: "gemini-helium", familyLabel: "Gemini Helium", effort: "high", supportedEfforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-pro-orchestrator", label: "gemini-pro-orchestrator", group: "Antigravity 原生模型", kind: "native_swarm", familyId: "gemini-pro-orchestrator", familyLabel: "gemini-pro-orchestrator", effort: null, supportedEfforts: [] },
    { id: "gemini-pro-orchestrator-neon", label: "gemini-pro-orchestrator-neon", group: "Antigravity 原生模型", kind: "native_swarm", familyId: "gemini-pro-orchestrator-neon", familyLabel: "gemini-pro-orchestrator-neon", effort: null, supportedEfforts: [] },
    { id: "provider:deepseek/deepseek-v4-pro", label: "deepseek-v4-pro", kind: "external_provider", providerId: "deepseek", modelId: "deepseek-v4-pro", modelAlias: "deepseek-v4-pro", efforts: ["low", "medium", "high", "max"], effort: "high", wireEffort: "high", wireMap: { low: "low", medium: "high", high: "high", max: "max" }, supportedEfforts: ["low", "medium", "high", "max"], engine: "native_http_chat" },
    { id: "provider:deepseek/deepseek-no-eff", label: "deepseek-no-eff", kind: "external_provider", providerId: "deepseek", modelId: "deepseek-no-eff", modelAlias: "deepseek-no-eff", efforts: [], effort: null, wireEffort: null, wireMap: {}, supportedEfforts: [], engine: "native_http_chat" },
    { id: "provider:chatgpt/sol", label: "sol", kind: "external_provider", providerId: "chatgpt", modelId: "gpt-6.2-sol", modelAlias: "sol", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high", wireEffort: "high", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], engine: "codex_cli" }
  ];

  const mAlias = buildCodingPickerModel(payload.settings, payload.swarmCatalog, payload.codexCatalog, false);
  assert.equal(mAlias.level1Groups.some((g) => g.label.includes("近期观测")), false);
  assert.equal(mAlias.selectedLevel1, "ext:chatgpt/gpt-6.2-sol");
  assert.equal(mAlias.level2Visible, true);
  assert.equal(mAlias.selectedLevel2, "effort:xhigh");

  // Orchestrator fixed IDs display human-readable labels inside single flat "Antigravity 原生" group
  const nativeGroup = mAlias.level1Groups.find((g) => g.label === "Antigravity 原生");
  assert.ok(nativeGroup);
  assert.ok(nativeGroup.options.some((o) => o.value === "gemini-pro-orchestrator" && o.label === "Orchestrator (Carbon)"));
  assert.ok(nativeGroup.options.some((o) => o.value === "gemini-pro-orchestrator-neon" && o.label === "Orchestrator (Neon)"));

  // External model with efforts: [] hides slider and sets "该模型未启用推理等级参数" note
  const mNoEffort = buildCodingPickerModel(
    { swarm: { workerModel: "provider:deepseek/deepseek-no-eff", workerEffort: "follow" } },
    payload.swarmCatalog,
    payload.codexCatalog,
    false
  );
  assert.equal(mNoEffort.selectedLevel1, "ext:deepseek/deepseek-no-eff");
  assert.equal(mNoEffort.level2Visible, false);
  assert.equal(mNoEffort.level2Note, "该模型未启用推理等级参数");

  // wireMap annotation ONLY when wireMap[ef] differs from ef
  const mWire = buildCodingPickerModel(
    { swarm: { workerModel: "provider:deepseek/deepseek-v4-pro", workerEffort: "medium" } },
    payload.swarmCatalog,
    payload.codexCatalog,
    false
  );
  assert.equal(mWire.level2Visible, true);
  assert.equal(mWire.selectedLevel2, "effort:medium");
  assert.deepEqual(mWire.level2Options, [
    { value: "follow", shortLabel: "默认", label: "跟随默认 (high)" },
    { value: "effort:low", shortLabel: "Low", label: "low" },
    { value: "effort:medium", shortLabel: "Med", label: "medium · 实际 high" },
    { value: "effort:high", shortLabel: "High", label: "high" },
    { value: "effort:max", shortLabel: "Max", label: "max" }
  ]);

  // Native helium family collapses to 1 Level 1 entry with Level 2 efforts
  const mNative = buildCodingPickerModel(
    { swarm: { workerModel: "gemini-helium-high", workerEffort: "follow" } },
    payload.swarmCatalog,
    payload.codexCatalog,
    false
  );
  assert.equal(nativeGroup.options.filter((o) => o.value === "family:gemini-helium").length, 1);
  assert.equal(mNative.selectedLevel1, "family:gemini-helium");
  assert.equal(mNative.level2Visible, true);
  assert.equal(mNative.selectedLevel2, "high");

  // Legacy unselectable aliases filtered out
  assert.equal(isSelectableExternalModel(payload.codexCatalog.providers[1], { alias: "follow", id: "x" }), false);
  assert.equal(isSelectableExternalModel(payload.codexCatalog.providers[1], { alias: "bad alias", id: "x" }), false);
  const dsGroup = mAlias.level1Groups.find((g) => g.label === "外部线路 · DeepSeek");
  assert.equal(dsGroup.options.some((o) => o.label === "legacy-model"), false);

  // Broken "provider:..." stays unavailable option instead of __custom__
  const mBroken = buildCodingPickerModel(
    { swarm: { workerModel: "provider:deleted/gone", workerEffort: "follow" } },
    payload.swarmCatalog,
    payload.codexCatalog,
    false
  );
  assert.equal(mBroken.selectedLevel1, "provider:deleted/gone");
  assert.ok(mBroken.unavailableOption);
  assert.match(mBroken.unavailableOption.label, /不可用/);
});

test("v2.0.0 unified FIFO queue & rebaseTargetSettings handle effort-only patches and removed efforts cleanly", async () => {
  const firstSaveGate = deferred();
  const providerGate = deferred();
  const calls = [];

  const initialPayload = makeRichSettingsPayload({
    workerModel: "provider:ds-alias/v4",
    workerEffort: "max",
    planProvider: "deepseek",
    planModel: "v4"
  });
  initialPayload.codexCatalog.providers[1].aliases = ["ds-alias"];
  initialPayload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "v4", efforts: ["low", "high", "max"], effort: "high" }
  ];
  initialPayload.swarmCatalog.models = [
    { id: "inherit", label: "inherit", supportedEfforts: [] },
    { id: "provider:deepseek/v4", label: "v4", kind: "external_provider", providerId: "deepseek", modelId: "deepseek-v4-pro", modelAlias: "v4", efforts: ["low", "high", "max"], effort: "high", supportedEfforts: ["low", "high", "max"] }
  ];

  // After provider mutation, "max" is removed from v4's checked efforts -> ["low", "high"]
  const afterProviderPayload = structuredClone(initialPayload);
  afterProviderPayload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "v4", efforts: ["low", "high"], effort: "high" }
  ];
  afterProviderPayload.swarmCatalog.models[1].efforts = ["low", "high"];
  afterProviderPayload.swarmCatalog.models[1].supportedEfforts = ["low", "high"];
  afterProviderPayload.settings.swarm = { workerModel: "provider:deepseek/v4", workerEffort: "follow" };

  // Direct unit check for effort-only patches against baseSettings + refreshed catalogs
  assert.deepEqual(
    rebaseTargetSettings(
      { swarm: { workerEffort: "max" } },
      afterProviderPayload.codexCatalog,
      afterProviderPayload.swarmCatalog,
      { isPatch: true, baseSettings: initialPayload.settings }
    ),
    { swarm: { workerEffort: "follow" } }
  );
  assert.deepEqual(
    rebaseTargetSettings(
      { codexOverrides: { plan: { effort: "max" } } },
      afterProviderPayload.codexCatalog,
      afterProviderPayload.swarmCatalog,
      { isPatch: true, baseSettings: initialPayload.settings }
    ),
    { codexOverrides: { plan: { effort: "follow" } } }
  );

  const mockApp = {
    async callServerTool(req) {
      calls.push({ name: req.name, args: structuredClone(req.arguments) });
      if (req.name === "workflow_app_get_settings") return { structuredContent: structuredClone(initialPayload) };
      if (req.name === "workflow_app_save_settings") {
        if (calls.filter((c) => c.name === "workflow_app_save_settings").length === 1) {
          return firstSaveGate.promise;
        }
        return { structuredContent: structuredClone(afterProviderPayload) };
      }
      if (req.name === "workflow_app_save_provider") {
        return providerGate.promise;
      }
      return { structuredContent: {} };
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  // 1. In-flight save A
  const pSaveA = ctrl.updateReviewPolicy("plan", "quick_1");
  // 2. Exclusive provider mutation queued behind A
  const pProv = ctrl.saveProvider({ id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", wireApi: "chat", models: afterProviderPayload.codexCatalog.providers[1].models });
  // 3. Settings edit B queued behind provider mutation with alias + effort "max" (soon removed!)
  const pSaveB = ctrl.updateSwarmCodingSelection("provider:ds-alias/v4", "max");

  assert.equal(calls.filter((c) => c.name === "workflow_app_save_provider").length, 0);

  firstSaveGate.resolve({ structuredContent: structuredClone(initialPayload) });
  await pSaveA;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.filter((c) => c.name === "workflow_app_save_provider").length, 1);
  assert.equal(calls.filter((c) => c.name === "workflow_app_save_settings").length, 1);

  providerGate.resolve({ structuredContent: { id: "deepseek", settingsPayload: structuredClone(afterProviderPayload) } });
  await Promise.all([pProv, pSaveB]);

  const saveCalls = calls.filter((c) => c.name === "workflow_app_save_settings");
  assert.equal(saveCalls.length, 2);
  assert.deepEqual(saveCalls[1].args, {
    swarm: { workerModel: "provider:deepseek/v4", workerEffort: "follow" }
  });
  assert.deepEqual(ctrl.state.draftSettings.swarm, {
    workerModel: "provider:deepseek/v4",
    workerEffort: "follow"
  });
  ctrl.dispose();
});

test("v1.3.0 Tab 3 renders honest 日志大小, fmtTokenCell (— vs 0), remote wireEffort:null, fallback badge, show-5/expand-all, and multiple non-exclusive <details>", async () => {
  assert.equal(fmtTokenCell(null), "—");
  assert.equal(fmtTokenCell(undefined), "—");
  assert.equal(fmtTokenCell(0), "0");
  assert.equal(fmtTokenCell(1500), "1.5K");
  assert.equal(fmtBytes(2048), "2KB");

  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const snap = makeUsageSnapshot("deepseek");
  snap.recentRequests = [
    {
      id: "job-http-null",
      source: "remote-plugin",
      hostBadge: "远端",
      modeBadge: "代码审核",
      categoryText: "外部审码",
      providerLabel: "DeepSeek",
      model: "legacy-model",
      engine: "native_http_chat",
      effort: "high",
      wireEffort: null,
      fallbackObserved: true,
      fallbackReason: "HTTP 426 upgrade required",
      status: "running",
      summary: "Remote HTTP chat review",
      tokens: null,
      tokensKnown: false,
      tokensBreakdownKnown: true,
      inputTokens: 0,
      outputTokens: null,
      cacheWriteTokens: 0,
      cacheReadTokens: null,
      sizeBytes: 4096,
      elapsed: "12s",
      timestamp: new Date().toISOString()
    },
    {
      id: "cli-sess-1",
      source: "codex-cli",
      hostBadge: "WS",
      modeBadge: "CLI",
      categoryText: "本地会话",
      providerLabel: "ChatGPT",
      model: "gpt-6.2-sol",
      engine: "codex_cli",
      effort: "high",
      status: "completed",
      summary: "CLI task",
      tokens: 800,
      tokensKnown: true,
      tokensBreakdownKnown: false,
      sizeBytes: 1024,
      elapsed: "3s",
      timestamp: "2026-12-18T11:50:00.000Z"
    },
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `job-extra-${i}`,
      source: "plugin",
      hostBadge: "本地",
      modeBadge: "审计划",
      providerLabel: "DeepSeek",
      model: "deepseek-v4-pro",
      engine: "native_http_chat",
      effort: "max",
      wireEffort: "high",
      status: "completed",
      summary: `Extra ${i}`,
      tokens: 0,
      tokensKnown: true,
      tokensBreakdownKnown: false,
      sizeBytes: 512,
      elapsed: "1s",
      timestamp: "2026-12-18T10:00:00.000Z"
    }))
  ];

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: makeRichSettingsPayload() };
      if (req.name === "workflow_app_usage_refresh") return { structuredContent: snap };
      if (req.name === "workflow_app_job_detail") {
        return { structuredContent: { jobId: req.arguments.jobId, output: `Log for ${req.arguments.jobId}`, isRunning: false, fileUris: [] } };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn(), setTimer: () => 1, clearTimer: () => {} });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();
  await ctrl.refreshUsage({ provider: "deepseek", forceRefresh: true });
  ctrl.setActiveTab("usage", { skipAutoUsage: true });

  let section = rootEl.querySelector(".req-section");
  assert.ok(section);
  assert.equal(section.getAttribute("aria-labelledby"), "cc-recent-reqs-heading");
  assert.equal(section.querySelector("#cc-recent-reqs-heading").textContent, "最近调用记录");
  // Zero headings inside <summary>
  for (const s of section.querySelectorAll("summary")) {
    for (const h of ["h1", "h2", "h3", "h4", "h5", "h6"]) {
      assert.equal(s.querySelectorAll(h).length, 0);
    }
  }

  // Default 5 visible items + expand-all toggles
  assert.equal(section.querySelectorAll("details").length, 5);
  assert.equal(section.querySelectorAll(".expand-bar").length, 2);

  // Check honest 日志大小, wireEffort:null, fallback badge, measured 0 vs —
  const firstCard = section.querySelector('[data-job-id="job-http-null"]');
  assert.match(firstCard.textContent, /日志大小 4KB/);
  assert.match(firstCard.textContent, /HTTP Chat/);
  assert.match(firstCard.textContent, /未传推理参数/);
  assert.match(firstCard.textContent, /WS→Stream 回退/);
  assert.equal(firstCard.querySelector(".pill-fallback").getAttribute("title"), "HTTP 426 upgrade required");
  assert.match(firstCard.textContent, /Input0/);
  assert.match(firstCard.textContent, /Output—/);

  // Non-breakdown item shows 总计 800
  const cliCard = section.querySelector('[data-job-id="cli-sess-1"]');
  assert.match(cliCard.textContent, /总计 800/);

  // Expand all -> 7 items; expand two cards simultaneously (non-exclusive)
  section.querySelector('[data-focus-key="usage:expand:top"]').onclick();
  section = rootEl.querySelector(".req-section");
  assert.equal(section.querySelectorAll("details").length, 7);

  const d1 = section.querySelector('[data-job-id="job-extra-0"]');
  d1.open = true;
  d1.ontoggle({ currentTarget: d1 });
  // Wait for d1's immediate loading render or re-query d2 from the current DOM
  const d2 = rootEl.querySelector(".req-section").querySelector('[data-job-id="cli-sess-1"]');
  d2.open = true;
  d2.ontoggle({ currentTarget: d2 });
  await new Promise((r) => setTimeout(r, 0));

  section = rootEl.querySelector(".req-section");
  assert.equal(section.querySelector('[data-job-id="job-extra-0"]').open, true);
  assert.equal(section.querySelector('[data-job-id="cli-sess-1"]').open, true);
  assert.match(section.querySelector('[data-job-id="job-extra-0"]').textContent, /Log for job-extra-0/);
  assert.match(section.querySelector('[data-job-id="cli-sess-1"]').textContent, /CLI 历史会话/);
  assert.match(section.querySelector('[data-job-id="job-extra-0"]').textContent, /实际 high/);
  ctrl.dispose();
});

test("v1.3.0 Tab 3 polling lifecycle: unchanged skips render, in-flight running->completed triggers pending final fetch, visibility/tab/dispose suspend timers, and per-job scroll preserved", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  let hidden = false;
  let timerIdSeq = 0;
  const scheduled = new Map();
  let renderCount = 0;
  let detailCalls = 0;
  const firstDetailGate = deferred();
  const secondDetailGate = deferred();

  let currentSnap = makeUsageSnapshot("chatgpt");
  currentSnap.recentRequests[0].status = "running";
  let returnUnchanged = false;

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: makeRichSettingsPayload() };
      if (req.name === "workflow_app_usage_refresh") {
        if (returnUnchanged) return { structuredContent: { unchanged: true, etag: currentSnap.etag } };
        return { structuredContent: structuredClone(currentSnap) };
      }
      if (req.name === "workflow_app_job_detail") {
        detailCalls += 1;
        return detailCalls === 1 ? firstDetailGate.promise : secondDetailGate.promise;
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({
    app: mockApp,
    isHidden: () => hidden,
    setTimer: (fn, ms) => {
      const id = ++timerIdSeq;
      scheduled.set(id, { fn, ms });
      return { id, unref() {} };
    },
    clearTimer: (h) => {
      if (h && typeof h === "object") scheduled.delete(h.id);
    },
    onRender: () => {
      renderCount += 1;
      renderFn();
    }
  });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();
  ctrl.setActiveTab("usage", { skipAutoUsage: true });
  await ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: false });

  // Active job schedules 2500ms tick
  assert.equal([...scheduled.values()].at(-1).ms, 2500);

  // unchanged:true during silent poll MUST skip onRender()
  const rendersBeforeUnchanged = renderCount;
  returnUnchanged = true;
  await ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: false, silent: true, fromPoll: true });
  assert.equal(renderCount, rendersBeforeUnchanged);
  returnUnchanged = false;

  // Expand running job -> first detail request in-flight
  const d = rootEl.querySelector('[data-job-id="job-123"]');
  d.open = true;
  d.ontoggle({ currentTarget: d });
  assert.equal(detailCalls, 1);

  // Job transitions running -> completed while first detail request is STILL in-flight
  currentSnap = makeUsageSnapshot("chatgpt");
  currentSnap.etag = "etag-completed";
  currentSnap.recentRequests[0].status = "completed";
  await ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: false, silent: true, fromPoll: true });
  assert.equal(detailCalls, 1); // queued as pendingFinal
  // Now idle -> poll interval switches to 5000ms
  assert.equal([...scheduled.values()].at(-1).ms, 5000);

  // First detail settles -> immediately fires ONE final fetch
  firstDetailGate.resolve({ structuredContent: { jobId: "job-123", output: "partial", isRunning: true, fileUris: [] } });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(detailCalls, 2);

  secondDetailGate.resolve({ structuredContent: { jobId: "job-123", output: "FINAL_TERMINAL_OUTPUT", isRunning: false, fileUris: [] } });
  await new Promise((r) => setTimeout(r, 0));
  assert.match(rootEl.querySelector('[data-job-id="job-123"]').textContent, /FINAL_TERMINAL_OUTPUT/);

  // Per-job scrollTop preserved across re-renders
  const pre = rootEl.querySelector('[data-job-log-id="job-123"]');
  pre.scrollTop = 123;
  pre.scrollHeight = 500;
  pre.clientHeight = 200;
  renderFn();
  assert.equal(rootEl.querySelector('[data-job-log-id="job-123"]').scrollTop, 123);

  // Hidden tab suspends polling timers
  hidden = true;
  ctrl.handleVisibilityChange();
  assert.equal(scheduled.size, 0);

  // Visible again restarts timer
  hidden = false;
  ctrl.handleVisibilityChange();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(scheduled.size, 1);

  // Switching away from usage tab suspends polling
  ctrl.setActiveTab("orchestration");
  assert.equal(scheduled.size, 0);

  // Switching back restarts
  ctrl.setActiveTab("usage");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(scheduled.size, 1);

  // dispose clears all timers
  ctrl.dispose();
  assert.equal(scheduled.size, 0);
});

test("v1.3.0 R1: FIFO queue isolates settings batches across exclusive provider mutation & rebases model-only patch against draft provider", async () => {
  const events = [];
  const firstSaveGate = deferred();
  const providerGate = deferred();
  const secondSaveGate = deferred();
  let saveCalls = 0;

  let payload = makeRichSettingsPayload({ planProvider: "deepseek", planModel: "follow" });
  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_save_settings") {
        saveCalls += 1;
        events.push(`save${saveCalls}:${JSON.stringify(req.arguments)}`);
        if (saveCalls === 1) {
          await firstSaveGate.promise;
          return { structuredContent: payload };
        }
        await secondSaveGate.promise;
        return { structuredContent: payload };
      }
      if (req.name === "workflow_app_save_provider") {
        events.push("provider");
        await providerGate.promise;
        return { structuredContent: { id: "deepseek", settingsPayload: payload } };
      }
      return { structuredContent: {} };
    }
  };

  const ctrl = createSettingsController({ app: mockApp });
  await ctrl.loadSettings();

  let p1Settled = false;
  let p2Settled = false;
  const p1 = ctrl.updateReviewPolicy("plan", "quick_1").then((r) => {
    p1Settled = true;
    return r;
  });
  const pProv = ctrl.saveProvider({
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    wireApi: "chat",
    retryPolicy: "default",
    models: [{ alias: "deepseek-chat", id: "deepseek-chat", efforts: ["low", "high", "max"], effort: "high" }]
  });
  const p2 = ctrl.updateCodexOverride("plan", "model", "deepseek-chat").then((r) => {
    p2Settled = true;
    return r;
  });

  // First save resolves -> p1 settles, p2 must NOT settle yet, provider runs next
  firstSaveGate.resolve();
  await p1;
  assert.equal(p1Settled, true);
  assert.equal(p2Settled, false);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(events, ['save1:{"reviewPolicies":{"plan":"quick_1"}}', "provider"]);

  // Provider resolves -> rebases model-only patch against draft provider ("deepseek"), NOT default ("chatgpt")
  providerGate.resolve();
  await pProv;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(events[2], 'save2:{"codexOverrides":{"plan":{"model":"deepseek-chat"}}}');
  secondSaveGate.resolve();
  await p2;
  assert.equal(p2Settled, true);
  ctrl.dispose();
});

// ---------- v2.1.0 Unified Popover Picker, Range Slider, Plan A Pills & Convergence Trail ----------

test("v2.1.0 unified popover picker: flat native group, picker-more auto-open, Step 3/4/5 persistence transitions", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const saveArgs = [];

  let payload = makeRichSettingsPayload({
    workerModel: "inherit"
  });
  payload.swarmCatalog.models = [
    { id: "inherit", label: "跟随主模型", group: "默认", kind: "inherit", familyId: "inherit", supportedEfforts: [] },
    { id: "gemini-helium-low", label: "gemini-helium-low", group: "Antigravity 原生 · Gemini Helium", kind: "native_swarm", familyId: "gemini-helium", familyLabel: "Gemini Helium", effort: "low", supportedEfforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-helium-high", label: "gemini-helium-high", group: "Antigravity 原生 · Gemini Helium", kind: "native_swarm", familyId: "gemini-helium", familyLabel: "Gemini Helium", effort: "high", supportedEfforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-hydrogen-high", label: "gemini-hydrogen-high", group: "Antigravity 原生 · Gemini Hydrogen", kind: "native_swarm", familyId: "gemini-hydrogen", familyLabel: "Gemini Hydrogen", effort: "high", supportedEfforts: ["low", "high"] },
    { id: "gemini-pro-orchestrator-neon", label: "gemini-pro-orchestrator-neon", group: "Antigravity 原生 · Orchestrator", kind: "native_swarm", effort: null, supportedEfforts: [] },
    { id: "gemini-pro-orchestrator", label: "gemini-pro-orchestrator", group: "Antigravity 原生 · Orchestrator", kind: "native_swarm", effort: null, supportedEfforts: [] },
    { id: "pro", label: "pro", group: "Antigravity 原生 · 快捷别名", kind: "native_swarm", effort: null, supportedEfforts: [] },
    { id: "flash", label: "flash", group: "Antigravity 原生 · 快捷别名", kind: "native_swarm", effort: null, supportedEfforts: [] },
    { id: "flash_lite", label: "flash_lite", group: "Antigravity 原生 · 快捷别名", kind: "native_swarm", effort: null, supportedEfforts: [] }
  ];
  payload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "ds-v4", efforts: ["low", "high", "max"], effort: "high" },
    { id: "deepseek-no-eff", alias: "ds-plain", efforts: [], effort: null }
  ];

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        payload = structuredClone(payload);
        if (req.arguments.swarm) {
          payload.settings.swarm = { ...payload.settings.swarm, ...req.arguments.swarm };
        }
        if (req.arguments.codexOverrides) {
          for (const mode of ["plan", "code"]) {
            if (req.arguments.codexOverrides[mode]) {
              payload.settings.codexOverrides[mode] = {
                ...payload.settings.codexOverrides[mode],
                ...req.arguments.codexOverrides[mode]
              };
            }
          }
        }
        return { structuredContent: payload };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // Step 4 flat groups: no single-family duplicate headers; pro/flash/flash_lite tucked inside <details class="picker-more">
  const codingPop = rootEl.querySelector("#cc-picker-coding");
  assert.deepEqual(
    codingPop.querySelectorAll(".picker-group-header").map((h) => h.textContent),
    ["默认", "Antigravity 原生", "外部线路 · ChatGPT", "外部线路 · DeepSeek"]
  );
  const more = codingPop.querySelector(".picker-more");
  assert.ok(more);
  assert.equal(more.open, false);
  assert.deepEqual(
    more.querySelector(".picker-more-presets").querySelectorAll(".picker-option").map((b) => b.getAttribute("data-picker-value")),
    ["pro", "flash", "flash_lite"]
  );

  // Open Step 4 popover -> select tiered native family keeps popover open
  codingPop.showPopover();
  codingPop.querySelector('[data-picker-value="family:gemini-helium"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), { swarm: { workerModel: "gemini-helium-high", workerEffort: "follow" } });
  assert.equal(rootEl.querySelector("#cc-picker-coding")._popoverOpen, true);

  // Select external model with efforts -> keeps popover open; select effort "high"
  rootEl.querySelector('[data-picker-value="ext:deepseek/deepseek-v4-pro"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(rootEl.querySelector("#cc-picker-coding")._popoverOpen, true);
  assert.deepEqual(saveArgs.at(-1), { swarm: { workerModel: "provider:deepseek/ds-v4", workerEffort: "follow" } });

  // Switch slider to "high" via native range input change, then switch to ChatGPT sol (supports "high") -> preserves workerEffort: "high"
  const codingPopForEffort = rootEl.querySelector("#cc-picker-coding");
  const codingSlider = codingPopForEffort.querySelector(".effort-range-slider");
  const highDot = codingPopForEffort.querySelector('[data-effort-value="effort:high"]');
  assert.ok(highDot);
  codingSlider.value = highDot.getAttribute("data-step-index");
  codingSlider.dispatchEvent({ type: "input", target: codingSlider });
  codingSlider.dispatchEvent({ type: "change", target: codingSlider });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), { swarm: { workerModel: "provider:deepseek/ds-v4", workerEffort: "high" } });
  rootEl.querySelector('[data-picker-value="ext:chatgpt/gpt-6.2-sol"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), { swarm: { workerModel: "provider:chatgpt/sol", workerEffort: "high" } });

  // External model with efforts: [] resets effort to "follow" and closes popover
  rootEl.querySelector('[data-picker-value="ext:deepseek/deepseek-no-eff"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), { swarm: { workerModel: "provider:deepseek/ds-plain", workerEffort: "follow" } });
  assert.equal(rootEl.querySelector("#cc-picker-coding")._popoverOpen, false);

  // Unknown custom ID renders "自定义: ..." on trigger and auto-opens <details class="picker-more">
  payload.settings.swarm = { workerModel: "gemini-custom-z", workerEffort: "follow" };
  await ctrl.loadSettings({ silent: true });
  assert.match(rootEl.querySelector('[data-focus-key="swarm:select"]').textContent, /自定义: gemini-custom-z/);
  assert.equal(rootEl.querySelector(".picker-more").open, true);
  assert.equal(rootEl.querySelector('[data-focus-key="swarm:custom-input"]').value, "gemini-custom-z");

  // Applying trimmed custom ID closes popover
  rootEl.querySelector("#cc-picker-coding").showPopover();
  ctrl.setCustomSwarmInput("  gemini-custom-next  ");
  rootEl.querySelector('[data-focus-key="swarm:custom-apply"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), { swarm: { workerModel: "gemini-custom-next", workerEffort: "follow" } });
  assert.equal(rootEl.querySelector("#cc-picker-coding")._popoverOpen, false);

  // Step 3 & Step 5: first group preserves provider: "follow", fixed group pins provider, slider saves ONLY effort
  const planPop = rootEl.querySelector("#cc-picker-plan");
  assert.deepEqual(
    planPop.querySelectorAll(".picker-group-header").map((h) => h.textContent),
    ["跟随全局默认线路 (ChatGPT)", "固定线路 · ChatGPT", "固定线路 · DeepSeek"]
  );
  planPop.showPopover();
  planPop.querySelector('[data-picker-value="follow:astra"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), {
    codexOverrides: { plan: { provider: "follow", model: "astra", effort: "follow" } }
  });

  // Slider on Step 3 updates ONLY codexOverrides.plan.effort (preserves provider: "follow", model: "astra")
  const planPopForEffort = rootEl.querySelector("#cc-picker-plan");
  const planEffortSlider = planPopForEffort.querySelector(".effort-range-slider");
  const planXhighDot = planPopForEffort.querySelector('[data-effort-value="xhigh"]');
  assert.ok(planXhighDot);
  planEffortSlider.value = planXhighDot.getAttribute("data-step-index");
  planEffortSlider.dispatchEvent({ type: "input", target: planEffortSlider });
  planEffortSlider.dispatchEvent({ type: "change", target: planEffortSlider });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), {
    codexOverrides: { plan: { effort: "xhigh" } }
  });

  // Switching to fixed DeepSeek ds-v4 (efforts: ["low","high","max"]) reconciles incompatible "xhigh" -> "follow"
  rootEl.querySelector("#cc-picker-plan").querySelector('[data-picker-value="pin:deepseek:ds-v4"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), {
    codexOverrides: { plan: { provider: "deepseek", model: "ds-v4", effort: "follow" } }
  });

  // Selecting 跟随该线路默认 pins provider while clearing model to "follow"
  rootEl.querySelector("#cc-picker-plan").querySelector('[data-picker-value="pin:deepseek:follow"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), {
    codexOverrides: { plan: { provider: "deepseek", model: "follow", effort: "follow" } }
  });

  // Selecting 跟随全局默认 resets all 3 fields to "follow"
  rootEl.querySelector("#cc-picker-plan").querySelector('[data-picker-value="follow:follow"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), {
    codexOverrides: { plan: { provider: "follow", model: "follow", effort: "follow" } }
  });

  // Step 5 behaves identically
  const codePop = rootEl.querySelector("#cc-picker-code");
  codePop.showPopover();
  codePop.querySelector('[data-picker-value="follow:sol"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saveArgs.at(-1), {
    codexOverrides: { code: { provider: "follow", model: "sol", effort: "follow" } }
  });
  ctrl.dispose();
});

test("v2.1.0 popover drag lifecycle: commit-before-render deferral, suppressed change fallback, pointercancel, Escape, tab switch & light-dismiss", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const saveArgs = [];
  let payload = makeRichSettingsPayload();

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        payload = structuredClone(payload);
        if (req.arguments.codexOverrides?.plan) {
          payload.settings.codexOverrides.plan = {
            ...payload.settings.codexOverrides.plan,
            ...req.arguments.codexOverrides.plan
          };
        }
        return { structuredContent: payload };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // Open Step 3 popover and focus slider
  let pop = rootEl.querySelector("#cc-picker-plan");
  pop.showPopover();
  let wrap = pop.querySelector(".effort-capsule-wrap");
  let slider = pop.querySelector(".effort-range-slider");
  slider.focus();
  assert.equal(wrap.style.getPropertyValue("--attr-min"), "0");
  assert.equal(wrap.style.getPropertyValue("--attr-max"), "5");
  assert.equal(wrap.style.getPropertyValue("--control-value"), "0");

  // 1. pointerdown -> input updates CSS vars on shared .effort-capsule-wrap/valuetext/label in place; background render() MUST NOT clobber DOM
  slider.dispatchEvent({ type: "pointerdown" });
  slider.value = "3";
  slider.dispatchEvent({ type: "input", target: slider });
  assert.equal(wrap.style.getPropertyValue("--control-value"), "3");
  assert.equal(slider.getAttribute("aria-valuetext"), "high");
  assert.equal(pop.querySelector(".picker-slider-value").textContent, "high");

  // Background render during drag is deferred (same slider node stays mounted!)
  renderFn();
  assert.equal(rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider"), slider);

  // pointerup while dirty waits for change (still NOT clobbered before change!)
  slider.dispatchEvent({ type: "pointerup" });
  assert.equal(rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider"), slider);
  assert.equal(saveArgs.length, 0);

  // change commits FIRST, then clears drag state and flushes deferred render (restoring open popover + focus + { source })
  slider.dispatchEvent({ type: "change", target: slider });
  assert.deepEqual(saveArgs, [{ codexOverrides: { plan: { effort: "high" } } }]);
  await new Promise((r) => setTimeout(r, 0));

  const restoredPop = rootEl.querySelector("#cc-picker-plan");
  assert.equal(restoredPop._popoverOpen, true);
  assert.ok(restoredPop.lastShowPopoverOpts?.source, "showPopover must receive { source: triggerEl }");
  const restoredSlider = restoredPop.querySelector(".effort-range-slider");
  assert.notEqual(restoredSlider, slider, "deferred render should flush cleanly after commit");
  assert.equal(doc.activeElement, restoredSlider);
  assert.equal(restoredSlider.getAttribute("aria-valuetext"), "high");

  // 2. Suppressed change fallback on setTimeout(0) after pointerup
  restoredSlider.dispatchEvent({ type: "pointerdown" });
  restoredSlider.value = "1";
  restoredSlider.dispatchEvent({ type: "input", target: restoredSlider });
  renderFn();
  assert.equal(rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider"), restoredSlider);
  restoredSlider.dispatchEvent({ type: "pointerup" });
  await new Promise((r) => setTimeout(r, 5));
  assert.notEqual(rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider"), restoredSlider);

  // 3. pointercancel flushes deferred render immediately
  const s3 = rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider");
  s3.dispatchEvent({ type: "pointerdown" });
  renderFn();
  assert.equal(rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider"), s3);
  s3.dispatchEvent({ type: "pointercancel" });
  assert.notEqual(rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider"), s3);

  // 4. Escape clears openPopoverId
  rootEl.querySelector("#cc-picker-plan").dispatchEvent({ type: "keydown", key: "Escape" });
  renderFn();
  assert.equal(rootEl.querySelector("#cc-picker-plan")._popoverOpen, false);

  // 5. Tab switch clears openPopoverId so returning does NOT reopen popover
  rootEl.querySelector("#cc-picker-plan").showPopover();
  ctrl.setActiveTab("providers", { skipAutoUsage: true });
  ctrl.setActiveTab("orchestration", { skipAutoUsage: true });
  assert.equal(rootEl.querySelector("#cc-picker-plan")._popoverOpen, false);
  ctrl.dispose();
});

test("v2.1.0 Tab 2 Plan A clickable effort pills: targeted setModelEffort, stale usageSnapshot protection, error banner, and ChatGPT runtime sync", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const toolCalls = [];
  let failNextSetEffort = false;

  let payload = makeRichSettingsPayload();
  payload.codexCatalog.defaultEffort = "medium";
  payload.codexCatalog.configuredDefaultEffort = "medium";
  payload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "ds-v4", efforts: ["low", "high", "max"], effort: "high" },
    { id: "deepseek-plain", alias: "ds-plain", efforts: [], effort: null }
  ];

  // Stale usageSnapshot still carries old effort "high" and old models list even after catalog updates to "max"
  const staleSnap = makeUsageSnapshot("chatgpt");
  staleSnap.settings.defaultEffort = "medium";
  staleSnap.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "ds-v4", efforts: ["low", "high", "max"], effort: "high" }
  ];

  const mockApp = {
    async callServerTool(req) {
      toolCalls.push({ name: req.name, args: structuredClone(req.arguments) });
      if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
      if (req.name === "workflow_app_usage_refresh") return { structuredContent: structuredClone(staleSnap) };
      if (req.name === "workflow_app_save_runtime_settings") {
        staleSnap.settings.defaultEffort = req.arguments.defaultEffort;
        payload = structuredClone(payload);
        payload.codexCatalog.defaultEffort = req.arguments.defaultEffort;
        payload.codexCatalog.configuredDefaultEffort = req.arguments.defaultEffort;
        return { structuredContent: structuredClone(staleSnap) };
      }
      if (req.name === "workflow_app_save_provider") {
        if (failNextSetEffort) {
          return { isError: true, content: [{ text: "effort rejected: concurrent update" }] };
        }
        payload = structuredClone(payload);
        payload.codexCatalog.providers[1].models[0].effort = req.arguments.setModelEffort.effort;
        return { structuredContent: { id: req.arguments.id, settingsPayload: payload } };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();
  await ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: false });
  ctrl.setActiveTab("providers", { skipAutoUsage: true });

  // ChatGPT OAuth effort pills highlight runtimeSettings.defaultEffort ("medium") live
  const gptMedBtn = rootEl.querySelector('[data-focus-key="provider:effort:chatgpt:sol:medium"]');
  assert.equal(gptMedBtn.tagName, "BUTTON");
  assert.equal(gptMedBtn.getAttribute("aria-pressed"), "true");
  assert.equal(gptMedBtn.getAttribute("title"), "点击设为默认强度");
  // Clicking ChatGPT "xhigh" delegates to saveRuntimeSettings
  await rootEl.querySelector('[data-focus-key="provider:effort:chatgpt:sol:xhigh"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(
    toolCalls.find((c) => c.name === "workflow_app_save_runtime_settings").args,
    { provider: "chatgpt", defaultEffort: "xhigh" }
  );
  assert.equal(rootEl.querySelector('[data-focus-key="provider:effort:chatgpt:sol:xhigh"]').getAttribute("aria-pressed"), "true");

  // API provider pill calls targeted setModelEffort WITHOUT apiKey or full-save fields
  const dsMaxBtn = rootEl.querySelector('[data-focus-key="provider:effort:deepseek:ds-v4:max"]');
  assert.equal(dsMaxBtn.tagName, "BUTTON");
  assert.equal(dsMaxBtn.getAttribute("aria-pressed"), "false");
  dsMaxBtn.onclick();
  await new Promise((r) => setTimeout(r, 0));
  const saveProvCall = toolCalls.find((c) => c.name === "workflow_app_save_provider");
  assert.deepEqual(saveProvCall.args, {
    id: "deepseek",
    setModelEffort: { alias: "ds-v4", effort: "max" }
  });
  assert.equal(Object.hasOwn(saveProvCall.args, "apiKey"), false);

  // Stale usageSnapshot MUST NOT overwrite freshly saved catalog models ("max" stays active AND maskedKey kept!)
  assert.equal(rootEl.querySelector('[data-focus-key="provider:effort:deepseek:ds-v4:max"]').getAttribute("aria-pressed"), "true");
  assert.equal(rootEl.querySelector('[data-focus-key="provider:effort:deepseek:ds-v4:high"]').getAttribute("aria-pressed"), "false");
  assert.match(rootEl.querySelector('[data-provider-id="deepseek"]').textContent, /sk-deep••••1234/);

  // Empty-effort model has zero effort pill buttons
  assert.equal(rootEl.querySelector('[data-focus-key="provider:effort:deepseek:ds-plain:high"]'), null);

  // Error from targeted mutation displays visibly inside Tab 2 .error-banner
  failNextSetEffort = true;
  rootEl.querySelector('[data-focus-key="provider:effort:deepseek:ds-v4:low"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  const errBanner = rootEl.querySelector("#cc-panel-providers").querySelector(".error-banner");
  assert.ok(errBanner);
  assert.match(errBanner.textContent, /effort rejected: concurrent update/);
  ctrl.dispose();
});

test("v2.1.0 Right Panel .convergence-strip reads severityCounts, preserves REVISE with zero counts, handles null, and shows escalation tags", async (t) => {
  const prevDoc = globalThis.document;
  const mockDoc = createMockDocument();
  globalThis.document = mockDoc;
  t.after(() => {
    globalThis.document = prevDoc;
  });

  const convId = "77777777-7777-4777-8777-777777777777";
  const snap = makeSnapshot({ convId, etag: "etag-conv-strip" });
  snap.reviews = [
    {
      key: "plan-r2",
      mode: "plan",
      round: 2,
      verdict: "PASS",
      severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 2 },
      updatedAt: "2026-12-20T01:02:00.000Z",
      meta: {},
      findings: [],
      cleanBody: "ok"
    },
    {
      key: "plan-r1",
      mode: "plan",
      round: 1,
      verdict: "REVISE",
      severityCounts: { CRITICAL: 1, HIGH: 2, MEDIUM: 1, LOW: 0 },
      updatedAt: "2026-12-20T01:01:00.000Z",
      meta: {},
      findings: [],
      cleanBody: "fix"
    },
    {
      key: "code-r1",
      mode: "code",
      round: 1,
      verdict: "PASS",
      severityCounts: null,
      updatedAt: "2026-12-20T01:03:00.000Z",
      meta: {},
      findings: [],
      cleanBody: "legacy"
    },
    {
      key: "code-r2",
      mode: "code",
      round: 2,
      verdict: "REVISE",
      severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 },
      updatedAt: "2026-12-20T01:04:00.000Z",
      meta: { escalation: "CONFIRM_WITH_USER" },
      findings: [],
      cleanBody: "manual gate"
    }
  ];

  const rootEl = mockDoc.createElement("div");
  let renderFn = () => {};
  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => snap.conversationId,
      fetchSnapshot: async () => snap
    }),
    setTimer: () => 1,
    clearTimer: () => {},
    onRender: () => renderFn()
  });
  renderFn = createPanelRenderer({ rootEl, controller: ctrl });
  await ctrl.refreshSnapshot({ force: true });
  ctrl.setTab("reviews");

  const strip = rootEl.querySelector(".convergence-strip");
  assert.ok(strip);
  const planRow = strip.querySelector('[data-convergence-mode="plan"]');
  const codeRow = strip.querySelector('[data-convergence-mode="code"]');
  assert.deepEqual(
    planRow.querySelectorAll(".convergence-pill").map((p) => p.textContent),
    ["R1 C1/H2/M1 REVISE", "R2 L2 PASS"]
  );
  assert.deepEqual(
    codeRow.querySelectorAll(".convergence-pill").map((p) => p.textContent),
    ["R1 PASS", "R2 C0/H0/M0 REVISE"]
  );
  assert.equal(codeRow.querySelector(".convergence-esc").textContent, "待确认");

  // Also verify GEMINI_FINALIZE_AND_DISCLOSE escalation tag + severityCounts: null without verdict
  snap.reviews.push({
    key: "code-r3",
    mode: "code",
    round: 3,
    verdict: null,
    severityCounts: null,
    updatedAt: "2026-12-20T01:05:00.000Z",
    meta: { escalation: "GEMINI_FINALIZE_AND_DISCLOSE" },
    findings: [],
    cleanBody: "final"
  });
  await ctrl.refreshSnapshot({ force: true });
  const codeRow2 = rootEl.querySelector('[data-convergence-mode="code"]');
  assert.equal(codeRow2.querySelectorAll(".convergence-pill").at(-1).textContent, "R3 无分级数据");
  assert.equal(codeRow2.querySelector(".convergence-esc").textContent, "终修披露");
  ctrl.dispose();
});

test("v2.1.0 settings.css complies with viewport-aware-dropdowns and slider modern-web-guidance rules", () => {
  const css = fs.readFileSync(path.join(rootDir, "mcp", "ui", "settings.css"), "utf8");
  assert.match(css, /@supports \(position-area: block-end\)[\s\S]*inset:\s*auto;[\s\S]*margin:\s*0;[\s\S]*position-area:\s*block-end span-inline-end;/);
  assert.match(css, /position-try-fallbacks:\s*flip-block,\s*flip-inline,\s*flip-block flip-inline;/);
  assert.match(css, /@supports not \(opacity: progress\(1, 0, 100\)\)/);
  assert.match(css, /::-webkit-slider-runnable-track/);
  assert.match(css, /::-webkit-slider-thumb/);
  assert.match(css, /::-moz-range-track/);
  assert.match(css, /::-moz-range-progress/);
  assert.match(css, /::-moz-range-thumb/);
  assert.equal(/::-webkit-slider-[a-z-]+,\s*[^{]*::-moz-range-/.test(css), false, "must never combine WebKit and Firefox slider pseudo-selectors");
  assert.equal(/::-moz-range-[a-z-]+,\s*[^{]*::-webkit-slider-/.test(css), false, "must never combine Firefox and WebKit slider pseudo-selectors");
  assert.equal(/::(?:webkit-slider|moz-range)-[a-z-]+::(?:before|after)/.test(css), false, "must never use ::before/::after on slider pseudo-elements");
});

test("v2.1.0 R1 fixes: external->native effort preservation, async light-dismiss race, saving focus recovery, inherited followLabel, and pre-usage ChatGPT error/disabled pills", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const saveCalls = [];
  const runtimeSaveCalls = [];
  let saveGate = null;
  let usageGate = null;
  let usageEffortToReturn = "xhigh";

  let payload = makeRichSettingsPayload({
    workerModel: "provider:deepseek/ds-v4"
  });
  payload.settings.swarm.workerEffort = "low";
  payload.codexCatalog.defaultEffort = "low";
  payload.codexCatalog.configuredDefaultEffort = "low";
  payload.codexCatalog.providers[0].models[0].effort = "high";
  payload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "ds-v4", efforts: ["low", "high", "max"], effort: "high" }
  ];
  payload.swarmCatalog.models.push(
    {
      id: "gemini-helium-low",
      label: "gemini-helium-low",
      group: "Antigravity 原生 · Gemini Helium",
      kind: "native_swarm",
      familyId: "gemini-helium",
      familyLabel: "Gemini Helium",
      effort: "low",
      supportedEfforts: ["low", "medium", "high", "xhigh"]
    },
    {
      id: "gemini-helium-high",
      label: "gemini-helium-high",
      group: "Antigravity 原生 · Gemini Helium",
      kind: "native_swarm",
      familyId: "gemini-helium",
      familyLabel: "Gemini Helium",
      effort: "high",
      supportedEfforts: ["low", "medium", "high", "xhigh"]
    },
    {
      id: "provider:deepseek/ds-v4",
      label: "DeepSeek / ds-v4",
      group: "外部线路 · DeepSeek",
      kind: "external_provider",
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      modelId: "deepseek-v4-pro",
      modelAlias: "ds-v4",
      efforts: ["low", "high", "max"],
      supportedEfforts: ["low", "high", "max"],
      effort: "high"
    }
  );
  payload.resolvedPreview.plan.effort = "low";

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: structuredClone(payload) };
      if (req.name === "workflow_app_save_settings") {
        saveCalls.push(structuredClone(req.arguments));
        if (saveGate) await saveGate.promise;
        const next = structuredClone(payload);
        if (req.arguments.swarm) next.settings.swarm = { ...next.settings.swarm, ...req.arguments.swarm };
        if (req.arguments.codexOverrides?.plan) {
          next.settings.codexOverrides.plan = { ...next.settings.codexOverrides.plan, ...req.arguments.codexOverrides.plan };
        }
        payload = next;
        return { structuredContent: structuredClone(payload) };
      }
      if (req.name === "workflow_app_usage_refresh") {
        if (usageGate) await usageGate.promise;
        const snap = makeUsageSnapshot("chatgpt");
        snap.settings.defaultEffort = usageEffortToReturn;
        return { structuredContent: snap };
      }
      if (req.name === "workflow_app_save_runtime_settings") {
        runtimeSaveCalls.push(structuredClone(req.arguments));
        return { isError: true, content: [{ text: "runtime save failed early" }] };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // 1. Step 3/5 slider followLabel reflects global inherited "low" instead of model default "high"
  const planSlider = rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider");
  assert.equal(planSlider.getAttribute("aria-valuetext"), "跟随默认 (low)");

  // 2. Step 4 external(default=high, workerEffort=low) -> native Gemini Helium preserves "low"
  await ctrl.selectSwarmPreset("family:gemini-helium");
  assert.deepEqual(saveCalls.at(-1).swarm, { workerModel: "gemini-helium-low", workerEffort: "follow" });

  // 3. Async light-dismiss race: browser closes :popover-open BEFORE toggle arrives, synchronous render() must NOT resurrect it
  const planPop = rootEl.querySelector("#cc-picker-plan");
  planPop.showPopover();
  assert.equal(planPop._popoverOpen, true);
  planPop._popoverOpen = false; // native light-dismiss before async toggle event
  renderFn();
  assert.equal(rootEl.querySelector("#cc-picker-plan")._popoverOpen, false);

  // 4. Keyboard focus survives disabled state across saving: true -> saving: false (both option AND slider tick!)
  const reopenPop = rootEl.querySelector("#cc-picker-plan");
  reopenPop.showPopover();
  const focusBtn = reopenPop.querySelector('[data-focus-key="codex:plan:opt:follow:astra"]');
  focusBtn.focus();
  assert.equal(doc.activeElement, focusBtn);
  saveGate = deferred();
  const savePromise = ctrl.updateCodexStageSelection("plan", { provider: "follow", model: "astra" });
  await Promise.resolve();
  const disabledBtn = rootEl.querySelector('[data-focus-key="codex:plan:opt:follow:astra"]');
  assert.equal(disabledBtn.disabled, true);
  assert.equal(doc.activeElement, null);
  saveGate.resolve();
  saveGate = null;
  await savePromise;
  const restoredBtn = rootEl.querySelector('[data-focus-key="codex:plan:opt:follow:astra"]');
  assert.equal(restoredBtn.disabled, false);
  assert.equal(doc.activeElement, restoredBtn);

  // Slider input focus also survives saving lifecycle via stable data-focus-key
  const sliderEl = rootEl.querySelector('[data-focus-key="codex:plan:picker:slider"]');
  assert.ok(sliderEl);
  sliderEl.focus();
  assert.equal(doc.activeElement, sliderEl);
  saveGate = deferred();
  const sliderSave = ctrl.updateCodexOverride("plan", "effort", "high");
  await Promise.resolve();
  assert.equal(rootEl.querySelector('[data-focus-key="codex:plan:picker:slider"]').disabled, true);
  assert.equal(doc.activeElement, null);
  saveGate.resolve();
  saveGate = null;
  await sliderSave;
  const restoredSlider = rootEl.querySelector('[data-focus-key="codex:plan:picker:slider"]');
  assert.equal(restoredSlider.disabled, false);
  assert.equal(doc.activeElement, restoredSlider);

  // 5. Before usageSnapshot loads: ChatGPT pills use codexCatalog.defaultEffort ("low"), are immediately clickable, and failed save renders runtimeSaveError
  ctrl.setActiveTab("providers", { skipAutoUsage: true });
  const preLoadLowBtn = rootEl.querySelector('[data-focus-key="provider:effort:chatgpt:sol:low"]');
  const preLoadXhighBtn = rootEl.querySelector('[data-focus-key="provider:effort:chatgpt:sol:xhigh"]');
  assert.equal(preLoadLowBtn.disabled, false);
  assert.equal(preLoadLowBtn.getAttribute("aria-pressed"), "true");
  assert.equal(preLoadXhighBtn.getAttribute("aria-pressed"), "false");
  await preLoadXhighBtn.onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(rootEl.querySelector("#cc-panel-providers").textContent, /runtime save failed early/);

  // 6. Overlapping delayed usage response ("xhigh") must NOT overwrite fresher loadSettings ("low");
  //    and non-overlapping fresh usage ("medium") syncs catalog AND triggers silent loadSettings for preview!
  usageGate = deferred();
  usageEffortToReturn = "xhigh";
  const delayedUsagePromise = ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: true, silent: true });
  payload = structuredClone(payload);
  payload.codexCatalog.defaultEffort = "low";
  payload.codexCatalog.configuredDefaultEffort = "low";
  payload.settings.codexOverrides.plan.effort = "high";
  payload.resolvedPreview.plan.effort = "high";
  await ctrl.loadSettings({ silent: true });
  // Delayed usage resolves AFTER fresher loadSettings -> must NOT stomp "low" with "xhigh"
  usageGate.resolve();
  usageGate = null;
  await delayedUsagePromise;
  assert.equal(rootEl.querySelector('[data-focus-key="provider:effort:chatgpt:sol:low"]').getAttribute("aria-pressed"), "true");
  assert.equal(rootEl.querySelector('[data-focus-key="provider:effort:chatgpt:sol:xhigh"]').getAttribute("aria-pressed"), "false");
  const runtimeCallsBefore = runtimeSaveCalls.length;
  await rootEl.querySelector('[data-focus-key="provider:effort:chatgpt:sol:xhigh"]').onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(runtimeSaveCalls.length, runtimeCallsBefore + 1);
  ctrl.setActiveTab("orchestration", { skipAutoUsage: true });
  payload = structuredClone(payload);
  payload.settings.codexOverrides.plan.effort = "follow";
  payload.resolvedPreview.plan.effort = "low";
  await ctrl.updateCodexOverride("plan", "effort", "follow");
  assert.equal(
    rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider").getAttribute("aria-valuetext"),
    "跟随模型默认 (low)"
  );

  // Non-overlapping fresh usage discovering external "medium" updates catalog AND refreshes resolvedPreview
  usageEffortToReturn = "medium";
  payload = structuredClone(payload);
  payload.codexCatalog.defaultEffort = "medium";
  payload.codexCatalog.configuredDefaultEffort = "medium";
  payload.settings.codexOverrides.plan.effort = "follow";
  payload.resolvedPreview.plan.effort = "medium";
  await ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: true, silent: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ctrl.state.codexCatalog.defaultEffort, "medium");
  assert.equal(ctrl.state.resolvedPreview.plan.effort, "medium");
  assert.equal(
    rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider").getAttribute("aria-valuetext"),
    "跟随模型默认 (medium)"
  );
  ctrl.dispose();
});

test("v2.2.0 icons.js: unique Gemini gradient IDs, MIT brand colors/paths, aria-hidden, and provenance in bundled settings.html", () => {
  const doc = createMockDocument();
  const gem1 = renderVendorIcon(doc, "gemini", { size: 18 });
  const gem2 = renderVendorIcon(doc, "gemini", { size: 18 });
  assert.equal(gem1.namespaceURI, "http://www.w3.org/2000/svg");
  assert.equal(gem1.getAttribute("aria-hidden"), "true");
  assert.equal(gem1.getAttribute("focusable"), "false");
  const grads1 = gem1.querySelectorAll("linearGradient").map((g) => g.getAttribute("id"));
  const grads2 = gem2.querySelectorAll("linearGradient").map((g) => g.getAttribute("id"));
  assert.equal(grads1.length, 3);
  assert.equal(grads2.length, 3);
  assert.equal(new Set([...grads1, ...grads2]).size, 6, "each Gemini SVG instance must generate unique gradient IDs");
  assert.equal(gem1.querySelectorAll("path")[0].getAttribute("fill"), "#3186FF");

  const claude = renderVendorIcon(doc, "claude");
  assert.equal(claude.querySelector("path").getAttribute("fill"), "#D97757");
  assert.equal(claude.getAttribute("aria-hidden"), "true");

  const openai = renderVendorIcon(doc, "openai");
  assert.equal(openai.querySelector("path").getAttribute("fill"), "currentColor");
  assert.equal(openai.querySelector("path").getAttribute("fill-rule"), "evenodd");

  const deepseek = renderVendorIcon(doc, "deepseek");
  assert.equal(deepseek.querySelector("path").getAttribute("fill"), "#4D6BFE");

  const openrouter = renderVendorIcon(doc, "openrouter");
  assert.equal(openrouter.querySelector("path").getAttribute("fill"), "currentColor");

  assert.equal(resolveVendorIconKey({ id: "inherit" }), "follow");
  assert.equal(resolveVendorIconKey({ familyId: "gemini-helium", kind: "native_swarm" }), "gemini");
  assert.equal(resolveVendorIconKey({ id: "claude-sonnet-4.6", kind: "native_swarm" }), "claude");
  assert.equal(resolveVendorIconKey({ id: "orchestrator-v1", kind: "native_swarm" }), "orchestrator");
  assert.equal(resolveVendorIconKey({ providerId: "deepseek", id: "deepseek-v4-pro" }), "deepseek");
  assert.equal(resolveVendorIconKey({ providerId: "openrouter", id: "meta-llama/llama-4" }), "openrouter");
  assert.equal(resolveVendorIconKey({ providerId: "chatgpt", id: "gpt-6.2-sol" }), "openai");
  assert.equal(resolveVendorIconKey({ hasWarning: true, id: "claude-sonnet-4.6" }), "warn");

  assert.match(THIRD_PARTY_ICON_ATTRIBUTION, /@lobehub\/icons-static-svg@1\.107\.0/);
  assert.match(THIRD_PARTY_ICON_ATTRIBUTION, /Copyright \(c\) 2023 LobeHub/);
  const bundledSettingsPath = path.join(rootDir, "mcp", "dist", "settings.html");
  if (fs.existsSync(bundledSettingsPath)) {
    const html = fs.readFileSync(bundledSettingsPath, "utf8");
    assert.match(html, /@lobehub\/icons-static-svg@1\.107\.0/);
    assert.match(html, /Copyright \(c\) 2023 LobeHub/);
  }
});

test("v3.1 cross-engine 30px dot-matrix LED fader: borderless CSS geometry, forced-colors fallback, single-step 0.5 centering, detent alignment, oklab, and light/dark tokens", async () => {
  const css = fs.readFileSync(path.join(rootDir, "mcp", "ui", "settings.css"), "utf8");
  assert.match(css, /--c-accent:\s*#6d28d9;/);
  assert.match(css, /--c-effort-text:\s*var\(--c-accent\);/);
  assert.match(css, /@media\s*\(prefers-color-scheme:\s*dark\)[\s\S]*--c-effort-text:\s*#a78bfa;/);
  assert.match(css, /\[data-theme="dark"\][\s\S]*--c-effort-text:\s*#a78bfa;/);
  assert.match(css, /--c-popover-surface:\s*#12141c;/);
  assert.match(css, /--in-oklab:\s*in oklab;/);
  assert.match(css, /color-mix\(in oklab,/);
  assert.equal(/color-mix\(in srgb,/.test(css), false, "all color-mix calls must use in oklab");
  assert.equal(/#ec4899/i.test(css), false, "flat pink gradient #ec4899 must be removed");
  assert.match(css, /\[popover\]\.model-picker-popover\s*\{[\s\S]*width:\s*min\(368px,\s*calc\(100vw - 24px\)\);/);
  assert.match(
    css,
    /\.effort-capsule-wrap\s*\{[\s\S]*--slider-visual-ratio:\s*var\(--slider-ratio\);[\s\S]*--slider-fill-stop:\s*calc\(10px \+ \(100% - 20px\) \* var\(--slider-visual-ratio\)\);[\s\S]*border:\s*0;[\s\S]*box-sizing:\s*border-box;[\s\S]*block-size:\s*30px;[\s\S]*box-shadow:\s*[\s\S]*inset 0 0 0 1px/
  );
  assert.match(css, /\.effort-capsule-wrap\.is-single-step\s*\{[\s\S]*--slider-ratio:\s*0\.5;[\s\S]*--slider-visual-ratio:\s*0\.5;/);
  assert.match(css, /\.effort-pixel-canvas\s*\{[\s\S]*inline-size:\s*100%;[\s\S]*block-size:\s*100%;/);
  assert.match(css, /\.effort-capsule-wrap\[data-canvas-ready="1"\]\s+\.effort-capsule-dots\s*\{[\s\S]*opacity:\s*0;/);
  assert.match(css, /\.effort-capsule-knob\s*\{[\s\S]*inline-size:\s*16px;[\s\S]*block-size:\s*24px;[\s\S]*margin-inline-start:\s*-8px;[\s\S]*margin-block-start:\s*-12px;/);
  assert.match(css, /\.effort-knob-led\s*\{[\s\S]*inline-size:\s*4px;[\s\S]*block-size:\s*4px;/);
  assert.match(css, /input\[type="range"\]\.effort-range-slider\s*\{[\s\S]*--slider-track-size:\s*30px;[\s\S]*--slider-thumb-inline:\s*20px;[\s\S]*--slider-thumb-block:\s*24px;[\s\S]*block-size:\s*30px;[\s\S]*box-sizing:\s*border-box;[\s\S]*padding-inline:\s*0;/);
  assert.match(css, /::-webkit-slider-runnable-track\s*\{[\s\S]*padding:\s*0;/);
  assert.match(css, /::-moz-range-track\s*\{[\s\S]*padding:\s*0;/);
  assert.equal(/\.picker-slider-ticks?\b/.test(css), false, "redundant tick CSS must be removed");
  assert.equal(/::-webkit-slider-[a-z-]+,\s*[^{]*::-moz-range-/.test(css), false);
  assert.equal(/::(?:webkit-slider|moz-range)-[a-z-]+::(?:before|after)/.test(css), false);

  // Deleted Prism classes must not linger in CSS
  for (const stale of [
    "\\.effort-capsule-fill\\b",
    "\\.effort-capsule-energy\\b",
    "\\.effort-capsule-stars\\b",
    "\\.effort-star\\b",
    "\\.effort-capsule-sweep\\b",
    "\\.effort-claude-canvas\\b",
    "\\.effort-knob-notch\\b",
    "data-slider-skin"
  ]) {
    assert.equal(new RegExp(stale).test(css), false, `stale Prism selector must be removed: ${stale}`);
  }

  // Explicit @media (forced-colors: active) borderless fallback with system colors
  const forcedBlock = css.match(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*)\}\s*$/)?.[1] || "";
  assert.ok(forcedBlock, "CSS must define @media (forced-colors: active) block");
  assert.match(forcedBlock, /\.effort-pixel-canvas\s*\{\s*display:\s*none;/);
  assert.match(forcedBlock, /\.effort-capsule-wrap\[data-canvas-ready="1"\]\s+\.effort-capsule-dots\s*\{\s*opacity:\s*1;/);
  assert.match(forcedBlock, /\.effort-capsule-wrap[\s\S]*border:\s*0;[\s\S]*outline:\s*1px solid CanvasText;[\s\S]*outline-offset:\s*-1px;[\s\S]*box-shadow:\s*none;[\s\S]*background:\s*Canvas;/);
  assert.match(forcedBlock, /\.effort-capsule-dot\s*\{[\s\S]*CanvasText/);
  assert.match(forcedBlock, /\.effort-capsule-dot\.is-filled\s*\{[\s\S]*Highlight/);
  assert.match(forcedBlock, /\.effort-capsule-knob[\s\S]*ButtonFace[\s\S]*ButtonText/);
  assert.match(forcedBlock, /\.effort-knob-led[\s\S]*Highlight/);
  assert.match(forcedBlock, /effort-range-slider:focus-visible\s*\{[\s\S]*2px solid Highlight;/);

  // Verify single-step slider renders .is-single-step and 50% detent dot
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const payload = makeRichSettingsPayload();
  payload.codexCatalog.providers[0].models[0].efforts = ["high"];
  payload.codexCatalog.providers[0].models[0].effort = "high";
  payload.settings.codexOverrides.plan = { provider: "chatgpt", model: "sol", effort: "high" };
  const singlePayload = structuredClone(payload);
  singlePayload.swarmCatalog.models = [
    { id: "inherit", label: "跟随主模型", kind: "inherit", group: "默认" },
    {
      id: "solo-high",
      label: "Solo High",
      kind: "native_swarm",
      familyId: "solo",
      familyLabel: "Solo",
      effort: "high",
      supportedEfforts: ["high"]
    }
  ];
  singlePayload.settings.swarm = { workerModel: "solo-high", workerEffort: "follow" };

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: structuredClone(singlePayload) };
      return { structuredContent: {} };
    }
  };
  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  const codingPop = rootEl.querySelector("#cc-picker-coding");
  assert.equal(codingPop.querySelector(".picker-slider-ticks"), null);
  assert.ok(codingPop.querySelector(".picker-header"));
  assert.ok(codingPop.querySelector(".picker-refresh-btn"));
  const wrap = codingPop.querySelector(".effort-capsule-wrap");
  assert.match(wrap.className, /\bis-single-step\b/);
  assert.equal(wrap.style.getPropertyValue("--slider-visual-ratio"), "0.500000");
  const dots = wrap.querySelectorAll(".effort-capsule-dot");
  assert.equal(dots.length, 1);
  assert.equal(dots[0].style.getPropertyValue("left"), "50%");

  // Multi-step Step 3 slider dots align at 10px and 100%-10px
  const planDots = rootEl.querySelector("#cc-picker-plan").querySelectorAll(".effort-capsule-dot");
  assert.equal(planDots[0].style.getPropertyValue("left"), "calc(10px + (100% - 20px) * 0)");
  assert.equal(planDots.at(-1).style.getPropertyValue("left"), "calc(10px + (100% - 20px) * 1)");
  renderFn.dispose();
  ctrl.dispose();
});

test("v2.2.0 shared resolveTargetNativeFamilyEffort: unselected family inline preview matches click target", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const saveCalls = [];
  const payload = makeRichSettingsPayload({ workerModel: "gemini-helium-xhigh" });
  payload.swarmCatalog.models = [
    { id: "inherit", label: "跟随主模型", kind: "inherit", group: "默认" },
    {
      id: "gemini-helium-high",
      label: "gemini-helium-high",
      kind: "native_swarm",
      familyId: "gemini-helium",
      familyLabel: "Gemini Helium",
      effort: "high",
      supportedEfforts: ["low", "medium", "high", "xhigh"]
    },
    {
      id: "gemini-helium-xhigh",
      label: "gemini-helium-xhigh",
      kind: "native_swarm",
      familyId: "gemini-helium",
      familyLabel: "Gemini Helium",
      effort: "xhigh",
      supportedEfforts: ["low", "medium", "high", "xhigh"]
    },
    {
      id: "gemini-carbon-low",
      label: "gemini-carbon-low",
      kind: "native_swarm",
      familyId: "gemini-carbon",
      familyLabel: "Gemini Carbon",
      effort: "low",
      supportedEfforts: ["low", "medium", "high"]
    },
    {
      id: "gemini-carbon-high",
      label: "gemini-carbon-high",
      kind: "native_swarm",
      familyId: "gemini-carbon",
      familyLabel: "Gemini Carbon",
      effort: "high",
      supportedEfforts: ["low", "medium", "high"]
    }
  ];

  const carbonEntries = payload.swarmCatalog.models.filter((m) => m.familyId === "gemini-carbon");
  assert.equal(
    resolveTargetNativeFamilyEffort(carbonEntries, "gemini-helium-xhigh", "follow", payload.swarmCatalog.models),
    "high"
  );

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: structuredClone(payload) };
      if (req.name === "workflow_app_save_settings") {
        saveCalls.push(structuredClone(req.arguments));
        return { structuredContent: structuredClone(payload) };
      }
      return { structuredContent: {} };
    }
  };
  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  const codingPop = rootEl.querySelector("#cc-picker-coding");
  const heliumRow = codingPop.querySelector('[data-picker-value="family:gemini-helium"]');
  const carbonRow = codingPop.querySelector('[data-picker-value="family:gemini-carbon"]');
  assert.equal(heliumRow.querySelector(".picker-option-effort").textContent, "XHigh");
  assert.equal(carbonRow.querySelector(".picker-option-effort").textContent, "High");

  await ctrl.selectSwarmPreset("family:gemini-carbon");
  assert.deepEqual(saveCalls.at(-1).swarm, { workerModel: "gemini-carbon-high", workerEffort: "follow" });
  ctrl.dispose();
});

test("v2.4.0 Right Panel pure empty state, zero switcher popover, native toggleConversation/toggleAuxPane linkages, and luminance theme sync", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;

  try {
    const convA = "11111111-1111-4111-8111-111111111111";
    const childConv = "22222222-2222-4222-8222-222222222222";
    const openedConvs = [];
    const openedAuxFiles = [];
    let liveConv = "";
    let hasWf = false;

    const richSnap = makeSnapshot({ convId: convA, etag: "etag-link" });
    richSnap.agents[0].conversationId = childConv;
    richSnap.agents[0].canOpenConversation = true;
    richSnap.reviews = [
      {
        key: "plan-r1",
        mode: "plan",
        round: 1,
        verdict: "PASS",
        path: "C:/repo/workflow/reviews/plan-round-1.md",
        shortPath: "reviews/plan-round-1.md",
        updatedAt: "2026-12-20T01:00:00.000Z",
        meta: {},
        leadSummary: "OK",
        findings: [],
        cleanBody: "Approved"
      }
    ];

    const rootEl = doc.createElement("div");
    let renderFn = () => {};
    const ctrl = createPanelController({
      transport: makeTransport({
        getConversationId: () => liveConv,
        fetchSnapshot: async ({ conversationId }) =>
          hasWf
            ? richSnap
            : { conversationId, hasWorkflow: false, reason: "no_workflow", etag: "etag-empty" },
        fetchAgentDetail: async ({ conversationId, agentId }) => ({
          conversationId,
          agentId,
          prompt: "Work",
          latestOutput: "Done",
          steps: [],
          codexJob: null,
          fileUris: []
        }),
        canOpenConversation: () => true,
        openConversation: async (id) => {
          openedConvs.push(id);
          return { ok: true };
        },
        openAuxPaneFile: async (uri) => {
          openedAuxFiles.push(uri);
          return { ok: true };
        }
      }),
      onRender: () => renderFn(),
      setTimer: () => 1,
      clearTimer: () => {}
    });
    renderFn = createPanelRenderer({ rootEl, controller: ctrl });

    // 1. no_conversation pure empty state — ZERO switcher popover
    ctrl.start();
    assert.ok(rootEl.querySelector(".empty-state-card"));
    assert.equal(rootEl.querySelector("#panel-conv-switcher"), null);
    assert.equal(rootEl.querySelector(".conv-switcher-btn"), null);
    assert.equal(rootEl.querySelector(".conv-select"), null);
    assert.match(rootEl.textContent, /请在对话侧边栏中打开|打开 My Workflow/);

    // 2. no_workflow pure empty state — ZERO switcher popover
    liveConv = convA;
    hasWf = false;
    ctrl.syncConversation();
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(rootEl.querySelector(".empty-state-card"));
    assert.equal(rootEl.querySelector("#panel-conv-switcher"), null);
    assert.equal(rootEl.querySelector(".conv-switcher-btn"), null);
    assert.match(rootEl.textContent, /尚未启动 My Workflow/);

    // 3. Active workflow: non-nested sibling "打开对话" button & native toggleConversation
    hasWf = true;
    await ctrl.refreshSnapshot({ force: true });
    assert.equal(rootEl.querySelector("#panel-conv-switcher"), null);
    const headerWrap = rootEl.querySelector(".agent-header-wrap");
    assert.ok(headerWrap);
    const headerBtn = headerWrap.querySelector(".agent-header");
    const openConvBtn = headerWrap.querySelector(".agent-open-conv-btn");
    assert.ok(headerBtn);
    assert.ok(openConvBtn);
    assert.equal(headerBtn.querySelector(".agent-open-conv-btn"), null, "打开对话 button must not be nested inside .agent-header");
    await openConvBtn.onclick({ stopPropagation() {}, currentTarget: openConvBtn });
    assert.deepEqual(openedConvs, [childConv]);

    // Expanded drawer also exposes "打开对话"
    await ctrl.toggleAgent(richSnap.agents[0].agentId);
    const drawerBtn = rootEl.querySelector(".agent-drawer")?.querySelector(".agent-open-conv-btn");
    assert.ok(drawerBtn);
    await drawerBtn.onclick({ stopPropagation() {}, currentTarget: drawerBtn });
    assert.deepEqual(openedConvs, [childConv, childConv]);

    // 4. Plan & Review file chips invoke toggleAuxPane({ tabType: "fileView", uri })
    ctrl.setTab("plan");
    const planChip = rootEl.querySelector(".doc-meta")?.querySelector(".file-chip");
    assert.ok(planChip);
    await planChip.onclick({ stopPropagation() {}, currentTarget: planChip });
    assert.equal(openedAuxFiles[0], "file:///C:/tmp/workflow/plan.md");

    ctrl.setTab("reviews");
    const reviewChip = rootEl.querySelector(".doc-meta")?.querySelector(".file-chip");
    assert.ok(reviewChip);
    assert.equal(reviewChip.textContent, "reviews/plan-round-1.md");
    await reviewChip.onclick({ stopPropagation() {}, currentTarget: reviewChip });
    assert.equal(openedAuxFiles[1], "file:///C:/repo/workflow/reviews/plan-round-1.md");

    // 5. Luminance theme synchronization from Sidecar --background token (rgb, color(srgb), fallback)
    const themeDoc = { documentElement: { dataset: {} } };
    let currentBg = "rgb(18, 18, 22)";
    let prefersDark = false;
    const makeThemeWin = () => ({
      getComputedStyle: () => ({ getPropertyValue: (k) => (k === "--background" ? currentBg : "") }),
      matchMedia: () => ({ matches: prefersDark })
    });
    assert.equal(syncSidecarTheme(themeDoc, makeThemeWin()), "dark");
    assert.equal(themeDoc.documentElement.dataset.theme, "dark");

    currentBg = "rgb(248, 249, 250)";
    assert.equal(syncSidecarTheme(themeDoc, makeThemeWin()), "light");
    assert.equal(themeDoc.documentElement.dataset.theme, "light");

    currentBg = "color(srgb 0.1 0.12 0.15)";
    assert.equal(syncSidecarTheme(themeDoc, makeThemeWin()), "dark");
    assert.equal(themeDoc.documentElement.dataset.theme, "dark");

    currentBg = "color(srgb 0.95 0.96 0.98)";
    assert.equal(syncSidecarTheme(themeDoc, makeThemeWin()), "light");
    assert.equal(themeDoc.documentElement.dataset.theme, "light");

    currentBg = "";
    prefersDark = true;
    assert.equal(syncSidecarTheme(themeDoc, makeThemeWin()), "dark");
    const appSrc = fs.readFileSync(path.join(rootDir, "mcp", "ui", "app.js"), "utf8");
    assert.match(appSrc, /MutationObserver/);
    assert.match(appSrc, /attributeFilter:\s*\["style"\]/);

    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v2.2.0 R1 inline effort labels match effective inherited review effort and preserved coding workerEffort", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const payload = makeRichSettingsPayload({
    workerModel: "provider:deepseek/ds-v4",
    planProvider: "chatgpt",
    planModel: "sol",
    planEffort: "follow"
  });
  payload.settings.swarm.workerEffort = "low";
  payload.codexCatalog.defaultEffort = "low";
  payload.codexCatalog.configuredDefaultEffort = "low";
  payload.codexCatalog.providers[0].models[0].effort = "high";
  payload.codexCatalog.providers[1].models = [
    { id: "deepseek-v4-pro", alias: "ds-v4", efforts: ["low", "high", "max"], effort: "high" },
    { id: "deepseek-r1", alias: "ds-r1", efforts: ["low", "high"], effort: "high" }
  ];
  payload.resolvedPreview.plan.effort = "low";
  payload.swarmCatalog.models.push(
    {
      id: "provider:deepseek/ds-v4",
      label: "DeepSeek / ds-v4",
      group: "外部线路 · DeepSeek",
      kind: "external_provider",
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      modelId: "deepseek-v4-pro",
      modelAlias: "ds-v4",
      efforts: ["low", "high", "max"],
      supportedEfforts: ["low", "high", "max"],
      effort: "high"
    },
    {
      id: "provider:deepseek/ds-r1",
      label: "DeepSeek / ds-r1",
      group: "外部线路 · DeepSeek",
      kind: "external_provider",
      providerId: "deepseek",
      providerLabel: "DeepSeek",
      modelId: "deepseek-r1",
      modelAlias: "ds-r1",
      efforts: ["low", "high"],
      supportedEfforts: ["low", "high"],
      effort: "high"
    }
  );

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings" || req.name === "workflow_app_save_settings") {
        return { structuredContent: structuredClone(payload) };
      }
      return { structuredContent: {} };
    }
  };
  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // Selected ChatGPT review row must show inherited "Low" (not catalog model default "High")
  const selectedPlanRow = rootEl.querySelector('[data-focus-key="codex:plan:opt:chatgpt:sol"]');
  assert.equal(selectedPlanRow.querySelector(".picker-option-effort").textContent, "Low");

  // Unselected external coding model supporting current workerEffort="low" must preview "Low"
  const unselectedExtRow = rootEl.querySelector('[data-focus-key="swarm:opt:ext:deepseek/deepseek-r1"]');
  assert.equal(unselectedExtRow.querySelector(".picker-option-effort").textContent, "Low");
  ctrl.dispose();
});

// ---------- v3.1 Original Dot-Matrix LED Fader & Settings Lifecycle Tests ----------

function hexLuminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(hexA, hexB) {
  const l1 = hexLuminance(hexA);
  const l2 = hexLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function makePathAwareCanvasCtx() {
  let clears = 0;
  let subpathsSinceBeginPath = 0;
  let lastBeginPathActive = false;
  let beginPathCount = 0;
  let roundRectCount = 0;
  let fillCount = 0;
  let fillRectCount = 0;
  const fills = [];
  const ctx = {
    fillStyle: "",
    setTransform() {},
    clearRect() {
      clears += 1;
    },
    beginPath() {
      beginPathCount += 1;
      subpathsSinceBeginPath = 0;
      lastBeginPathActive = true;
    },
    roundRect(x, y, w, h, r) {
      assert.equal(lastBeginPathActive, true, "roundRect() must follow beginPath()");
      roundRectCount += 1;
      subpathsSinceBeginPath += 1;
      ctx._lastRect = { x, y, w, h, r };
    },
    fill() {
      assert.equal(subpathsSinceBeginPath, 1, "each rounded cell must isolate exactly 1 subpath per fill()");
      fillCount += 1;
      fills.push({ ...ctx._lastRect, fillStyle: ctx.fillStyle, method: "roundRect" });
      lastBeginPathActive = false;
    },
    fillRect(x, y, w, h) {
      fillRectCount += 1;
      fills.push({ x, y, w, h, r: 0, fillStyle: ctx.fillStyle, method: "fillRect" });
    }
  };
  return {
    ctx,
    getClears: () => clears,
    getCounts: () => ({ beginPathCount, roundRectCount, fillCount, fillRectCount }),
    getFills: () => fills,
    resetFills: () => {
      fills.length = 0;
      beginPathCount = 0;
      roundRectCount = 0;
      fillCount = 0;
      fillRectCount = 0;
    }
  };
}

test("v3.1 slider-engine pure math: 5-vendor WCAG contrast, 2/3 hysteresis, path-isolated roundRect, and detent tick counts at 320px/328px", () => {
  assert.equal(SLIDER_TRACK_HEIGHT_PX, 30);
  assert.equal(SLIDER_KNOB_INSET_PX, 10);

  // Canonical 5-vendor mapping (zero unreachable antigravity branch)
  assert.deepEqual(Object.keys(SLIDER_VENDOR_PALETTES).sort(), [
    "claude",
    "custom",
    "deepseek",
    "gemini",
    "openai"
  ]);
  assert.equal(resolveSliderVendor("gemini"), "gemini");
  assert.equal(resolveSliderVendor("orchestrator"), "gemini");
  assert.equal(resolveSliderVendor("claude"), "claude");
  assert.equal(resolveSliderVendor("openai"), "openai");
  assert.equal(resolveSliderVendor("deepseek"), "deepseek");
  for (const fallbackKey of ["openrouter", "custom", "follow", "warn", "", null]) {
    assert.equal(resolveSliderVendor(fallbackKey), "custom");
  }
  assert.throws(() => getSliderVendorPalette("bogus", true), TypeError, "invalid internal vendor key must fail fast");

  // Every canonical vendor text color meets WCAG AA >= 4.5:1 on both dark (#16181d) and light (#f6f7fb)
  for (const vendor of Object.keys(SLIDER_VENDOR_PALETTES)) {
    const darkPal = getSliderVendorPalette(vendor, true);
    const lightPal = getSliderVendorPalette(vendor, false);
    assert.ok(contrastRatio(darkPal.text, "#16181d") >= 4.5, `${vendor} dark text must meet 4.5:1`);
    assert.ok(contrastRatio(lightPal.text, "#f6f7fb") >= 4.5, `${vendor} light text must meet 4.5:1`);
    assert.deepEqual(computeEffortValueStyle(vendor, true), { color: darkPal.text, glowColor: darkPal.glow });
    assert.deepEqual(computeEffortValueStyle(vendor, false), { color: lightPal.text, glowColor: lightPal.glow });
  }

  assert.equal(ratioFromIndex(0, 1), 0.5);
  assert.equal(ratioFromIndex(2, 5), 0.5);
  assert.equal(indexFromRatio(0.49, 3), 1);
  assert.equal(knobTranslateXPx(0, 300), 10);
  assert.equal(knobTranslateXPx(0.5, 300), 150);
  assert.equal(knobTranslateXPx(1, 300), 290);

  // effortVisualState active flags
  assert.deepEqual(effortVisualState(0, false), { ratio: 0, energy: 0, energyActive: 0 });
  assert.equal(effortVisualState(0.5, false).energyActive, 1);
  assert.equal(effortVisualState(0, true).energyActive, 1);

  // Non-overlapping Schmitt trigger hysteresis for count=3 (step=0.5)
  assert.equal(hysteresisIndex(0, 0.25, 3), 0);
  assert.equal(hysteresisIndex(1, 0.25, 3), 1);
  assert.equal(hysteresisIndex(0, 0.34, 3), 1);
  assert.equal(hysteresisIndex(1, 0.16, 3), 0);
  assert.equal(hysteresisIndex(0, 0.99, 5), 4);
  assert.equal(hysteresisIndex(4, 0.01, 5), 0);

  // Catch-up motion settles monotonically within ~100ms
  let cur = 0;
  let steps = 0;
  let done = false;
  while (!done && steps < 20) {
    const next = stepCatchupMotion(cur, 1, 0.016);
    assert.ok(next.value >= cur && next.value <= 1);
    cur = next.value;
    done = next.done;
    steps += 1;
  }
  assert.equal(done, true);
  assert.equal(cur, 1);

  // Path-isolated roundRect + fill across colors & 2 consecutive frames on same context
  const rec = makePathAwareCanvasCtx();
  const layout328 = computeDotMatrixLayout(328, 30, 6, false);
  const expectedCells328 = layout328.rows * layout328.cols;
  paintDotMatrixSliderFrame(rec.ctx, {
    width: 328,
    height: 30,
    ratio: 0.65,
    detentCount: 6,
    isSingleStep: false,
    vendor: "claude",
    isDark: true
  });
  const frame1 = rec.getFills().slice();
  assert.equal(frame1.length, expectedCells328);
  assert.deepEqual(rec.getCounts(), {
    beginPathCount: expectedCells328,
    roundRectCount: expectedCells328,
    fillCount: expectedCells328,
    fillRectCount: 0
  });
  assert.ok(new Set(frame1.map((f) => f.fillStyle)).size >= 4, "frame must mix bright/main/dim/unlit/tick colors");

  rec.resetFills();
  paintDotMatrixSliderFrame(rec.ctx, {
    width: 328,
    height: 30,
    ratio: 0.65,
    detentCount: 6,
    isSingleStep: false,
    vendor: "claude",
    isDark: true
  });
  assert.equal(rec.getClears(), 2);
  assert.deepEqual(rec.getCounts(), {
    beginPathCount: expectedCells328,
    roundRectCount: expectedCells328,
    fillCount: expectedCells328,
    fillRectCount: 0
  });
  assert.deepEqual(rec.getFills(), frame1, "2nd frame on same context must be deterministic and leak-free");

  // Fallback fillRect works when roundRect is absent
  let fallbackRects = 0;
  paintDotMatrixSliderFrame(
    { clearRect() {}, fillRect() { fallbackRects += 1; }, fillStyle: "" },
    { width: 320, height: 30, ratio: 0.5, detentCount: 4, isSingleStep: false, vendor: "gemini", isDark: false }
  );
  assert.ok(fallbackRects >= 200);

  // Deterministic detent-to-column mapping & unlit tick counts at 320px and 328px for 4-step and 6-step
  for (const width of [320, 328]) {
    for (const detentCount of [4, 6]) {
      const layout = computeDotMatrixLayout(width, 30, detentCount, false);
      const expectedCols = layout.detentXs.map((dx) =>
        Math.max(0, Math.min(layout.cols - 1, Math.floor((dx - layout.startX - layout.cell / 2) / layout.pitch + 0.5 - 1e-9)))
      );
      assert.deepEqual(layout.detentCols, expectedCols, `w=${width} d=${detentCount} detentCols must match exact nearest columns`);

      for (const isDark of [true, false]) {
        const unlitColor = isDark ? "rgba(255, 255, 255, 0.085)" : "rgba(15, 23, 42, 0.085)";
        const tickColor = isDark ? "rgba(255, 255, 255, 0.24)" : "rgba(15, 23, 42, 0.24)";
        for (const ratio of [0, 0.5, 1]) {
          const rMock = makePathAwareCanvasCtx();
          paintDotMatrixSliderFrame(rMock.ctx, {
            width,
            height: 30,
            ratio,
            detentCount,
            isSingleStep: false,
            vendor: "openai",
            isDark
          });
          const allFills = rMock.getFills();
          const tickFills = allFills.filter((f) => f.fillStyle === tickColor);
          if (ratio === 0) {
            assert.equal(tickFills.length, detentCount * 2, `w=${width} d=${detentCount} r=0 must paint all unlit ticks`);
            const tickCols = [...new Set(tickFills.map((f) => Math.round((f.x - layout.startX) / layout.pitch)))].sort((a, b) => a - b);
            assert.deepEqual(tickCols, expectedCols, `w=${width} d=${detentCount} r=0 ticks must land on exact nearest columns`);
          } else if (ratio === 1) {
            assert.equal(tickFills.length, 0, `w=${width} d=${detentCount} r=1 must paint 0 unlit ticks`);
            const neutralCount = allFills.filter((f) => f.fillStyle === unlitColor).length;
            assert.equal(neutralCount, 0, `w=${width} d=${detentCount} r=1 must illuminate every cell with zero neutral cells`);
          } else {
            const knobX = knobTranslateXPx(ratio, width, SLIDER_KNOB_INSET_PX);
            const expectedUnlitCols = expectedCols.filter(
              (col) => layout.startX + col * layout.pitch + layout.cell / 2 > knobX
            );
            assert.equal(
              tickFills.length,
              expectedUnlitCols.length * 2,
              `w=${width} d=${detentCount} r=0.5 must paint only remaining unlit ticks`
            );
            const tickCols = [...new Set(tickFills.map((f) => Math.round((f.x - layout.startX) / layout.pitch)))].sort((a, b) => a - b);
            assert.deepEqual(tickCols, expectedUnlitCols, `w=${width} d=${detentCount} r=0.5 ticks must land on exact unlit columns`);
          }
        }
      }
    }
  }
});

test("v3.1 unified dot-matrix canvas, 3-LED knob, zero idle rAF, bounded 1-shot layout retry, and contextlost/contextrestored recovery", async () => {
  const doc = createMockDocument();
  doc.documentElement = doc.createElement("html");
  const rootEl = doc.createElement("div");
  let rafSeq = 0;
  const rafCallbacks = new Map();
  let clearRectCount = 0;
  const resizeListeners = new Set();
  const themeObservers = new Set();
  let rectWidth = 320;
  let rectHeight = 30;

  doc.defaultView = {
    devicePixelRatio: 2,
    requestAnimationFrame(cb) {
      const id = ++rafSeq;
      rafCallbacks.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafCallbacks.delete(id);
    },
    ResizeObserver: class {
      constructor(cb) {
        this._cb = cb;
      }
      observe() {
        resizeListeners.add(this._cb);
      }
      disconnect() {
        resizeListeners.delete(this._cb);
      }
    },
    MutationObserver: class {
      constructor(cb) {
        this._cb = cb;
      }
      observe() {
        themeObservers.add(this._cb);
      }
      disconnect() {
        themeObservers.delete(this._cb);
      }
    },
    matchMedia(q) {
      return {
        matches: q.includes("dark"),
        addEventListener() {},
        removeEventListener() {}
      };
    }
  };

  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const node = origCreate(tag);
    if (tag === "canvas") {
      node.getContext = () => ({
        setTransform() {},
        clearRect() {
          clearRectCount += 1;
        },
        beginPath() {},
        roundRect() {},
        fill() {},
        fillRect() {}
      });
    } else if (tag === "div") {
      node.getBoundingClientRect = () => ({ left: 0, top: 0, width: rectWidth, height: rectHeight });
    }
    return node;
  };

  let payload = makeRichSettingsPayload({ workerModel: "claude-opus-5-5-high" });
  payload.codexCatalog.providers.push({
    id: "my-relay",
    label: "My Relay",
    aliases: [],
    auth: "api_key",
    engine: "native_http_chat",
    baseUrl: "https://relay.example.test/v1",
    wireApi: "chat",
    keyConfigured: true,
    maskedKey: "sk-••••test",
    models: [
      { id: "custom-thinker", alias: "ct", efforts: ["low", "high"], effort: "high" }
    ]
  });
  payload.swarmCatalog.models = [
    { id: "inherit", label: "跟随主模型", kind: "inherit", group: "默认" },
    {
      id: "gemini-helium-high",
      label: "gemini-helium-high",
      kind: "native_swarm",
      familyId: "gemini-helium",
      familyLabel: "Gemini Helium",
      effort: "high",
      supportedEfforts: ["low", "medium", "high", "xhigh"]
    },
    {
      id: "claude-opus-5-5-low",
      label: "claude-opus-5-5-low",
      kind: "native_swarm",
      familyId: "claude-opus-5-5",
      familyLabel: "Claude Opus 5.5",
      effort: "low",
      supportedEfforts: ["low", "medium", "high"]
    },
    {
      id: "claude-opus-5-5-high",
      label: "claude-opus-5-5-high",
      kind: "native_swarm",
      familyId: "claude-opus-5-5",
      familyLabel: "Claude Opus 5.5",
      effort: "high",
      supportedEfforts: ["low", "medium", "high"]
    }
  ];

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings" || req.name === "workflow_app_save_settings") {
        return { structuredContent: structuredClone(payload) };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // Stage identity accent classes present on Step 3/4/5 cards
  assert.match(rootEl.querySelector("#stage-card-plan").className, /\bstage-plan\b/);
  assert.match(rootEl.querySelector("#stage-card-coding").className, /\bstage-coding\b/);
  assert.match(rootEl.querySelector("#stage-card-code").className, /\bstage-code\b/);

  // Step 3 (ChatGPT) -> unified pixel canvas + 3 micro-LEDs + openai vendor
  const planWrap = rootEl.querySelector("#cc-picker-plan").querySelector(".effort-capsule-wrap");
  assert.equal(planWrap.getAttribute("data-slider-vendor"), "openai");
  assert.ok(planWrap.querySelector(".effort-pixel-canvas"));
  assert.equal(planWrap.querySelectorAll(".effort-knob-led").length, 3);
  assert.equal(planWrap.querySelectorAll(".effort-star").length, 0);
  assert.equal(planWrap.querySelector(".effort-claude-canvas"), null);

  // Step 4 (Claude Opus 5.5) -> unified pixel canvas + 3 micro-LEDs + claude vendor, idle while closed
  const codingPop = rootEl.querySelector("#cc-picker-coding");
  const codingWrap = codingPop.querySelector(".effort-capsule-wrap");
  assert.equal(codingWrap.getAttribute("data-slider-vendor"), "claude");
  const codingCanvas = codingWrap.querySelector(".effort-pixel-canvas");
  assert.ok(codingCanvas);
  assert.equal(codingWrap.querySelectorAll(".effort-knob-led").length, 3);
  assert.equal(clearRectCount, 0, "Canvas must stay idle while popover is closed");
  assert.equal(rafCallbacks.size, 0, "Zero rAF scheduled while popover is closed");

  // Direct popover open paints ONCE, sets DPR 2x backing store & data-canvas-ready="1", schedules ZERO idle rAF
  codingPop._popoverOpen = true;
  codingPop.ontoggle({ currentTarget: codingPop, newState: "open" });
  assert.equal(clearRectCount, 1);
  assert.equal(codingCanvas.width, 640);
  assert.equal(codingCanvas.height, 60);
  assert.equal(codingCanvas.style.getPropertyValue("width"), "320px");
  assert.equal(codingCanvas.style.getPropertyValue("height"), "30px");
  assert.equal(codingWrap.getAttribute("data-canvas-ready"), "1");
  assert.equal(rafCallbacks.size, 0, "Open dot-matrix fader must NOT run an idle rAF loop");

  // Repeated open-popover rerenders still leave zero idle rAFs
  renderFn();
  renderFn();
  assert.equal(rafCallbacks.size, 0);

  // Ordinary natural settlement on an open slider leaves zero idle rAFs
  const liveCodingPop = rootEl.querySelector("#cc-picker-coding");
  liveCodingPop._popoverOpen = true;
  liveCodingPop.ontoggle({ currentTarget: liveCodingPop, newState: "open" });
  const settleInput = liveCodingPop.querySelector(".effort-range-slider");
  settleInput.setPointerCapture = () => {};
  settleInput.hasPointerCapture = () => true;
  settleInput.releasePointerCapture = () => {};
  settleInput.onpointerdown({
    pointerId: 7,
    pointerType: "mouse",
    button: 0,
    clientX: 10,
    preventDefault() {}
  });
  settleInput.onpointerup({
    pointerId: 7,
    pointerType: "mouse",
    button: 0,
    clientX: 10,
    preventDefault() {}
  });
  assert.ok(rafCallbacks.size > 0, "Natural pointer tap must schedule a settlement rAF");
  let settleTs = 16;
  let settleTicks = 0;
  while (rafCallbacks.size > 0 && settleTicks < 40) {
    settleTicks += 1;
    settleTs += 16;
    for (const [id, cb] of Array.from(rafCallbacks.entries())) {
      rafCallbacks.delete(id);
      cb(settleTs);
    }
  }
  assert.ok(settleTicks > 0, "Settlement loop must advance at least 1 rAF tick");
  assert.equal(rafCallbacks.size, 0, "Ordinary pointer settlement must not restart an idle rAF loop");
  await new Promise((r) => setTimeout(r, 0));

  // Verify gemini, deepseek, and custom vendors in DOM
  payload.settings.swarm.workerModel = "gemini-helium-high";
  await ctrl.loadSettings({ silent: true });
  assert.equal(
    rootEl.querySelector("#cc-picker-coding").querySelector(".effort-capsule-wrap").getAttribute("data-slider-vendor"),
    "gemini"
  );
  ctrl.state.draftSettings.codexOverrides.plan = { provider: "deepseek", model: "follow", effort: "follow" };
  renderFn();
  assert.equal(
    rootEl.querySelector("#cc-picker-plan").querySelector(".effort-capsule-wrap").getAttribute("data-slider-vendor"),
    "deepseek"
  );
  ctrl.state.draftSettings.codexOverrides.plan = { provider: "my-relay", model: "ct", effort: "high" };
  renderFn();
  assert.equal(
    rootEl.querySelector("#cc-picker-plan").querySelector(".effort-capsule-wrap").getAttribute("data-slider-vendor"),
    "custom"
  );

  // Context-loss recovery: uncanceled event, suspended interim paint, restore on contextrestored, detach on dispose
  const activePop = rootEl.querySelector("#cc-picker-coding");
  const activeWrap = activePop.querySelector(".effort-capsule-wrap");
  const activeCanvas = activeWrap.querySelector(".effort-pixel-canvas");
  activePop._popoverOpen = true;
  activePop.ontoggle({ currentTarget: activePop, newState: "open" });
  assert.equal(activeWrap.getAttribute("data-canvas-ready"), "1");
  assert.ok(themeObservers.size > 0, "MutationObserver must be registered on doc.documentElement");

  const beforeLostClears = clearRectCount;
  const lostEv = {
    type: "contextlost",
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    }
  };
  activeCanvas.dispatchEvent(lostEv);
  assert.equal(lostEv.defaultPrevented, false, "contextlost must NOT call preventDefault() so Chromium auto-restores");
  assert.equal(activeWrap.getAttribute("data-canvas-ready"), null);

  // Interim theme mutation AND slider input while lost must NOT paint or re-set data-canvas-ready
  doc.documentElement.setAttribute("data-theme", "light");
  for (const fn of themeObservers) fn();
  const lostInput = activeWrap.querySelector(".effort-range-slider");
  lostInput.value = "1";
  lostInput.oninput({ target: lostInput });
  assert.equal(clearRectCount, beforeLostClears, "Painting must stay suspended while context is lost");
  assert.equal(activeWrap.getAttribute("data-canvas-ready"), null);

  // contextrestored repaints immediately and restores data-canvas-ready="1"
  activeCanvas.dispatchEvent({ type: "contextrestored" });
  assert.equal(clearRectCount, beforeLostClears + 1);
  assert.equal(activeWrap.getAttribute("data-canvas-ready"), "1");

  // Bounded 1-shot layout retry: (a) persistent 0x0 schedules at most 1 retry rAF then stops
  rectWidth = 0;
  rectHeight = 0;
  activePop._popoverOpen = false;
  activePop.ontoggle({ currentTarget: activePop, newState: "closed" });
  activeWrap.removeAttribute("data-canvas-ready");
  activePop._popoverOpen = true;
  activePop.ontoggle({ currentTarget: activePop, newState: "open" });
  assert.equal(rafCallbacks.size, 1, "First 0x0 open schedules 1 retry rAF");
  for (const [id, cb] of Array.from(rafCallbacks.entries())) {
    rafCallbacks.delete(id);
    cb(16);
  }
  assert.equal(rafCallbacks.size, 0, "Persistent 0x0 must stop after 1 retry rAF");
  assert.equal(activeWrap.getAttribute("data-canvas-ready"), null);

  // (b) Resize before retry fires cancels pending retry rAF and paints immediately
  activePop._popoverOpen = false;
  activePop.ontoggle({ currentTarget: activePop, newState: "closed" });
  activePop._popoverOpen = true;
  activePop.ontoggle({ currentTarget: activePop, newState: "open" });
  assert.equal(rafCallbacks.size, 1);
  rectWidth = 320;
  rectHeight = 30;
  for (const fn of resizeListeners) fn();
  assert.equal(rafCallbacks.size, 0, "Resize before retry must cancel pending retry rAF");
  assert.equal(activeWrap.getAttribute("data-canvas-ready"), "1");

  // (c) Close before retry fires cancels pending retry rAF
  rectWidth = 0;
  rectHeight = 0;
  activePop._popoverOpen = false;
  activePop.ontoggle({ currentTarget: activePop, newState: "closed" });
  activePop._popoverOpen = true;
  activePop.ontoggle({ currentTarget: activePop, newState: "open" });
  assert.equal(rafCallbacks.size, 1);
  activePop._popoverOpen = false;
  activePop.ontoggle({ currentTarget: activePop, newState: "closed" });
  assert.equal(rafCallbacks.size, 0, "Closing popover must cancel pending retry rAF");

  // dispose() detaches both contextlost and contextrestored listeners
  renderFn.dispose();
  assert.equal((activeCanvas._listeners.get("contextlost") || []).length, 0);
  assert.equal((activeCanvas._listeners.get("contextrestored") || []).length, 0);
  ctrl.dispose();
});

test("v2.3.0 custom pointer state machine: single pointerId, lostpointercapture ignored in settling, zero-delta End, interrupted redrag (0->3->0->cancel & 0->3->tab-switch), activeProvider binding invalidation, deadline feedback, and safe dispose()", async () => {
  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const saveArgs = [];
  let rafSeq = 0;
  const rafQueue = new Map();
  let fakeNow = 1000;

  doc.defaultView = {
    devicePixelRatio: 1,
    requestAnimationFrame(cb) {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    }
  };
  const origPerfNow = performance.now.bind(performance);
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const node = origCreate(tag);
    if (tag === "div") {
      node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 328, height: 30 });
    }
    if (tag === "input") {
      const captured = new Set();
      node.setPointerCapture = (id) => captured.add(id);
      node.hasPointerCapture = (id) => captured.has(id);
      node.releasePointerCapture = (id) => captured.delete(id);
    }
    return node;
  };

  function flushAllRafs(stepMs = 20, maxTicks = 40) {
    let ticks = 0;
    while (rafQueue.size > 0 && ticks < maxTicks) {
      fakeNow += stepMs;
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(fakeNow);
      ticks += 1;
    }
  }

  let payload = makeRichSettingsPayload({
    planProvider: "follow",
    planModel: "follow",
    planEffort: "follow",
    workerModel: "gemini-helium-low"
  });
  payload.swarmCatalog.models = [
    { id: "inherit", label: "跟随主模型", kind: "inherit", group: "默认" },
    { id: "gemini-helium-low", label: "gemini-helium-low", kind: "native_swarm", familyId: "gemini-helium", familyLabel: "Gemini Helium", effort: "low", supportedEfforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-helium-medium", label: "gemini-helium-medium", kind: "native_swarm", familyId: "gemini-helium", familyLabel: "Gemini Helium", effort: "medium", supportedEfforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-helium-high", label: "gemini-helium-high", kind: "native_swarm", familyId: "gemini-helium", familyLabel: "Gemini Helium", effort: "high", supportedEfforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-helium-xhigh", label: "gemini-helium-xhigh", kind: "native_swarm", familyId: "gemini-helium", familyLabel: "Gemini Helium", effort: "xhigh", supportedEfforts: ["low", "medium", "high", "xhigh"] }
  ];

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: structuredClone(payload) };
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        payload = structuredClone(payload);
        if (req.arguments.swarm) payload.settings.swarm = { ...payload.settings.swarm, ...req.arguments.swarm };
        if (req.arguments.codexOverrides?.plan) {
          payload.settings.codexOverrides.plan = { ...payload.settings.codexOverrides.plan, ...req.arguments.codexOverrides.plan };
        }
        return { structuredContent: structuredClone(payload) };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // Helper: map step ratio (0..1) -> clientX on 328px track (inset 10px, usable 308px)
  const xFor = (ratio) => 10 + ratio * 308;

  // 1. Live binding key uses familyId for Step 4 and resolved activeProvider.id for Step 3
  const codingKeyBefore = computeLiveSliderBindingKey(ctrl.state, "cc-picker-coding");
  assert.match(codingKeyBefore, /^cc-picker-coding\|family:gemini-helium\|/);
  const planKeyChatgpt = computeLiveSliderBindingKey(ctrl.state, "cc-picker-plan");
  assert.match(planKeyChatgpt, /^cc-picker-plan\|rev:follow:chatgpt:follow:/);

  // Open Step 4 popover
  rootEl.querySelector("#cc-picker-coding").showPopover();
  const getCodingSlider = () => rootEl.querySelector("#cc-picker-coding").querySelector(".effort-range-slider");

  // 2. Secondary pointer ignored during drag; lostpointercapture ignored during settling; native change locked out
  let s = getCodingSlider();
  s.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 1, clientX: xFor(0), preventDefault() {} });
  // Secondary pointerId=2 must be ignored
  s.dispatchEvent({ type: "pointermove", pointerId: 2, clientX: xFor(1) });
  assert.equal(s.value, "0");
  // Primary drags to index 3 (xhigh, ratio 0.94 so settle glide is needed to reach 1.0)
  s.dispatchEvent({ type: "pointermove", pointerId: 1, clientX: xFor(0.94) });
  flushAllRafs(16, 2);
  assert.equal(s.value, "3");
  // Native change while dragging must be ignored
  s.dispatchEvent({ type: "change", target: s });
  assert.equal(saveArgs.length, 0);
  // Release -> enters settling (NOT committed yet)
  s.dispatchEvent({ type: "pointerup", pointerId: 1, clientX: xFor(0.94) });
  assert.equal(saveArgs.length, 0);
  // Browser's implicit lostpointercapture after pointerup MUST NOT cancel settling!
  s.dispatchEvent({ type: "lostpointercapture", pointerId: 1 });
  assert.equal(saveArgs.length, 0, "lostpointercapture during settling must not abort or prematurely commit");
  assert.ok(rafQueue.size > 0, "settle rAF must continue gliding after lostpointercapture");

  // 3. Sequence A: 0 -> release 3 (settling) -> re-grab & release 0 (settling) -> re-grab & pointercancel => 0 commits!
  s.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 3, clientX: xFor(0.92), preventDefault() {} });
  s.dispatchEvent({ type: "pointermove", pointerId: 3, clientX: xFor(0.06) });
  flushAllRafs(16, 2);
  s.dispatchEvent({ type: "pointerup", pointerId: 3, clientX: xFor(0.06) }); // settling toward 0!
  s.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 4, clientX: xFor(0.5), preventDefault() {} });
  s.dispatchEvent({ type: "pointercancel", pointerId: 4 });
  assert.equal(saveArgs.length, 0, "0->release 3->release 0->regrab & cancel must commit 0 times");

  // 4. Sequence B: 0 -> release 3 (settling) -> re-grab & tab-switch => commits 3 ONCE!
  s = getCodingSlider();
  s.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 5, clientX: xFor(0), preventDefault() {} });
  s.dispatchEvent({ type: "pointermove", pointerId: 5, clientX: xFor(0.94) });
  flushAllRafs(16, 2);
  s.dispatchEvent({ type: "pointerup", pointerId: 5, clientX: xFor(0.94) }); // settling toward 3
  s.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 6, clientX: xFor(0.6), preventDefault() {} });
  ctrl.setActiveTab("providers", { skipAutoUsage: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(saveArgs.length, 1);
  assert.deepEqual(saveArgs[0], { swarm: { workerModel: "gemini-helium-xhigh", workerEffort: "follow" } });

  // Verify family-level binding preserved deadline transition feedback across saving rerender
  ctrl.setActiveTab("orchestration", { skipAutoUsage: true });
  assert.equal(computeLiveSliderBindingKey(ctrl.state, "cc-picker-coding"), codingKeyBefore);
  const valElAfterSave = rootEl.querySelector("#cc-picker-coding").querySelector(".picker-slider-value");
  assert.match(valElAfterSave.className, /\bis-glowing\b/, "Max-tier glow must survive rapid saving rerenders via deadline");

  // 5. Zero-delta keyboard `End` during settling onto max still commits ONCE!
  payload.settings.swarm.workerModel = "gemini-helium-low";
  await ctrl.loadSettings({ silent: true });
  saveArgs.length = 0;
  rootEl.querySelector("#cc-picker-coding").showPopover();
  s = getCodingSlider();
  s.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 7, clientX: xFor(0), preventDefault() {} });
  s.dispatchEvent({ type: "pointermove", pointerId: 7, clientX: xFor(0.94) });
  flushAllRafs(16, 2);
  s.dispatchEvent({ type: "pointerup", pointerId: 7, clientX: xFor(0.94) }); // settling onto 3 (max)
  s.dispatchEvent({ type: "keydown", key: "End", preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(saveArgs.length, 1, "Pressing End while already settling onto max must commit once");
  assert.deepEqual(saveArgs[0], { swarm: { workerModel: "gemini-helium-xhigh", workerEffort: "follow" } });

  // 6. Resolved activeProvider.id change invalidates Step 3 settling with 0 commits!
  saveArgs.length = 0;
  rootEl.querySelector("#cc-picker-plan").showPopover();
  const planSlider = rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider");
  planSlider.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 8, clientX: xFor(0), preventDefault() {} });
  planSlider.dispatchEvent({ type: "pointermove", pointerId: 8, clientX: xFor(0.94) });
  flushAllRafs(16, 2);
  planSlider.dispatchEvent({ type: "pointerup", pointerId: 8, clientX: xFor(0.94) }); // settling on plan
  // Switch default provider chatgpt -> deepseek (override.provider stays "follow"!)
  ctrl.state.codexCatalog.defaultProvider = "deepseek";
  renderFn();
  flushAllRafs(20, 20);
  assert.equal(saveArgs.length, 0, "Changing resolved default provider during settling must cancel commit");

  // 7. renderFn.dispose() during active settling with real controller commit suppresses synchronous remounting!
  payload.settings.swarm.workerModel = "gemini-helium-low";
  await ctrl.loadSettings({ silent: true });
  saveArgs.length = 0;
  rootEl.querySelector("#cc-picker-coding").showPopover();
  const sDispose = getCodingSlider();
  sDispose.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 9, clientX: xFor(0), preventDefault() {} });
  sDispose.dispatchEvent({ type: "pointermove", pointerId: 9, clientX: xFor(0.94) });
  flushAllRafs(16, 2);
  sDispose.dispatchEvent({ type: "pointerup", pointerId: 9, clientX: xFor(0.94) }); // actively settling
  const shellBeforeDispose = rootEl.children[0];
  renderFn.dispose();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(saveArgs.length, 1, "dispose() during valid settling must flush the single commit");
  assert.equal(rootEl.children[0], shellBeforeDispose, "isDisposed guard must prevent synchronous remounting during teardown");
  assert.equal(rafQueue.size, 0, "dispose() must leave zero active rAF handles");

  // Restore
  assert.ok(origPerfNow() >= 0);
  ctrl.dispose();
});

test("v3.1 R1 fixes: opening picker B during settlement keeps B open, reduced-motion cancels active drag rAF, --slider-glow-delay continuity, single canvas paint & no resize reset, and warned external Claude keeps claude vendor", async () => {
  const css = fs.readFileSync(path.join(rootDir, "mcp", "ui", "settings.css"), "utf8");
  assert.match(css, /@keyframes effort-label-rise\s*\{\s*0%\s*\{\s*opacity:\s*1;/);
  assert.match(css, /\.picker-slider-value\.is-glowing::before\s*\{[\s\S]*var\(--slider-glow-delay,\s*0ms\)/);
  assert.match(css, /\.picker-slider-value\.is-glowing::after\s*\{[\s\S]*var\(--slider-glow-delay,\s*0ms\)/);

  const doc = createMockDocument();
  const rootEl = doc.createElement("div");
  const saveArgs = [];
  let rafSeq = 0;
  const rafQueue = new Map();
  let reducedMotion = false;
  const motionListeners = new Set();
  const resizeListeners = new Set();
  let clearRectCount = 0;
  let canvasWidthSets = 0;

  doc.defaultView = {
    devicePixelRatio: 1.5,
    requestAnimationFrame(cb) {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    ResizeObserver: class {
      constructor(cb) {
        this._cb = cb;
      }
      observe() {
        resizeListeners.add(this._cb);
      }
      disconnect() {
        resizeListeners.delete(this._cb);
      }
    },
    matchMedia(q) {
      const isMotion = q.includes("reduced-motion");
      return {
        get matches() {
          return isMotion ? reducedMotion : true;
        },
        addEventListener(_ev, fn) {
          if (isMotion) motionListeners.add(fn);
        },
        removeEventListener(_ev, fn) {
          if (isMotion) motionListeners.delete(fn);
        }
      };
    }
  };

  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const node = origCreate(tag);
    if (tag === "canvas") {
      let w = 0;
      Object.defineProperty(node, "width", {
        get: () => w,
        set: (v) => {
          canvasWidthSets += 1;
          w = v;
        }
      });
      node.getContext = () => ({
        setTransform() {},
        clearRect() {
          clearRectCount += 1;
        },
        beginPath() {},
        roundRect() {},
        fill() {},
        fillRect() {}
      });
    } else if (tag === "div") {
      node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 328, height: 30 });
    } else if (tag === "input") {
      const captured = new Set();
      node.setPointerCapture = (id) => captured.add(id);
      node.hasPointerCapture = (id) => captured.has(id);
      node.releasePointerCapture = (id) => captured.delete(id);
    }
    return node;
  };

  let payload = makeRichSettingsPayload({
    workerModel: "provider:anthropic/claude-4-sonnet",
    codingPreview: {
      ok: false,
      kind: "external_provider",
      engine: "native_http_chat",
      workerModel: "provider:anthropic/claude-4-sonnet",
      providerId: "anthropic",
      providerLabel: "Anthropic",
      model: "claude-sonnet-4",
      modelAlias: "claude-4-sonnet",
      effort: "high",
      warning: "当前线路缺少 API Key"
    }
  });
  payload.codexCatalog.providers.push({
    id: "anthropic",
    label: "Anthropic",
    auth: "api_key",
    baseUrl: "https://api.anthropic.com/v1",
    wireApi: "chat",
    engine: "native_http_chat",
    aliases: [],
    retryPolicy: "default",
    models: [{ id: "claude-sonnet-4", alias: "claude-4-sonnet", efforts: ["low", "medium", "high", "max"], effort: "high" }]
  });
  payload.swarmCatalog.models.push({
    id: "provider:anthropic/claude-4-sonnet",
    label: "claude-sonnet-4",
    kind: "external_provider",
    providerId: "anthropic",
    providerLabel: "Anthropic",
    modelId: "claude-sonnet-4",
    modelAlias: "claude-4-sonnet",
    efforts: ["low", "medium", "high", "max"],
    supportedEfforts: ["low", "medium", "high", "max"],
    effort: "high",
    engine: "native_http_chat"
  });

  const mockApp = {
    async callServerTool(req) {
      if (req.name === "workflow_app_get_settings") return { structuredContent: structuredClone(payload) };
      if (req.name === "workflow_app_save_settings") {
        saveArgs.push(structuredClone(req.arguments));
        payload = structuredClone(payload);
        if (req.arguments.swarm) payload.settings.swarm = { ...payload.settings.swarm, ...req.arguments.swarm };
        if (req.arguments.codexOverrides?.plan) {
          payload.settings.codexOverrides.plan = { ...payload.settings.codexOverrides.plan, ...req.arguments.codexOverrides.plan };
        }
        return { structuredContent: structuredClone(payload) };
      }
      return { structuredContent: {} };
    }
  };

  let renderFn = () => {};
  const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
  renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
  await ctrl.loadSettings();

  // 1. Warned external Claude model keeps data-slider-vendor="claude" even though trigger shows warn icon
  const codingPop = rootEl.querySelector("#cc-picker-coding");
  assert.match(rootEl.querySelector('[data-focus-key="swarm:select"]').className, /\bhas-warning\b/);
  assert.equal(codingPop.querySelector(".effort-capsule-wrap").getAttribute("data-slider-vendor"), "claude");

  // 2. Opening popover paints canvas ONCE (no double paint) and same-size resize does NOT reset backing store
  codingPop._popoverOpen = true;
  codingPop.ontoggle({ type: "toggle", currentTarget: codingPop, newState: "open" });
  assert.equal(clearRectCount, 1, "Opening popover must paint dot-matrix canvas exactly once");
  assert.equal(canvasWidthSets, 1, "Backing store initialized once");
  for (const fn of resizeListeners) fn();
  assert.equal(canvasWidthSets, 1, "Same-size resize must not reallocate canvas backing store");

  // 3. Opening picker B during picker A settlement: beforetoggle does NOT destroy B; toggle commits A and keeps B open!
  const xFor = (r) => 10 + r * 308;
  const codingSlider = codingPop.querySelector(".effort-range-slider");
  codingSlider.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 1, clientX: xFor(0), preventDefault() {} });
  codingSlider.dispatchEvent({ type: "pointermove", pointerId: 1, clientX: xFor(0.94) });
  // Run one drag frame so visualRatio tracks drag, then release into settling
  for (const [id, cb] of Array.from(rafQueue.entries())) {
    rafQueue.delete(id);
    cb(1020);
  }
  codingSlider.dispatchEvent({ type: "pointerup", pointerId: 1, clientX: xFor(0.94) });
  assert.equal(saveArgs.length, 0);

  const planPop = rootEl.querySelector("#cc-picker-plan");
  // Browser fires beforetoggle(open) on B before native open — must NOT clobber DOM!
  planPop.onbeforetoggle({ type: "beforetoggle", currentTarget: planPop, newState: "open" });
  assert.equal(rootEl.querySelector("#cc-picker-plan"), planPop, "beforetoggle must not synchronously replace the opening popover");
  assert.equal(saveArgs.length, 0);
  // Browser completes native open on B & fires toggle(open) on B -> commits A and restores B open!
  planPop._popoverOpen = true;
  planPop.ontoggle({ type: "toggle", currentTarget: planPop, newState: "open" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(saveArgs.length, 1, "Previous settling slider must commit once on toggle");
  assert.equal(rootEl.querySelector("#cc-picker-plan")._popoverOpen, true, "Newly opened popover B must stay open after A's commit render");

  // Check --slider-glow-delay set on max-tier coding label after commit
  const codingValEl = rootEl.querySelector("#cc-picker-coding").querySelector(".picker-slider-value");
  assert.match(codingValEl.style.getPropertyValue("--slider-glow-delay"), /^-\d+ms$/);

  // 4. Live prefers-reduced-motion: reduce during active drag cancels drag rAF and snaps immediately
  const planSlider = rootEl.querySelector("#cc-picker-plan").querySelector(".effort-range-slider");
  planSlider.dispatchEvent({ type: "pointerdown", pointerType: "mouse", button: 0, pointerId: 2, clientX: xFor(0), preventDefault() {} });
  planSlider.dispatchEvent({ type: "pointermove", pointerId: 2, clientX: xFor(0.6) });
  assert.ok(rafQueue.size > 0, "Active drag schedules drag rAF");
  reducedMotion = true;
  for (const fn of motionListeners) fn();
  assert.equal(rafQueue.size, 0, "Enabling reduced motion during active drag must cancel pending drag rAF immediately");
  assert.equal(
    rootEl.querySelector("#cc-picker-plan").querySelector(".effort-capsule-wrap").style.getPropertyValue("--slider-visual-ratio"),
    "0.600000"
  );

  // 5. R2 fix: Step 3 review slider vendor uses effectiveDefaultModel over stale preview.model after failed save
  ctrl.state.draftSettings.codexOverrides.plan = { provider: "anthropic", model: "follow", effort: "follow" };
  ctrl.state.resolvedPreview.plan.model = "gpt-6.2-sol";
  ctrl.state.resolvedPreview.plan.providerId = "chatgpt";
  renderFn();
  assert.equal(
    rootEl.querySelector("#cc-picker-plan").querySelector(".effort-capsule-wrap").getAttribute("data-slider-vendor"),
    "claude",
    "Review slider vendor must prioritize live draft effectiveDefaultModel over stale preview.model"
  );

  // 6. R2 fix: Slider transitions live inside @media (prefers-reduced-motion: no-preference), not base rules
  assert.equal(/\.effort-capsule-dot\s*\{\s*position:\s*absolute;[^}]*transition:/.test(css), false);
  assert.equal(/\.picker-slider-value\s*\{\s*position:\s*relative;[^}]*transition:/.test(css), false);
  assert.equal(/\.effort-capsule-wrap\s*\{[^}]*display:\s*flex;[^}]*transition:/.test(css), false);
  assert.equal(/\.effort-capsule-knob\s*\{[^}]*position:\s*absolute;[^}]*transition:/.test(css), false);
  assert.equal(/\.effort-knob-led\s*\{[^}]*inline-size:\s*4px;[^}]*transition:/.test(css), false);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\)\s*\{[\s\S]*\.effort-capsule-dot\s*\{\s*transition:/);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\)\s*\{[\s\S]*\.effort-capsule-knob\s*\{\s*transition:/);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\)\s*\{[\s\S]*\.effort-knob-led\s*\{\s*transition:/);

  renderFn.dispose();
  ctrl.dispose();
});

test("v2.5.0 transport: 304 zero res.json(), quoted ETag, archiveId, notModified=1, X-My-Workflow-Version, and POST /api/cancel-audit", async () => {
  const convId = "11111111-1111-4111-8111-111111111111";
  const calls = [];
  let mode = "304";
  const win = {
    sidecar: {
      conversationId: convId,
      async fetch(url, opts) {
        calls.push({ url, opts });
        if (url === "/api/cancel-audit") {
          if (mode === "cancel-504") {
            return {
              ok: false,
              status: 504,
              headers: new Headers({ "x-my-workflow-version": "2.5.0" }),
              async json() {
                return { ok: false, code: "CANCEL_TIMEOUT", retryable: true, error: "Process still alive" };
              }
            };
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "x-my-workflow-version": "2.5.0" }),
            async json() {
              return { ok: true, cancelled: true, auditKey: "code:1", runId: "run-1", mode: "code", round: 1, jobId: "job-1" };
            }
          };
        }
        if (mode === "304") {
          return {
            ok: false,
            status: 304,
            headers: new Headers({
              etag: '"etag-304"',
              "x-my-workflow-version": "2.6.0"
            }),
            async json() {
              throw new Error("res.json() must NOT be called on 304");
            }
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "x-my-workflow-version": "2.5.1" }),
          async json() {
            return { ...makeSnapshot({ convId, etag: "etag-200" }), serverVersion: "2.5.0" };
          }
        };
      }
    }
  };
  const transport = createSidecarTransport({ win });

  // 304 skips res.json(), strips quotes on ETag, sends notModified=1 & archiveId, extracts header version
  const res304 = await transport.fetchSnapshot({
    conversationId: convId,
    etag: "etag-old",
    archiveId: "arch-01",
    backgroundPoll: true
  });
  assert.equal(calls[0].url, `/api/snapshot?conversationId=${convId}&etag=etag-old&notModified=1&archiveId=arch-01`);
  assert.equal(calls[0].opts?.headers?.["X-Sidecar-Background-Poll"], "1");
  assert.deepEqual(res304, { unchanged: true, etag: "etag-304", serverVersion: "2.6.0" });

  // 200 prefers X-My-Workflow-Version header over body.serverVersion
  mode = "200";
  const res200 = await transport.fetchSnapshot({ conversationId: convId });
  assert.equal(calls[1].url, `/api/snapshot?conversationId=${convId}`);
  assert.equal(res200.serverVersion, "2.5.1");

  // cancelAudit sends POST JSON body
  const cancelOk = await transport.cancelAudit({ conversationId: convId, auditKey: "code:1", runId: "run-1" });
  assert.equal(calls[2].url, "/api/cancel-audit");
  assert.equal(calls[2].opts.method, "POST");
  assert.equal(calls[2].opts.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[2].opts.body), { conversationId: convId, auditKey: "code:1", runId: "run-1" });
  assert.equal(cancelOk.cancelled, true);

  // cancelAudit 504 throws SidecarHttpError with parsed body
  mode = "cancel-504";
  await assert.rejects(
    () => transport.cancelAudit({ conversationId: convId, auditKey: "code:1", runId: "run-1" }),
    (err) => err instanceof SidecarHttpError && err.status === 504 && err.body?.code === "CANCEL_TIMEOUT" && err.body?.retryable === true
  );
});

test("v2.5.0 upgrade banner detects X-My-Workflow-Version mismatch on 200 and 304 and triggers reload", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    const convId = "11111111-1111-4111-8111-111111111111";
    let reloads = 0;
    let nextVer = "2.5.0";
    let returnUnchanged = false;
    const rootEl = doc.createElement("div");
    let renderFn = () => {};
    const ctrl = createPanelController({
      clientVersion: "2.5.0",
      reloadImpl: () => {
        reloads += 1;
      },
      transport: makeTransport({
        getConversationId: () => convId,
        fetchSnapshot: async () =>
          returnUnchanged
            ? { unchanged: true, etag: "etag-1", serverVersion: nextVer }
            : { ...makeSnapshot({ convId, etag: "etag-1" }), serverVersion: nextVer }
      }),
      onRender: () => renderFn(),
      setTimer: () => 1,
      clearTimer: () => {}
    });
    renderFn = createPanelRenderer({ rootEl, controller: ctrl });

    assert.equal(typeof CLIENT_VERSION, "string");
    assert.equal(CLIENT_VERSION, "3.3.0");
    await ctrl.refreshSnapshot({ force: true });
    assert.equal(rootEl.querySelector(".upgrade-banner"), null);

    // Mismatch arriving on a 304/unchanged response must still reveal the banner
    returnUnchanged = true;
    nextVer = "2.6.0";
    await ctrl.refreshSnapshot({ force: false, silent: true });
    const banner = rootEl.querySelector(".upgrade-banner");
    assert.ok(banner);
    assert.match(banner.textContent, /插件后端已更新至 v2\.6\.0/);
    const reloadBtn = banner.querySelector(".upgrade-reload-btn");
    assert.ok(reloadBtn);
    assert.equal(reloadBtn.textContent, "立即刷新界面");
    reloadBtn.onclick();
    assert.equal(reloads, 1);

    const buildUiSrc = fs.readFileSync(path.join(rootDir, "mcp", "build-ui.mjs"), "utf8");
    assert.match(buildUiSrc, /__MY_WORKFLOW_VERSION__/);
    assert.match(buildUiSrc, /package\.json/);

    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v2.5.0 archive switcher: immediate stale unmount, read-only badge, auto tab switch, rapid A->B->live race, and 404 fallback", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    const convId = "11111111-1111-4111-8111-111111111111";
    const archives = [
      { id: "arch-a", title: "第一轮计划", runStartedAt: "2026-12-20T03:05:00.000Z", updatedAt: "2026-12-20T04:00:00.000Z", activeStage: "done", stageLabel: "已完成", stepNumber: 6, planRound: 2, codeRound: 1, reviewCount: 3 },
      { id: "arch-b", title: "第二轮无计划", runStartedAt: "2026-12-20T05:10:00.000Z", updatedAt: "2026-12-20T06:00:00.000Z", activeStage: "done", stageLabel: "已完成", stepNumber: 6, planRound: 1, codeRound: 2, reviewCount: 2 }
    ];
    const delayedArchA = deferred();
    const delayedArchB = deferred();
    const delayedLiveLate = deferred();
    let returnLiveSlow = false;
    let arch404 = false;

    const makeLive = (etag = "live-1") => ({
      ...makeSnapshot({ convId, etag }),
      readOnlyArchive: false,
      selectedArchiveId: null,
      archives: arch404 ? archives.filter((a) => a.id !== "arch-a") : archives,
      liveAudit: {
        key: "code:1",
        runId: "run-live-1",
        mode: "code",
        round: 1,
        status: "running",
        startedAt: "2026-12-21T10:00:00.000Z",
        jobId: "job-live-1",
        phase: "running",
        liveActivity: "Checking diff",
        modelLabel: "gpt-6.3-astra",
        canCancel: true
      }
    });
    const makeArchiveSnap = (id, { planExists = true } = {}) => ({
      ...makeSnapshot({ convId, etag: `etag-${id}`, stepNumber: 6, agentStatus: "done" }),
      readOnlyArchive: true,
      selectedArchiveId: id,
      archives,
      liveAudit: null,
      agents: [],
      digest: {
        activeAgents: [],
        currentAgentCount: 0,
        archivedAgentCount: 0,
        planSummary: { badge: "Plan 1/2", verdictTrail: ["PASS"], totalFindings: 0, latestVerdict: "PASS", targetTab: "reviews" },
        swarmSummary: { totalWorkers: 0, completedWorkers: 0, runningWorkers: 0, errorWorkers: 0, touchedFiles: [], touchedFileCount: 0, targetTab: "agents" },
        codeSummary: { badge: "Code 1/2", verdictTrail: ["PASS"], latestFindingsCount: 0, latestVerdict: "PASS", targetTab: "reviews" }
      },
      plan: {
        exists: planExists,
        path: `C:/tmp/workflow/archive/${id}/plan.md`,
        shortPath: `archive/${id}/plan.md`,
        title: `Archived ${id}`,
        updatedAt: "2026-12-20T04:00:00.000Z",
        truncated: false,
        totalBytes: 12,
        sections: [],
        content: `# Archived ${id}`
      },
      reviews: [
        {
          key: `code-r1-${id}`,
          mode: "code",
          round: 1,
          verdict: "PASS",
          path: `C:/tmp/workflow/archive/${id}/reviews/code-round-1.md`,
          shortPath: `archive/${id}/reviews/code-round-1.md`,
          updatedAt: "2026-12-20T04:00:00.000Z",
          meta: {},
          leadSummary: `Archive ${id} review`,
          findings: [],
          cleanBody: "OK"
        }
      ]
    });

    const rootEl = doc.createElement("div");
    let renderFn = () => {};
    const ctrl = createPanelController({
      transport: makeTransport({
        getConversationId: () => convId,
        fetchSnapshot: async ({ archiveId }) => {
          if (archiveId === "arch-a") {
            if (arch404) throw new SidecarHttpError(404, "Archive not found", { code: "ARCHIVE_NOT_FOUND" });
            return delayedArchA.promise;
          }
          if (archiveId === "arch-b") return delayedArchB.promise;
          if (returnLiveSlow) return delayedLiveLate.promise;
          return makeLive();
        }
      }),
      onRender: () => renderFn(),
      setTimer: () => 1,
      clearTimer: () => {}
    });
    renderFn = createPanelRenderer({ rootEl, controller: ctrl });

    await ctrl.refreshSnapshot({ force: true });
    assert.ok(rootEl.querySelector(".live-audit-banner"));
    const selectEl = rootEl.querySelector(".archive-select");
    assert.ok(selectEl);
    assert.equal(selectEl.getAttribute("aria-label"), "切换本会话历史轮次");
    assert.equal(selectEl.children.length, 3);

    // Start a slow live poll, then switch to arch-a BEFORE it resolves
    returnLiveSlow = true;
    const lateLivePromise = ctrl.refreshSnapshot({ force: false, silent: true });
    ctrl.selectArchive("arch-a");

    // Immediately unmounts old live cards & cancel controls while keeping topbar + cached archive select!
    assert.equal(ctrl.state.snapshot, null);
    assert.equal(ctrl.state.loading, true);
    assert.equal(rootEl.querySelector(".live-audit-banner"), null);
    assert.equal(rootEl.querySelector(".audit-cancel-btn"), null);
    const loadingMetaRow = rootEl.querySelector(".topbar-meta-row");
    assert.ok(loadingMetaRow, "Meta row must remain visible while loading");
    const loadingMetaRight = loadingMetaRow.querySelector(".topbar-meta-right");
    assert.ok(loadingMetaRight, "Meta right wrapper must remain visible while loading");
    assert.ok(loadingMetaRow.querySelector(".archive-select"), "Archive select must remain visible while loading");
    assert.ok(loadingMetaRow.querySelector(".archive-readonly-badge"));
    const loadingRefreshBtn = loadingMetaRight.querySelector(".refresh-icon-btn");
    assert.ok(loadingRefreshBtn, "refresh-icon-btn must render inside .topbar-meta-right while loading");
    assert.equal(loadingRefreshBtn.parentNode, loadingMetaRight);
    assert.equal(loadingMetaRight.querySelector(".return-live-btn"), null, "return-live-btn must not render inside .topbar-meta-right");
    const loadingArchiveBar = rootEl.querySelector(".topbar-archive-bar");
    assert.ok(loadingArchiveBar, "topbar-archive-bar must render while loading archive");
    const loadingReturnBtn = loadingArchiveBar.querySelector(".return-live-btn");
    assert.ok(loadingReturnBtn, "return-live-btn must render inside .topbar-archive-bar while loading");
    assert.equal(loadingReturnBtn.parentNode, loadingArchiveBar);

    // Late live snapshot arriving after switching to archive MUST be discarded
    delayedLiveLate.resolve(makeLive("live-stale"));
    assert.equal(await lateLivePromise, false);
    assert.equal(ctrl.state.selectedArchiveId, "arch-a");
    assert.equal(ctrl.state.snapshot, null);

    // Resolve arch-a -> readOnlyArchive badge, auto-switch from "agents" to "plan"
    delayedArchA.resolve(makeArchiveSnap("arch-a", { planExists: true }));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctrl.state.snapshot?.selectedArchiveId, "arch-a");
    assert.equal(ctrl.state.activeTab, "plan");
    const archMetaRow = rootEl.querySelector(".topbar-meta-row");
    assert.ok(archMetaRow, "Meta row must remain visible on resolved archive");
    const archMetaRight = archMetaRow.querySelector(".topbar-meta-right");
    assert.ok(archMetaRight, "Meta right wrapper must remain visible on resolved archive");
    const archBadge = archMetaRow.querySelector(".archive-readonly-badge");
    assert.ok(archBadge, "Archive read-only badge must render on resolved archive");
    assert.match(archBadge.textContent, /历史只读/);
    assert.ok(archMetaRow.querySelector(".archive-select"), "Archive select must remain in .topbar-meta-row");
    const archRefreshBtn = archMetaRight.querySelector(".refresh-icon-btn");
    assert.ok(archRefreshBtn, "refresh-icon-btn must render inside .topbar-meta-right on resolved archive");
    assert.equal(archRefreshBtn.parentNode, archMetaRight);
    assert.equal(archMetaRight.querySelector(".return-live-btn"), null, "return-live-btn must not render inside .topbar-meta-right");
    const archBar = rootEl.querySelector(".topbar-archive-bar");
    assert.ok(archBar, "topbar-archive-bar must render on resolved archive");
    const returnLiveBtn = archBar.querySelector(".return-live-btn");
    assert.ok(returnLiveBtn, "return-live-btn must render inside .topbar-archive-bar on resolved archive");
    assert.equal(returnLiveBtn.parentNode, archBar);
    assert.equal(returnLiveBtn.textContent, "返回当前轮次");

    // Clicking return-live-btn removes .topbar-archive-bar immediately and after live settles
    returnLiveBtn.onclick();
    assert.equal(rootEl.querySelector(".topbar-archive-bar"), null, "Clicking return-live-btn must remove .topbar-archive-bar");
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(rootEl.querySelector(".topbar-archive-bar"), null, ".topbar-archive-bar must stay unmounted on live view");

    // Enter arch-b without plan.md from "agents" tab -> auto-switches to "reviews"
    ctrl.setTab("agents");
    returnLiveSlow = false;
    ctrl.selectArchive("arch-b");
    delayedArchB.resolve(makeArchiveSnap("arch-b", { planExists: false }));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctrl.state.snapshot?.selectedArchiveId, "arch-b");
    assert.equal(ctrl.state.activeTab, "reviews");

    // Rapid A -> B -> live switching: only live commits
    const rA = deferred();
    const rB = deferred();
    let step = 0;
    const rapidCtrl = createPanelController({
      transport: makeTransport({
        getConversationId: () => convId,
        fetchSnapshot: async ({ archiveId }) => {
          if (archiveId === "arch-a") return rA.promise;
          if (archiveId === "arch-b") return rB.promise;
          step += 1;
          return makeLive(`live-final-${step}`);
        }
      }),
      setTimer: () => 1,
      clearTimer: () => {}
    });
    rapidCtrl.start();
    await new Promise((r) => setTimeout(r, 0));
    step = 0;
    rapidCtrl.selectArchive("arch-a");
    rapidCtrl.selectArchive("arch-b");
    rapidCtrl.selectArchive(null);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    rB.resolve(makeArchiveSnap("arch-b"));
    rA.resolve(makeArchiveSnap("arch-a"));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(rapidCtrl.state.selectedArchiveId, null);
    assert.equal(rapidCtrl.state.snapshot?.readOnlyArchive, false);
    assert.equal(rapidCtrl.state.etag, "live-final-1");
    rapidCtrl.dispose();

    // 404 on deleted archive auto-falls back to live and shows toast
    arch404 = true;
    ctrl.selectArchive("arch-a");
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctrl.state.selectedArchiveId, null);
    assert.equal(ctrl.state.snapshot?.readOnlyArchive, false);
    assert.match(ctrl.state.toast, /该历史归档已不存在，已切回当前轮次/);
    assert.equal(ctrl.state.archives.some((a) => a.id === "arch-a"), false);

    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v2.5.0 local 1s elapsed timer starts only for visible live audits, formats Xs/XmYYs, zero network requests, and stops cleanly", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    const convId = "11111111-1111-4111-8111-111111111111";
    const startIso = "2026-12-21T10:00:00.000Z";
    const startMs = Date.parse(startIso);
    assert.equal(formatElapsedSince(startIso, startMs + 7_000), "7s");
    assert.equal(formatElapsedSince(startIso, startMs + 65_000), "1m05s");
    assert.equal(formatElapsedSince(startIso, startMs + 750_000), "12m30s");
    assert.equal(formatElapsedSince(null, startMs), "");

    let nowMs = startMs + 12_000;
    let hidden = false;
    let fetchCount = 0;
    let hasLive = true;
    const timers = [];
    const rootEl = doc.createElement("div");
    let renderFn = () => {};
    const ctrl = createPanelController({
      nowImpl: () => nowMs,
      isHidden: () => hidden,
      elapsedIntervalMs: 1000,
      transport: makeTransport({
        getConversationId: () => convId,
        fetchSnapshot: async () => {
          fetchCount += 1;
          const snap = makeSnapshot({ convId, etag: `etag-${fetchCount}` });
          snap.liveAudit = hasLive
            ? {
                key: "plan:2",
                runId: "run-timer-1",
                mode: "plan",
                round: 2,
                status: "running",
                startedAt: startIso,
                jobId: "job-t1",
                phase: "running",
                liveActivity: "Reviewing plan.md",
                modelLabel: "gpt-6.3-astra",
                canCancel: true
              }
            : null;
          return snap;
        }
      }),
      onRender: () => renderFn(),
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false };
        timers.push(t);
        return timers.length;
      },
      clearTimer: (id) => {
        if (timers[id - 1]) timers[id - 1].cleared = true;
      }
    });
    renderFn = createPanelRenderer({ rootEl, controller: ctrl });

    await ctrl.refreshSnapshot({ force: true });
    assert.equal(fetchCount, 1);
    assert.equal(rootEl.querySelector(".live-audit-banner").querySelector(".audit-elapsed").textContent, "12s");

    // Fire 1s elapsed timer -> updates to 1m05s with ZERO network requests and unchanged etag
    const t1 = timers.find((t) => !t.cleared && t.ms === 1000);
    assert.ok(t1, "1s elapsed timer must be scheduled while live audit is active and visible");
    nowMs = startMs + 65_000;
    t1.cleared = true;
    t1.fn();
    assert.equal(fetchCount, 1, "Elapsed timer must make zero network requests");
    assert.equal(ctrl.state.etag, "etag-1", "Elapsed timer must not mutate etag");
    assert.equal(rootEl.querySelector(".live-audit-banner").querySelector(".audit-elapsed").textContent, "1m05s");

    // Hide panel -> elapsed timer cleared immediately
    hidden = true;
    ctrl.handleVisibilityChange();
    assert.equal(timers.some((t) => !t.cleared && t.ms === 1000), false, "Elapsed timer must stop when hidden");

    // Become visible again -> timer resumes; then liveAudit disappears -> timer stops immediately
    hidden = false;
    hasLive = false;
    await ctrl.refreshSnapshot({ force: true });
    assert.equal(timers.some((t) => !t.cleared && t.ms === 1000), false, "Elapsed timer must stop when no live audit exists");

    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v2.5.0 auditRunId-bound 2-step inline cancel: sibling button, stale runId isolation, 409 conflict, and 504 retry UX", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    const convId = "11111111-1111-4111-8111-111111111111";
    const startedAt = "2026-12-21T10:00:00.000Z";
    let currentRunId = "run-old";
    let currentStatus = "running";
    const delayedCancel = deferred();
    const cancelCalls = [];
    let cancelMode = "delayed";

    const makeAuditSnap = () => {
      const snap = makeSnapshot({ convId, etag: `etag-${currentRunId}-${currentStatus}` });
      snap.liveAudit = {
        key: "code:1",
        runId: currentRunId,
        mode: "code",
        round: 1,
        status: currentStatus,
        startedAt,
        jobId: "job-c1",
        phase: currentStatus === "cancelling" ? "cancelling by user" : "running",
        liveActivity: "Inspecting diffs",
        modelLabel: "gpt-6.3-astra",
        canCancel: true
      };
      snap.agents[0].auditKey = "code:1";
      snap.agents[0].auditRunId = currentRunId;
      snap.agents[0].auditStartedAt = startedAt;
      snap.agents[0].auditStatus = currentStatus;
      snap.agents[0].canCancelAudit = true;
      return snap;
    };

    const rootEl = doc.createElement("div");
    let renderFn = () => {};
    const ctrl = createPanelController({
      nowImpl: () => Date.parse(startedAt) + 10_000,
      transport: makeTransport({
        getConversationId: () => convId,
        fetchSnapshot: async () => makeAuditSnap(),
        cancelAudit: async (args) => {
          cancelCalls.push(args);
          if (cancelMode === "delayed") return delayedCancel.promise;
          if (cancelMode === "504") {
            throw new SidecarHttpError(504, "Still alive", { code: "CANCEL_TIMEOUT", retryable: true });
          }
          if (cancelMode === "409") {
            throw new SidecarHttpError(409, "正在提交暂存文件，无法中止");
          }
          return { ok: true, cancelled: true, auditKey: args.auditKey, runId: args.runId, mode: "code", round: 1, jobId: "job-c1" };
        }
      }),
      onRender: () => renderFn(),
      setTimer: () => 1,
      clearTimer: () => {}
    });
    renderFn = createPanelRenderer({ rootEl, controller: ctrl });

    await ctrl.refreshSnapshot({ force: true });

    // Agent card cancel button must be a sibling OUTSIDE <button class="agent-header">
    const agentCard = rootEl.querySelector(".agent-card");
    const agentHeader = agentCard.querySelector(".agent-header");
    const agentCancelFooter = agentCard.querySelector(".agent-audit-footer");
    assert.ok(agentCancelFooter);
    assert.equal(agentHeader.querySelector(".audit-cancel-btn"), null, "Cancel button must never be nested inside .agent-header");

    // Step 1 -> inline confirmation prompt bound to run-old
    const triggerBtn = rootEl.querySelector(".live-audit-banner").querySelector(".audit-cancel-btn");
    assert.equal(triggerBtn.textContent, "中止审查");
    triggerBtn.onclick({ stopPropagation() {} });
    assert.equal(ctrl.state.confirmCancelRunId, "run-old");
    assert.match(rootEl.querySelector(".live-audit-banner").textContent, /确认中止（不计轮次）？/);

    // Dismiss works
    rootEl.querySelector(".live-audit-banner").querySelector(".audit-cancel-dismiss-btn").onclick({ stopPropagation() {} });
    assert.equal(ctrl.state.confirmCancelRunId, null);

    // If run-old is replaced by run-new while confirming, stale confirmation clears and does NOT arm run-new!
    ctrl.requestCancelAudit("run-old");
    currentRunId = "run-new";
    await ctrl.refreshSnapshot({ force: true });
    assert.equal(ctrl.state.confirmCancelRunId, null);
    assert.equal(rootEl.querySelector(".live-audit-banner").querySelector(".audit-cancel-confirm-btn"), null);

    // Stale cancel response after switching view (archive -> back to live) MUST NOT affect retried run
    const cancelOldPromise = ctrl.cancelAudit({ auditKey: "code:1", runId: "run-new" });
    assert.equal(ctrl.state.cancellingRunId, "run-new");
    assert.equal(rootEl.querySelector(".live-audit-banner").querySelector(".audit-cancel-btn").textContent, "中止中…");
    // Simulate view transition (invalidates viewGen)
    ctrl.selectArchive("arch-x");
    ctrl.selectArchive(null);
    await new Promise((r) => setTimeout(r, 0));
    ctrl.requestCancelAudit("run-retried");
    delayedCancel.resolve({ ok: true, cancelled: true });
    assert.equal(await cancelOldPromise, false);
    assert.equal(ctrl.state.confirmCancelRunId, "run-retried", "Stale cancel response must not touch retried run confirmation");
    assert.equal(ctrl.state.toast, "");

    // 504 timeout -> toast advises retry, cancelling status renders "重试中止"
    cancelMode = "504";
    currentRunId = "run-retry";
    currentStatus = "cancelling";
    await ctrl.refreshSnapshot({ force: true });
    const retryTrigger = rootEl.querySelector(".live-audit-banner").querySelector(".audit-cancel-btn");
    assert.equal(retryTrigger.textContent, "重试中止");
    retryTrigger.onclick({ stopPropagation() {} });
    await ctrl.cancelAudit({ auditKey: "code:1", runId: "run-retry" });
    assert.match(ctrl.state.toast, /进程终止超时，可点击重试中止/);
    assert.equal(ctrl.state.cancellingRunId, null);

    // 409 conflict -> displays server reason
    cancelMode = "409";
    await ctrl.cancelAudit({ auditKey: "code:1", runId: "run-retry" });
    assert.match(ctrl.state.toast, /正在提交暂存文件/);

    // 200 success -> displays non-round-burning toast
    cancelMode = "200";
    assert.equal(await ctrl.cancelAudit({ auditKey: "code:1", runId: "run-retry" }), true);
    assert.match(ctrl.state.toast, /已中止本次 Codex 审查（未计入轮次）/);
    assert.ok(cancelCalls.length >= 4);

    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v2.5.0 R1 regressions: late cancelAudit ignored after replacement run and late openFileUri/openConversation ignored after archive switch", async (t) => {
  const prevDoc = globalThis.document;
  globalThis.document = createMockDocument();
  t.after(() => {
    globalThis.document = prevDoc;
  });

  const convId = "88888888-8888-4888-8888-888888888888";
  let liveRunId = "run-old-1";
  const cancelGate = deferred();
  const openFileGate = deferred();
  const openConvGate = deferred();

  const makeLiveSnap = (etag) => ({
    ...makeSnapshot({ convId, etag }),
    readOnlyArchive: false,
    selectedArchiveId: null,
    archives: [{ id: "2026-12-20T00-00-00-000Z-arch1", archiveId: "2026-12-20T00-00-00-000Z-arch1", title: "Old Run" }],
    liveAudit: {
      key: "code:1",
      auditKey: "code:1",
      runId: liveRunId,
      agentId: "audit_code_r1",
      mode: "code",
      round: 1,
      status: "running",
      isLive: true,
      startedAt: new Date().toISOString(),
      phase: "running",
      liveActivity: "",
      canCancel: true
    }
  });

  let snapSeq = 0;
  const ctrl = createPanelController({
    transport: makeTransport({
      getConversationId: () => convId,
      fetchSnapshot: async ({ archiveId }) => {
        snapSeq += 1;
        if (archiveId) {
          return {
            ...makeSnapshot({ convId, etag: `arch-${snapSeq}` }),
            readOnlyArchive: true,
            selectedArchiveId: archiveId,
            archives: [{ id: archiveId, archiveId, title: "Old Run" }],
            liveAudit: null
          };
        }
        return makeLiveSnap(`live-${snapSeq}`);
      },
      cancelAudit: async () => cancelGate.promise,
      openAuxPaneFile: async () => openFileGate.promise,
      openConversation: async () => openConvGate.promise,
      canOpenConversation: () => true
    }),
    onRender: () => {},
    setTimer: () => 1,
    clearTimer: () => {}
  });

  await ctrl.refreshSnapshot({ force: true });
  assert.equal(ctrl.state.snapshot.liveAudit.runId, "run-old-1");

  // 1. Late cancelAudit(run-old-1) resolves AFTER poll replaced liveAudit with run-new-2 (same viewGen)
  const cancelPromise = ctrl.cancelAudit({ auditKey: "code:1", runId: "run-old-1" });
  liveRunId = "run-new-2";
  await ctrl.refreshSnapshot({ force: true });
  assert.equal(ctrl.state.snapshot.liveAudit.runId, "run-new-2");
  cancelGate.resolve({ ok: true, cancelled: true, serverVersion: "2.5.0" });
  assert.equal(await cancelPromise, false);
  assert.equal(ctrl.state.toast, "", "Late cancel response for superseded run must not display toast");
  assert.equal(ctrl.state.cancellingRunId, null);

  // 2. Late openFileUri failure after switching archive MUST NOT display stale error toast
  const filePromise = ctrl.openFileUri("file:///tmp/plan.md");
  ctrl.selectArchive("2026-12-20T00-00-00-000Z-arch1");
  await new Promise((r) => setTimeout(r, 0));
  openFileGate.resolve({ isError: true });
  assert.equal(await filePromise, false);
  assert.equal(ctrl.state.toast, "", "Stale openFileUri failure after archive switch must be discarded");

  // 3. Late openConversation failure after switching back to live view MUST NOT display stale error toast
  const convPromise = ctrl.openConversation("77777777-7777-4777-8777-777777777777");
  ctrl.selectArchive(null);
  await new Promise((r) => setTimeout(r, 0));
  openConvGate.reject(new Error("Host rejected"));
  assert.equal(await convPromise, false);
  assert.equal(ctrl.state.toast, "", "Stale openConversation failure after archive switch must be discarded");

  ctrl.dispose();
});

test("v2.5.0 R2 regressions: stale refreshSnapshot/cancelAudit callbacks never mutate serverVersion or newer same-run cancellingRunId", async (t) => {
  const prevDoc = globalThis.document;
  globalThis.document = createMockDocument();
  t.after(() => {
    globalThis.document = prevDoc;
  });

  const convId = "77777777-7777-4777-8777-777777777777";
  const slowRefresh = deferred();
  const slowCancel1 = deferred();
  const slowCancel2 = deferred();
  let fetchCalls = 0;
  let cancelCalls = 0;

  const makeLive = (etag, serverVersion) => ({
    ...makeSnapshot({ convId, etag }),
    serverVersion,
    readOnlyArchive: false,
    selectedArchiveId: null,
    archives: [{ id: "2026-12-20T00-00-00-000Z-arch1", archiveId: "2026-12-20T00-00-00-000Z-arch1", title: "Arch 1" }],
    liveAudit: {
      key: "code:1",
      auditKey: "code:1",
      runId: "run-same-1",
      agentId: "audit_code_r1",
      mode: "code",
      round: 1,
      status: "running",
      isLive: true,
      startedAt: new Date().toISOString(),
      phase: "running",
      liveActivity: "",
      canCancel: true
    }
  });

  const ctrl = createPanelController({
    clientVersion: "2.5.0",
    transport: makeTransport({
      getConversationId: () => convId,
      fetchSnapshot: async ({ archiveId }) => {
        fetchCalls += 1;
        if (fetchCalls === 1) return slowRefresh.promise;
        if (archiveId) {
          return {
            ...makeSnapshot({ convId, etag: `arch-${fetchCalls}` }),
            serverVersion: "2.5.0",
            readOnlyArchive: true,
            selectedArchiveId: archiveId,
            liveAudit: null
          };
        }
        return makeLive(`live-${fetchCalls}`, "2.5.0");
      },
      cancelAudit: async () => {
        cancelCalls += 1;
        return cancelCalls === 1 ? slowCancel1.promise : slowCancel2.promise;
      }
    }),
    onRender: () => {},
    setTimer: () => 1,
    clearTimer: () => {}
  });

  // 1. Obsolete refreshSnapshot with stale serverVersion must NOT trigger upgrade banner after newer refresh
  const pSlow = ctrl.refreshSnapshot({ force: true });
  await ctrl.refreshSnapshot({ force: true });
  assert.equal(ctrl.state.serverVersion, "2.5.0");
  assert.equal(ctrl.state.upgradeAvailableVersion, null);
  slowRefresh.resolve(makeLive("stale-1", "2.4.0"));
  assert.equal(await pSlow, false);
  assert.equal(ctrl.state.serverVersion, "2.5.0");
  assert.equal(ctrl.state.upgradeAvailableVersion, null, "Stale refresh must never raise false upgrade banner");

  // 2. Obsolete cancelAudit for same runId after view switch + retry MUST NOT clear newer cancellingRunId or mutate serverVersion
  const pCancel1 = ctrl.cancelAudit({ auditKey: "code:1", runId: "run-same-1" });
  assert.equal(ctrl.state.cancellingRunId, "run-same-1");
  ctrl.selectArchive("2026-12-20T00-00-00-000Z-arch1");
  ctrl.selectArchive(null);
  await ctrl.refreshSnapshot({ force: true });
  const pCancel2 = ctrl.cancelAudit({ auditKey: "code:1", runId: "run-same-1" });
  assert.equal(ctrl.state.cancellingRunId, "run-same-1");

  // Stale cancel 1 resolves late with obsolete serverVersion -> must NOT clear cancellingRunId or change version
  slowCancel1.resolve({ ok: true, cancelled: true, serverVersion: "2.4.0" });
  assert.equal(await pCancel1, false);
  assert.equal(ctrl.state.cancellingRunId, "run-same-1", "Stale cancel callback must not clear newer same-run cancel");
  assert.equal(ctrl.state.serverVersion, "2.5.0");
  assert.equal(ctrl.state.upgradeAvailableVersion, null);

  slowCancel2.resolve({ ok: true, cancelled: true, serverVersion: "2.5.0" });
  assert.equal(await pCancel2, true);
  assert.equal(ctrl.state.cancellingRunId, null);

  ctrl.dispose();
});

// =============================================================================
// v3.0.0 16-State WCAG Contrast Matrix, Theme Sync, Appearance Queue,
// Updater/Storage 2-Step Confirm, and Sidecar Visual Primitives Tests
// =============================================================================

function parseCssCustomProps(cssText, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, "g");
  const props = {};
  let match;
  while ((match = re.exec(cssText)) !== null) {
    const declRe = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
    let dm;
    while ((dm = declRe.exec(match[1])) !== null) {
      props[dm[1]] = dm[2].trim();
    }
  }
  return props;
}

function parseTopLevelCssProps(cssText, selector) {
  // Strip @media blocks so base token matrix isn't overwritten by reduced-transparency/prefers-color-scheme
  let stripped = "";
  let i = 0;
  while (i < cssText.length) {
    if (cssText.startsWith("@media", i)) {
      const brace = cssText.indexOf("{", i);
      if (brace < 0) break;
      let depth = 1;
      let j = brace + 1;
      while (j < cssText.length && depth > 0) {
        if (cssText[j] === "{") depth += 1;
        else if (cssText[j] === "}") depth -= 1;
        j += 1;
      }
      i = j;
      continue;
    }
    stripped += cssText[i];
    i += 1;
  }
  return parseCssCustomProps(stripped, selector);
}

function parseColorRgba(raw) {
  const s = String(raw || "").trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split("").map((c) => c + c).join("") : hex[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(s);
  if (rgba) {
    return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] === undefined ? 1 : Number(rgba[4])];
  }
  throw new Error(`Unsupported CSS color format in contrast matrix: ${raw}`);
}

function compositeOver(fg, bg) {
  const a = fg[3];
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
    1
  ];
}

function wcagContrastRatio(c1, c2) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  const l1 = lum(c1);
  const l2 = lum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("v3.0.0 16-state WCAG contrast matrix & theme hygiene for both settings.css and styles.css", () => {
  const palettes = ["slate", "neutral", "sand", "mauve"];
  const themes = ["light", "dark"];
  const surfaces = ["matte", "liquid-glass"];

  for (const fileName of ["settings.css", "styles.css"]) {
    const css = fs.readFileSync(path.join(rootDir, "mcp", "ui", fileName), "utf8");
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");

    assert.equal(/color-mix\(\s*in\s+oklch\b/i.test(noComments), false, `${fileName} must not use oklch color-mix`);
    assert.match(noComments, /color-scheme\s*:\s*light\s+dark/, `${fileName} must declare light dark color-scheme`);
    assert.match(noComments, /\[data-theme="light"\]/, `${fileName} must define light theme`);
    assert.match(noComments, /\[data-theme="dark"\]/, `${fileName} must define dark theme`);
    assert.match(noComments, /@media\s*\(\s*prefers-reduced-transparency\s*:\s*reduce\s*\)/, `${fileName} must degrade under reduced transparency`);
    assert.match(noComments, /@media\s*\(\s*prefers-reduced-motion\s*:\s*no-preference\s*\)/, `${fileName} must gate motion`);
    assert.match(noComments, /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/, `${fileName} must support forced-colors`);

    if (fileName === "styles.css") {
      assert.match(
        noComments,
        /\.tab-btn\[aria-selected="true"\]\s*\{[^}]*background:\s*var\(--hw-primary-bg\);[^}]*border-color:\s*var\(--hw-primary-bg\);[^}]*color:\s*var\(--hw-primary-fg\);/,
        "styles.css selected .tab-btn must use inverted --hw-primary-bg/--hw-primary-fg"
      );
    }

    const rootProps = parseTopLevelCssProps(noComments, ":root");
    for (const theme of themes) {
      const themeProps = { ...rootProps, ...parseTopLevelCssProps(noComments, `[data-theme="${theme}"]`) };
      for (const palette of palettes) {
        const lightPal = parseTopLevelCssProps(noComments, `[data-palette="${palette}"]`);
        const themedPal = parseTopLevelCssProps(noComments, `[data-theme="${theme}"][data-palette="${palette}"]`);
        for (const surface of surfaces) {
          const lightSurf = surface === "liquid-glass" ? parseTopLevelCssProps(noComments, `[data-surface="liquid-glass"]`) : {};
          const themedSurf = surface === "liquid-glass" ? parseTopLevelCssProps(noComments, `[data-theme="${theme}"][data-surface="liquid-glass"]`) : {};
          const resolved = { ...themeProps, ...lightPal, ...themedPal, ...lightSurf, ...themedSurf };
          const label = `${fileName} [${theme}/${palette}/${surface}]`;

          const bg = parseColorRgba(resolved["--omt-bg"]);
          const grp = compositeOver(parseColorRgba(resolved["--omt-group"]), bg);
          const tile = compositeOver(parseColorRgba(resolved["--omt-tile"]), bg);
          const nestedTile = compositeOver(parseColorRgba(resolved["--omt-tile"]), grp);
          const fg = parseColorRgba(resolved["--omt-fg"]);
          const muted = parseColorRgba(resolved["--omt-muted"]);
          const border = parseColorRgba(resolved["--omt-control-border"]);
          const led = parseColorRgba(resolved["--omt-led-on"]);

          for (const [bgName, bgCol] of [["bg", bg], ["group", grp], ["tile", tile], ["nestedTile", nestedTile]]) {
            const fgCr = wcagContrastRatio(fg, bgCol);
            const mutedCr = wcagContrastRatio(muted, bgCol);
            const borderCr = wcagContrastRatio(border, bgCol);
            const ledCr = wcagContrastRatio(led, bgCol);
            assert.ok(fgCr >= 4.5, `${label} --omt-fg on ${bgName} contrast ${fgCr.toFixed(2)} < 4.5`);
            assert.ok(mutedCr >= 4.5, `${label} --omt-muted on ${bgName} contrast ${mutedCr.toFixed(2)} < 4.5`);
            assert.ok(borderCr >= 3.0, `${label} --omt-control-border on ${bgName} contrast ${borderCr.toFixed(2)} < 3.0`);
            assert.ok(ledCr >= 3.0, `${label} --omt-led-on on ${bgName} contrast ${ledCr.toFixed(2)} < 3.0`);
          }
        }
      }
    }
  }
});

test("v3.0.0 runtime theme sync, updateAppearance via enqueuePatch (with failed save/reset recovery), and 2-step Updater/Storage UI flows", async () => {
  // 1. Runtime Dark <-> Light toggle for syncSettingsTheme & syncSidecarTheme
  const makeRootDoc = () => {
    const attrs = {};
    const styles = {};
    return {
      documentElement: {
        dataset: {},
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k] ?? null; },
        style: {
          colorScheme: "",
          setProperty(k, v) { styles[k] = String(v); },
          getPropertyValue(k) { return styles[k] || ""; }
        }
      }
    };
  };

  const sDoc = makeRootDoc();
  let hostTheme = "dark";
  assert.equal(syncSettingsTheme({ ctx: { theme: hostTheme }, doc: sDoc, win: {}, applyTheme: () => {} }), "dark");
  assert.equal(sDoc.documentElement.dataset.theme, "dark");
  assert.equal(sDoc.documentElement.style.getPropertyValue("color-scheme"), "dark");

  hostTheme = "light";
  assert.equal(syncSettingsTheme({ ctx: { theme: hostTheme }, doc: sDoc, win: {}, applyTheme: () => {} }), "light");
  assert.equal(sDoc.documentElement.dataset.theme, "light");

  // 1b. Partial host-context notification (resize without theme) must preserve explicit dark host theme
  const partialDoc = makeRootDoc();
  const partialWin = { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
  let mergedHostCtx = { theme: "dark" };
  const partialApp = {
    ontoolinput: null,
    ontoolresult: null,
    onhostcontextchanged: null,
    async connect() {},
    getHostContext() { return mergedHostCtx; },
    async callServerTool({ name }) {
      if (name === "workflow_app_get_settings") return { structuredContent: makeSettingsPayload() };
      return { structuredContent: {} };
    }
  };
  const partialCtrl = createSettingsController({ app: partialApp, onRender: () => {} });
  await connectSettingsApp({
    app: partialApp,
    controller: partialCtrl,
    applyTheme: () => {},
    applyVariables: () => {},
    doc: partialDoc,
    win: partialWin
  });
  assert.equal(partialDoc.documentElement.dataset.theme, "dark");
  // Simulate partial notification carrying only containerDimensions (no theme)
  partialApp.onhostcontextchanged({ containerDimensions: { width: 420, height: 800 } });
  assert.equal(partialDoc.documentElement.dataset.theme, "dark", "partial host-context update must not drop dark theme to OS light");
  partialCtrl.dispose();

  // 1c. Updater UI: HTTP failure (ok:false, offline:false) never displays '已是最新'; pendingTransaction offers recover; malformed apply fails closed
  const updErrCalls = [];
  const updErrApp = {
    async callServerTool({ name, arguments: args }) {
      updErrCalls.push({ name, args });
      if (name === "workflow_app_get_settings") return { structuredContent: makeSettingsPayload() };
      if (name === "workflow_app_update") {
        if (args.action === "check" && args.force === false) {
          return {
            structuredContent: {
              ok: false,
              offline: false,
              error: "HTTP 403 rate limit exceeded",
              currentVersion: "3.0.0",
              installed: true,
              pendingTransaction: false,
              installMode: "git",
              activeJobIds: [],
              updateAvailable: false,
              canRecover: false,
              canApply: false
            }
          };
        }
        if (args.action === "check" && args.force === true) {
          return {
            structuredContent: {
              ok: true,
              currentVersion: "3.0.0",
              latestVersion: "3.1.0",
              installed: true,
              pendingTransaction: true,
              installMode: "git",
              activeJobIds: [],
              updateAvailable: true,
              canRecover: true,
              canApply: false,
              blockCode: "PENDING_TRANSACTION",
              blockMessage: "Pending tx"
            }
          };
        }
        if (args.action === "recover") {
          return { structuredContent: { ok: true, recovered: true, currentVersion: "3.0.0" } };
        }
        if (args.action === "apply") {
          return { content: [{ type: "text", text: "ok" }] }; // missing structuredContent!
        }
      }
      return { structuredContent: {} };
    }
  };
  const updDoc = createMockDocument();
  const updRoot = updDoc.createElement("div");
  const updCtrl = createSettingsController({ app: updErrApp, onRender: () => updRender() });
  const updRender = createSettingsRenderer({ rootEl: updRoot, controller: updCtrl, doc: updDoc });
  await updCtrl.loadSettings();
  updCtrl.toggleUpdateDrawer(true, { autoCheck: false });
  await updCtrl.checkUpdate({ force: false });
  const readText = (n) => (n ? (n.textContent || "") + (n.children || []).map(readText).join(" ") : "");
  const httpErrText = readText(updRoot);
  assert.match(httpErrText, /检查失败/);
  assert.match(httpErrText, /HTTP 403 rate limit exceeded/);
  assert.doesNotMatch(httpErrText, /已是最新/);

  // Pending transaction -> recover 2-step UI
  await updCtrl.checkUpdate({ force: true });
  assert.match(readText(updRoot), /修复上次中断的更新/);
  updCtrl.setUpdateConfirmArmed(true);
  await updCtrl.recoverUpdate();
  assert.ok(updErrCalls.some((c) => c.name === "workflow_app_update" && c.args.action === "recover"));

  // Missing structuredContent on applyUpdate must fail closed (never fabricate ok:true)
  updCtrl.state.updateInfo = { ok: true, canApply: true, canRecover: false, updateAvailable: true, latestVersion: "3.1.0" };
  updCtrl.setUpdateConfirmArmed(true);
  const badApply = await updCtrl.applyUpdate();
  assert.equal(badApply, null);
  assert.equal(updCtrl.state.updateResult, null);
  assert.match(updCtrl.state.updateError || "", /响应格式无效/);
  updRender.dispose();
  updCtrl.dispose();

  const rDoc = makeRootDoc();
  let sideBg = "rgb(23, 24, 27)";
  const sideWin = { getComputedStyle: () => ({ getPropertyValue: (k) => (k === "--background" ? sideBg : "") }) };
  assert.equal(syncSidecarTheme(rDoc, sideWin), "dark");
  assert.equal(rDoc.documentElement.style.colorScheme, "dark");
  sideBg = "rgb(249, 249, 251)";
  assert.equal(syncSidecarTheme(rDoc, sideWin), "light");
  assert.equal(rDoc.documentElement.style.colorScheme, "light");

  // 2. updateAppearance routed through enqueuePatch (recovers after failed save/reset) + Updater & Storage 2-step confirmation
  const basePayload = makeSettingsPayload();
  basePayload.settings.appearance = { surfaceMaterial: "matte", backgroundEffect: "none", palette: "slate" };
  let savedSettings = structuredClone(basePayload.settings);
  let failNextSave = true;
  const toolCalls = [];

  const mockApp = {
    async callServerTool({ name, arguments: args }) {
      toolCalls.push({ name, args });
      if (name === "workflow_app_get_settings") {
        return {
          structuredContent: {
            ...structuredClone(basePayload),
            settings: structuredClone(savedSettings)
          }
        };
      }
      if (name === "workflow_app_save_settings") {
        if (failNextSave) {
          failNextSave = false;
          return { isError: true, content: [{ type: "text", text: "Simulated disk error" }] };
        }
        if (args.resetToDefaults) {
          savedSettings = structuredClone(basePayload.settings);
        } else if (args.appearance) {
          savedSettings.appearance = { ...savedSettings.appearance, ...args.appearance };
        }
        return {
          structuredContent: {
            ...structuredClone(basePayload),
            settings: structuredClone(savedSettings)
          }
        };
      }
      if (name === "workflow_app_update") {
        if (args.action === "recover") {
          return { structuredContent: { ok: true, targetDir: "/tmp/mw" } };
        }
        if (args.action === "check") {
          return {
            structuredContent: {
              ok: true,
              currentVersion: "2.5.1",
              latestVersion: "3.0.0",
              tagName: "v3.0.0",
              installMode: "tarball",
              updateAvailable: true,
              canApply: true,
              activeJobIds: []
            }
          };
        }
        return {
          structuredContent: { ok: true, mode: "tarball", version: args.targetVersion }
        };
      }
      if (name === "workflow_app_storage") {
        if (args.action === "scan") {
          return {
            structuredContent: {
              jobs: [
                { id: "codex-prot-1", status: "running", bytes: 100, protected: true, protectReason: "active" },
                { id: "codex-old-1", status: "completed", bytes: 2048, protected: false, protectReason: null }
              ],
              archives: [],
              caches: [{ name: "update_cache.json", bytes: 512 }],
              totals: { jobsBytes: 2148, jobsCount: 2, archivesBytes: 0, archivesCount: 0, cachesBytes: 512, cachesCount: 1, totalBytes: 2660 }
            }
          };
        }
        if (args.dryRun) {
          return {
            structuredContent: {
              ok: true,
              dryRun: true,
              plannedJobs: [{ id: "codex-old-1", bytes: 2048 }],
              plannedArchives: [],
              plannedCaches: [{ name: "update_cache.json", bytes: 512 }],
              estimatedFreedBytes: 2560,
              skipped: []
            }
          };
        }
        return {
          structuredContent: {
            ok: true,
            dryRun: false,
            deletedJobs: [{ id: "codex-old-1", bytes: 2048 }],
            deletedArchives: [],
            deletedCaches: [{ name: "update_cache.json", bytes: 512 }],
            freedBytes: 2560,
            skipped: [],
            summaryAfter: {
              jobs: [{ id: "codex-prot-1", status: "running", bytes: 100, protected: true, protectReason: "active" }],
              archives: [],
              caches: [],
              totals: { jobsBytes: 100, jobsCount: 1, archivesBytes: 0, archivesCount: 0, cachesBytes: 0, cachesCount: 0, totalBytes: 100 }
            }
          }
        };
      }
      return { structuredContent: {} };
    }
  };

  const ctrl = createSettingsController({ app: mockApp, onRender: () => {}, setTimer: (fn) => { fn(); return 1; }, clearTimer: () => {} });
  await ctrl.loadSettings();

  // First updateAppearance fails -> sets error state cleanly
  await ctrl.updateAppearance({ surfaceMaterial: "liquid-glass" });
  assert.ok(ctrl.state.saveError);
  assert.equal(savedSettings.appearance.surfaceMaterial, "matte");

  // Retry via updateAppearance coalesces & recovers cleanly through enqueuePatch
  await ctrl.updateAppearance({ palette: "mauve" });
  assert.equal(ctrl.state.saveError, null);
  assert.equal(savedSettings.appearance.palette, "mauve");
  assert.equal(savedSettings.appearance.surfaceMaterial, "liquid-glass");

  // Updater 2-step confirmation: applyUpdate without arming MUST NOT call action:"apply"
  await ctrl.checkUpdate({ force: true });
  assert.equal(ctrl.state.updateConfirmArmed, false);
  await ctrl.applyUpdate();
  assert.equal(toolCalls.some((c) => c.name === "workflow_app_update" && c.args.action === "apply"), false);
  assert.equal(ctrl.state.updateConfirmArmed, true);
  await ctrl.applyUpdate();
  assert.equal(toolCalls.some((c) => c.name === "workflow_app_update" && c.args.action === "apply" && c.args.targetVersion === "3.0.0"), true);
  assert.equal(ctrl.state.updateResult?.ok, true);

  // Storage 2-step confirmation: scan -> dryRun preview -> execute
  await ctrl.scanStorage();
  assert.equal(ctrl.state.storageScan?.totals?.totalBytes, 2660);
  await ctrl.previewStorageClean({ policy: { clearCaches: true } });
  assert.equal(ctrl.state.storageConfirmPending?.preview?.dryRun, true);
  assert.equal(toolCalls.some((c) => c.name === "workflow_app_storage" && c.args.dryRun === false), false);
  await ctrl.executeStorageClean();
  assert.equal(toolCalls.some((c) => c.name === "workflow_app_storage" && c.args.dryRun === false), true);
  assert.equal(ctrl.state.storageScan?.totals?.totalBytes, 100);

  // Successful recoverUpdate refreshes BOTH settings snapshot and update status
  const getSettingsBeforeRecover = toolCalls.filter((c) => c.name === "workflow_app_get_settings").length;
  await ctrl.recoverUpdate(); // arm
  await ctrl.recoverUpdate(); // execute
  const getSettingsAfterRecover = toolCalls.filter((c) => c.name === "workflow_app_get_settings").length;
  assert.equal(
    getSettingsAfterRecover > getSettingsBeforeRecover,
    true,
    "successful recoverUpdate must refresh settings snapshot via workflow_app_get_settings"
  );

  ctrl.dispose();
});

test("v3.0.0 Sidecar renderer syncs appearance attributes, dot-matrix stage banner, topo backdrop, and pixel-mosaic tails", async () => {
  const prevDoc = globalThis.document;
  const mockDoc = createMockDocument();
  const attrs = {};
  mockDoc.documentElement = {
    dataset: {},
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] ?? null; },
    style: { colorScheme: "" }
  };
  globalThis.document = mockDoc;
  try {
    const convId = "11111111-1111-4111-8111-111111111111";
    const snap = makeSnapshot({ convId, etag: "v3-etag-1" });
    snap.appearance = { surfaceMaterial: "liquid-glass", backgroundEffect: "topo-contour", palette: "mauve" };
    snap.workflow.stepNumber = 5;
    snap.workflow.isRunning = true;
    snap.liveAudit = {
      key: "code:1",
      runId: "run-v3-1",
      mode: "code",
      round: 1,
      status: "running",
      modelLabel: "gpt-6.2-sol",
      provider: "openai",
      startedAt: Date.now() - 5000,
      canCancel: true
    };
    const rootEl = mockDoc.createElement("div");
    let renderFn = () => {};
    const ctrl = createPanelController({
      transport: {
        getConversationId: () => convId,
        fetchSnapshot: async () => snap,
        fetchAgentDetail: async () => null,
        cancelAudit: async () => ({ ok: true }),
        canOpenConversation: () => false,
        openConversation: () => {},
        openAuxPaneFile: () => {}
      },
      onRender: () => renderFn(),
      setTimer: () => 1,
      clearTimer: () => {}
    });
    renderFn = createPanelRenderer({ rootEl, controller: ctrl, doc: mockDoc });
    await ctrl.refreshSnapshot({ force: true });

    assert.equal(attrs["data-surface"], "liquid-glass");
    assert.equal(attrs["data-bg-effect"], "topo-contour");
    assert.equal(attrs["data-palette"], "mauve");
    assert.ok(rootEl.querySelector(".omt-dot-canvas"), "full-bleed dot-matrix canvas substrate must render behind Sidecar");
    assert.ok(rootEl.querySelector(".omt-topo-bg"), "topo backdrop must render when backgroundEffect === topo-contour");
    const banner = rootEl.querySelector(".stage-dotmatrix");
    assert.ok(banner, "dot-matrix stage banner must render");
    assert.equal(banner.getAttribute("aria-label"), "工作流阶段 STEP 5/6");
    assert.equal(
      banner.querySelectorAll(".omt-led-dot:not(.is-lit)").length,
      0,
      "dot-matrix banner must render only lit glyph dots so it blends seamlessly with the unified 8px background dot-matrix canvas"
    );
    const liveTail = rootEl.querySelector(".live-audit-banner")?.querySelector(".omt-pixel-tail");
    assert.ok(liveTail, "live audit banner must render pixel-mosaic tail");
    assert.equal(
      liveTail.getAttribute("preserveAspectRatio"),
      "xMaxYMin meet",
      "pixel-mosaic tail must use meet scaling pinned top-right so tall cards never blow up pixel squares"
    );
    const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const sideCss = fs.readFileSync(path.join(pluginRoot, "mcp", "ui", "styles.css"), "utf8");
    const ctrlCss = fs.readFileSync(path.join(pluginRoot, "mcp", "ui", "settings.css"), "utf8");
    assert.match(sideCss, /\.omt-pixel-tail\s*\{[^}]*max-height:\s*68px;/);
    assert.match(ctrlCss, /\.omt-pixel-tail\s*\{[^}]*max-height:\s*68px;/);
    assert.equal(
      cleanTaskDisplayTitle("Plan v3 — `brain_vlm/` 基模驱动主动三维重建大脑设计与分阶段方案"),
      "brain_vlm/ 基模驱动主动三维重建大脑设计与分阶段方案"
    );
    assert.equal(
      cleanTaskDisplayTitle("Final Plan: My Workflow `v3.0.0` UI"),
      "My Workflow v3.0.0 UI"
    );
    assert.equal(
      cleanTaskDisplayTitle("Replay Audit Hardening & Final Offline Acceptance (`replay_in..."),
      "Replay Audit Hardening & Final Offline Acceptance (replay_in..."
    );
    assert.equal(cleanTaskDisplayTitle("`"), "");
    const topbarCard = rootEl.querySelector(".topbar-card");
    assert.ok(topbarCard, "Sidecar must wrap task title & status bar inside frosted .topbar-card");
    assert.equal(
      topbarCard.querySelectorAll(".status-dot").length,
      1,
      "Sidecar topbar must show a single status dot with no duplicate brand dot"
    );
    assert.equal(rootEl.querySelector(".brand"), null, "redundant .brand My Workflow row must be removed");
    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Sidecar topbar Option A single-row CSS contract and backtick-safe title rendering", async () => {
  const prevDoc = globalThis.document;
  const mockDoc = createMockDocument();
  globalThis.document = mockDoc;
  try {
    const convId = "abcdef12-3456-4789-9012-34567890abcd";
    const renderTitleCase = async (rawTitle) => {
      const snap = makeSnapshot({ convId, etag: `etag-${rawTitle.length}` });
      snap.conversations = [{ id: convId, title: rawTitle }];
      const rootEl = mockDoc.createElement("div");
      let renderFn = () => {};
      const ctrl = createPanelController({
        transport: makeTransport({ getConversationId: () => convId, fetchSnapshot: async () => snap }),
        onRender: () => renderFn(),
        setTimer: () => 1,
        clearTimer: () => {}
      });
      renderFn = createPanelRenderer({ rootEl, controller: ctrl, doc: mockDoc });
      await ctrl.refreshSnapshot({ force: true });
      const titleEl = rootEl.querySelector(".topbar-conv-title");
      const statusTextEl = rootEl.querySelector(".status-pill-text");
      const result = {
        text: titleEl?.textContent,
        title: titleEl?.getAttribute("title"),
        hasStatusText: Boolean(statusTextEl)
      };
      ctrl.dispose();
      return result;
    };

    const unpaired = await renderTitleCase("Replay Audit Hardening & Final Offline Acceptance (`replay_in...");
    assert.equal(unpaired.text, "Replay Audit Hardening & Final Offline Acceptance (replay_in...");
    assert.equal(unpaired.title, "Replay Audit Hardening & Final Offline Acceptance (replay_in...");
    assert.equal(unpaired.hasStatusText, true, "status pill text must carry .status-pill-text for ellipsis truncation");

    const backtickOnly = await renderTitleCase("`");
    assert.equal(backtickOnly.text, convId.slice(0, 8), "backtick-only title must fall back to conversation ID prefix");
    assert.equal(backtickOnly.title, convId.slice(0, 8), "hover title must never restore raw backticks");

    const sideCss = fs.readFileSync(path.join(rootDir, "mcp", "ui", "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = parseCssRuleBlocks(sideCss);
    const bodyOf = (sel) => {
      const block = rules.find((b) => b.selector === sel);
      assert.ok(block, `Missing CSS rule for ${sel}`);
      return block.body;
    };
    assert.match(bodyOf(".topbar-meta-row"), /flex-wrap\s*:\s*nowrap;/);
    assert.match(bodyOf(".topbar-meta-left"), /flex-wrap\s*:\s*nowrap;/);
    assert.match(bodyOf(".archive-select"), /min-width\s*:\s*84px;/);
    for (const sel of [".status-pill", ".badge.archive-readonly-badge", ".archive-select", ".icon-btn.refresh-icon-btn"]) {
      assert.match(bodyOf(sel), /block-size\s*:\s*28px;/, `${sel} must unify height to block-size: 28px`);
    }
    assert.match(bodyOf(".icon-btn.refresh-icon-btn"), /padding\s*:\s*0;/);
    assert.match(bodyOf(".badge.archive-readonly-badge"), /padding\s*:\s*0 8px;/);
    assert.match(bodyOf(".status-pill-text"), /overflow\s*:\s*hidden;/);
    assert.match(bodyOf(".status-pill-text"), /text-overflow\s*:\s*ellipsis;/);
    assert.match(bodyOf(".topbar-archive-bar"), /display\s*:\s*flex;/);
    assert.match(bodyOf(".icon-btn.return-live-btn"), /width\s*:\s*100%;/);
    assert.match(bodyOf(".icon-btn.return-live-btn"), /block-size\s*:\s*28px;/);
    assert.match(bodyOf(".icon-btn.return-live-btn"), /padding\s*:\s*0 10px;/);

    const narrowContainerBody = bodyOf("@container (max-width: 360px)");
    assert.equal(narrowContainerBody.includes(".topbar-row2"), false, "stale .topbar-row2 rule must be removed");
    assert.equal(
      /\.archive-select\s*\{[^}]*width\s*:\s*100%/.test(narrowContainerBody),
      false,
      "@container (max-width: 360px) must not force .archive-select to width: 100%"
    );

    // Capsule tabbar must never wrap into a 2-row balloon and narrow overrides must follow base .tab-btn
    assert.match(bodyOf(".tabbar"), /flex-wrap\s*:\s*nowrap;/);
    assert.match(bodyOf(".tab-btn"), /white-space\s*:\s*nowrap;/);
    assert.match(bodyOf(".tab-label"), /text-overflow\s*:\s*ellipsis;/);
    assert.match(bodyOf(".tab-count"), /flex-shrink\s*:\s*0;/);
    const tabBtnIdx = rules.findIndex((b) => b.selector === ".tab-btn");
    const narrowIdx = rules.findIndex((b) => b.selector === "@container (max-width: 360px)");
    assert.ok(narrowIdx > tabBtnIdx, "@container (max-width: 360px) must appear after .tab-btn so narrow padding wins");
    assert.match(narrowContainerBody, /\.tab-btn\s*\{[^}]*padding\s*:\s*4px 6px;/);
  } finally {
    globalThis.document = prevDoc;
  }
});

// =============================================================================
// v3.1.0 Bare Hero, save-pill Lifecycle & Async dispose(), Sidecar IA,
// Member-First Swarm Card, and Dual-Panel Upper Pixel Notch CSS Contract
// =============================================================================

function parseCssRuleBlocks(cssText) {
  const blocks = [];
  let i = 0;
  while (i < cssText.length) {
    const open = cssText.indexOf("{", i);
    if (open < 0) break;
    const selector = cssText.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < cssText.length && depth > 0) {
      if (cssText[j] === "{") depth += 1;
      else if (cssText[j] === "}") depth -= 1;
      j += 1;
    }
    const body = cssText.slice(open + 1, j - 1);
    if (selector.startsWith("@media")) {
      blocks.push({ media: selector, body, nested: parseCssRuleBlocks(body) });
    } else {
      blocks.push({ selector, body });
    }
    i = j;
  }
  return blocks;
}

function splitTopLevelCommas(input) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

test("v3.1.0 Control Center renders bare MY WORKFLOW + dot-matrix V3.1.0 hero with intact tablist aria-label", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    const rootEl = doc.createElement("div");
    const mockApp = {
      ontoolinput: null,
      ontoolresult: null,
      onhostcontextchanged: null,
      async connect() {},
      getHostContext() { return { theme: "dark" }; },
      async callServerTool(req) {
        if (req.name === "workflow_app_get_settings") return { structuredContent: makeRichSettingsPayload() };
        return { structuredContent: {} };
      }
    };
    let renderFn = () => {};
    const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn(), setTimer: () => 1, clearTimer: () => {} });
    renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
    await connectSettingsApp({ app: mockApp, controller: ctrl, applyTheme: () => {}, applyVariables: () => {}, doc });

    const header = rootEl.querySelector(".settings-header");
    assert.ok(header, "Control Center header must exist");
    assert.equal(header.textContent.includes("My Workflow 总控中心"), false, "visible 'My Workflow 总控中心' heading must be removed");
    assert.equal(rootEl.querySelector(".version-pill"), null, ".version-pill must be removed");

    const heroLabels = [header, ...header.querySelectorAll("[aria-label]")].map((n) => n.getAttribute("aria-label") || "");
    assert.ok(heroLabels.some((l) => /MY WORKFLOW/i.test(l)), "MY WORKFLOW dot-matrix banner must be present");
    assert.ok(heroLabels.some((l) => /版本\s*3\.3$|V3\.3$/i.test(l)), "compact 2-digit dot-matrix V3.3 badge must be present");
    assert.ok(
      header
        .querySelectorAll(".omt-led-dot")
        .filter((n) => /\bis-lit\b/.test(n.getAttribute("class") || n.className || "")).length > 0,
      "dot-matrix hero must render lit LED dots"
    );

    const tablist = rootEl.querySelector('[role="tablist"]');
    assert.ok(tablist);
    assert.equal(tablist.getAttribute("aria-label"), "My Workflow 总控中心");

    const ctrlCss = fs.readFileSync(path.join(rootDir, "mcp", "ui", "settings.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const headerRules = parseCssRuleBlocks(ctrlCss).filter((b) => b.selector && splitTopLevelCommas(b.selector).includes(".settings-header"));
    assert.ok(headerRules.length > 0, "settings.css must style .settings-header");
    for (const rule of headerRules) {
      assert.equal(/(?:^|;)\s*background(?:-color)?\s*:(?!\s*(?:transparent|none)\b)/i.test(rule.body), false, ".settings-header must not have box background");
      assert.equal(/(?:^|;)\s*border(?:-color|-width|-style)?\s*:(?!\s*(?:none|0)\b)/i.test(rule.body), false, ".settings-header must not have box border");
    }

    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v3.1.0 save-pill lifecycle covers dirty/unsaved, saveError, saving, transient justSaved, idle hidden, and async dispose() safety", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    let nextTimerId = 1;
    const timers = new Map();
    const setTimer = (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    };
    const clearTimer = (id) => {
      timers.delete(id);
    };

    const payload = makeSettingsPayload();
    let mode = "ok";
    let pendingTool = null;
    const mockApp = {
      ontoolinput: null,
      ontoolresult: null,
      onhostcontextchanged: null,
      async connect() {},
      getHostContext() { return { theme: "dark" }; },
      async callServerTool({ name, arguments: args }) {
        if (name === "workflow_app_get_settings") return { structuredContent: structuredClone(payload) };
        if (name === "workflow_app_save_settings") {
          if (mode === "error") {
            return { isError: true, content: [{ text: "disk write denied" }] };
          }
          if (mode === "deferred") {
            return await pendingTool.promise;
          }
          if (args?.appearance) {
            payload.settings.appearance = { ...payload.settings.appearance, ...args.appearance };
          }
          return { structuredContent: structuredClone(payload) };
        }
        return { structuredContent: {} };
      }
    };

    const rootEl = doc.createElement("div");
    let renderFn = () => {};
    let renderCount = 0;
    const ctrl = createSettingsController({
      app: mockApp,
      onRender: () => {
        renderCount += 1;
        renderFn();
      },
      setTimer,
      clearTimer
    });
    renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
    await ctrl.loadSettings();

    // 1. Idle saved -> hidden
    const idleStatus = ctrl.getSaveStatus();
    assert.equal(idleStatus.key, "saved");
    assert.equal(idleStatus.visible, false);
    const idlePill = rootEl.querySelector(".save-pill");
    assert.ok(idlePill);
    assert.equal(Boolean(idlePill.hidden), true);

    // 2. Dirty/unsaved & saveError -> visible persistently on the same persistent DOM node
    mode = "error";
    await ctrl.updateAppearance({ palette: "mauve" });
    const errStatus = ctrl.getSaveStatus();
    assert.equal(errStatus.key, "unsaved");
    assert.equal(errStatus.visible, true);
    assert.equal(rootEl.querySelector(".save-pill"), idlePill, ".save-pill must stay mounted in place across renders");
    assert.equal(Boolean(idlePill.hidden), false);

    // Clear saveError while keeping dirty state -> still persistently visible
    ctrl.state.saveError = null;
    const dirtyStatus = ctrl.getSaveStatus();
    assert.equal(dirtyStatus.key, "unsaved");
    assert.equal(dirtyStatus.visible, true);

    // 3. Saving -> visible; saving -> saved -> justSaved transient (1800ms) -> idle hidden
    pendingTool = deferred();
    mode = "deferred";
    const savePromise = ctrl.updateAppearance({ palette: "sand" });
    await Promise.resolve();
    const savingStatus = ctrl.getSaveStatus();
    assert.equal(savingStatus.key, "saving");
    assert.equal(savingStatus.visible, true);
    assert.equal(Boolean(rootEl.querySelector(".save-pill")?.hidden), false);

    payload.settings.appearance = { ...payload.settings.appearance, palette: "sand" };
    pendingTool.resolve({ structuredContent: structuredClone(payload) });
    await savePromise;

    const justSavedStatus = ctrl.getSaveStatus();
    assert.equal(justSavedStatus.key, "saved");
    assert.equal(justSavedStatus.visible, true);
    assert.equal(Boolean(rootEl.querySelector(".save-pill")?.hidden), false);
    assert.ok(timers.size >= 1, "justSaved must schedule an auto-hide timer");

    for (const [id, entry] of [...timers.entries()]) {
      timers.delete(id);
      entry.fn();
    }
    const postTimerStatus = ctrl.getSaveStatus();
    assert.equal(postTimerStatus.key, "saved");
    assert.equal(postTimerStatus.visible, false);
    assert.equal(rootEl.querySelector(".save-pill"), idlePill, ".save-pill node identity must persist through fade-out expiry");
    assert.equal(Boolean(idlePill.hidden), true);

    // 4. Async dispose() safety: in-flight save + queued save settle cleanly, no post-dispose render, justSaved===false, no dangling timer
    pendingTool = deferred();
    mode = "deferred";
    const inFlightSave = ctrl.updateAppearance({ surfaceMaterial: "liquid-glass" });
    await Promise.resolve();
    const queuedSave = ctrl.updateAppearance({ backgroundEffect: "topo-contour" });
    assert.equal(ctrl.getSaveStatus().key, "saving");

    const rendersBeforeDispose = renderCount;
    ctrl.dispose();
    assert.equal(ctrl.state.justSaved, false);
    assert.equal(timers.size, 0, "dispose() must clear all active timers");

    payload.settings.appearance = { ...payload.settings.appearance, surfaceMaterial: "liquid-glass" };
    pendingTool.resolve({ structuredContent: structuredClone(payload) });

    const settled = await Promise.race([
      Promise.allSettled([inFlightSave, queuedSave]).then((r) => ({ timedOut: false, r })),
      new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 500))
    ]);
    assert.equal(settled.timedOut, false, "save promises must settle cleanly after dispose()");
    assert.equal(renderCount, rendersBeforeDispose, "onRender must not be called after dispose()");
    assert.equal(ctrl.state.justSaved, false, "justSaved must remain false after in-flight save resolves post-dispose");
    assert.equal(ctrl.getSaveStatus().visible, false, "save status must remain hidden post-dispose");
    assert.equal(timers.size, 0, "no dangling timer may be scheduled after dispose()");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v3.1.0 Sidecar IA: 工作流 heading without Base sha, 成员与模型动态 tab, plain-Chinese formatVerdictDigest, and strict member-first renderSwarmCard", async () => {
  const prevDoc = globalThis.document;
  const mockDoc = createMockDocument();
  globalThis.document = mockDoc;
  try {
    const convId = "77777777-7777-4777-8777-777777777777";
    const workerMatchConv = "88888888-8888-4888-8888-888888888881";
    const workerStaleConv = "88888888-8888-4888-8888-888888888882";

    const renderWithSnap = async (snap) => {
      const rootEl = mockDoc.createElement("div");
      let renderFn = () => {};
      const ctrl = createPanelController({
        transport: makeTransport({
          getConversationId: () => snap.conversationId,
          fetchSnapshot: async () => snap
        }),
        setTimer: () => 1,
        clearTimer: () => {},
        onRender: () => renderFn()
      });
      renderFn = createPanelRenderer({ rootEl, controller: ctrl, doc: mockDoc });
      await ctrl.refreshSnapshot({ force: true });
      return { rootEl, ctrl };
    };

    // 1. Heading "工作流", no "6 步工作流", no Base <sha>, tab "成员与模型动态", strict member-first join
    const snapActive = makeSnapshot({ convId, etag: "v31-ia-1" });
    snapActive.workflow.baselineSha = "deadbeef";
    snapActive.digest.planSummary = {
      badge: "Plan 2/5",
      roundCount: 2,
      verdictTrail: ["REVISE", "PASS"],
      latestFindingsCount: 0,
      latestBlockingCount: 0,
      latestSeverityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 },
      latestVerdict: "PASS",
      targetTab: "reviews"
    };
    snapActive.digest.codeSummary = {
      badge: "Code 2/5",
      roundCount: 2,
      verdictTrail: ["REVISE", "REVISE"],
      latestFindingsCount: 5,
      latestBlockingCount: 3,
      latestSeverityCounts: { CRITICAL: 1, HIGH: 1, MEDIUM: 1, LOW: 2 },
      latestVerdict: "REVISE",
      targetTab: "reviews"
    };
    snapActive.digest.activeAgents = [];
    snapActive.agents = [
      {
        ...snapActive.agents[0],
        agentId: "backend-core",
        conversationId: workerMatchConv,
        swarmRunId: "coding-run-v31",
        name: "backend-core",
        model: "gemini-4-hydrogen-high",
        primaryModelLabel: "gemini-4-hydrogen-high",
        outcome: "running",
        group: "active",
        touchedFileCount: 2,
        liveAction: "Editing server.mjs"
      },
      {
        ...snapActive.agents[0],
        agentId: "stale-worker",
        conversationId: workerStaleConv,
        swarmRunId: "old-run-999",
        name: "stale-worker",
        model: "gemini-4-carbon-low",
        primaryModelLabel: "gemini-4-carbon-low",
        outcome: "waiting",
        group: "current",
        touchedFileCount: 9,
        liveAction: "Stale row must not join"
      }
    ];
    snapActive.swarm = {
      runId: "coding-run-v31",
      isStarting: false,
      memberConvIds: [workerMatchConv],
      memberAgentIds: ["backend-core"],
      startupMilestones: [],
      title: "v3.1.0 Swarm",
      goalTitle: "UI Overhaul",
      goalLine: "Notch panels",
      isCurrentRun: true,
      milestones: [],
      boardTail: []
    };

    const { rootEl: r1, ctrl: c1 } = await renderWithSnap(snapActive);
    const allText = r1.textContent;
    assert.ok(allText.includes("工作流"), "Sidecar must render 工作流 heading");
    assert.ok(allText.includes("计划 2/2") && allText.includes("代码 0/2"), "Sidecar pipeline badges must localize Plan/Code to 计划/代码");
    assert.equal(allText.includes("6 步工作流"), false, "6 步工作流 heading must be removed");
    assert.equal(/Base\s+[0-9a-f]{7,}/i.test(allText), false, "Base <sha> badge must be removed");
    assert.equal(allText.includes("deadbeef"), false, "baselineSha value must not be rendered as Base badge");
    assert.ok(allText.includes("成员与模型动态"), "Tab must be renamed to 成员与模型动态");
    assert.equal(allText.includes("子代理与动态"), false, "Old tab label 子代理与动态 must be removed");

    const tiles = r1.querySelectorAll(".digest-tile");
    assert.match(tiles[0].textContent, /第 2 轮已通过/);
    assert.match(tiles[0].getAttribute("title") || "", /R1 REVISE → R2 PASS/);
    assert.match(tiles[2].textContent, /已审 2 轮 · 末轮待修 3 项/);
    assert.match(tiles[2].getAttribute("title") || "", /R1 REVISE → R2 REVISE/);

    const swarmCard = r1.querySelector(".swarm-panel");
    assert.ok(swarmCard, ".swarm-panel must render");
    assert.ok(swarmCard.textContent.includes("backend-core"), "matching member must appear in swarm card");
    assert.ok(swarmCard.textContent.includes("gemini-4-hydrogen-high"), "member model must appear in swarm card");
    assert.equal(swarmCard.textContent.includes("stale-worker"), false, "mismatched swarmRunId/memberConvIds worker must NOT appear in swarm card");
    c1.dispose();

    // 2. Additional formatVerdictDigest branches + startup phase with coordinator line
    const snapStartup = makeSnapshot({ convId, etag: "v31-ia-2" });
    snapStartup.digest.planSummary = {
      badge: "Plan 2/5",
      roundCount: 2,
      verdictTrail: ["REVISE", "PASS"],
      latestFindingsCount: 2,
      latestBlockingCount: 0,
      latestSeverityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 2 },
      latestVerdict: "PASS",
      targetTab: "reviews"
    };
    snapStartup.digest.codeSummary = {
      badge: "Code 2/5",
      roundCount: 2,
      verdictTrail: ["REVISE", "REVISE"],
      latestFindingsCount: 4,
      latestBlockingCount: null,
      latestSeverityCounts: null,
      latestVerdict: "REVISE",
      targetTab: "reviews"
    };
    snapStartup.digest.activeAgents = [];
    snapStartup.agents = [];
    snapStartup.swarm = {
      runId: "coding-start-1",
      isStarting: true,
      memberConvIds: [],
      memberAgentIds: [],
      startupMilestones: [
        { seq: 1, agent: "coordinator", summary: "正在拆解并行切片并准备启动成员", time: "2026-12-22T10:15:00.000Z" }
      ],
      title: "Starting Swarm",
      goalTitle: "Startup",
      goalLine: "Waiting for members",
      isCurrentRun: true,
      milestones: [],
      boardTail: []
    };
    const { rootEl: r2, ctrl: c2 } = await renderWithSnap(snapStartup);
    const tiles2 = r2.querySelectorAll(".digest-tile");
    assert.match(tiles2[0].textContent, /第 2 轮已通过 · 含 2 项建议/);
    assert.match(tiles2[2].textContent, /已审 2 轮 · 末轮要点 4 项/);
    const startCard = r2.querySelector(".swarm-panel");
    assert.ok(startCard);
    assert.match(startCard.textContent, /准备中/);
    assert.match(startCard.textContent, /正在拆解并行切片并准备启动成员/);
    c2.dispose();

    // 3. Closed unfinished worker renders 已关闭 (not green 已完工 0/1); monitor-only non-starting renders 监控中 (not 准备中)
    const snapClosed = makeSnapshot({ convId, etag: "v31-ia-3" });
    snapClosed.digest.activeAgents = [];
    snapClosed.agents = [
      {
        ...snapClosed.agents[0],
        agentId: "killed-worker",
        conversationId: workerMatchConv,
        swarmRunId: "coding-closed-1",
        name: "killed-worker",
        outcome: "closed",
        group: "current"
      }
    ];
    snapClosed.swarm = {
      runId: "coding-closed-1",
      isStarting: false,
      memberConvIds: [workerMatchConv],
      memberAgentIds: ["killed-worker"],
      startupMilestones: [],
      title: "Closed Swarm",
      goalTitle: "",
      goalLine: "",
      isCurrentRun: true,
      milestones: [],
      boardTail: []
    };
    const { rootEl: r3, ctrl: c3 } = await renderWithSnap(snapClosed);
    const closedCard = r3.querySelector(".swarm-panel");
    assert.match(closedCard.textContent, /已关闭/);
    assert.equal(closedCard.textContent.includes("已完工 0/1"), false, "closed unfinished worker must not render 已完工 0/1");
    c3.dispose();

    const snapMonOnly = makeSnapshot({ convId, etag: "v31-ia-4" });
    snapMonOnly.digest.activeAgents = [];
    snapMonOnly.agents = [];
    snapMonOnly.swarm = {
      runId: "mon-only-1",
      isStarting: false,
      memberConvIds: [],
      memberAgentIds: [],
      startupMilestones: [],
      title: "Mon Only",
      goalTitle: "",
      goalLine: "",
      isCurrentRun: true,
      milestones: [],
      boardTail: []
    };
    const { rootEl: r4, ctrl: c4 } = await renderWithSnap(snapMonOnly);
    const monCard = r4.querySelector(".swarm-panel");
    assert.match(monCard.textContent, /监控中/);
    assert.equal(monCard.textContent.includes("准备中"), false, "non-starting swarm must not render 准备中");
    assert.equal(monCard.querySelector(".swarm-startup-row"), null, "non-starting swarm must not render startup row");
    assert.equal(monCard.textContent.includes("协调者已启动协作"), false, "non-starting swarm must not render startup copy");
    c4.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v3.1 dual-panel smooth rounded frosted card CSS contract in settings.css and styles.css (no pixel notches)", () => {
  const cases = [
    { file: "settings.css", hosts: [".omt-group", ".section-card", ".omt-drawer"] },
    { file: "styles.css", hosts: [".omt-group", ".panel", ".topbar-card", ".swarm-panel", ".agent-card", ".digest-tile"] }
  ];

  for (const { file, hosts } of cases) {
    const css = fs.readFileSync(path.join(rootDir, "mcp", "ui", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const blocks = parseCssRuleBlocks(css);
    const topRules = blocks.filter((b) => Boolean(b.selector));

    assert.equal(css.includes("--omt-notch-"), false, `${file} must not retain pixel-notch CSS variables`);
    assert.equal(/clip-path\s*:\s*polygon\(\s*12px/i.test(css), false, `${file} must not retain pixel-notch clip-path polygons`);

    for (const h of hosts) {
      const hasNotchPseudo = topRules.some((b) =>
        splitTopLevelCommas(b.selector).some((s) => s === `${h}::before` || s === `${h}::after`)
      );
      assert.equal(hasNotchPseudo, false, `${file} must not define pixel-notch pseudo-elements on ${h}`);
    }

    const surfaceRules = topRules.filter((b) =>
      splitTopLevelCommas(b.selector).some((s) => hosts.includes(s)) &&
      /border-radius\s*:/i.test(b.body) &&
      /backdrop-filter\s*:\s*var\(--omt-backdrop\)/i.test(b.body)
    );
    const coveredHosts = new Set(surfaceRules.flatMap((b) => splitTopLevelCommas(b.selector)));
    for (const h of hosts) {
      assert.ok(coveredHosts.has(h), `${file} must define rounded frosted surface rule for ${h}`);
    }

    // Accessibility fallbacks: forced-colors & prefers-reduced-transparency
    const forcedBlocks = blocks.filter((b) => b.media && /forced-colors\s*:\s*active/i.test(b.media));
    assert.ok(forcedBlocks.length > 0, `${file} must include @media (forced-colors: active)`);
    const forcedText = forcedBlocks.map((b) => b.body).join("\n");
    assert.match(forcedText, /CanvasText/i, `${file} forced-colors must restore CanvasText border`);

    const reducedBlocks = blocks.filter((b) => b.media && /prefers-reduced-transparency\s*:\s*reduce/i.test(b.media));
    assert.ok(reducedBlocks.length > 0, `${file} must include @media (prefers-reduced-transparency: reduce)`);
    const reducedText = reducedBlocks.map((b) => b.body).join("\n");
    assert.match(reducedText, /backdrop-filter\s*:\s*none/i, `${file} prefers-reduced-transparency must disable backdrop-filter`);
    assert.match(reducedText, /\[data-theme="dark"\]\[data-palette="slate"\]/i, `${file} reduced-transparency must override matte dark palette specificity`);
    assert.match(reducedText, /\[data-theme="light"\]\[data-palette="sand"\]/i, `${file} reduced-transparency must override matte light palette specificity`);
  }
});

test("v3.1.0 Control Center 当前分工 overview displays configured plan/code review round caps", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    const rootEl = doc.createElement("div");
    const payload = makeRichSettingsPayload();
    payload.settings.reviewPolicies = { plan: "converge_5", code: "converge_3" };
    const mockApp = {
      async callServerTool(req) {
        if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
        return { structuredContent: {} };
      }
    };
    let renderFn = () => {};
    const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn() });
    renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
    await ctrl.loadSettings();

    const nav = rootEl.querySelector(".topology-card");
    assert.match(nav.querySelector('[data-topo-stage="plan"]').textContent, /最多 5 轮/);
    assert.match(nav.querySelector('[data-topo-stage="code"]').textContent, /最多 3 轮/);

    ctrl.state.draftSettings.reviewPolicies = { plan: "quick_1", code: "pass_early" };
    renderFn();
    const nav2 = rootEl.querySelector(".topology-card");
    assert.match(nav2.querySelector('[data-topo-stage="plan"]').textContent, /1 轮快速/);
    assert.equal(nav2.querySelector('[data-topo-stage="plan"]').textContent.includes("quick_1"), false);
    assert.match(nav2.querySelector('[data-topo-stage="code"]').textContent, /最多 2 轮/);
    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v3.3 hash2d matches verbatim slider-engine.js reference vectors and is shared without duplication", () => {
  const vectors = [
    [0, 0, 0.26129898824729025],
    [1, 0, 0.008008422097191215],
    [0, 1, 0.67041404126212],
    [12, 3, 0.7458511805161834],
    [43, 3, 0.2614130936563015],
    [-1, -2, 0.10359194409102201]
  ];
  for (const [x, y, expected] of vectors) {
    const actual = hash2d(x, y);
    assert.equal(actual, expected, `hash2d(${x}, ${y}) must match verbatim reference vector`);
    assert.equal(hash2d(x, y), expected, "hash2d must be deterministic");
    assert.ok(actual >= 0 && actual < 1, "hash2d output must stay in [0, 1)");
  }
  const sliderSrc = fs.readFileSync(path.join(rootDir, "mcp", "ui", "settings", "slider-engine.js"), "utf8");
  assert.match(sliderSrc, /import\s+\{\s*hash2d\s*\}\s+from\s+"\.\.\/visual-primitives\.js"/);
  assert.equal(/function\s+hash2d\s*\(/.test(sliderSrc), false, "slider-engine.js must not duplicate hash2d");
});

function createOpticalTestEnv({ width = 160, height = 22, dpr = 2, hasRoundRect = true } = {}) {
  const resizeObservers = [];
  const mutationObservers = [];
  const mqListeners = new Map();
  const mqMatches = new Map([
    ["(prefers-reduced-motion: reduce)", false],
    ["(forced-colors: active)", false]
  ]);
  let nextRafId = 1;
  const rafQueue = new Map();
  const cancelledRafIds = [];
  let docHidden = false;
  let curWidth = width;
  let curHeight = height;

  function makeMockCtx() {
    const record = {
      setTransformCalls: [],
      clearRectCalls: [],
      radialGradients: [],
      fillRectCalls: [],
      roundRectCalls: 0,
      rectCalls: 0,
      fills: []
    };
    let currentStyle = "";
    let lastShape = null;
    const ctx = {
      _record: record,
      set fillStyle(v) {
        currentStyle = v;
      },
      get fillStyle() {
        return currentStyle;
      },
      setTransform(...args) {
        record.setTransformCalls.push(args);
      },
      clearRect(...args) {
        record.clearRectCalls.push(args);
        record.fills = [];
      },
      createRadialGradient(...args) {
        const stops = [];
        const grad = {
          args,
          stops,
          addColorStop(offset, color) {
            stops.push({ offset, color });
          }
        };
        record.radialGradients.push(grad);
        return grad;
      },
      fillRect(x, y, w, h) {
        record.fillRectCalls.push({ x, y, w, h, fill: currentStyle });
      },
      beginPath() {
        lastShape = null;
      },
      rect(x, y, w, h) {
        record.rectCalls += 1;
        lastShape = { x, y, w, h, r: 0, kind: "rect" };
      },
      fill() {
        if (lastShape) {
          record.fills.push({ ...lastShape, fill: currentStyle });
        }
      }
    };
    if (hasRoundRect) {
      ctx.roundRect = (x, y, w, h, r) => {
        record.roundRectCalls += 1;
        lastShape = { x, y, w, h, r, kind: "roundRect" };
      };
    }
    return ctx;
  }

  class EnvNode {
    constructor(nodeType, tagName = "") {
      this.nodeType = nodeType;
      this.tagName = tagName.toUpperCase();
      this.attrs = {};
      this.children = [];
      this.parentNode = null;
      this.className = "";
      this.id = "";
      this._textContent = "";
      this._isConnected = false;
      this.width = 0;
      this.height = 0;
      this._ctx = this.tagName === "CANVAS" ? makeMockCtx() : null;
      this.dataset = {};
      this.style = {
        _map: new Map(),
        setProperty(k, v) { this._map.set(k, String(v)); },
        getPropertyValue(k) { return this._map.get(k) || ""; },
        removeProperty(k) { this._map.delete(k); }
      };
      this.disabled = false;
      this.selected = false;
      this.checked = false;
      this.open = false;
      this.value = "";
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollCalls = [];
      this._listeners = new Map();
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get isConnected() {
      return this._isConnected;
    }
    setConnectedTree(flag) {
      this._isConnected = flag;
      for (const ch of this.children) ch.setConnectedTree?.(flag);
    }
    get hidden() {
      if (!Object.prototype.hasOwnProperty.call(this.attrs, "hidden")) return false;
      return this.attrs.hidden === "until-found" ? "until-found" : true;
    }
    set hidden(v) {
      if (v === "until-found") this.attrs.hidden = "until-found";
      else if (v) this.attrs.hidden = "";
      else delete this.attrs.hidden;
    }
    get textContent() {
      if (this.nodeType === 3) return this._textContent;
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this._textContent = String(v ?? "");
      for (const prev of this.children) {
        prev.parentNode = null;
        prev.setConnectedTree?.(false);
      }
      this.children = [];
    }
    set innerHTML(_v) {
      throw new Error("innerHTML assignment is forbidden");
    }
    setAttribute(k, v) {
      const s = String(v);
      this.attrs[k] = s;
      if (k === "id") this.id = s;
      if (k === "class") this.className = s;
      if (k === "open") this.open = true;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = s;
      }
    }
    getAttribute(k) {
      if (k === "class") return this.className;
      if (k === "id") return this.id;
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    hasAttribute(k) {
      if (k === "class") return Boolean(this.className);
      if (k === "id") return Boolean(this.id);
      return Object.prototype.hasOwnProperty.call(this.attrs, k);
    }
    removeAttribute(k) {
      delete this.attrs[k];
      if (k === "open") this.open = false;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        delete this.dataset[camel];
      }
    }
    toggleAttribute(k, force) {
      const shouldSet = force === undefined ? !this.hasAttribute(k) : Boolean(force);
      if (shouldSet) this.setAttribute(k, "");
      else this.removeAttribute(k);
      return shouldSet;
    }
    append(...items) {
      for (const item of items) {
        if (item == null) continue;
        if (item.nodeType === 11) {
          for (const fragChild of [...item.children]) this.appendChild(fragChild);
        } else if (typeof item === "string") {
          const t = new EnvNode(3);
          t._textContent = item;
          this.appendChild(t);
        } else {
          this.appendChild(item);
        }
      }
    }
    appendChild(child) {
      if (child.parentNode) {
        child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
      }
      child.parentNode = this;
      child.setConnectedTree?.(this._isConnected);
      this.children.push(child);
      if (this.tagName === "SELECT" && child.tagName === "OPTION" && (child.selected || !this.value)) {
        this.value = child.value;
      }
      return child;
    }
    replaceChildren(...items) {
      for (const prev of this.children) {
        prev.parentNode = null;
        prev.setConnectedTree?.(false);
      }
      this.children = [];
      this.append(...items);
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
        this.setConnectedTree(false);
      }
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(ev) {
      const event = typeof ev === "string" ? { type: ev } : ev;
      if (!event.target) event.target = this;
      if (!event.currentTarget) event.currentTarget = this;
      for (const fn of [...(this._listeners.get(event.type) || [])]) fn(event);
      if (typeof this[`on${event.type}`] === "function") this[`on${event.type}`](event);
    }
    focus() {
      if (!this.disabled) doc.activeElement = this;
    }
    scrollIntoView(opts) {
      this.scrollCalls.push(opts);
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: curWidth, height: curHeight };
    }
    getContext(kind) {
      return kind === "2d" ? this._ctx : null;
    }
    matches(sel) {
      if (sel === ":popover-open") return Boolean(this._popoverOpen);
      return false;
    }
    showModal() {
      this.open = true;
      this.isModal = true;
      this.setAttribute("open", "");
    }
    close(returnVal) {
      if (returnVal !== undefined) this.returnValue = String(returnVal);
      this.open = false;
      this.isModal = false;
      this.removeAttribute("open");
      this.dispatchEvent({ type: "close" });
    }
    showPopover() {
      this._popoverOpen = true;
      this.dispatchEvent({ type: "toggle", newState: "open", oldState: "closed", currentTarget: this });
    }
    hidePopover() {
      this._popoverOpen = false;
      this.dispatchEvent({ type: "toggle", newState: "closed", oldState: "open", currentTarget: this });
    }
    querySelectorAll(selector) {
      const results = [];
      const idMatch = /^#([a-zA-Z0-9_-]+)$/.exec(selector);
      const attrMatch = /^(?:([a-zA-Z0-9_-]+))?\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
      const clsMatch = /^\.([a-zA-Z0-9_-]+)$/.exec(selector);
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.nodeType === 1) {
            if (idMatch) {
              if (ch.id === idMatch[1]) results.push(ch);
            } else if (attrMatch) {
              const tagOk = !attrMatch[1] || ch.tagName === attrMatch[1].toUpperCase();
              const val = ch.getAttribute(attrMatch[2]);
              if (tagOk && val !== null && (attrMatch[3] === undefined || val === attrMatch[3].replace(/\\(.)/g, "$1"))) {
                results.push(ch);
              }
            } else if (clsMatch) {
              if (ch.className.split(/\s+/).includes(clsMatch[1])) results.push(ch);
            } else if (ch.tagName === selector.toUpperCase()) {
              results.push(ch);
            }
            walk(ch);
          }
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      this.disconnected = false;
      resizeObservers.push(this);
    }
    observe(target) {
      this.targets.add(target);
    }
    unobserve(target) {
      this.targets.delete(target);
    }
    disconnect() {
      this.disconnected = true;
      this.targets.clear();
    }
  }

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      mutationObservers.push(this);
    }
    observe(target, opts) {
      this.observed.push({ target, opts });
    }
    disconnect() {
      this.disconnected = true;
      this.observed = [];
    }
  }

  const documentElement = new EnvNode(1, "html");
  documentElement.setConnectedTree(true);
  documentElement.setAttribute("data-theme", "light");
  documentElement.setAttribute("data-palette", "slate");
  const body = new EnvNode(1, "body");
  documentElement.appendChild(body);

  const win = {
    devicePixelRatio: dpr,
    ResizeObserver: MockResizeObserver,
    MutationObserver: MockMutationObserver,
    matchMedia(query) {
      if (!mqListeners.has(query)) mqListeners.set(query, new Set());
      return {
        media: query,
        get matches() {
          return Boolean(mqMatches.get(query));
        },
        addEventListener(type, fn) {
          if (type === "change") mqListeners.get(query).add(fn);
        },
        removeEventListener(type, fn) {
          if (type === "change") mqListeners.get(query).delete(fn);
        }
      };
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      cancelledRafIds.push(id);
      rafQueue.delete(id);
    }
  };

  const doc = {
    documentElement,
    body,
    defaultView: win,
    activeElement: null,
    get hidden() {
      return docHidden;
    },
    set hidden(v) {
      docHidden = Boolean(v);
    },
    createElement(tag) {
      return new EnvNode(1, tag);
    },
    createElementNS(ns, tag) {
      const n = new EnvNode(1, tag);
      n.namespaceURI = ns;
      return n;
    },
    createTextNode(text) {
      const n = new EnvNode(3);
      n._textContent = String(text ?? "");
      return n;
    },
    createDocumentFragment() {
      return new EnvNode(11);
    }
  };
  win.document = doc;

  return {
    doc,
    win,
    body,
    documentElement,
    resizeObservers,
    mutationObservers,
    cancelledRafIds,
    get pendingRafCount() {
      return rafQueue.size;
    },
    setViewportSize(w, h) {
      curWidth = w;
      curHeight = h;
    },
    triggerResize(targets) {
      for (const ro of resizeObservers) {
        if (ro.disconnected) continue;
        const hits = targets.filter((t) => ro.targets.has(t)).map((target) => ({ target }));
        if (hits.length > 0) ro.cb(hits);
      }
    },
    triggerMutation() {
      for (const mo of mutationObservers) {
        if (!mo.disconnected) mo.cb([]);
      }
    },
    setMedia(query, matches) {
      mqMatches.set(query, Boolean(matches));
      for (const fn of [...(mqListeners.get(query) || [])]) {
        fn({ matches: Boolean(matches), media: query });
      }
    },
    mediaListenerCount(query) {
      return mqListeners.get(query)?.size || 0;
    },
    stepRaf(nowMs) {
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of batch) cb(nowMs);
      return batch.length;
    }
  };
}

function contrastRatioHex(a, b) {
  const parseHex = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const relLum = (hex) => {
    const lin = parseHex(hex).map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  };
  const l1 = relLum(a);
  const l2 = relLum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("v3.3 strict <= 6px radius invariant, .hw-pane chassis, --hw-body-pad, and inverted active tab CSS contracts", () => {
  const collectCustomProps = (css) => {
    const map = new Map();
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const re = /(--[a-z0-9-]+)\s*:\s*([^;}\n]+)/gi;
    let m;
    while ((m = re.exec(clean)) !== null) {
      const name = m[1].trim();
      const val = m[2].trim();
      if (!map.has(name)) map.set(name, []);
      map.get(name).push(val);
    }
    return map;
  };

  const validateRadiusCss = (css, label, inheritedProps = new Map()) => {
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const ownProps = collectCustomProps(clean);
    const props = new Map(inheritedProps);
    for (const [k, vals] of ownProps.entries()) {
      props.set(k, [...(props.get(k) || []), ...vals]);
    }
    const validateVal = (val, seen = new Set()) => {
      const varRe = /^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i;
      const tokens = val.trim().match(/var\([^)]*\)|\S+/gi) || [];
      assert.ok(tokens.length > 0, `${label} empty border-radius value`);
      for (const token of tokens) {
        if (token === "/" || token === "0") continue;
        const vm = token.match(varRe);
        if (vm) {
          const propName = vm[1];
          assert.equal(seen.has(propName), false, `${label} cyclic border-radius var(${propName})`);
          const defs = props.get(propName);
          assert.ok(defs && defs.length > 0, `${label} unresolved border-radius custom property ${propName}`);
          const nextSeen = new Set(seen);
          nextSeen.add(propName);
          for (const defVal of defs) validateVal(defVal, nextSeen);
          if (vm[2]) validateVal(vm[2].trim(), nextSeen);
          continue;
        }
        const pxMatch = token.match(/^(\d+(?:\.\d+)?)px$/i);
        assert.ok(pxMatch, `${label} forbids non-px or scientific-notation border-radius token "${token}" in "${val}"`);
        assert.ok(Number(pxMatch[1]) <= 6, `${label} border-radius must be <= 6px, got ${val}`);
      }
    };
    const re = /border-radius\s*:\s*([^;}\n]+)/gi;
    let m;
    let count = 0;
    while ((m = re.exec(clean)) !== null) {
      count += 1;
      validateVal(m[1].trim());
    }
    return { count, props };
  };

  // Explicit direct & indirect (custom-property) negative fixtures
  assert.throws(() => validateRadiusCss(".x { border-radius: 1e5px; }", "neg-sci"));
  assert.throws(() => validateRadiusCss(".x { border-radius: 50%; }", "neg-pct"));
  assert.throws(() => validateRadiusCss(".x { border-radius: 7px; }", "neg-7px"));
  assert.throws(() => validateRadiusCss(".x { border-radius: 1rem; }", "neg-rem"));
  assert.throws(() => validateRadiusCss(":root { --slider-thumb-radius: 1e5px; } .s { border-radius: var(--slider-thumb-radius); }", "neg-var-sci"));
  assert.throws(() => validateRadiusCss(":root { --slider-thumb-radius: 999px; } .s { border-radius: var(--slider-thumb-radius); }", "neg-var-pill"));
  assert.throws(() => validateRadiusCss(":root { --slider-thumb-radius: 50%; } .s { border-radius: var(--slider-thumb-radius); }", "neg-var-pct"));

  const hwRaw = fs.readFileSync(path.join(rootDir, "mcp", "ui", "hardware.css"), "utf8");
  const { count: hwCount, props: hwProps } = validateRadiusCss(hwRaw, "hardware.css");
  assert.ok(hwCount > 0, "hardware.css must contain audited border-radius declarations");
  for (const file of ["styles.css", "settings.css"]) {
    const css = fs.readFileSync(path.join(rootDir, "mcp", "ui", file), "utf8");
    const { count } = validateRadiusCss(css, file, hwProps);
    assert.ok(count > 0, `${file} must contain audited border-radius declarations`);
  }

  const hwCss = fs.readFileSync(path.join(rootDir, "mcp", "ui", "hardware.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(hwCss, /--hw-body-pad:\s*8px;/);
  assert.match(hwCss, /@media\s*\(max-width:\s*420px\)[\s\S]*--hw-body-pad:\s*4px;/);
  assert.match(hwCss, /\.hw-pane\s*\{[^}]*border-radius:\s*6px;[^}]*overflow:\s*clip;/);
  assert.match(hwCss, /\.hw-pane::after\s*\{/);
  assert.match(hwCss, /\.hw-pane-inner\s*\{/);
  assert.match(hwCss, /\.hw-key\s*\{[^}]*border-radius:\s*4px;/);
  assert.match(hwCss, /\.is-spinning\s+svg\s*\{[^}]*animation:\s*hw-px-spin\s+0\.85s\s+steps\(8,\s*end\)\s+infinite;/);
  assert.match(hwCss, /@keyframes\s+hw-px-spin\s*\{/);
  assert.match(hwCss, /\.hw-meter-bezel\.led-fader-shell\s*\{[^}]*height:\s*24px;[^}]*padding:\s*0;/);
  assert.match(hwCss, /\.hw-meter-bezel\.led-fader-shell\.sm\s*\{[^}]*height:\s*20px;[^}]*border-radius:\s*3px;/);
  assert.match(hwCss, /\.led-fader-shell\s+canvas\.led-meter\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;/);
  assert.equal(/omt-dm-meter/.test(hwCss), false, "obsolete SVG .omt-dm-meter rules must be removed from hardware.css");
  assert.equal(/hw-peak-pulse/.test(hwCss), false, "obsolete hw-peak-pulse keyframes must be removed from hardware.css");

  const sideCss = fs.readFileSync(path.join(rootDir, "mcp", "ui", "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(sideCss, /body\s*\{[^}]*padding:\s*var\(--hw-body-pad\);/);
  assert.match(sideCss, /\.shell\.hw-pane\s*\{/);
  assert.match(sideCss, /\.shell\s*>\s*\.hw-pane-inner\s*\{/);
  assert.match(sideCss, /\.omt-dot-canvas,\s*\.omt-topo-bg\s*\{[^}]*position:\s*absolute;/);
  assert.equal(/@keyframes\s+omt-spin\b/.test(sideCss), false, "old button-level @keyframes omt-spin must be removed");
  assert.match(sideCss, /\.tab-btn\[aria-selected="true"\]\s*\{[^}]*background:\s*var\(--hw-primary-bg\);[^}]*border-color:\s*var\(--hw-primary-bg\);[^}]*color:\s*var\(--hw-primary-fg\);/);

  const setCss = fs.readFileSync(path.join(rootDir, "mcp", "ui", "settings.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(setCss, /body\s*\{[^}]*padding:\s*var\(--hw-body-pad\);/);
  assert.match(setCss, /\.shell\.omt-shell\.hw-pane\s*\{/);
  assert.match(setCss, /\.shell-content\.hw-pane-inner\s*\{/);
  assert.match(setCss, /\.omt-dot-canvas,\s*\.omt-topo-bg\s*\{[^}]*position:\s*absolute;/);
  assert.match(setCss, /\.cc-tablist\s+\[role="tab"\]\[aria-selected="true"\]\s*\{[^}]*background:\s*var\(--hw-primary-bg\);[^}]*border-color:\s*var\(--hw-primary-bg\);/);
});

test("v3.3 OPTICAL_LED_PALETTES WCAG >= 3:1 contrast and paintOpticalLedMeter Canvas 2D verification", () => {
  const tones = ["accent", "ok", "info", "warn", "danger"];
  const hwCss = fs.readFileSync(path.join(rootDir, "mcp", "ui", "hardware.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks = parseCssRuleBlocks(hwCss);
  for (const tone of tones) {
    const lightPal = OPTICAL_LED_PALETTES[tone].light;
    const darkPal = OPTICAL_LED_PALETTES[tone].dark;
    const lightRule = blocks.find((b) => b.selector === `.hw-meter-tone-${tone}`);
    const darkRule = blocks.find((b) => b.selector === `[data-theme="dark"] .hw-meter-tone-${tone}`);
    assert.ok(lightRule && darkRule, `hardware.css must define light/dark tone rules for ${tone}`);
    for (const stop of ["bright", "main", "dim"]) {
      assert.ok(
        contrastRatioHex(lightPal[stop], "#eef1f6") >= 3.0,
        `Light OPTICAL_LED_PALETTES.${tone}.${stop} (${lightPal[stop]}) < 3:1 vs #eef1f6`
      );
      assert.ok(
        contrastRatioHex(darkPal[stop], "#0a0c10") >= 3.0,
        `Dark OPTICAL_LED_PALETTES.${tone}.${stop} (${darkPal[stop]}) < 3:1 vs #0a0c10`
      );
      assert.match(lightRule.body, new RegExp(`--hw-led-${stop}:\\s*${lightPal[stop]}\\s*;`, "i"));
      assert.match(darkRule.body, new RegExp(`--hw-led-${stop}:\\s*${darkPal[stop]}\\s*;`, "i"));
    }
  }

  // DPR >= 2 clamp (devicePixelRatio: 1 -> dpr=2) & adaptive 4-row grid width scaling
  const envSmall = createOpticalTestEnv({ width: 120, height: 22, dpr: 1 });
  const cSmall = envSmall.doc.createElement("canvas");
  assert.equal(paintOpticalLedMeter(cSmall, 0.5, "ok", { isDark: false, forcedColors: false, detents: 0, win: envSmall.win }), true);
  assert.equal(cSmall.width, 240);
  assert.equal(cSmall.height, 44);
  assert.deepEqual(cSmall._ctx._record.setTransformCalls.at(-1), [2, 0, 0, 2, 0, 0]);
  assert.equal(cSmall._ctx._record.radialGradients.length, 1);
  assert.equal(cSmall._ctx._record.fills.length % 4, 0);
  const colsSmall = cSmall._ctx._record.fills.length / 4;
  // Default ticks (25%, 50%, 75%) appear only on rows 1 & 2
  const defaultTickCols = new Set([
    Math.round((colsSmall - 1) * 0.25),
    Math.round((colsSmall - 1) * 0.5),
    Math.round((colsSmall - 1) * 0.75)
  ]);
  const unlitTicksSmall = cSmall._ctx._record.fills.filter((f) => f.fill === "rgba(15, 23, 42, 0.24)");
  assert.ok(unlitTicksSmall.length > 0 && unlitTicksSmall.length <= defaultTickCols.size * 2);

  // Wider DPR 3 canvas produces larger backing buffer & more columns, plus custom detents=6 ticks
  const envWide = createOpticalTestEnv({ width: 240, height: 22, dpr: 3 });
  const cWide = envWide.doc.createElement("canvas");
  assert.equal(paintOpticalLedMeter(cWide, 0.25, "info", { isDark: true, forcedColors: false, detents: 6, win: envWide.win }), true);
  assert.equal(cWide.width, 720);
  assert.equal(cWide.height, 66);
  const colsWide = cWide._ctx._record.fills.length / 4;
  assert.ok(colsWide > colsSmall, `wider canvas must increase adaptive column count (${colsWide} > ${colsSmall})`);
  const darkTicks = cWide._ctx._record.fills.filter((f) => f.fill === "rgba(255, 255, 255, 0.20)");
  assert.ok(darkTicks.length >= 4, "custom detents=6 must draw interior ticks on middle rows in unlit area");

  // ratio === null: unavailable (no glow, only unlit + ticks)
  const cNull = envSmall.doc.createElement("canvas");
  assert.equal(paintOpticalLedMeter(cNull, null, "warn", { isDark: false, forcedColors: false, detents: 4, win: envSmall.win }), true);
  assert.equal(cNull._ctx._record.radialGradients.length, 0);
  const nullColors = new Set(cNull._ctx._record.fills.map((f) => f.fill));
  assert.deepEqual(nullColors, new Set(["rgba(15, 23, 42, 0.09)", "rgba(15, 23, 42, 0.24)"]));

  // Forced Colors: system colors only, zero radial glow
  const cForced = envSmall.doc.createElement("canvas");
  assert.equal(paintOpticalLedMeter(cForced, 0.5, "danger", { isDark: true, forcedColors: true, detents: 4, win: envSmall.win }), true);
  assert.equal(cForced._ctx._record.radialGradients.length, 0);
  const forcedColors = new Set(cForced._ctx._record.fills.map((f) => f.fill));
  assert.ok(forcedColors.has("Highlight"));
  assert.ok(forcedColors.has("GrayText"));
  assert.ok(forcedColors.has("CanvasText"));

  // ctx.rect fallback when roundRect is unavailable, and < 4px rect / missing context return false
  const envNoRR = createOpticalTestEnv({ width: 120, height: 18, dpr: 2, hasRoundRect: false });
  const cNoRR = envNoRR.doc.createElement("canvas");
  assert.equal(paintOpticalLedMeter(cNoRR, 0.6, "accent", { isDark: false, forcedColors: false, win: envNoRR.win }), true);
  assert.equal(cNoRR._ctx._record.roundRectCalls, 0);
  assert.equal(cNoRR._ctx._record.rectCalls, cNoRR._ctx._record.fills.length);
  envNoRR.setViewportSize(2, 2);
  assert.equal(paintOpticalLedMeter(cNoRR, 0.6, "accent", { win: envNoRR.win }), false);
  assert.equal(paintOpticalLedMeter({ getBoundingClientRect: () => ({ width: 100, height: 20 }), getContext: () => null }, 0.5), false);
});

test("v3.3 createOpticalMeterManager: in-place resize, mid-animation reduced-motion, theme/palette MutationObserver, forced-colors, hidden ancestry, and dispose", () => {
  const env = createOpticalTestEnv({ width: 140, height: 22, dpr: 2 });
  const manager = createOpticalMeterManager(env.doc, env.win);
  const host = env.doc.createElement("div");
  env.body.appendChild(host);

  // Initial mount at 0.8 -> immediate paint, no rAF
  const active1 = new Set();
  const shell1 = manager.mount("m1", { ratio: 0.8, tone: "ok", size: "md", detents: 4, ariaLabel: "主进度" }, active1);
  host.appendChild(shell1);
  manager.commit(active1);
  assert.equal(shell1.getAttribute("data-meter-key"), "m1");
  assert.equal(shell1.getAttribute("data-meter-tone"), "ok");
  assert.equal(shell1.getAttribute("data-meter-ratio"), "0.8000");
  assert.equal(shell1.getAttribute("data-meter-detents"), "4");
  assert.equal(shell1.className, "hw-meter-bezel led-fader-shell is-glow-ok");
  const canvas = shell1.querySelector("canvas");
  const prog = shell1.querySelector("progress");
  assert.equal(canvas.className, "led-meter");
  assert.equal(canvas.getAttribute("aria-hidden"), "true");
  assert.equal(prog.className, "sr-only");
  assert.equal(prog.getAttribute("max"), "100");
  assert.equal(prog.getAttribute("value"), "80");
  assert.equal(prog.getAttribute("aria-label"), "主进度");
  assert.equal(prog.getAttribute("tabindex"), null);
  assert.equal(prog.textContent, "");
  assert.equal(env.pendingRafCount, 0);

  // Start spring 0.8 -> 0.1 and run until settled
  const active2 = new Set();
  const shell2 = manager.mount("m1", { ratio: 0.1, tone: "warn", size: "md", detents: 4, ariaLabel: "主进度" }, active2);
  assert.equal(shell2, shell1, "same key must reuse persistent shell/canvas");
  assert.equal(shell2.querySelector("canvas"), canvas);
  manager.commit(active2);
  assert.equal(env.pendingRafCount, 1);

  let now = 1000;
  for (let i = 0; i < 120 && env.pendingRafCount > 0; i += 1) {
    now += 16;
    env.stepRaf(now);
  }
  assert.equal(env.pendingRafCount, 0, "critically damped spring must settle cleanly");
  const settledLitRatio = () => {
    const fills = canvas._ctx._record.fills;
    const cols = fills.length / 4;
    const lit = fills.filter((f) => f.fill !== "rgba(15, 23, 42, 0.09)" && f.fill !== "rgba(15, 23, 42, 0.24)" && f.fill !== "rgba(255, 255, 255, 0.075)" && f.fill !== "rgba(255, 255, 255, 0.20)").length;
    return lit / (cols * 4);
  };
  const settledColsBefore = canvas._ctx._record.fills.length / 4;
  const settledFillBefore = settledLitRatio();
  assert.ok(settledFillBefore > 0.05 && settledFillBefore < 0.2, `expected settled ratio near 0.1, got ${settledFillBefore}`);

  // In-place resize repaint after spring settles updates backing buffer & cols WITHOUT mutating spring state
  canvas._ctx._record.fills = [];
  env.setViewportSize(260, 22);
  env.triggerResize([shell1]);
  assert.equal(canvas.width, 520);
  assert.ok(canvas._ctx._record.fills.length / 4 > settledColsBefore);
  assert.equal(env.pendingRafCount, 0, "resize must repaint in-place without scheduling spring rAF");
  const settledFillAfterResize = settledLitRatio();
  assert.ok(Math.abs(settledFillAfterResize - 0.1) < 0.06, `resize must preserve settled 0.1 fill ratio, got ${settledFillAfterResize}`);

  // 1) Pure mid-animation Reduced Motion transition (NO intervening commit before disabling reduced-motion!):
  //    0.1 -> 0.85, advance 6 frames, toggle reduced-motion=true, immediately toggle reduced-motion=false,
  //    then start 0.85 -> 0.2 and verify step-by-step trajectory matches a fresh settled meter (proving onReducedMotionChange zeroed velocity!)
  const active3 = new Set();
  manager.mount("m1", { ratio: 0.85, tone: "accent", size: "md", detents: 4, ariaLabel: "主进度" }, active3);
  manager.commit(active3);
  assert.equal(env.pendingRafCount, 1);
  for (let i = 1; i <= 6; i += 1) env.stepRaf(now + i * 16);
  const midFill = settledLitRatio();
  assert.ok(midFill > 0.25 && midFill < 0.75, `expected mid-animation fill between 0.25 and 0.75, got ${midFill}`);
  assert.equal(env.pendingRafCount, 1);

  const cancelledBefore = env.cancelledRafIds.length;
  canvas._ctx._record.fills = [];
  env.setMedia("(prefers-reduced-motion: reduce)", true);
  assert.ok(env.cancelledRafIds.length > cancelledBefore, "reduced-motion=true must cancel pending rAF");
  assert.equal(env.pendingRafCount, 0);
  const snappedFill = settledLitRatio();
  assert.ok(snappedFill > 0.8, `reduced-motion=true must snap & repaint immediately at 0.85, got ${snappedFill}`);

  // Immediately toggle reduced-motion back to false with NO intervening commit(), then start 0.85 -> 0.2
  env.setMedia("(prefers-reduced-motion: reduce)", false);
  assert.equal(env.pendingRafCount, 0);

  const refEnv = createOpticalTestEnv({ width: 260, height: 22, dpr: 2 });
  const refMgr = createOpticalMeterManager(refEnv.doc, refEnv.win);
  const refActive = new Set();
  const refShell = refMgr.mount("ref", { ratio: 0.85, tone: "accent", size: "md", detents: 4 }, refActive);
  refEnv.body.appendChild(refShell);
  refMgr.commit(refActive);
  refMgr.mount("ref", { ratio: 0.2, tone: "accent", size: "md", detents: 4 }, refActive);
  refMgr.commit(refActive);

  const active4 = new Set();
  manager.mount("m1", { ratio: 0.2, tone: "accent", size: "md", detents: 4, ariaLabel: "主进度" }, active4);
  manager.commit(active4);
  assert.equal(env.pendingRafCount, 1, "subsequent target change after reduced-motion=false must resume spring");
  const litOf = (c) => {
    const fills = c._ctx._record.fills;
    return fills.filter(
      (f) =>
        f.fill !== "rgba(15, 23, 42, 0.09)" &&
        f.fill !== "rgba(15, 23, 42, 0.24)" &&
        f.fill !== "rgba(255, 255, 255, 0.075)" &&
        f.fill !== "rgba(255, 255, 255, 0.20)"
    ).length;
  };
  for (let step = 1; step <= 4; step += 1) {
    env.stepRaf(2000 + step * 16);
    refEnv.stepRaf(2000 + step * 16);
    assert.equal(
      litOf(canvas),
      litOf(refShell.querySelector("canvas")),
      `step ${step} spring trajectory must match fresh settled meter (immediate velocity reset invariant)`
    );
  }
  refMgr.dispose();
  env.setMedia("(prefers-reduced-motion: reduce)", true);
  assert.equal(env.pendingRafCount, 0);
  env.setMedia("(prefers-reduced-motion: reduce)", false);

  // 2) Separate hidden-meter scenario: previously painted 0.8 meter hidden while reduced-motion=true receives 0.2 -> settles without painting -> reveals at 0.2 with zero animation
  const rmHiddenWrap = env.doc.createElement("div");
  host.appendChild(rmHiddenWrap);
  const activeHidden1 = new Set(["m1"]);
  const rmHiddenShell = manager.mount("m-rm-hidden", { ratio: 0.8, tone: "ok", size: "md" }, activeHidden1);
  rmHiddenWrap.appendChild(rmHiddenShell);
  manager.commit(activeHidden1);
  const rmHiddenCanvas = rmHiddenShell.querySelector("canvas");
  assert.ok(rmHiddenCanvas._ctx._record.fills.length > 0, "m-rm-hidden must be previously painted before hiding");

  env.setMedia("(prefers-reduced-motion: reduce)", true);
  rmHiddenWrap.hidden = true;
  rmHiddenCanvas._ctx._record.fills = [];
  const activeHidden2 = new Set(["m1"]);
  manager.mount("m-rm-hidden", { ratio: 0.2, tone: "ok", size: "md" }, activeHidden2);
  manager.commit(activeHidden2);
  assert.equal(rmHiddenCanvas._ctx._record.fills.length, 0, "hidden meter must not paint while hidden under reduced-motion");

  env.setMedia("(prefers-reduced-motion: reduce)", false);
  rmHiddenWrap.hidden = false;
  manager.commit(activeHidden2);
  assert.equal(env.pendingRafCount, 0, "previously painted hidden entry updated under reduced-motion must NOT animate on reveal");
  const hiddenRevealedLitRatio = (() => {
    const fills = rmHiddenCanvas._ctx._record.fills;
    const lit = fills.filter((f) => f.fill !== "rgba(15, 23, 42, 0.09)" && f.fill !== "rgba(15, 23, 42, 0.24)").length;
    return lit / fills.length;
  })();
  assert.ok(hiddenRevealedLitRatio < 0.3, `revealed hidden meter must paint settled 0.2 (not stale 0.8), got ${hiddenRevealedLitRatio}`);

  // Canvas-capable environment WITHOUT requestAnimationFrame must immediately settle & paint on both commit() and setHidden(false)
  const noRafEnv = createOpticalTestEnv({ width: 200, height: 22, dpr: 2 });
  const noRafWin = { ...noRafEnv.win, requestAnimationFrame: undefined, cancelAnimationFrame: undefined };
  const noRafMgr = createOpticalMeterManager(noRafEnv.doc, noRafWin);
  const noRafActive = new Set();
  const noRafShell = noRafMgr.mount("nr1", { ratio: 0.8, tone: "ok", size: "md" }, noRafActive);
  noRafEnv.body.appendChild(noRafShell);
  noRafMgr.commit(noRafActive);
  const noRafCanvas = noRafShell.querySelector("canvas");
  const litRatioOf = (c) => {
    const fills = c._ctx._record.fills;
    const lit = fills.filter((f) => f.fill !== "rgba(15, 23, 42, 0.09)" && f.fill !== "rgba(15, 23, 42, 0.24)").length;
    return lit / fills.length;
  };
  assert.ok(litRatioOf(noRafCanvas) > 0.7);
  noRafCanvas._ctx._record.fills = [];
  noRafMgr.mount("nr1", { ratio: 0.2, tone: "ok", size: "md" }, noRafActive);
  noRafMgr.commit(noRafActive);
  assert.ok(litRatioOf(noRafCanvas) < 0.3, "no-rAF commit must settle immediately to 0.2 instead of freezing at 0.8");
  noRafMgr.setHidden(true);
  noRafMgr.mount("nr1", { ratio: 0.9, tone: "ok", size: "md" }, noRafActive);
  noRafMgr.commit(noRafActive);
  noRafCanvas._ctx._record.fills = [];
  noRafMgr.setHidden(false);
  assert.ok(litRatioOf(noRafCanvas) > 0.8, "no-rAF visibility restore must settle immediately to 0.9");
  noRafMgr.dispose();

  // MutationObserver on data-theme / data-palette repaints immediately without controller render
  canvas._ctx._record.fills = [];
  env.documentElement.setAttribute("data-theme", "dark");
  env.triggerMutation();
  assert.ok(canvas._ctx._record.fills.some((f) => f.fill === OPTICAL_LED_PALETTES.accent.dark.main || f.fill === OPTICAL_LED_PALETTES.accent.dark.bright));

  canvas._ctx._record.fills = [];
  env.documentElement.setAttribute("data-palette", "sand");
  env.triggerMutation();
  assert.ok(canvas._ctx._record.fills.length > 0, "data-palette mutation must trigger immediate repaint");

  // forced-colors media query change repaints immediately with Highlight/GrayText without controller render
  canvas._ctx._record.fills = [];
  env.setMedia("(forced-colors: active)", true);
  assert.ok(canvas._ctx._record.fills.some((f) => f.fill === "Highlight"));
  assert.ok(canvas._ctx._record.fills.some((f) => f.fill === "GrayText"));
  env.setMedia("(forced-colors: active)", false);

  // Hidden ancestry (`hidden="until-found"`) suspends painting until revealed
  const hiddenPanel = env.doc.createElement("div");
  hiddenPanel.hidden = "until-found";
  host.appendChild(hiddenPanel);
  const active5 = new Set(["m1"]);
  const hiddenShell = manager.mount("m-hidden", { ratio: null, tone: "info", size: "sm", ariaLabel: "隐藏计量器" }, active5);
  hiddenPanel.appendChild(hiddenShell);
  manager.commit(active5);
  const hiddenCanvas = hiddenShell.querySelector("canvas");
  assert.equal(hiddenCanvas._ctx._record.fills.length, 0, "hidden-tab meter must suspend Canvas painting");
  assert.equal(hiddenShell.querySelector("progress").getAttribute("value"), null, "null ratio must remove progress value");
  hiddenPanel.hidden = false;
  manager.commit(active5);
  assert.ok(hiddenCanvas._ctx._record.fills.length > 0, "revealed meter must paint cleanly");

  // setHidden(true) cancels active rAF; empty commit prunes entries & unobserves
  const active6 = new Set(["m1", "m-hidden"]);
  manager.mount("m1", { ratio: 0.9, tone: "accent", size: "md", ariaLabel: "主进度" }, active6);
  manager.commit(active6);
  assert.equal(env.pendingRafCount, 1);
  manager.setHidden(true);
  assert.equal(env.pendingRafCount, 0);
  manager.setHidden(false);
  assert.equal(env.pendingRafCount, 1);

  manager.commit(new Set());
  assert.equal(env.resizeObservers[0].targets.size, 0, "empty commit must unobserve and prune all entries");

  // dispose() cancels rAF, disconnects observers, removes matchMedia listeners
  const active7 = new Set();
  const s7 = manager.mount("m-disp", { ratio: 0.5, tone: "ok" }, active7);
  host.appendChild(s7);
  manager.commit(active7);
  manager.mount("m-disp", { ratio: 0.9, tone: "ok" }, active7);
  manager.commit(active7);
  assert.equal(env.pendingRafCount, 1);
  manager.dispose();
  assert.equal(env.pendingRafCount, 0);
  assert.equal(env.resizeObservers[0].disconnected, true);
  assert.equal(env.mutationObservers[0].disconnected, true);
  assert.equal(env.mediaListenerCount("(prefers-reduced-motion: reduce)"), 0);
  assert.equal(env.mediaListenerCount("(forced-colors: active)"), 0);
});

test("v3.3 buildPxIcon & PX_ICONS complete coverage across Sidecar, Settings toolbar, picker st.syncing (success & error), dialogs, providers, and usage", async () => {
  const expectedIcons = [
    "refresh",
    "theme",
    "update",
    "reset",
    "openExternal",
    "copy",
    "check",
    "alert",
    "chip",
    "server",
    "sliders",
    "plus",
    "close",
    "chevronDown",
    "chevronRight",
    "trash",
    "edit",
    "bolt"
  ];
  const env = createOpticalTestEnv();
  const { doc, win } = env;
  for (const name of expectedIcons) {
    assert.ok(Array.isArray(PX_ICONS[name]) && PX_ICONS[name].length === 5, `PX_ICONS.${name} must be a 5-row bitmap`);
    const icon = buildPxIcon(doc, name, { size: 12, className: "custom-px" });
    assert.equal(icon.namespaceURI, "http://www.w3.org/2000/svg");
    assert.equal(icon.getAttribute("aria-hidden"), "true");
    assert.equal(icon.getAttribute("focusable"), "false");
    assert.equal(icon.className, "hw-px-icon custom-px");
    const expectedDots = PX_ICONS[name].join("").split("").filter((ch) => ch === "1").length;
    const rects = icon.querySelectorAll("rect");
    assert.equal(rects.length, expectedDots, `${name} rect count must match bitmap`);
    assert.ok(rects.every((r) => r.getAttribute("rx") === "0.35"));
  }
  assert.throws(() => buildPxIcon(doc, "doesNotExist"), RangeError);
  assert.throws(() => buildPxIcon(doc, "toString"), RangeError);

  // icons.js must drop smooth-stroke action branches (both case and if forms) while keeping brand artwork
  const iconsSrc = fs.readFileSync(path.join(rootDir, "mcp", "ui", "settings", "icons.js"), "utf8");
  assert.equal(/(?:case\s+|===\s*)"(?:check|refresh|chevron)"/.test(iconsSrc), false, "icons.js must remove obsolete smooth-stroke action branches");
  assert.match(iconsSrc, /GEMINI_PATH/);
  assert.match(iconsSrc, /CLAUDE_PATH/);

  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    // 1. Sidecar: .shell.hw-pane > .hw-pane-inner, refresh pixel icon (no ↻), file-chip openExternal pixel icon (no ↗)
    const convId = "11111111-1111-4111-8111-111111111111";
    const snap = makeSnapshot({ convId, etag: "px-1", agentStatus: "running" });
    snap.agents[0].touchedFiles = [{ uri: "file:///C:/repo/mcp/ui/app.js", label: "app.js", path: "C:/repo/mcp/ui/app.js" }];
    const sideRoot = doc.createElement("div");
    env.body.appendChild(sideRoot);
    let sideRender = () => {};
    const sideCtrl = createPanelController({
      transport: makeTransport({ getConversationId: () => convId, fetchSnapshot: async () => snap }),
      onRender: () => sideRender(),
      setTimer: () => 1,
      clearTimer: () => {}
    });
    sideRender = createPanelRenderer({ rootEl: sideRoot, controller: sideCtrl, doc, win });
    sideCtrl.syncConversation();
    await sideCtrl.refreshSnapshot({ force: true });

    const sideShell = sideRoot.querySelector(".hw-pane");
    assert.ok(sideShell && /\bshell\b/.test(sideShell.className), "Sidecar root must use .shell.hw-pane");
    assert.ok(sideShell.children.some((c) => c.className.includes("hw-pane-inner")));
    assert.ok(sideShell.children.some((c) => c.className.includes("omt-dot-canvas")));
    const refreshBtn = sideRoot.querySelector(".refresh-icon-btn");
    assert.match(refreshBtn.className, /\bhw-key\b/);
    assert.match(refreshBtn.className, /\bsq\b/);
    assert.equal(refreshBtn.textContent.includes("↻"), false);
    assert.equal(refreshBtn.querySelector(".hw-px-icon")?.tagName, "SVG");
    const fileChip = sideRoot.querySelector(".file-chip");
    assert.ok(fileChip, "agent card must render .file-chip");
    assert.equal(fileChip.textContent.includes("↗"), false);
    assert.equal(fileChip.querySelector(".hw-px-icon")?.tagName, "SVG");
    assert.match(fileChip.getAttribute("title"), /C:\/repo\/mcp\/ui\/app\.js/);
    assert.match(fileChip.getAttribute("aria-label"), /C:\/repo\/mcp\/ui\/app\.js/);
    sideRender.dispose();
    sideCtrl.dispose();

    // 2. Settings: toolbar 4 pixel icons, picker st.syncing (success & error), dialogs, providers, usage
    const setRoot = doc.createElement("div");
    env.body.appendChild(setRoot);
    const payload = makeRichSettingsPayload();
    const createDeferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const pendingLoads = [];
    const mockApp = {
      async callServerTool(req) {
        if (req.name === "workflow_app_get_settings") {
          const d = createDeferred();
          pendingLoads.push(d);
          return d.promise;
        }
        return { structuredContent: {} };
      }
    };
    let setRender = () => {};
    const ctrl = createSettingsController({ app: mockApp, onRender: () => setRender(), setTimer: () => 1, clearTimer: () => {} });
    setRender = createSettingsRenderer({ rootEl: setRoot, controller: ctrl, doc });

    const loadP = ctrl.loadSettings();
    pendingLoads.shift().resolve({ structuredContent: structuredClone(payload) });
    await loadP;

    const setShell = setRoot.querySelector(".hw-pane");
    assert.ok(setShell && /\bomt-shell\b/.test(setShell.className));
    assert.ok(setShell.children.some((c) => c.className.includes("hw-pane-inner")));

    for (const key of ["btn:appearance", "btn:update", "btn:sync", "btn:reset"]) {
      const btn = setRoot.querySelector(`[data-focus-key="${key}"]`);
      assert.ok(btn, `Missing toolbar button ${key}`);
      assert.match(btn.className, /\bhw-key\b/);
      assert.match(btn.className, /\bsq\b/);
      assert.equal(btn.querySelector(".hw-px-icon")?.tagName, "SVG");
    }

    // Picker chevron, selection check, and refresh button
    const planPicker = setRoot.querySelector("#cc-picker-plan");
    assert.equal(setRoot.querySelector(".picker-chevron").querySelector(".hw-px-icon")?.tagName, "SVG");
    assert.equal(planPicker.querySelector(".picker-option-check").querySelector(".hw-px-icon")?.tagName, "SVG");
    const pickerRefresh = planPicker.querySelector(".picker-refresh-btn");
    assert.match(pickerRefresh.className, /\bhw-key\b/);
    assert.equal(pickerRefresh.querySelector(".hw-px-icon")?.tagName, "SVG");

    // Picker refresh bound to st.syncing across SUCCESS without disabling unrelated picker controls
    const okRefreshP = ctrl.loadSettings();
    assert.equal(ctrl.state.syncing, true);
    assert.match(setRoot.querySelector('[data-focus-key="btn:sync"]').className, /\bis-spinning\b/);
    const okPickerBtn = setRoot.querySelector("#cc-picker-plan").querySelector(".picker-refresh-btn");
    assert.match(okPickerBtn.className, /\bis-spinning\b/);
    assert.equal(okPickerBtn.disabled, true);
    assert.equal(okPickerBtn.getAttribute("aria-label"), "正在刷新模型列表");
    assert.equal(setRoot.querySelector("#cc-picker-plan").querySelector(".picker-option").disabled, false, "unrelated picker option must remain enabled during st.syncing");
    pendingLoads.shift().resolve({ structuredContent: structuredClone(payload) });
    await okRefreshP;
    assert.equal(ctrl.state.syncing, false);
    assert.equal(/\bis-spinning\b/.test(setRoot.querySelector("#cc-picker-plan").querySelector(".picker-refresh-btn").className), false);
    assert.equal(setRoot.querySelector("#cc-picker-plan").querySelector(".picker-refresh-btn").disabled, false);

    // Picker refresh bound to st.syncing across ERROR completion
    const errRefreshP = ctrl.loadSettings();
    assert.equal(ctrl.state.syncing, true);
    assert.match(setRoot.querySelector("#cc-picker-plan").querySelector(".picker-refresh-btn").className, /\bis-spinning\b/);
    pendingLoads.shift().reject(new Error("refresh boom"));
    await errRefreshP;
    assert.equal(ctrl.state.syncing, false);
    assert.equal(/\bis-spinning\b/.test(setRoot.querySelector("#cc-picker-plan").querySelector(".picker-refresh-btn").className), false);
    assert.equal(setRoot.querySelector("#cc-picker-plan").querySelector(".picker-refresh-btn").disabled, false);
    assert.equal(setRoot.querySelector("#cc-picker-plan").querySelector(".picker-refresh-btn").getAttribute("aria-label"), "刷新模型列表");

    // Providers runtime refresh & Usage refresh pixel icons + is-spinning
    ctrl.setActiveTab("providers");
    const provBtn = setRoot.querySelector('[data-focus-key="runtime:refresh"]');
    assert.equal(provBtn.querySelector(".hw-px-icon")?.tagName, "SVG");
    assert.equal(provBtn.textContent.includes("↻"), false);
    ctrl.state.usageLoading = true;
    setRender();
    assert.match(setRoot.querySelector('[data-focus-key="runtime:refresh"]').className, /\bis-spinning\b/);
    ctrl.setActiveTab("usage");
    const usageRefreshBtn = setRoot.querySelector('[data-focus-key="usage:refresh"]');
    assert.equal(usageRefreshBtn.querySelector(".hw-px-icon")?.tagName, "SVG");
    assert.match(usageRefreshBtn.className, /\bis-spinning\b/);
    ctrl.state.usageLoading = false;

    // Dialogs: model-row removal preserves dynamic alias-first aria-label; dialog close has explicit 关闭 label & closes dialog
    ctrl.setActiveTab("providers");
    setRoot.querySelector('[data-focus-key="preset:deepseek"]').onclick();
    const dlg = doc.body.querySelector("dialog");
    const closeBtn = dlg.querySelector(".dialog-head").querySelector("button");
    assert.match(closeBtn.className, /\bhw-key\b/);
    assert.match(closeBtn.className, /\bsq\b/);
    assert.equal(closeBtn.getAttribute("aria-label"), "关闭");
    assert.equal(closeBtn.getAttribute("title"), "关闭");
    assert.equal(closeBtn.querySelector(".hw-px-icon")?.tagName, "SVG");
    const row1 = dlg.querySelector(".model-row");
    const removeBtn = row1.querySelector(".model-row-actions").querySelector("button");
    assert.match(removeBtn.className, /\bdanger\b/);
    assert.equal(removeBtn.querySelector(".hw-px-icon")?.tagName, "SVG");
    assert.equal(removeBtn.textContent.includes("×"), false);
    row1._fields.aliasField.value = "my-alias";
    row1._fields.aliasField.oninput();
    assert.equal(removeBtn.getAttribute("aria-label"), "移除模型 my-alias");
    row1._fields.aliasField.value = "";
    row1._fields.idField.value = "deepseek-v4-test";
    row1._fields.idField.oninput();
    assert.equal(removeBtn.getAttribute("aria-label"), "移除模型 deepseek-v4-test");
    const addBtn = dlg.querySelectorAll("button").find((b) => b.textContent === "添加模型");
    assert.equal(addBtn.querySelector(".hw-px-icon")?.tagName, "SVG");
    addBtn.onclick();
    assert.equal(dlg.querySelectorAll(".model-row").length, 2);
    // Model removal removes only the row; dialog close closes the dialog
    removeBtn.onclick();
    assert.equal(dlg.querySelectorAll(".model-row").length, 1);
    assert.equal(dlg.open, true);
    closeBtn.onclick();
    assert.equal(dlg.open, false);

    setRender.dispose();
    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v3.3 buildCornerReticles, formatDisplayVersion, and bundled panel/settings HTML expose .hw-pane, .sr-only, inverted tabs, and V3.3", () => {
  const doc = createMockDocument();
  const frame = buildCornerReticles(doc, { tone: "warn", className: "custom-reticle" });
  assert.equal(frame.tagName, "DIV");
  assert.equal(frame.className, "hw-reticle-frame hw-reticle-warn custom-reticle");
  assert.equal(frame.getAttribute("aria-hidden"), "true");
  assert.deepEqual(
    frame.querySelectorAll("span").map((s) => s.className),
    [
      "hw-reticle-arm is-tl",
      "hw-reticle-arm is-tr",
      "hw-reticle-arm is-bl",
      "hw-reticle-arm is-br"
    ]
  );
  assert.equal(buildCornerReticles(doc, { tone: "invalid" }).className, "hw-reticle-frame hw-reticle-accent");

  assert.equal(formatDisplayVersion("3.3.0"), "3.3");
  assert.equal(formatDisplayVersion("3.3.2"), "3.3.2");

  for (const rel of [
    path.join("sidecars", "workflow_panel", "dist", "panel.html"),
    path.join("mcp", "dist", "settings.html")
  ]) {
    const html = fs.readFileSync(path.join(rootDir, rel), "utf8");
    assert.match(html, /<div id="app"><div class="shell hw-pane"><div class="hw-pane-inner"><div class="empty-hint">/, `${rel} must ship .hw-pane loading skeleton`);
    assert.match(html, /--hw-body-pad:\s*8px/, `${rel} must define --hw-body-pad: 8px`);
    assert.match(html, /--hw-body-pad:\s*4px/, `${rel} must tighten --hw-body-pad at narrow width`);
    assert.match(html, /\.hw-pane\b/, `${rel} must bundle .hw-pane`);
    assert.match(html, /\.hw-pane::?after\b/, `${rel} must bundle .hw-pane::after reticles`);
    assert.match(html, /\.hw-pane-inner\b/, `${rel} must bundle .hw-pane-inner`);
    assert.match(html, /\.hw-key\b/, `${rel} must bundle .hw-key`);
    assert.match(html, /hw-px-spin/, `${rel} must bundle hw-px-spin`);
    assert.match(html, /steps\(8,\s*end\)/, `${rel} must bundle 8-step spin timing`);
    assert.match(html, /\.led-fader-shell\b/, `${rel} must bundle .led-fader-shell`);
    assert.match(html, /--hw-primary-bg/, `${rel} must bundle inverted active tab token --hw-primary-bg`);
    assert.match(html, /--hw-primary-fg/, `${rel} must bundle inverted active tab token --hw-primary-fg`);
    assert.equal(/\bomt-spin\b/.test(html), false, `${rel} must not contain old omt-spin`);
    assert.equal(/\bbuildDotMatrixMeter\b/.test(html), false, `${rel} must not contain obsolete buildDotMatrixMeter`);
    assert.match(html, /\.sr-only\b/, `${rel} must bundle .sr-only from hardware.css`);
    assert.match(html, /\.hw-meter-bezel\b/, `${rel} must bundle .hw-meter-bezel`);
    assert.match(html, /\.hw-reticle-arm\b/, `${rel} must bundle .hw-reticle-arm`);
    assert.ok(html.includes("3.3.0"), `${rel} must retain 3.3.0 SemVer`);
    assert.match(html, /omt-dotmatrix-version/, `${rel} must mount .omt-dotmatrix-version badge`);
    assert.match(html, /V\$\{[^}]+\}/, `${rel} must wire compact display version hero badge`);
    assert.match(html, /\\u7248\\u672C\s*\$\{[^}]+\}|版本\s*\$\{[^}]+\}/, `${rel} must label version hero badge`);
  }
});

test("v3.3 Sidecar hero banner (TDZ-free), authoritative KPI strip, 6 navigation scenarios, and scroll fallback", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    const convId = "11111111-1111-4111-8111-111111111111";

    const mountSidecar = (initialSnap) => {
      const rootEl = doc.createElement("div");
      let renderFn = () => {};
      const ctrl = createPanelController({
        transport: makeTransport({
          getConversationId: () => convId,
          fetchSnapshot: async () => initialSnap
        }),
        onRender: () => renderFn(),
        setTimer: () => 1,
        clearTimer: () => {}
      });
      renderFn = createPanelRenderer({ rootEl, controller: ctrl, doc });
      return { rootEl, ctrl, renderFn };
    };

    const makePopulatedSnap = ({
      stepNumber = 4,
      isRunning = true,
      readOnlyArchive = false,
      reviews = [
        { key: "plan-1", mode: "plan", round: 1, verdict: "PASS", meta: {}, findings: [], cleanBody: "ok", totalBytes: 100 },
        { key: "code-1", mode: "code", round: 1, verdict: "REVISE", meta: {}, findings: [], cleanBody: "fix", totalBytes: 120 }
      ],
      planTargetTab = "reviews",
      codeTargetTab = "reviews",
      swarm = {
        runId: "swarm-run-1",
        isCurrentRun: true,
        isStarting: false,
        memberConvIds: [],
        startupMilestones: [],
        totalWorkers: 2,
        completedWorkers: 1,
        runningWorkers: 1,
        errorWorkers: 0,
        boardTail: [],
        milestones: []
      },
      swarmSummary = { totalWorkers: 2, completedWorkers: 1, runningWorkers: 1, errorWorkers: 0, touchedFileCount: 3, targetTab: "agents" }
    } = {}) => {
      const snap = makeSnapshot({ convId, stepNumber, agentStatus: isRunning ? "running" : "done" });
      snap.readOnlyArchive = readOnlyArchive;
      snap.workflow.isRunning = isRunning;
      snap.workflow.planRound = 4;
      snap.workflow.planMax = 5;
      snap.workflow.codeRound = 2;
      snap.workflow.codeMax = 3;
      snap.reviews = reviews;
      snap.swarm = swarm;
      snap.digest.planSummary = {
        badge: "R1/5",
        latestVerdict: "PASS",
        verdictTrail: ["R1 PASS"],
        targetTab: planTargetTab
      };
      snap.digest.codeSummary = {
        badge: "R1/3",
        latestVerdict: "REVISE",
        verdictTrail: ["R1 REVISE"],
        targetTab: codeTargetTab
      };
      snap.digest.swarmSummary = swarmSummary;
      return snap;
    };

    const loadSnap = async (mount) => {
      mount.ctrl.syncConversation();
      assert.equal(await mount.ctrl.refreshSnapshot({ force: true }), true);
    };

    // 1. Hero banners across loading, idle, active, completed (DONE -> ok tone), and archived: zero TDZ errors
    const loadingMount = mountSidecar({ conversationId: convId, hasWorkflow: false, reason: "no_workflow" });
    loadingMount.ctrl.state.loading = true;
    loadingMount.renderFn();
    assert.ok(loadingMount.rootEl.querySelector(".omt-dotmatrix-version")?.getAttribute("aria-label") === "版本 3.3");
    loadingMount.ctrl.dispose();

    const idleMount = mountSidecar({ conversationId: convId, hasWorkflow: false, reason: "no_workflow" });
    await loadSnap(idleMount);
    assert.equal(idleMount.rootEl.querySelector(".omt-dotmatrix-version")?.getAttribute("aria-label"), "版本 3.3");
    idleMount.ctrl.dispose();

    const activeMount = mountSidecar(makePopulatedSnap({ stepNumber: 4, isRunning: true }));
    await loadSnap(activeMount);
    assert.equal(activeMount.rootEl.querySelector(".stage-dotmatrix")?.getAttribute("aria-label"), "工作流阶段 STEP 4/6");
    assert.equal(activeMount.rootEl.querySelector(".omt-dotmatrix-version")?.getAttribute("aria-label"), "版本 3.3");
    assert.equal(
      activeMount.rootEl.querySelector(".omt-dotmatrix-version").querySelectorAll("rect")[0]?.getAttribute("fill"),
      "var(--c-accent, var(--omt-led-on))"
    );
    activeMount.ctrl.dispose();

    const doneMount = mountSidecar(makePopulatedSnap({ stepNumber: 6, isRunning: false }));
    await loadSnap(doneMount);
    assert.equal(doneMount.rootEl.querySelector(".stage-dotmatrix")?.getAttribute("aria-label"), "工作流阶段 DONE");
    assert.equal(doneMount.rootEl.querySelector(".omt-dotmatrix-version")?.getAttribute("aria-label"), "版本 3.3");
    assert.equal(
      doneMount.rootEl.querySelector(".omt-dotmatrix-version").querySelectorAll("rect")[0]?.getAttribute("fill"),
      "var(--c-ok, #34d399)",
      "DONE hero V3.3 badge must use ok tone"
    );
    doneMount.ctrl.dispose();

    const archivedMount = mountSidecar(makePopulatedSnap({ stepNumber: 6, isRunning: false, readOnlyArchive: true }));
    await loadSnap(archivedMount);
    assert.equal(archivedMount.rootEl.querySelector(".stage-dotmatrix")?.getAttribute("aria-label"), "工作流阶段 ARCHIVE");
    assert.equal(archivedMount.rootEl.querySelector(".omt-dotmatrix-version")?.getAttribute("aria-label"), "版本 3.3");
    archivedMount.ctrl.dispose();

    // 2. Authoritative KPI numeric parity (must read workflow.planRound/planMax & codeRound/codeMax, NOT badge/reviews)
    const popMount = mountSidecar(makePopulatedSnap());
    await loadSnap(popMount);
    const tiles = popMount.rootEl.querySelectorAll(".digest-tile");
    assert.equal(tiles.length, 3);
    assert.equal(tiles[0].querySelector(".digest-tile-kpi").textContent, "4/5");
    assert.equal(tiles[0].querySelector(".digest-tile-tag").textContent, "通过");
    assert.equal(tiles[1].querySelector(".digest-tile-kpi").textContent, "1/2");
    assert.equal(tiles[1].querySelector(".digest-tile-tag").textContent, "运行");
    assert.equal(tiles[2].querySelector(".digest-tile-kpi").textContent, "2/3");
    assert.equal(tiles[2].querySelector(".digest-tile-tag").textContent, "待修");

    // 3. Navigation matrix scenario 1: populated
    tiles[0].onclick();
    assert.equal(popMount.ctrl.state.activeTab, "reviews");
    assert.equal(popMount.ctrl.state.pendingScrollTargetId, null, "scroll target must be consumed on render");
    assert.deepEqual(
      popMount.rootEl.querySelector('[data-section-id="reviews-plan"]').scrollCalls,
      [{ block: "start" }]
    );

    // Navigation matrix scenario 6: same-tab click (already on reviews, click code tile)
    assert.equal(popMount.ctrl.state.activeTab, "reviews");
    popMount.rootEl.querySelectorAll(".digest-tile")[2].onclick();
    assert.equal(popMount.ctrl.state.activeTab, "reviews");
    assert.deepEqual(
      popMount.rootEl.querySelector('[data-section-id="reviews-code"]').scrollCalls,
      [{ block: "start" }]
    );

    popMount.rootEl.querySelectorAll(".digest-tile")[1].onclick();
    assert.equal(popMount.ctrl.state.activeTab, "agents");
    assert.deepEqual(
      popMount.rootEl.querySelector('[data-section-id="swarm-section"]').scrollCalls,
      [{ block: "start" }]
    );

    // Safe fallback view-position restoration when target section is missing (staying on reviews tab)
    popMount.rootEl.querySelectorAll(".digest-tile")[0].onclick();
    assert.equal(popMount.ctrl.state.activeTab, "reviews");
    const reviewScrollBox = popMount.rootEl.querySelector('[data-scroll-key="review:plan-1"]');
    assert.ok(reviewScrollBox, "review scroll box must be mounted before fallback check");
    reviewScrollBox.scrollTop = 140;
    reviewScrollBox.scrollLeft = 12;
    const tabReviewsBtn = popMount.rootEl.querySelector('[data-focus-key="tab:reviews"]');
    tabReviewsBtn.focus();
    popMount.ctrl.jumpToTab("reviews", "nonexistent-section");
    assert.equal(popMount.ctrl.state.pendingScrollTargetId, null);
    assert.equal(popMount.rootEl.querySelector('[data-scroll-key="review:plan-1"]').scrollTop, 140);
    assert.equal(popMount.rootEl.querySelector('[data-scroll-key="review:plan-1"]').scrollLeft, 12);
    assert.equal(doc.activeElement, popMount.rootEl.querySelector('[data-focus-key="tab:reviews"]'));
    popMount.ctrl.dispose();

    // Navigation matrix scenario 2: empty reviews
    const emptyRevMount = mountSidecar(makePopulatedSnap({ reviews: [] }));
    await loadSnap(emptyRevMount);
    let capturedJump = null;
    const origJump = emptyRevMount.ctrl.jumpToTab;
    emptyRevMount.ctrl.jumpToTab = (tab, sec) => {
      capturedJump = { tab, sec };
      return origJump(tab, sec);
    };
    emptyRevMount.rootEl.querySelectorAll(".digest-tile")[0].onclick();
    assert.deepEqual(capturedJump, { tab: "reviews", sec: null });
    emptyRevMount.rootEl.querySelectorAll(".digest-tile")[2].onclick();
    assert.deepEqual(capturedJump, { tab: "reviews", sec: null });
    emptyRevMount.ctrl.dispose();

    // Navigation matrix scenario 3: plan-only (targetTab: "plan")
    const planOnlyMount = mountSidecar(makePopulatedSnap({ planTargetTab: "plan" }));
    await loadSnap(planOnlyMount);
    let planJump = null;
    const origPlanJump = planOnlyMount.ctrl.jumpToTab;
    planOnlyMount.ctrl.jumpToTab = (tab, sec) => {
      planJump = { tab, sec };
      return origPlanJump(tab, sec);
    };
    planOnlyMount.rootEl.querySelectorAll(".digest-tile")[0].onclick();
    assert.deepEqual(planJump, { tab: "plan", sec: null });
    planOnlyMount.ctrl.dispose();

    // Navigation matrix scenario 4: pre-swarm (swarm: null)
    const preSwarmMount = mountSidecar(makePopulatedSnap({ swarm: null }));
    await loadSnap(preSwarmMount);
    let preJump = null;
    const origPreJump = preSwarmMount.ctrl.jumpToTab;
    preSwarmMount.ctrl.jumpToTab = (tab, sec) => {
      preJump = { tab, sec };
      return origPreJump(tab, sec);
    };
    preSwarmMount.rootEl.querySelectorAll(".digest-tile")[1].onclick();
    assert.deepEqual(preJump, { tab: "agents", sec: null });
    preSwarmMount.ctrl.dispose();

    // Navigation matrix scenario 5: archived (readOnlyArchive: true, swarm.isCurrentRun: false)
    const archNavMount = mountSidecar(
      makePopulatedSnap({
        readOnlyArchive: true,
        swarm: {
          runId: "swarm-run-old",
          isCurrentRun: false,
          isStarting: false,
          memberConvIds: [],
          startupMilestones: [],
          totalWorkers: 1,
          completedWorkers: 1,
          runningWorkers: 0,
          errorWorkers: 0,
          boardTail: [],
          milestones: []
        }
      })
    );
    await loadSnap(archNavMount);
    let archJump = null;
    const origArchJump = archNavMount.ctrl.jumpToTab;
    archNavMount.ctrl.jumpToTab = (tab, sec) => {
      archJump = { tab, sec };
      return origArchJump(tab, sec);
    };
    archNavMount.rootEl.querySelectorAll(".digest-tile")[1].onclick();
    assert.deepEqual(archJump, { tab: "agents", sec: null });
    archNavMount.rootEl.querySelectorAll(".digest-tile")[0].onclick();
    assert.deepEqual(archJump, { tab: "reviews", sec: "reviews-plan" });
    archNavMount.ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v3.3 Settings segmented policy radiogroup retains immutable focus keys across rerender, save, rapid clicks, keyboard nav, Space, failed save, and focusStageCard", async () => {
  const prevDoc = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    const rootEl = doc.createElement("div");
    const payload = makeRichSettingsPayload();
    payload.settings.reviewPolicies = { plan: "converge_5", code: "converge_3" };

    const createDeferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const flushMicrotasks = async (turns = 6) => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    const pendingSaves = [];
    const mockApp = {
      async callServerTool(req) {
        if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
        if (req.name === "workflow_app_save_settings") {
          const d = createDeferred();
          pendingSaves.push({ args: req.arguments, deferred: d });
          return d.promise;
        }
        return { structuredContent: {} };
      }
    };

    let renderFn = () => {};
    const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn(), setTimer: () => 1, clearTimer: () => {} });
    renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
    await ctrl.loadSettings();

    const radioKey = (mode, val) => `policy:${mode}:${val}`;
    const getRadio = (mode, val) => rootEl.querySelector(`[data-focus-key="${radioKey(mode, val)}"]`);
    const activeKey = () => doc.activeElement?.getAttribute?.("data-focus-key") || null;

    // 1. Click radio -> immediate rerender & save completion keep immutable focus key
    const r3 = getRadio("plan", "converge_3");
    r3.focus();
    r3.onclick();
    assert.equal(activeKey(), radioKey("plan", "converge_3"), "immediate rerender must keep focus on policy:plan:converge_3");
    assert.equal(getRadio("plan", "converge_3").getAttribute("aria-checked"), "true");
    payload.settings.reviewPolicies.plan = "converge_3";
    pendingSaves.shift().deferred.resolve({ structuredContent: structuredClone(payload) });
    await flushMicrotasks();
    assert.equal(activeKey(), radioKey("plan", "converge_3"), "save completion must keep focus on policy:plan:converge_3");

    // 2. Rapid consecutive clicks keep focus on latest clicked immutable key
    const rPass = getRadio("plan", "pass_early");
    rPass.focus();
    rPass.onclick();
    const rQuick = getRadio("plan", "quick_1");
    rQuick.focus();
    rQuick.onclick();
    assert.equal(activeKey(), radioKey("plan", "quick_1"));
    payload.settings.reviewPolicies.plan = "quick_1";
    while (pendingSaves.length > 0) {
      pendingSaves.shift().deferred.resolve({ structuredContent: structuredClone(payload) });
      await flushMicrotasks();
    }
    assert.equal(activeKey(), radioKey("plan", "quick_1"), "rapid save drain must keep focus on policy:plan:quick_1");

    // 3. ArrowRight / ArrowLeft / Home / End keyboard nav
    getRadio("plan", "quick_1").onkeydown({ key: "ArrowRight", preventDefault() {} });
    assert.equal(activeKey(), radioKey("plan", "converge_5"), "ArrowRight must wrap quick_1 -> converge_5");
    getRadio("plan", "converge_5").onkeydown({ key: "ArrowLeft", preventDefault() {} });
    assert.equal(activeKey(), radioKey("plan", "quick_1"), "ArrowLeft must wrap converge_5 -> quick_1");
    getRadio("plan", "quick_1").onkeydown({ key: "Home", preventDefault() {} });
    assert.equal(activeKey(), radioKey("plan", "converge_5"), "Home must focus first option");
    getRadio("plan", "converge_5").onkeydown({ key: "End", preventDefault() {} });
    assert.equal(activeKey(), radioKey("plan", "quick_1"), "End must focus last option");

    payload.settings.reviewPolicies.plan = "quick_1";
    while (pendingSaves.length > 0) {
      pendingSaves.shift().deferred.resolve({ structuredContent: structuredClone(payload) });
      await flushMicrotasks();
    }

    // 4. Space activation on an unselected radio focuses & triggers save
    const targetSpace = getRadio("plan", "pass_early");
    targetSpace.focus();
    targetSpace.onkeydown({ key: " ", preventDefault() {} });
    assert.equal(activeKey(), radioKey("plan", "pass_early"));
    assert.equal(ctrl.state.draftSettings.reviewPolicies.plan, "pass_early");

    // 5. Failed save preserves immutable focus key and exposes error
    pendingSaves.shift().deferred.reject(new Error("disk full"));
    await flushMicrotasks();
    assert.equal(activeKey(), radioKey("plan", "pass_early"), "failed save must keep focus on immutable policy key");
    assert.match(String(ctrl.state.saveError || ""), /disk full/);

    // 6. focusStageCard focuses the checked radio for plan and code
    rootEl.querySelector('[data-topo-stage="plan"]').onclick();
    assert.equal(doc.activeElement, rootEl.querySelector("#cc-policy-plan").querySelector('[aria-checked="true"]'));
    rootEl.querySelector('[data-topo-stage="code"]').onclick();
    assert.equal(doc.activeElement, rootEl.querySelector("#cc-policy-code").querySelector('[aria-checked="true"]'));

    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v3.3 resolveQuotaMeterTone 8 boundaries, Canvas 2D quota/storage meters, node identity, reorder semantics, hidden-tab beforematch, and dispose", async () => {
  const prevDoc = globalThis.document;
  const env = createOpticalTestEnv({ width: 180, height: 22, dpr: 2 });
  const { doc } = env;
  globalThis.document = doc;
  try {
    const cases = [
      [0, "danger", "告急", "≤15%"],
      [15, "danger", "告急", "≤15%"],
      [16, "warn", "偏低", "16–35%"],
      [35, "warn", "偏低", "16–35%"],
      [36, "info", "中等", "36–60%"],
      [60, "info", "中等", "36–60%"],
      [61, "ok", "充裕", ">60%"],
      [100, "ok", "充裕", ">60%"]
    ];
    for (const [pct, tone, label, range] of cases) {
      assert.deepEqual(
        resolveQuotaMeterTone(pct),
        { tone, label, range },
        `resolveQuotaMeterTone(${pct}) mismatch`
      );
    }

    const rootEl = doc.createElement("div");
    env.body.appendChild(rootEl);
    const payload = makeRichSettingsPayload();
    const usageSnap = makeUsageSnapshot("chatgpt");
    usageSnap.rateLimits.windows = [
      { slot: "w1", windowMins: 300, label: "w-ok", remainingPercent: 80, usedPercent: 20, resetsAt: "2026-12-25T10:00:00.000Z" },
      { slot: "w2", windowMins: 1440, label: "w-info", remainingPercent: 50, usedPercent: 50, resetsAt: "2026-12-25T10:00:00.000Z" },
      { slot: "w3", windowMins: 10080, label: "w-warn", remainingPercent: 25, usedPercent: 75, resetsAt: "2026-12-25T10:00:00.000Z" },
      { slot: "w4", windowMins: 43200, label: "w-danger", remainingPercent: 10, usedPercent: 90, resetsAt: "2026-12-25T10:00:00.000Z" }
    ];
    const storageScan = {
      jobs: [{ id: "j1", bytes: 500, protected: false }],
      archives: [{ id: "a1", bytes: 300 }],
      caches: [{ id: "c1", bytes: 200 }],
      totals: {
        jobsCount: 1,
        archivesCount: 1,
        cachesCount: 1,
        jobsBytes: 500,
        archivesBytes: 300,
        cachesBytes: 200,
        totalBytes: 1000
      }
    };
    const mockApp = {
      async callServerTool(req) {
        if (req.name === "workflow_app_get_settings") return { structuredContent: payload };
        if (req.name === "workflow_app_usage_refresh") return { structuredContent: usageSnap };
        if (req.name === "workflow_app_storage") return { structuredContent: storageScan };
        return { structuredContent: {} };
      }
    };
    let renderFn = () => {};
    const ctrl = createSettingsController({ app: mockApp, onRender: () => renderFn(), setTimer: () => 1, clearTimer: () => {} });
    renderFn = createSettingsRenderer({ rootEl, controller: ctrl, doc });
    await ctrl.loadSettings();

    // Preload usage & storage while usage tab is hidden="until-found" -> suspend Canvas painting
    await ctrl.refreshUsage({ provider: "chatgpt", forceRefresh: true });
    await ctrl.scanStorage();
    const usagePanelHidden = rootEl.querySelector("#cc-panel-usage");
    assert.equal(usagePanelHidden.getAttribute("hidden"), "until-found");
    const preloadedCanvases = usagePanelHidden.querySelectorAll("canvas");
    assert.equal(preloadedCanvases.length, 7);
    assert.ok(preloadedCanvases.every((c) => c._ctx._record.fills.length === 0), "hidden-tab meters must suspend Canvas painting");

    // Reveal via beforematch -> activates usage tab & paints all 7 canvases cleanly
    usagePanelHidden.dispatchEvent({ type: "beforematch" });
    assert.equal(ctrl.state.activeTab, "usage");
    assert.equal(rootEl.querySelector("#cc-panel-usage").getAttribute("hidden"), null);

    // 4-window fixture renders 4 distinct data-meter-key & 4 distinct <canvas> elements
    const quotaMeters = rootEl.querySelectorAll(".quota-dm-meter");
    assert.equal(quotaMeters.length, 4);
    const quotaKeys = quotaMeters.map((m) => m.getAttribute("data-meter-key"));
    assert.equal(new Set(quotaKeys).size, 4);
    assert.deepEqual(quotaKeys, [
      "quota:chatgpt:0:w1:300:w-ok",
      "quota:chatgpt:1:w2:1440:w-info",
      "quota:chatgpt:2:w3:10080:w-warn",
      "quota:chatgpt:3:w4:43200:w-danger"
    ]);
    assert.deepEqual(
      quotaMeters.map((m) => m.className),
      [
        "hw-meter-bezel led-fader-shell is-glow-ok quota-dm-meter omt-tile-front",
        "hw-meter-bezel led-fader-shell is-glow-info quota-dm-meter omt-tile-front",
        "hw-meter-bezel led-fader-shell is-glow-warn quota-dm-meter omt-tile-front",
        "hw-meter-bezel led-fader-shell is-glow-danger quota-dm-meter omt-tile-front"
      ]
    );
    assert.deepEqual(quotaMeters.map((m) => m.getAttribute("data-meter-tone")), ["ok", "info", "warn", "danger"]);
    assert.deepEqual(quotaMeters.map((m) => m.getAttribute("data-meter-ratio")), ["0.8000", "0.5000", "0.2500", "0.1000"]);
    assert.ok(quotaMeters.every((m) => m.getAttribute("data-meter-detents") === "4"));
    const quotaCanvases = quotaMeters.map((m) => m.querySelector("canvas"));
    assert.equal(new Set(quotaCanvases).size, 4);
    assert.ok(quotaCanvases.every((c) => c.className === "led-meter" && c.getAttribute("aria-hidden") === "true"));
    assert.ok(quotaCanvases.every((c) => c._ctx._record.fills.length > 0), "revealed quota canvases must paint");

    const quotaProgress = quotaMeters.map((m) => m.querySelector("progress"));
    assert.ok(quotaProgress.every((p) => /\bsr-only\b/.test(p.className)));
    assert.deepEqual(quotaProgress.map((p) => p.getAttribute("value")), ["80", "50", "25", "10"]);

    // 4-tier legend parity
    const legendItems = rootEl.querySelectorAll(".hw-meter-legend-item");
    assert.deepEqual(
      legendItems.map((el) => ({ cls: el.className, text: el.textContent })),
      [
        { cls: "hw-meter-legend-item hw-meter-tone-ok", text: "充裕 >60%" },
        { cls: "hw-meter-legend-item hw-meter-tone-info", text: "中等 36–60%" },
        { cls: "hw-meter-legend-item hw-meter-tone-warn", text: "偏低 16–35%" },
        { cls: "hw-meter-legend-item hw-meter-tone-danger", text: "告急 ≤15%" }
      ]
    );

    // Storage Canvas 2D occupancy meters (storage:total|reclaimable|active, size sm, tones accent/warn/info)
    const storageMeters = rootEl.querySelectorAll(".storage-dm-meter");
    assert.equal(storageMeters.length, 3);
    assert.deepEqual(storageMeters.map((m) => m.getAttribute("data-meter-key")), [
      "storage:total",
      "storage:reclaimable",
      "storage:active"
    ]);
    assert.deepEqual(
      storageMeters.map((m) => m.className),
      [
        "hw-meter-bezel led-fader-shell sm is-glow-accent storage-dm-meter omt-tile-front",
        "hw-meter-bezel led-fader-shell sm is-glow-warn storage-dm-meter omt-tile-front",
        "hw-meter-bezel led-fader-shell sm is-glow-info storage-dm-meter omt-tile-front"
      ]
    );
    assert.deepEqual(storageMeters.map((m) => m.getAttribute("data-meter-ratio")), ["0.5000", "0.3000", "0.2000"]);
    assert.deepEqual(storageMeters.map((m) => m.querySelector("progress").getAttribute("value")), ["50", "30", "20"]);
    assert.ok(storageMeters.every((m) => m.querySelector("canvas")._ctx._record.fills.length > 0));

    // Repeated render reuses exact <canvas> DOM nodes
    const storageCanvases1 = storageMeters.map((m) => m.querySelector("canvas"));
    renderFn();
    const quotaCanvases2 = rootEl.querySelectorAll(".quota-dm-meter").map((m) => m.querySelector("canvas"));
    const storageCanvases2 = rootEl.querySelectorAll(".storage-dm-meter").map((m) => m.querySelector("canvas"));
    assert.deepEqual(quotaCanvases2, quotaCanvases);
    assert.deepEqual(storageCanvases2, storageCanvases1);

    // Distinct-label reorder creates fresh keys and fresh <canvas> nodes (resets currentRatio immediately, no spring)
    const reorderedDistinct = structuredClone(ctrl.state.usageSnapshot);
    reorderedDistinct.rateLimits.windows = [
      { slot: "w1", windowMins: 300, label: "5h Alpha", remainingPercent: 80, usedPercent: 20, resetsAt: "2026-12-25T10:00:00.000Z" },
      { slot: "w2", windowMins: 10080, label: "7d Beta", remainingPercent: 10, usedPercent: 90, resetsAt: "2026-12-25T10:00:00.000Z" }
    ];
    ctrl.state.usageSnapshot = reorderedDistinct;
    renderFn();
    const beforeSwapCanvases = rootEl.querySelectorAll(".quota-dm-meter").map((m) => m.querySelector("canvas"));
    const beforeSwapKeys = rootEl.querySelectorAll(".quota-dm-meter").map((m) => m.getAttribute("data-meter-key"));
    const swappedDistinct = structuredClone(reorderedDistinct);
    swappedDistinct.rateLimits.windows = [
      reorderedDistinct.rateLimits.windows[1],
      reorderedDistinct.rateLimits.windows[0]
    ];
    ctrl.state.usageSnapshot = swappedDistinct;
    renderFn();
    const afterSwapMeters = rootEl.querySelectorAll(".quota-dm-meter");
    assert.notDeepEqual(afterSwapMeters.map((m) => m.getAttribute("data-meter-key")), beforeSwapKeys);
    assert.notEqual(afterSwapMeters[0].querySelector("canvas"), beforeSwapCanvases[0]);
    assert.notEqual(afterSwapMeters[1].querySelector("canvas"), beforeSwapCanvases[1]);
    assert.equal(env.pendingRafCount, 0, "distinct-label reorder must initialize fresh entries without spring");

    // Duplicate-label/duration reorder (5h 300m 80% <-> 5h 300m 10%) documents positional continuity
    const dupSnap = structuredClone(ctrl.state.usageSnapshot);
    dupSnap.rateLimits.windows = [
      { slot: "5h", windowMins: 300, label: "5h", remainingPercent: 80, usedPercent: 20, resetsAt: "2026-12-25T10:00:00.000Z" },
      { slot: "5h", windowMins: 300, label: "5h", remainingPercent: 10, usedPercent: 90, resetsAt: "2026-12-25T10:00:00.000Z" }
    ];
    ctrl.state.usageSnapshot = dupSnap;
    renderFn();
    const dupMeters1 = rootEl.querySelectorAll(".quota-dm-meter");
    const dupCanvases1 = dupMeters1.map((m) => m.querySelector("canvas"));
    const dupKeys1 = dupMeters1.map((m) => m.getAttribute("data-meter-key"));
    const swappedDup = structuredClone(dupSnap);
    swappedDup.rateLimits.windows = [dupSnap.rateLimits.windows[1], dupSnap.rateLimits.windows[0]];
    ctrl.state.usageSnapshot = swappedDup;
    renderFn();
    const dupMeters2 = rootEl.querySelectorAll(".quota-dm-meter");
    assert.deepEqual(dupMeters2.map((m) => m.getAttribute("data-meter-key")), dupKeys1);
    assert.equal(dupMeters2[0].querySelector("canvas"), dupCanvases1[0]);
    assert.equal(dupMeters2[1].querySelector("canvas"), dupCanvases1[1]);
    assert.equal(env.pendingRafCount, 1, "duplicate-label/duration swap must reuse positional canvas and spring smoothly");

    // Zero totalBytes safety (no NaN, ratio 0.0000, progress value 0)
    ctrl.state.storageScan = { jobs: [], archives: [], caches: [], totals: { jobsCount: 0, archivesCount: 0, cachesCount: 0, jobsBytes: 0, archivesBytes: 0, cachesBytes: 0, totalBytes: 0 } };
    renderFn();
    assert.deepEqual(rootEl.querySelectorAll(".storage-dm-meter").map((m) => m.getAttribute("data-meter-ratio")), ["0.0000", "0.0000", "0.0000"]);
    assert.deepEqual(rootEl.querySelectorAll(".storage-dm-meter").map((m) => m.querySelector("progress").getAttribute("value")), ["0", "0", "0"]);

    // dispose() cancels pending rAF and disconnects observers
    renderFn.dispose();
    assert.equal(env.pendingRafCount, 0);
    assert.ok(env.resizeObservers.every((ro) => ro.disconnected));
    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test("v3.3 R1 regressions: pipeline danger/reuse/prune, mixed swarm 1/2 detail, valid Effort Fader CSS, and Canvas palette contrast", async () => {
  const prevDoc = globalThis.document;
  try {
    const convId = "conv-v33-r1-reg";
    const renderSidecar = async (snap) => {
      const env = createOpticalTestEnv({ width: 220, height: 22, dpr: 2 });
      const { doc, win } = env;
      globalThis.document = doc;
      const rootEl = doc.createElement("div");
      env.body.appendChild(rootEl);
      const transport = {
        getConversationId: () => convId,
        fetchSnapshot: async () => snap,
        fetchAgentDetail: async () => ({}),
        canOpenConversation: () => false,
        openConversation: () => {},
        openAuxPaneFile: async () => ({ ok: true })
      };
      let renderFn = () => {};
      const ctrl = createPanelController({ transport, onRender: () => renderFn(), setTimer: () => 1, clearTimer: () => {} });
      renderFn = createPanelRenderer({ rootEl, controller: ctrl, doc, win });
      await ctrl.refreshSnapshot({ force: true });
      return { env, rootEl, ctrl, renderFn };
    };

    // 1. Current-run failed audit (with 0 swarm errors) turns pipeline meter & reticles to danger + reuses canvas + prunes on empty state
    const snapAuditErr = makeSnapshot({ convId, etag: "r1-audit-err" });
    snapAuditErr.digest.activeAgents = [];
    snapAuditErr.agents = [
      { ...snapAuditErr.agents[0], agentId: "codex-fail", kind: "subagent", group: "current", outcome: "error" }
    ];
    snapAuditErr.digest.swarmSummary.errorWorkers = 0;
    const { env: envErr, rootEl: rErr, ctrl: cErr, renderFn: rfErr } = await renderSidecar(snapAuditErr);
    const pipeMeter1 = rErr.querySelector('[data-meter-key="workflow-progress"]');
    assert.ok(pipeMeter1);
    assert.equal(pipeMeter1.getAttribute("data-meter-tone"), "danger");
    assert.equal(pipeMeter1.getAttribute("data-meter-detents"), "6");
    assert.match(pipeMeter1.className, /\bis-glow-danger\b/);
    assert.match(pipeMeter1.querySelector("progress").className, /\bsr-only\b/);
    assert.match(rErr.querySelector(".pipeline-panel").querySelector(".hw-reticle-frame").className, /\bhw-reticle-danger\b/);
    const pipeCanvas1 = pipeMeter1.querySelector("canvas");
    rfErr();
    assert.equal(rErr.querySelector('[data-meter-key="workflow-progress"]').querySelector("canvas"), pipeCanvas1, "Sidecar rerender must reuse pipeline canvas");
    // Empty-state commit prunes all entries (unobserves shell); next populated render creates a fresh canvas
    cErr.state.hasWorkflow = false;
    cErr.state.snapshot = null;
    rfErr();
    assert.equal(envErr.resizeObservers[0].targets.size, 0, "Sidecar empty state must prune meter entries");
    cErr.state.hasWorkflow = true;
    cErr.state.snapshot = snapAuditErr;
    rfErr();
    assert.notEqual(rErr.querySelector('[data-meter-key="workflow-progress"]').querySelector("canvas"), pipeCanvas1);
    rfErr.dispose();
    cErr.dispose();

    // 2. Archived failure must NOT turn healthy current pipeline danger
    const snapArchErr = makeSnapshot({ convId, etag: "r1-arch-err" });
    snapArchErr.digest.activeAgents = [];
    snapArchErr.agents = [
      { ...snapArchErr.agents[0], agentId: "old-fail", kind: "subagent", group: "archived", outcome: "error" }
    ];
    snapArchErr.digest.swarmSummary.errorWorkers = 0;
    const { rootEl: rArch, ctrl: cArch, renderFn: rfArch } = await renderSidecar(snapArchErr);
    assert.notEqual(rArch.querySelector('[data-meter-key="workflow-progress"]').getAttribute("data-meter-tone"), "danger");
    rfArch.dispose();
    cArch.dispose();

    // 3. Mixed swarm (1 completed + 1 closed, 0 running/waiting/error/files) must NOT claim 协作完成
    const snapMixedSwarm = makeSnapshot({ convId, etag: "r1-mixed-swarm" });
    snapMixedSwarm.digest.swarmSummary = {
      totalWorkers: 2,
      completedWorkers: 1,
      runningWorkers: 0,
      errorWorkers: 0,
      touchedFiles: [],
      touchedFileCount: 0,
      targetTab: "agents"
    };
    const { rootEl: rMix, ctrl: cMix, renderFn: rfMix } = await renderSidecar(snapMixedSwarm);
    const swarmTile = rMix.querySelectorAll(".digest-tile")[1];
    assert.equal(swarmTile.querySelector(".digest-tile-kpi").textContent, "1/2");
    assert.equal(swarmTile.querySelector(".digest-tile-tag"), null);
    assert.equal(swarmTile.querySelector(".digest-tile-sub").textContent, "部分已关闭");
    rfMix.dispose();
    cMix.dispose();

    // 4. Effort Fader CSS must use var(--hw-bezel-inset) as a standalone shadow entry (never doubled `inset ... var(--fader-track-inset)`)
    const settingsCss = fs.readFileSync(path.join(rootDir, "mcp", "ui", "settings.css"), "utf8");
    assert.equal(/inset\s+[^;,]*var\(--(?:fader-track-inset|hw-bezel-inset)\)/i.test(settingsCss), false);
    assert.equal(/progress\.quota-progress\b/.test(settingsCss), false, "obsolete progress.quota-progress rules must be removed");
    assert.equal(/^\.sr-only\s*\{/m.test(settingsCss), false, "duplicate .sr-only rule must be removed from settings.css");

    // 5. Exhaustive Light (15 values) + Dark (15 values) hardware.css LED token contrast >= 3:1 against .led-fader-shell bezels
    const hardwareCss = fs.readFileSync(path.join(rootDir, "mcp", "ui", "hardware.css"), "utf8");
    const tones = ["accent", "ok", "info", "warn", "danger"];
    const blocks = parseCssRuleBlocks(hardwareCss.replace(/\/\*[\s\S]*?\*\//g, ""));
    let lightChecked = 0;
    let darkChecked = 0;
    for (const tone of tones) {
      const lightRule = blocks.find((b) => b.selector === `.hw-meter-tone-${tone}`);
      const darkRule = blocks.find((b) => b.selector === `[data-theme="dark"] .hw-meter-tone-${tone}`);
      assert.ok(lightRule, `Missing Light tone rule .hw-meter-tone-${tone}`);
      assert.ok(darkRule, `Missing Dark tone rule [data-theme="dark"] .hw-meter-tone-${tone}`);
      for (const role of ["bright", "main", "dim"]) {
        const lm = lightRule.body.match(new RegExp(`--hw-led-${role}:\\s*(#[0-9a-fA-F]{6})\\s*;`));
        const dm = darkRule.body.match(new RegExp(`--hw-led-${role}:\\s*(#[0-9a-fA-F]{6})\\s*;`));
        assert.ok(lm, `Missing Light --hw-led-${role} for ${tone}`);
        assert.ok(dm, `Missing Dark --hw-led-${role} for ${tone}`);
        lightChecked += 1;
        darkChecked += 1;
        assert.ok(contrastRatioHex(lm[1], "#eef1f6") >= 3.0, `Light ${tone}.${role} (${lm[1]}) < 3:1 vs #eef1f6`);
        assert.ok(contrastRatioHex(dm[1], "#0a0c10") >= 3.0, `Dark ${tone}.${role} (${dm[1]}) < 3:1 vs #0a0c10`);
      }
    }
    assert.equal(lightChecked, 15);
    assert.equal(darkChecked, 15);
  } finally {
    globalThis.document = prevDoc;
  }
});



