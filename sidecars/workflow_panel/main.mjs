import { SidecarApp, Response } from "sidecar_sdk";
import { createSidecarHandlers, resolveSidecarAppDataDir } from "./server-core.mjs";

const appDataDir = resolveSidecarAppDataDir(process.env);
const handlers = createSidecarHandlers({ appDataDir });

function toSidecarResponse(result) {
  if (result.status === 304) {
    return new Response("", {
      status: 304,
      headers: result.headers
    });
  }
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    contentType: "application/json; charset=utf-8",
    headers: result.headers
  });
}

const app = new SidecarApp();
app.page("/", () => handlers.getPageHtml());
app.api("/api/snapshot", (data) => toSidecarResponse(handlers.handleSnapshot(data)), "GET");
app.api("/api/agent-detail", (data) => toSidecarResponse(handlers.handleAgentDetail(data)), "GET");
app.api("/api/cancel-audit", async (data) => toSidecarResponse(await handlers.handleCancelAudit(data)), "POST");
app.run();
