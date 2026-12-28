<div align="center">

<img src="./assets/logo.svg" alt="My Workflow" width="76" height="76" />

# My Workflow

**面向 Google Antigravity 的一体化 Gemini × Codex 工程工作流与多模型运行时插件。**

先澄清再规划 · 多轮对抗式计划与代码审查 · 原生 `/swarm` 并行编码 · 双面板深浅色实时可视化

[English](./README.md) · **简体中文**

[![CI](https://github.com/AaronWu77/My-Workflow/actions/workflows/ci.yml/badge.svg)](https://github.com/AaronWu77/My-Workflow/actions/workflows/ci.yml)
[![Release](https://img.shields.io/badge/release-v3.3-4f46e5.svg)](https://github.com/AaronWu77/My-Workflow/releases/tag/v3.3)
[![License: MIT](https://img.shields.io/badge/license-MIT-10b981.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-0284c7.svg)](https://nodejs.org/)

[核心特性](#核心特性) · [界面预览](#界面预览) · [安装方式](#安装方式) · [快速上手](#快速上手) · [架构概览](#架构概览) · [致谢](#致谢与灵感来源)

<sub>独立开源社区插件，与 Google、OpenAI 或 DeepSeek 无官方隶属关系。</sub>

</div>

---

## 界面预览

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/preview-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./assets/preview-light.png">
  <img alt="My Workflow — 左侧控制中心与右侧实时面板" src="./assets/preview-light.png" width="100%">
</picture>

<p align="center">
  <sub>左侧：<strong>控制中心</strong>（流程编排、多模型线路、额度统计、存储清理与安全更新） · 右侧：<strong>实时侧边面板</strong>（会话级进度、Swarm 成员动态与审核记录）</sub>
</p>

## 核心特性

### 6 步 Gemini × Codex 工程工作流

让每一次需求开发都走清晰、可审查、可收敛的闭环，而不是直接盲改代码：

1. **需求接收** — 按需只读了解上下文，避免凭空猜测。
2. **澄清与初版计划** — 先与用户对齐需求边界、异常场景与验收标准，再编写 `plan.md`。
3. **对抗式计划审查** — 由 Codex 按策略执行多轮审核（默认最多 5 轮，一旦 `CRITICAL` / `HIGH` / `MEDIUM` 问题清零即提前通过）。
4. **并行实现** — 通过 Antigravity 原生 `/swarm` 或已配置的外部编码模型协作完成代码编写。
5. **代码审查与精修** — Codex 多轮代码审查与 Gemini 修复验证交替推进，直至收敛。
6. **大白话汇报** — 用清晰自然的语言总结改动内容、验证结果与下一步建议。

### 多提供商接入与按模型独立配置推理强度

- **灵活后端** — 原生支持 ChatGPT OAuth（经 Codex CLI）、OpenAI Responses API，以及 DeepSeek、OpenRouter 与兼容 OpenAI 协议的中转站（HTTP Chat Completions）。
- **单行独立配置推理强度** — 每个模型占一行，按需勾选支持的推理强度（`low`、`medium`、`high`、`xhigh`、`max`）并指定默认档位；对于不支持推理参数的模型，也可以全部取消勾选，调用时不传递额外参数。
- **按阶段自由路由** — 为 **计划审核**、**Swarm 编码** 和 **代码审核** 分别指定模型与强度，同时支持 Antigravity 原生 Gemini / Claude 模型及外部提供商。

### 高效省 Token 的多轮聚焦复审

- **保持深度、减少冗余** — R1–R5 全程保持一致的推理强度不降档，同时在后续轮次中复用评审上下文并聚焦增量 Diff，大幅降低重复消耗。
- **高预算 HTTP 兼容运行时（`native_http_chat`）** — 支持 `120` 次只读工具调用（写模式 `128` 次）、`60` 轮对话、`8 MiB` 上下文窗口、`800` 行 / `64 KiB` UTF-8 字节安全分页读取、计划快照完整阅读强校验，以及触及预算或截止预留时优雅收尾输出结论。
- **反过度防御编码约束** — 只在真实外部输入与 IO 边界做校验，避免在内部模块堆砌猜测性的 `try/catch`、静默兜底或无用兼容分支。

### 同步深浅色硬件仪表盘双可视化面板

- **统一硬件像素视觉语言** — 左右双面板共享外层 `6px` 精密像素机身框与四角 90° 瞄准角标、全站 `<= 6px` 锐利圆角体系、5×5 点阵像素图标与触感键帽（8 步机械步进旋转刷新）、反色实心高对比 Tab 栏，以及带径向光晕与弹簧平滑追赶动效的 **Canvas 2D 4 行光学 LED 仪表面板**。
- **左侧控制中心** — 统一管理审核轮次策略、阶段模型路由、API 提供商、4 档 Canvas 2D 5h/7d 配额条与请求记录、紧凑硬件配置矩阵外观（4 套中性色板、Matte / Liquid Glass 材质与可选等高线背景）、带 3 条实时占用条的 **存储回收站** 与一键安全更新。
- **右侧实时侧边面板** — 自动绑定当前 Antigravity 会话，实时展示 6 步 Canvas 2D 进度条、**支持一键跳对应 Tab 的 3 格 KPI 条**（`计划审核` · `并行编码` · `代码审核`）、Swarm 成员状态与所用模型、大白话审核摘要、同会话历史轮次只读回看，以及运行中审查的安全中止。

> 两套界面构建产物均已随仓库提交，安装后开箱即用。

## 前置条件

- **Node.js `>= 20`**
- **Google Antigravity**（桌面端、IDE 或 `agy` CLI）
- **至少一种审查后端**：OpenAI Codex CLI（ChatGPT OAuth 或 OpenAI API Key），和/或兼容 OpenAI 协议的 API Key（如 DeepSeek、OpenRouter）

## 安装方式

### 方式一：一键跨平台安装器（推荐）

将仓库克隆到任意目录并运行安装脚本。脚本会自动安装依赖、保留本地数据与本机专属规则、在 Antigravity 中注册插件，并完成界面产物与 MCP 服务连通性自检。

**macOS / Linux：**

```bash
git clone https://github.com/AaronWu77/My-Workflow.git
cd My-Workflow
node scripts/install.mjs
```

**Windows（PowerShell）：**

```powershell
git clone https://github.com/AaronWu77/My-Workflow.git
cd My-Workflow
node scripts/install.mjs
```

### 方式二：直接克隆到 Antigravity 插件目录

```bash
git clone https://github.com/AaronWu77/My-Workflow.git ~/.gemini/config/plugins/my-workflow
cd ~/.gemini/config/plugins/my-workflow
npm ci
```

安装完成后，请**重启 Antigravity**，使控制中心、右侧实时面板与 MCP 工具生效。

## 快速上手

1. **配置模型与线路** — 在 Antigravity 左侧栏打开 **My Workflow** 控制中心，确认 ChatGPT OAuth 或 API 提供商状态，并为计划审核、编码与代码审核选择偏好模型。
2. **自然提出需求** — 直接像平时一样让 Antigravity 开发功能、修 Bug 或重构模块；插件会自动引导模型完成澄清、`plan.md`、Codex 计划审核、`/swarm` 编码、代码复审与总结汇报。
3. **实时追踪进度** — 在任意会话中打开右侧 **My Workflow** 侧边栏，即可查看当前所处步骤、Swarm 成员动态、计划正文与历次审核结果。
4. **临时跳过流程** — 如果只是一次简单小改动，直接在指令中加上「直接改」或「跳过工作流」即可跳过完整流程。

### 内置技能与子代理

| 组件 | 类型 | 用途 |
| :--- | :--- | :--- |
| `my-workflow` | Skill | 自动触发的 6 步 Gemini × Codex 工程工作流 |
| `codex` | Skill | 单次调用 Codex 或已配置的外部模型进行诊断、实现或咨询 |
| `codex-review` | Skill | 对当前工作区改动或 Diff 发起独立只读代码审查 |
| `codex-adversarial` | Skill | 对架构方案或设计决策发起对抗式挑刺审查 |
| `codex-rescue` | Skill / Subagent | 独立根因排查或将复杂编码任务委派给 Codex 执行 |
| `codex-reviewer` | Subagent | 驱动多轮计划与代码对抗审查的专用只读审查代理 |

## 架构概览

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/architecture-light.svg">
  <img alt="My Workflow 架构图" src="./assets/architecture-light.svg" width="100%">
</picture>

## 进阶与维护指南

<details>
<summary><strong>安装器与维护常用命令</strong></summary>

```bash
node scripts/install.mjs status                      # 只读健康检查
node scripts/install.mjs --config-dir /custom/path   # 指定自定义 ~/.gemini/config 目录
node scripts/install.mjs --dry-run --json            # 以 JSON 预览安装计划
node scripts/install.mjs update --check --json       # 检查最新 GitHub Release
node scripts/install.mjs update                      # 安全事务化更新
node scripts/install.mjs storage --json              # 查看任务、归档与缓存磁盘占用
node scripts/install.mjs storage --clean --clear-caches --dry-run --json
node scripts/install.mjs uninstall                   # 在 Antigravity 配置中禁用插件
node scripts/install.mjs uninstall --purge           # 禁用插件并删除已安装文件
```

</details>

<details>
<summary><strong>支持的 Antigravity 原生模型列表</strong></summary>

- **Gemini Helium**：`gemini-helium-{low,medium,high,xhigh}`
- **Gemini Hydrogen**：`gemini-4-hydrogen-{low,medium,high,xhigh}`
- **Gemini Neon**：`gemini-4-neon-{low,medium,high,xhigh}`
- **Gemini Carbon**：`gemini-4-carbon-{low,medium,high}`
- **Claude 5.5**：`claude-opus-5-5-{low,medium,high}`、`claude-sonnet-5-5-{low,medium,high}`
- **Orchestrator 与固定档位**：`gemini-pro-orchestrator`、`gemini-pro-orchestrator-neon`、`pro`、`flash`、`flash_lite`

</details>

<details>
<summary><strong>可选：SSH 远程同步与本机专属规则</strong></summary>

可通过 SSH 将本地验证通过的改动同步到另一台 Antigravity 主机（不会同步 `data/` 与 `rules/*.local.md`），目标读取优先级如下：

1. 命令行参数：`npm run sync:remote -- --target user@192.0.2.10`
2. 环境变量：`MY_WORKFLOW_SYNC_TARGET=user@192.0.2.10`
3. 本地忽略文件 `data/sync.local.json`：

```json
{
  "target": "user@192.0.2.10"
}
```

可通过 `--remote-config-dir` 或 `MY_WORKFLOW_REMOTE_CONFIG_DIR` 覆盖远端配置目录（默认 `~/.gemini/config`）。

如需配置仅对本机生效的规则，可将 [`rules/AGENTS.local.md.example`](./rules/AGENTS.local.md.example) 复制为 `rules/AGENTS.local.md`（已被 Git 与远程同步排除）。

</details>

<details>
<summary><strong>本地开发、测试与从 v1.x / v2.x 升级</strong></summary>

如修改了 `mcp/ui/`、`mcp/build-ui.mjs` 或 `scripts/lib/model-capabilities.mjs`，请先重新构建界面再运行测试与隐私扫描：

```bash
npm run build:ui
npm test
npm run check:privacy
```

**从 v1.x / v2.x / v3.x 升级到 v3.3：**
- 从 `v1.x` 升级前，请先停止仍在运行的旧版 `my-workflow` MCP 与执行进程。
- 升级后首次启动会自动迁移旧版 `providers.json` 与 `settings.json`，不会改动 `credentials.json`。
- 升级完成后重启 Antigravity，即可加载 `v3.3` 服务端与侧边面板。完整变更日志见 [CHANGELOG.md](./CHANGELOG.md)。

</details>

## 致谢与灵感来源

衷心感谢以下开源项目在架构思路、交互体验、视觉风格与图标资产上为 **My Workflow** 带来的启发与支持（除 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 中明确列出的 MIT 图标资产外，本仓库所有前端界面与工作流代码均为独立原创 MIT 实现）：

- **[vacuityv/codex-plugin-antigravity](https://github.com/vacuityv/codex-plugin-antigravity)**（MIT）— 最早的 Antigravity Codex 运行时、技能与子代理集成架构，也是 My Workflow 内置 Codex 执行能力的演进基础。
- **[openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)** — 将 OpenAI Codex CLI 接入 Agentic Coding Host 进行只读审查与任务委派的原始灵感来源。
- **[trynewthin/oh-my-tab](https://github.com/trynewthin/oh-my-tab)** — 极简深浅色表面层次、中性色板、Matte / Liquid Glass 材质、电子点阵 LED 标题与地形等高线背景的 UI 设计灵感来源。
- **[RMvdesi/obsidian-prism](https://github.com/RMvdesi/obsidian-prism)** — 早期弹出菜单与胶囊选择器交互体验的设计灵感来源（当前推理等级控件为 My Workflow 原创点阵 LED 推子）。
- **[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)** — 单模型多选推理强度配置交互的思路启发。
- **[lobehub/lobe-icons](https://github.com/lobehub/lobe-icons)**（`@lobehub/icons-static-svg@1.107.0`，MIT）— 提供离线品牌矢量 SVG 图标（`gemini`、`claude`、`openai`、`deepseek`、`openrouter`）。

## 相关文档与协议

- [CHANGELOG.md](./CHANGELOG.md) — 发布日志与迁移说明
- [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) — 第三方 MIT 资产声明与上游开源项目致谢
- [SECURITY.md](./SECURITY.md) — 零密钥设计、权限控制与漏洞反馈
- [CONTRIBUTING.md](./CONTRIBUTING.md) — 开发流程、编码约定与隐私检查
- [LICENSE](./LICENSE) — 基于 **MIT 协议** 开源
