# My Workflow

[English](./README.md) | **简体中文**

[![CI](https://github.com/AaronWu77/My-Workflow/actions/workflows/ci.yml/badge.svg)](https://github.com/AaronWu77/My-Workflow/actions/workflows/ci.yml)
[![Release](https://img.shields.io/badge/release-v3.1-4f46e5.svg)](https://github.com/AaronWu77/My-Workflow/releases/tag/v3.1)
[![License: MIT](https://img.shields.io/badge/license-MIT-10b981.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-0284c7.svg)](https://nodejs.org/)

面向 Antigravity 的一体化 **Gemini × Codex** 工程工作流与多模型运行时插件，基于 [MIT 协议](./LICENSE) 开源。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/architecture-light.svg">
  <img alt="My Workflow 架构图" src="./assets/architecture-light.svg" width="100%">
</picture>

## 核心能力

### 6 步 Gemini × Codex 工作流

1. **需求接收 (`intake`)**：标记流程启动，按需只读检查上下文。
2. **澄清与初版计划 (`clarify` / `plan_v1`)**：先对齐需求边界、验收标准与可信上游不变量，再撰写 `plan.md`。
3. **计划审核 (`converge_5` 默认)**：由 Codex 执行策略驱动的对抗式计划审查（最多 5 轮，阻断级别 `CRITICAL`/`HIGH`/`MEDIUM`）。
4. **双引擎编码 (`swarm_coding`)**：使用 Antigravity 原生 `/swarm` 或已配置的外部编码线路（`codex_cli` / `native_http_chat`）完成实现。
5. **代码审核与精修**：最多 5 轮 Codex 代码审查与 Gemini 修复验证。
6. **说人话汇报 (`done`)**：简洁总结改动、验证结果与后续事项。

### DSH 风格单模型多选思考强度

每个上游模型仅占一行（`{ alias, id, efforts, effort }`）：

- 可多选勾选 `low`、`medium`、`high`、`xhigh`、`max`（已知端点支持一键 **自动推荐**）。
- 从已勾选强度中选择一个默认 `effort`；若一个都不勾选（`efforts: [], effort: null`），调用时不传递推理参数（**未传推理参数**）。
- 取代 v1.x 的 `+ 变体` 复制模式。

### 已验证的 Antigravity 原生模型 ID

- **Gemini Helium**：`gemini-helium-{low,medium,high,xhigh}`（自动迁移旧版 `gemini-4-helium-*`）
- **Gemini Hydrogen**：`gemini-4-hydrogen-{low,medium,high,xhigh}`
- **Gemini Neon**：`gemini-4-neon-{low,medium,high,xhigh}`
- **Gemini Carbon**：`gemini-4-carbon-{low,medium,high}`
- **Claude 5.5**：`claude-opus-5-5-{low,medium,high}`、`claude-sonnet-5-5-{low,medium,high}`
- **Orchestrator 与固定档位**：`gemini-pro-orchestrator`（`Orchestrator (Carbon)`）、`gemini-pro-orchestrator-neon`（`Orchestrator (Neon)`），以及 `pro`、`flash`、`flash_lite`

### 多提供商执行引擎

- **`chatgpt_oauth`**：通过 ChatGPT OAuth 使用 Codex CLI（默认 `gpt-6.3-astra` / `gpt-6.2-sol`）。
- **`responses`**：通过 Codex CLI 调用 OpenAI Responses API（`wireApi: "responses"`）。
- **`chat`**：原生 HTTP Chat Completions（`wireApi: "chat"`），支持 DeepSeek、OpenRouter 及兼容中转站。

### R2+ 增量 Diff 聚焦复审与续聊去重

从 `v2.5.0` 起，多轮 Plan 与 Code 审查在**全程保持相同思考强度（R1–R5 不做阶梯降档）**的前提下显著减少重复上下文与 Token 消耗：

- **单源不可变 Plan 快照与内联 Unified Diff**：每轮审查一次性读取 `plan.md` 冻结为不可变快照（`reviews/plan-snapshot-r<round>.md`），计算 `planSha256` 并与评审报告原子联合提交。R2+ 续聊 Plan 审查直接内联与上一轮快照的 `git diff --no-index --unified=3`。
- **计划上下文双重校验（`planSha256` + `planContextComplete`）**：Code R2+ 仅在 `planSha256` 一致**且**上一轮 `planContextComplete === true` 时才省略计划正文；若定稿计划已修改则强制回退全量审查；若上一轮仅传了文件路径则补回计划正文并继续复用双树代码增量。
- **双树 Code 增量比较与工作区静止守卫**：`captureWorkspaceTreeSha` 基于真实索引副本构建临时索引（完整继承已追踪文件，含匹配 `.gitignore` 但被追踪的文件），`--dry-run` 下通过临时 `GIT_OBJECT_DIRECTORY` 隔离对象写入。Code R2+ 显式区分 `delta === null`（Git 与非 Git 全量回退）、非空 `code_tree_diff` 与空增量 `code_empty_delta`（指引直接读取源码复核，避免误触 `UNINSPECTED_REVIEW`）。非 dry-run 审查提交前严格校验 `postTreeSha === preTreeSha`，变动或采集失败均报 `WORKSPACE_MUTATED_DURING_REVIEW` 且不烧轮次。
- **严格续聊资格校验与启动前自动重试**：续聊前校验 `engine`、`resumeSession` 与 HTTP Session 完整性。若 Codex CLI R2+ 续聊在零执行活动前因会话丢失/不可恢复而失败，会自动分配全新 `retryJobId` 经 `spawnAndAttachAuditRunner` 原子交接，并以完整上下文自动重试 1 次。
- **UTF-8 字节分页 HTTP Chat Diff**：`http-chat-engine.mjs` 的 `git_diff` 支持双树比较（`base_ref` + `head_ref`）、`name_only` 文件列表分页、`16 MiB` `maxBuffer`，以及按 UTF-8 码点边界对齐的字节偏移分页（`offset_bytes` / `limit_bytes`），可完整读取超长单行或超大产物差异而不截断多字节字符。

### 内置可视化面板

- **左侧总控中心 (`my_workflow_settings`)**：Oh My Tab 风格极简深/浅色界面（100% 原创 MIT 代码、零 `.innerHTML`），采用柔和圆角磨砂悬浮面板、无框点阵 `MY WORKFLOW` + `V3.1` 顶栏与右上角零抖动 `.save-pill` 状态提示，支持 4 套配色（`slate`、`neutral`、`sand`、`mauve`）、2 种材质（`matte` / `liquid-glass`）、可选地形等高线背景（`topo-contour`）、右侧像素渐隐卡片、368px Popover 模型选择器与双皮肤 28px 光学思考强度滑块（`Starfield` / `Claude` 抖动皮肤、平滑追随收敛与 `prefers-reduced-motion` 适配）、离线 MIT 品牌矢量 SVG 图标（详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）、可点击默认强度胶囊与线路管理、额度与请求记录（`5h`/`7d` 窗口）、**存储回收站** 与 **GitHub Release 一键安全事务更新**。
- **右侧 Sidecar 实时面板 (`sidecars/workflow_panel/`)**：基于 Antigravity 原生 Sidecar 自动绑定当前会话（`window.sidecar.conversationId` + `/preload.js` 亮度主题同步），经 `/api/snapshot` 实时同步同一套 Oh My Tab 深/浅色配色、材质与背景设置，采用柔和圆角磨砂悬浮卡片、精简「工作流」进度卡（移除 `Base <sha>` 徽章）、基于权威结构化计数的大白话末轮审核摘要、紧凑电子点阵阶段头图（`STEP 1/6`..`STEP 6/6`、`DONE`、`IDLE`、`ARCHIVE`），支持多轮 Swarm 精确隔离、`[run:<codingRunId>]` 完工标记核验与原生线路启动期检测（「成员与模型动态」页签），以及同会话历史归档只读回看（`历史只读` 徽标与「返回当前轮次」）、HTTP `304 Not Modified` 省流轮询、`X-My-Workflow-Version` 升级自感知提示条（「立即刷新界面」），和带像素渐隐尾迹的运行中 Codex 审查实时进度、本地 1s 自递增计时与绑定 `auditRunId` 的内联二次确认中止（`POST /api/cancel-audit`，不计入轮次）。

构建产物 `sidecars/workflow_panel/dist/panel.html` 与 `mcp/dist/settings.html` 已随仓库提交，克隆后即可直接运行。

## 安装与开发

### 方式一：一键跨平台事务化安装器（推荐）

将仓库克隆到任意目录后，直接运行零第三方依赖安装器（要求 `Node.js >= 20`）：

```bash
git clone https://github.com/AaronWu77/My-Workflow.git
cd My-Workflow
node scripts/install.mjs
```

`scripts/install.mjs`（亦可通过 `npm run install:plugin` 调用）统一获取 `.my-workflow-sync.lock`、先恢复中断的 `plugin_swap` / `npm_swap` 事务、暂存执行 `npm ci`、保留本地 `data/` 与 `rules/*.local.*`、绝不禁用兄弟插件、完成双 UI 产物与 MCP stdio 握手验证，并拒绝覆盖空白或损坏的 `config.json`。

常用子命令与参数：

```bash
node scripts/install.mjs status                      # 只读状态与健康检查
node scripts/install.mjs --config-dir /custom/path   # 覆盖默认 ~/.gemini/config
node scripts/install.mjs --skip-npm                  # 跳过 npm ci（缺依赖时显式保持禁用）
node scripts/install.mjs --dry-run --json            # 以 JSON 预览安装计划
node scripts/install.mjs update --check --json       # 检查最新 GitHub Release 与本地可更新条件
node scripts/install.mjs update --config-dir /path   # 安全事务化更新（Tarball 或 Git ff-only）
node scripts/install.mjs storage --json              # 只读磁盘占用扫描（任务、归档、缓存）
node scripts/install.mjs storage --clean --clear-caches --dry-run --json
node scripts/install.mjs uninstall                   # 禁用插件（先恢复遗留中断事务）
node scripts/install.mjs uninstall --purge           # 禁用插件并删除已安装插件目录
```

### 方式二：直接克隆到 Antigravity 插件目录

```bash
git clone https://github.com/AaronWu77/My-Workflow.git ~/.gemini/config/plugins/my-workflow
cd ~/.gemini/config/plugins/my-workflow
npm ci
```

在插件目录内原地执行 `node scripts/install.mjs` 时，会通过暂存 `npm_swap` 原子切换依赖，失败自动回滚。

### 开发与校验

如修改了 `mcp/ui/`、`mcp/build-ui.mjs` 或 `scripts/lib/model-capabilities.mjs`，请重新构建界面产物：

```bash
npm run build:ui
```

运行全部测试与通用隐私检查：

```bash
npm test
npm run check:privacy
```

## 从 v1.x / v2.x 升级到 v3.1

> **重要提示**：从 v1.x 本地升级或远程同步前，请先**停止/静默所有仍在运行的 v1.x `my-workflow` MCP 服务和 `codex-runner.mjs` 进程**。`providers.json` 的 `version: 2` 会阻止旧版提供商写入器覆盖迁移结果，但旧版 `saveSettings` 写入器仍可能在迁移期间并发写入 `<storeDir>/settings.json`。

升级后首次启动（或远程同步 / 事务化 `update`）时会自动迁移 `providers.json`、工作流 `settings.json`（为 v2.x 文件补齐默认 `appearance` 配置）与运行时 `settings.json`，且全程不触碰 `credentials.json`。升级后请重启 Antigravity MCP 以加载 `3.1.0` 服务（`toolCount: 14`，含 `workflow_app_update` 与 `workflow_app_storage`）与新版 Sidecar。若已打开的右侧 Sidecar 面板通过 `X-My-Workflow-Version` 检测到后端已升级，顶部会自动显示升级提示条与「立即刷新界面」按钮。`npm run sync:remote` 也会校验部署后的 Sidecar 产物（`sidecarCheck.ok === true`），并在 `stderr` 提示检测到的仍在运行的 MCP PID（同时保持 `stdout` 为纯 JSON）。变更与破坏性说明详见 [CHANGELOG.md](./CHANGELOG.md)。

## 远程同步配置（可选）

如需通过 SSH 将已验证的插件变更同步到另一台主机，目标按以下优先级读取：

1. 命令行参数：`npm run sync:remote -- --target user@192.0.2.10`
2. 环境变量：`MY_WORKFLOW_SYNC_TARGET=user@192.0.2.10`
3. 本地忽略文件 `data/sync.local.json`：

```json
{
  "target": "user@192.0.2.10"
}
```

可通过 `--remote-config-dir` 或 `MY_WORKFLOW_REMOTE_CONFIG_DIR` 覆盖远端配置目录（默认 `~/.gemini/config`）。`data/` 与 `rules/*.local.md` 不会被同步到远端。

## 本机专属规则（可选）

将 [`rules/AGENTS.local.md.example`](./rules/AGENTS.local.md.example) 复制为 `rules/AGENTS.local.md`（已被 Git 与远程同步排除），即可配置仅对本机生效的规则（例如在本地验证通过后自动执行 `npm run sync:remote`）。

## 致谢与灵感来源

衷心感谢以下开源项目在架构思路、交互体验、视觉风格与图标资产上为 **My Workflow** 带来的启发与支持（除 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 中明确列出的 MIT 图标资产外，本仓库所有前端界面与工作流代码均为独立原创 MIT 实现）：

- **[vacuityv/codex-plugin-antigravity](https://github.com/vacuityv/codex-plugin-antigravity)**（MIT）— 最早的 Antigravity Codex 运行时、命令、技能与子代理集成架构，也是 My Workflow 内置 Codex 执行能力的演进基础。
- **[openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)** — 将 OpenAI Codex CLI 接入 Agentic Coding Host 进行只读审查与任务委派的原始灵感来源。
- **[trynewthin/oh-my-tab](https://github.com/trynewthin/oh-my-tab)** — 极简深/浅色卡片层次、4 套中性色板、Matte / Liquid Glass 材质、电子点阵 LED 标题与地形等高线背景的 UI 设计风格灵感来源。
- **[RMvdesi/obsidian-prism](https://github.com/RMvdesi/obsidian-prism)** — 思考强度光学滑块（`Starfield` / `Claude` 抖动流光皮肤）与胶囊槽交互的设计灵感来源。
- **[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)** — 单模型多选思考强度（DSH 风格勾选）配置交互的思路借鉴。
- **[lobehub/lobe-icons](https://github.com/lobehub/lobe-icons)**（`@lobehub/icons-static-svg@1.107.0`，MIT）— 提供离线品牌矢量 SVG 图标（`gemini`、`claude`、`openai`、`deepseek`、`openrouter`）。

## 相关文档

- [CHANGELOG.md](./CHANGELOG.md) — 发布日志与 v1.x / v2.x → v3.1 迁移说明
- [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) — 第三方 MIT 资产声明与上游开源项目致谢
- [SECURITY.md](./SECURITY.md) — 零密钥设计、权限控制与漏洞反馈
- [CONTRIBUTING.md](./CONTRIBUTING.md) — 开发流程、反防御性规则与隐私检查
- [LICENSE](./LICENSE) — MIT 开源协议
