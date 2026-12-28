// Bundle Sidecar right panel into sidecars/workflow_panel/dist/panel.html
// and Left Sidebar Control Center into mcp/dist/settings.html.
import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const distDir = path.join(__dirname, "dist");
const sidecarDistDir = path.join(__dirname, "..", "sidecars", "workflow_panel", "dist");
fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(sidecarDistDir, { recursive: true });

async function bundlePage({ jsFile, cssFile, outPath, title, loadingText, preloadScript = null, colorSchemeMeta = false, define = undefined }) {
  const hardwareCss = fs.readFileSync(path.join(__dirname, "ui", "hardware.css"), "utf8");
  const pageCss = fs.readFileSync(path.join(__dirname, "ui", cssFile), "utf8");
  const rawCss = `${hardwareCss}\n${pageCss}`;
  const cssResult = await esbuild.transform(rawCss, {
    loader: "css",
    minify: true
  });

  const buildOpts = {
    entryPoints: [path.join(__dirname, "ui", jsFile)],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2020"],
    minify: true,
    write: false
  };
  if (define) buildOpts.define = define;

  const result = await esbuild.build(buildOpts);

  const css = cssResult.code;
  const js = result.outputFiles[0].text;
  const metaTag = colorSchemeMeta ? `\n<meta name="color-scheme" content="light dark" />` : "";
  const preloadTag = preloadScript ? `\n<script src="${preloadScript}"></script>` : "";
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />${metaTag}
<title>${title}</title>${preloadTag}
<style>${css}</style>
</head>
<body>
<div id="app"><div class="shell hw-pane"><div class="hw-pane-inner"><div class="empty-hint">${loadingText}</div></div></div></div>
<script>${js}</script>
</body>
</html>`;

  fs.writeFileSync(outPath, html, "utf8");
  console.log(`Bundled ${outPath} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
}

await bundlePage({
  jsFile: "app.js",
  cssFile: "styles.css",
  outPath: path.join(sidecarDistDir, "panel.html"),
  title: "My Workflow",
  loadingText: "正在加载工作流状态…",
  preloadScript: "/preload.js",
  colorSchemeMeta: true,
  define: { __MY_WORKFLOW_VERSION__: JSON.stringify(pkg.version) }
});

await bundlePage({
  jsFile: "settings.js",
  cssFile: "settings.css",
  outPath: path.join(distDir, "settings.html"),
  title: "My Workflow 全局设置中心",
  loadingText: "正在加载全局设置…",
  colorSchemeMeta: true
});

fs.rmSync(path.join(distDir, "panel.html"), { force: true });
