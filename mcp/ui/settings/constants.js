import { APPEARANCE_DEFAULTS } from "../visual-primitives.js";

export { APPEARANCE_DEFAULTS };

export const APPEARANCE_MATERIALS = Object.freeze([
  { value: "matte", label: "哑光默认", desc: "冷静沉稳、低对比发丝框" },
  { value: "liquid-glass", label: "液态玻璃", desc: "柔和微光与通透磨砂层" }
]);

export const APPEARANCE_BACKGROUNDS = Object.freeze([
  { value: "none", label: "纯净", desc: "纯粹单色哑光画布" },
  { value: "topo-contour", label: "地形等高线", desc: "轻盈矢量等高线背景" }
]);

export const APPEARANCE_PALETTES = Object.freeze([
  { value: "slate", label: "Slate", desc: "冷调石板" },
  { value: "neutral", label: "Neutral", desc: "纯粹中性" },
  { value: "sand", label: "Sand", desc: "温润暖砂" },
  { value: "mauve", label: "Mauve", desc: "柔雾淡紫" }
]);

export const DEFAULT_SETTINGS = {
  version: 1,
  reviewPolicies: { plan: "converge_5", code: "converge_5" },
  swarm: { workerModel: "inherit", workerEffort: "follow" },
  codexOverrides: {
    plan: { provider: "follow", model: "follow", effort: "follow" },
    code: { provider: "follow", model: "follow", effort: "follow" }
  },
  appearance: { ...APPEARANCE_DEFAULTS },
  updatedAt: null
};

export const POLICY_OPTIONS = [
  { value: "converge_5", label: "5轮智能收敛" },
  { value: "converge_3", label: "3轮智能收敛" },
  { value: "pass_early", label: "2轮智能收敛" },
  { value: "quick_1", label: "1轮快速模式" }
];

export const TABS = [
  { id: "orchestration", label: "工作流编排" },
  { id: "providers", label: "模型与线路" },
  { id: "usage", label: "额度与存储" }
];

export const ORCHESTRATOR_DISPLAY_LABELS = Object.freeze({
  "gemini-pro-orchestrator": "Orchestrator (Carbon)",
  "gemini-pro-orchestrator-neon": "Orchestrator (Neon)"
});

export const DEFAULT_PROVIDER_PRESETS = [
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    wireApi: "chat",
    engine: "native_http_chat",
    retryPolicy: "default",
    models: [
      { alias: "deepseek-v4-pro", id: "deepseek-v4-pro", efforts: ["low", "high", "max"], effort: "high" },
      { alias: "deepseek-flash", id: "deepseek-flash", efforts: ["low", "high", "max"], effort: "high" }
    ]
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    wireApi: "chat",
    engine: "native_http_chat",
    retryPolicy: "default",
    models: [
      { alias: "gpt-5", id: "openai/gpt-5", efforts: ["low", "medium", "high"], effort: "high" },
      { alias: "deepseek-r1", id: "deepseek/deepseek-r1", efforts: [], effort: null }
    ]
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    wireApi: "chat",
    engine: "native_http_chat",
    retryPolicy: "default",
    models: [
      { alias: "deepseek-v3", id: "deepseek-ai/DeepSeek-V3", efforts: [], effort: null },
      { alias: "deepseek-r1", id: "deepseek-ai/DeepSeek-R1", efforts: [], effort: null }
    ]
  },
  {
    id: "openai",
    label: "OpenAI API",
    baseUrl: "https://api.openai.com/v1",
    wireApi: "responses",
    engine: "codex_cli",
    retryPolicy: "default",
    models: [
      { alias: "sol", id: "gpt-6.2-sol", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" },
      { alias: "astra", id: "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max"], effort: "high" }
    ]
  },
  {
    id: "custom-chat",
    label: "Custom Chat API",
    baseUrl: "",
    wireApi: "chat",
    engine: "native_http_chat",
    retryPolicy: "default",
    models: []
  }
];

export const SELECTABLE_STAGE_ALIAS_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;
export const PROVIDER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const EXTERNAL_PROVIDER_PREFIX = "provider:";

export const USAGE_POLL_ACTIVE_MS = 2500;
export const USAGE_POLL_IDLE_MS = 5000;
