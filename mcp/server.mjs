#!/usr/bin/env node
// My Workflow MCP App Server for Google Antigravity
// Exposes:
//  - ui://my-workflow/settings.html (Left Sidebar 3-Tab All-in-One Control Center)
//  - my_workflow_panel (pure text + structuredContent workflow status lookup tool)
//  - my_workflow_settings (global ONLY)
//  - App-only tools for workflow settings, provider CRUD, probes, usage & job details
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  extractLogActivity,
  readHeadText,
  readTailText,
  resolveFileUris,
  statOf
} from "../scripts/lib/cache.mjs";
import { paths as jobPaths, readMeta } from "../scripts/lib/jobs.mjs";
import {
  activeSecrets,
  capturePublicStateSnapshot,
  deleteProvider,
  ensureMigrated,
  fetchProviderModels,
  redactSecrets,
  safeJson,
  saveProvider,
  saveSettings,
  setDefaultProvider,
  setModelDefaultEffort,
  testProviderConnection
} from "../scripts/lib/providers.mjs";
import {
  REVIEW_POLICIES,
  buildSettingsPayload,
  readWorkflowSettings,
  resolveRuntimeContext,
  saveWorkflowSettings
} from "../scripts/lib/settings.mjs";
import {
  inspectConversationWorkflowPresence,
  isSafeConversationId
} from "../scripts/lib/telemetry.mjs";
import {
  buildDashboardSnapshot,
  computeSnapshotEtag,
  JOB_TRANSPORT_FIELDS
} from "../scripts/lib/usage.mjs";
import { buildWorkflowSummary, normalizeState } from "../scripts/lib/workflow-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SETTINGS_HTML_PATH = path.join(__dirname, "dist", "settings.html");
export const SETTINGS_APP_URI = "ui://my-workflow/settings.html";
export const SERVER_VERSION = "2.5.0";

const reviewPolicySchema = z.enum(REVIEW_POLICIES);
const effortSchema = z.enum(["follow", "low", "medium", "high", "xhigh", "max"]);
const nonEmptySingleLineString = z.string().trim().min(1).refine((v) => !/[\r\n\0]/.test(v), {
  message: "Must be a single-line string without control characters."
});

const codexOverridePatchSchema = z.strictObject({
  provider: nonEmptySingleLineString.optional(),
  model: nonEmptySingleLineString.optional(),
  effort: effortSchema.optional()
});

const saveSettingsInputSchema = z
  .strictObject({
    resetToDefaults: z.literal(true).optional(),
    reviewPolicies: z
      .strictObject({
        plan: reviewPolicySchema.optional(),
        code: reviewPolicySchema.optional()
      })
      .optional(),
    swarm: z
      .strictObject({
        workerModel: nonEmptySingleLineString.optional(),
        workerEffort: effortSchema.optional()
      })
      .optional(),
    codexOverrides: z
      .strictObject({
        plan: codexOverridePatchSchema.optional(),
        code: codexOverridePatchSchema.optional()
      })
      .optional()
  })
  .refine(
    (val) =>
      !(
        val.resetToDefaults &&
        (val.reviewPolicies !== undefined || val.swarm !== undefined || val.codexOverrides !== undefined)
      ),
    { message: "resetToDefaults cannot be combined with partial patch fields." }
  );

const saveProviderEffortSchema = z.strictObject({
  alias: z.string().min(1),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"])
});

const saveProviderInputSchema = z
  .object({
    id: z.string().min(1),
    setModelEffort: saveProviderEffortSchema.optional(),
    label: z.string().optional(),
    aliases: z.array(z.string()).optional(),
    baseUrl: z.string().optional(),
    wireApi: z.enum(["responses", "chat"]).optional(),
    retryPolicy: z.enum(["default", "none", "aggressive"]).optional(),
    models: z
      .array(
        z.object({
          alias: z.string().min(1),
          id: z.string().min(1),
          efforts: z.array(z.enum(["low", "medium", "high", "xhigh", "max"])),
          effort: z.enum(["low", "medium", "high", "xhigh", "max"]).nullable()
        })
      )
      .optional(),
    apiKey: z.string().optional(),
    adminKey: z.string().optional()
  })
  .superRefine((val, ctx) => {
    if (val.setModelEffort !== undefined) {
      const forbidden = ["label", "aliases", "baseUrl", "wireApi", "retryPolicy", "models", "apiKey", "adminKey"].filter(
        (key) => val[key] !== undefined
      );
      if (forbidden.length > 0) {
        ctx.addIssue({
          code: "custom",
          message: `setModelEffort cannot be combined with full-save fields: ${forbidden.join(", ")}.`
        });
      }
      return;
    }
    const missing = ["label", "baseUrl", "wireApi", "retryPolicy", "models"].filter((key) => val[key] === undefined);
    if (missing.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: `Missing required provider fields: ${missing.join(", ")}.`
      });
    }
  });

const probeDraftSchema = z
  .object({
    baseUrl: z.string(),
    apiKey: z.string().optional(),
    wireApi: z.enum(["responses", "chat"]),
    retryPolicy: z.enum(["default", "none", "aggressive"]),
    probeModel: z.string().optional()
  })
  .optional();

function readUiHtml(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing built ${label} HTML at ${filePath}. Run "npm run build:ui" first.`);
  }
  return fs.readFileSync(filePath, "utf8");
}

function readFocusSummary(ctx, conversationId) {
  if (!conversationId) {
    return {
      focusedConversationId: null,
      hasWorkflow: false,
      stepNumber: 0,
      stageLabel: "未初始化"
    };
  }
  const presence = inspectConversationWorkflowPresence(ctx.brainRoot, conversationId);
  if (!presence.convExists) {
    throw new Error("Conversation not found.");
  }
  if (!presence.hasWorkflow) {
    return {
      focusedConversationId: conversationId,
      hasWorkflow: false,
      stepNumber: 0,
      stageLabel: "未初始化"
    };
  }
  const state = presence.state || normalizeState({});
  const workflowSettings = readWorkflowSettings(ctx);
  const summary = buildWorkflowSummary(state, workflowSettings);
  return {
    focusedConversationId: conversationId,
    hasWorkflow: true,
    stepNumber: summary.stepNumber,
    stageLabel: summary.stageLabel
  };
}

export function createWorkflowServer({
  brainRoot,
  settingsHtmlPath = process.env.MY_WORKFLOW_SETTINGS_HTML_PATH || DEFAULT_SETTINGS_HTML_PATH,
  workflowSettingsPath,
  storeDir,
  codexHome
} = {}) {
  const ctx = resolveRuntimeContext({
    codexHome,
    storeDir,
    workflowSettingsPath,
    brainRoot
  });

  let migrationPromise = null;
  const ensureReady = async () => {
    if (!migrationPromise) {
      migrationPromise = ensureMigrated(ctx).catch((err) => {
        migrationPromise = null;
        throw err;
      });
    }
    return migrationPromise;
  };

  const server = new McpServer(
    {
      name: "my-workflow-panel",
      version: SERVER_VERSION
    },
    {
      capabilities: {
        resources: {},
        tools: {}
      }
    }
  );

  function registerAppTool(name, title, description, inputSchema, handler) {
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema,
        _meta: {
          ui: {
            visibility: ["app"]
          }
        }
      },
      async (args) => {
        try {
          await ensureReady();
          const structuredContent = await handler(args || {});
          const text = structuredContent?.unchanged ? "unchanged" : "ok";
          return {
            content: [{ type: "text", text }],
            structuredContent
          };
        } catch (err) {
          const msg = redactSecrets(err?.message || String(err), activeSecrets(ctx));
          return {
            isError: true,
            content: [{ type: "text", text: msg }]
          };
        }
      }
    );
  }

  // 1. UI Resource (Left Global Sidebar Control Center)
  server.registerResource(
    "my-workflow-settings-ui",
    SETTINGS_APP_URI,
    {
      title: "My Workflow Settings",
      description: "My Workflow Control Center for orchestration, providers/keys, and quota/usage monitoring.",
      mimeType: "text/html;profile=mcp-app",
      _meta: {
        ui: {
          prefersBorder: false
        }
      }
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "text/html;profile=mcp-app",
          text: readUiHtml(settingsHtmlPath, "settings"),
          _meta: {
            ui: {
              prefersBorder: false
            }
          }
        }
      ]
    })
  );

  // 2. Workflow Status Lookup Tool (pure text + structuredContent; live UI is served by Sidecar)
  server.registerTool(
    "my_workflow_panel",
    {
      title: "My Workflow Status",
      description:
        "Query the current My Workflow progress summary for a conversation (text + structuredContent status lookup; open the live panel via the My Workflow sidecar).",
      inputSchema: {
        conversationId: z.string().optional().describe("Optional top-level conversation UUID to query")
      }
    },
    async (args) => {
      await ensureReady();
      const explicitId = args?.conversationId;
      let focus;
      let bound = false;
      if (explicitId !== undefined) {
        if (!isSafeConversationId(explicitId)) {
          throw new Error("Invalid conversationId: expected UUID.");
        }
        focus = { ...readFocusSummary(ctx, explicitId), bound: true, focusedConversationId: explicitId };
        bound = true;
      } else {
        focus = { ...readFocusSummary(ctx, null), bound: false, focusedConversationId: null };
      }

      const textSummary = bound && focus.hasWorkflow
        ? `My Workflow (${focus.focusedConversationId.slice(0, 8)}): Step ${focus.stepNumber}/6 — ${focus.stageLabel}`
        : `My Workflow panel ready${focus.focusedConversationId ? ` (${focus.focusedConversationId.slice(0, 8)}: no workflow state yet)` : ""}.`;

      return {
        content: [{ type: "text", text: textSummary }],
        structuredContent: focus
      };
    }
  );

  // 3. Left Global Sidebar Control Center Entrypoint (global ONLY)
  server.registerTool(
    "my_workflow_settings",
    {
      title: "My Workflow",
      description:
        "Open the My Workflow Control Center in the left sidebar to configure workflow orchestration, multi-model providers & API keys, and inspect 5h/7d quota & token usage.",
      inputSchema: {
        tab: z.enum(["orchestration", "providers", "usage"]).optional()
      },
      _meta: {
        ui: {
          resourceUri: SETTINGS_APP_URI
        },
        "com.google.antigravity/ui": {
          entrypoints: [{ type: "global", title: "My Workflow" }]
        }
      }
    },
    async (args) => {
      await ensureReady();
      return {
        content: [{ type: "text", text: "My Workflow 总控中心已就绪。" }],
        structuredContent: {
          surface: "settings",
          initialTab: args?.tab || "orchestration"
        }
      };
    }
  );

  // 4. App-only Tool: Read global workflow settings & catalogs
  server.registerTool(
    "workflow_app_get_settings",
    {
      title: "Get My Workflow Global Settings",
      description: "App-only reader for My Workflow global settings, Swarm/Codex catalogs, and resolved route previews.",
      inputSchema: z.strictObject({}),
      _meta: {
        ui: {
          visibility: ["app"]
        }
      }
    },
    async () => {
      await ensureReady();
      const snapshot = await capturePublicStateSnapshot(ctx);
      const payload = buildSettingsPayload({ ctx, snapshot });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: payload
      };
    }
  );

  // 5. App-only Tool: Save global workflow settings atomically
  server.registerTool(
    "workflow_app_save_settings",
    {
      title: "Save My Workflow Global Settings",
      description: "App-only atomic writer for My Workflow global settings.",
      inputSchema: saveSettingsInputSchema,
      _meta: {
        ui: {
          visibility: ["app"]
        }
      }
    },
    async (args) => {
      await ensureReady();
      const { settings, codexCatalog, swarmCatalog } = await saveWorkflowSettings(args, ctx, { returnSnapshot: true });
      const payload = buildSettingsPayload({
        ctx,
        settings,
        codexCatalog,
        swarmCatalog
      });
      return {
        content: [{ type: "text", text: "saved" }],
        structuredContent: payload
      };
    }
  );

  // 6–13. Merged Codex Runtime, Provider & Usage App-only Tools
  registerAppTool(
    "workflow_app_usage_refresh",
    "Refresh Usage & Quota Snapshot",
    "App-only refresh for ChatGPT OAuth quota windows, API token stats, and recent Codex calls.",
    {
      provider: z.string().optional(),
      forceRefresh: z.boolean().optional(),
      etag: z.string().optional()
    },
    async (args) => {
      if (args.forceRefresh === false && args.etag) {
        const currentEtag = computeSnapshotEtag({ provider: args.provider, ctx }, ctx);
        if (args.etag === currentEtag) {
          return { unchanged: true, etag: currentEtag };
        }
      }
      return await buildDashboardSnapshot(
        { provider: args.provider, forceRefresh: args.forceRefresh !== false, ctx },
        ctx
      );
    }
  );

  registerAppTool(
    "workflow_app_save_runtime_settings",
    "Save Codex Runtime Defaults",
    "App-only persistence for standalone /codex-* runtime defaults.",
    {
      provider: z.string().optional(),
      taskModel: z.string().optional(),
      reviewModel: z.string().optional(),
      defaultEffort: z.string().optional(),
      transportMode: z.enum(["ws-first", "stream-only"]).optional(),
      antiDefensive: z.boolean().optional(),
      mergeRemote: z.boolean().optional()
    },
    async (args) => {
      await saveSettings(args, ctx);
      return await buildDashboardSnapshot({ provider: args.provider, ctx }, ctx);
    }
  );

  registerAppTool(
    "workflow_app_save_provider",
    "Save Model Provider",
    "App-only creation, update, or targeted model default-effort update of a Codex / OpenAI-compatible API provider.",
    saveProviderInputSchema,
    async (args) => {
      const id = args.setModelEffort
        ? await setModelDefaultEffort({ id: args.id, ...args.setModelEffort }, ctx)
        : await saveProvider(args, ctx);
      const snapshot = await capturePublicStateSnapshot(ctx);
      const settingsPayload = buildSettingsPayload({ ctx, snapshot });
      return { id, settingsPayload };
    }
  );

  registerAppTool(
    "workflow_app_delete_provider",
    "Delete Model Provider",
    "App-only transactional provider deletion and override reset.",
    { id: z.string().min(1) },
    async (args) => {
      const defaultProvider = await deleteProvider(args.id, ctx);
      const snapshot = await capturePublicStateSnapshot(ctx);
      const settingsPayload = buildSettingsPayload({ ctx, snapshot });
      return { defaultProvider, settingsPayload };
    }
  );

  registerAppTool(
    "workflow_app_set_default_provider",
    "Set Default Provider",
    "App-only update of default Codex provider.",
    { id: z.string().min(1) },
    async (args) => {
      const defaultProvider = await setDefaultProvider(args.id, ctx);
      const snapshot = await capturePublicStateSnapshot(ctx);
      const settingsPayload = buildSettingsPayload({ ctx, snapshot });
      return { defaultProvider, settingsPayload };
    }
  );

  registerAppTool(
    "workflow_app_fetch_models",
    "Fetch Provider Models",
    "App-only model catalog discovery for an API provider.",
    { id: z.string().min(1), draft: probeDraftSchema },
    async (args) => ({ models: await fetchProviderModels(args.id, args.draft, ctx) })
  );

  registerAppTool(
    "workflow_app_test_provider",
    "Test Provider Connection",
    "App-only connectivity and capability probe for a provider.",
    { id: z.string().min(1), draft: probeDraftSchema },
    async (args) => await testProviderConnection(args.id, args.draft, ctx)
  );

  registerAppTool(
    "workflow_app_job_detail",
    "Get Codex Job Detail",
    "App-only redacted job output and log tail reader.",
    {
      jobId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
      tailBytes: z.number().int().min(1024).max(65536).optional()
    },
    async ({ jobId, tailBytes }) => {
      const meta = readMeta(jobId, ctx);
      if (!meta) throw new Error("Unknown job.");
      const secrets = activeSecrets(ctx);
      const fields = [
        "id",
        "kind",
        "mode",
        "status",
        "phase",
        "providerId",
        "providerLabel",
        "baseUrl",
        "model",
        "effort",
        "wireEffort",
        "engine",
        "cwd",
        ...JOB_TRANSPORT_FIELDS,
        "summary",
        "createdAt",
        "finishedAt",
        "sessionId",
        "tokens",
        "tokensKnown",
        "modifiedFiles",
        "exitCode"
      ];
      const safeMeta = JSON.parse(safeJson(Object.fromEntries(fields.map((key) => [key, meta[key]])), secrets));
      const p = jobPaths(jobId, ctx);
      const limit = tailBytes ?? 16384;
      const isRunning = meta.status === "running" || meta.status === "starting";
      const outStat = statOf(p.output);
      const hasOutput = outStat.size >= 0;
      const redact = (text) => redactSecrets(text, secrets);

      let output = "";
      let activity = "";
      let truncated = false;

      if (isRunning || !hasOutput) {
        const tail = readTailText(p.log, limit);
        output = redact(tail.text).trim();
        truncated = tail.truncated;
        activity = extractLogActivity(tail.text, {
          fallback: meta.phase || "",
          redact,
          maxLength: 120
        });
      } else {
        output = redact(readHeadText(p.output, limit)).trim();
        truncated = outStat.size > limit;
      }

      const fileUris = resolveFileUris(meta.modifiedFiles, meta.cwd, { redact });
      return {
        jobId,
        meta: safeMeta,
        output,
        isRunning,
        activity,
        truncated,
        fileUris
      };
    }
  );

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const server = createWorkflowServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
