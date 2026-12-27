import type { Api, Model } from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { CEREBRAS_MODELS } from "@earendil-works/pi-ai/providers/cerebras.models";
import { CLOUDFLARE_AI_GATEWAY_MODELS } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway.models";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { FIREWORKS_MODELS } from "@earendil-works/pi-ai/providers/fireworks.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { GROQ_MODELS } from "@earendil-works/pi-ai/providers/groq.models";
import { HUGGINGFACE_MODELS } from "@earendil-works/pi-ai/providers/huggingface.models";
import { KIMI_CODING_MODELS } from "@earendil-works/pi-ai/providers/kimi-coding.models";
import { MINIMAX_CN_MODELS } from "@earendil-works/pi-ai/providers/minimax-cn.models";
import { MINIMAX_MODELS } from "@earendil-works/pi-ai/providers/minimax.models";
import { MISTRAL_MODELS } from "@earendil-works/pi-ai/providers/mistral.models";
import { MOONSHOTAI_CN_MODELS } from "@earendil-works/pi-ai/providers/moonshotai-cn.models";
import { NVIDIA_MODELS } from "@earendil-works/pi-ai/providers/nvidia.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models";
import { TOGETHER_MODELS } from "@earendil-works/pi-ai/providers/together.models";
import { VERCEL_AI_GATEWAY_MODELS } from "@earendil-works/pi-ai/providers/vercel-ai-gateway.models";
import { XAI_MODELS } from "@earendil-works/pi-ai/providers/xai.models";
import { ZAI_MODELS } from "@earendil-works/pi-ai/providers/zai.models";
import type { ReasoningEffort } from "./config.js";
import { cliFallbackModels, cliPresetDefinitions } from "./cli/protocol-metadata.js";
import type { ProviderProtocol } from "./protocols.js";

import { uiI18n, type UiI18nDescriptor } from "../ui/display-helpers.js";

export { PROVIDER_PROTOCOLS, type ProviderProtocol } from "./protocols.js";
export { codexCliModels } from "./cli/protocol-metadata.js";

export interface ProviderCatalogModel {
  id: string;
  label?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
}

export interface ProviderPreset {
  id: string;
  displayName: string;
  category: string;
  category_i18n?: UiI18nDescriptor;
  displayName_i18n?: UiI18nDescriptor;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKeyEnv?: string;
  models: ProviderCatalogModel[];
}

export const MAX_ENABLED_MODELS = 64;
export const MAX_CATALOG_MODELS = 256;
export const MAX_MODEL_ID_LENGTH = 200;
export const MAX_CONTEXT_WINDOW = 10_000_000;
export const MAX_OUTPUT_TOKENS = 1_000_000;
export const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;

const OFFICIAL = "官方主力";
const CHINESE = "国产模型";
const ACCELERATION = "国际加速";
const GATEWAY = "聚合网关";
const LOCAL = "本地推理";
const COMPLETIONS = "openai-completions";

type PiChatModel = Pick<Model<Api>, "id" | "name" | "contextWindow" | "maxTokens" | "reasoning">;
const PI_CHAT_MODELS = {
  anthropic: ANTHROPIC_MODELS,
  cerebras: CEREBRAS_MODELS,
  "cloudflare-ai-gateway": CLOUDFLARE_AI_GATEWAY_MODELS,
  deepseek: DEEPSEEK_MODELS,
  fireworks: FIREWORKS_MODELS,
  google: GOOGLE_MODELS,
  groq: GROQ_MODELS,
  huggingface: HUGGINGFACE_MODELS,
  "kimi-coding": KIMI_CODING_MODELS,
  minimax: MINIMAX_MODELS,
  "minimax-cn": MINIMAX_CN_MODELS,
  mistral: MISTRAL_MODELS,
  "moonshotai-cn": MOONSHOTAI_CN_MODELS,
  nvidia: NVIDIA_MODELS,
  openai: OPENAI_MODELS,
  openrouter: OPENROUTER_MODELS,
  together: TOGETHER_MODELS,
  "vercel-ai-gateway": VERCEL_AI_GATEWAY_MODELS,
  xai: XAI_MODELS,
  zai: ZAI_MODELS,
};
type PiProvider = keyof typeof PI_CHAT_MODELS;

// Pi names need not match the user-facing preset (or come with the same URL).
// Only use its static chat model IDs, labels, and capabilities; never import its auth.
const DEFINITIONS = [
  ["deepseek", "DeepSeek", OFFICIAL, COMPLETIONS, "https://api.deepseek.com/v1", "DEEPSEEK_API_KEY", "deepseek"],
  ["openai", "OpenAI", OFFICIAL, "openai-responses", "https://api.openai.com/v1", "OPENAI_API_KEY", "openai"],
  ["openai-compatible", "OpenAI Compatible", OFFICIAL, COMPLETIONS, "https://api.openai.com/v1", "OPENAI_API_KEY", "openai"],
  ["anthropic", "Anthropic", OFFICIAL, "anthropic", "https://api.anthropic.com", "ANTHROPIC_API_KEY", "anthropic"],
  ["google", "Google Gemini", OFFICIAL, "google", "https://generativelanguage.googleapis.com", "GEMINI_API_KEY", "google"],
  ["moonshot", "Moonshot AI (Kimi)", CHINESE, COMPLETIONS, "https://api.moonshot.cn/v1", "MOONSHOT_API_KEY", "moonshotai-cn"],
  ["kimi-coding", "Kimi For Coding", CHINESE, "anthropic", "https://api.kimi.com/coding", "KIMI_API_KEY", "kimi-coding"],
  ["zhipu-cn", "智谱 GLM (国内)", CHINESE, COMPLETIONS, "https://open.bigmodel.cn/api/paas/v4", "ZHIPU_API_KEY", "zai"],
  ["zai-global", "Z.AI (GLM 国际)", CHINESE, COMPLETIONS, "https://api.z.ai/api/paas/v4", "ZAI_API_KEY", "zai"],
  ["qwen-cn", "通义千问 DashScope", CHINESE, COMPLETIONS, "https://dashscope.aliyuncs.com/compatible-mode/v1", "DASHSCOPE_API_KEY"],
  ["minimax-cn", "MiniMax (国内)", CHINESE, COMPLETIONS, "https://api.minimaxi.com/v1", "MINIMAX_API_KEY", "minimax-cn"],
  ["minimax-global", "MiniMax (国际)", CHINESE, COMPLETIONS, "https://api.minimax.io/v1", "MINIMAX_API_KEY", "minimax"],
  ["siliconflow-cn", "硅基流动 (国内)", CHINESE, COMPLETIONS, "https://api.siliconflow.cn/v1", "SILICONFLOW_API_KEY"],
  ["siliconflow-global", "SiliconFlow (国际)", CHINESE, COMPLETIONS, "https://api.siliconflow.com/v1", "SILICONFLOW_API_KEY"],
  ["volcengine", "火山方舟 (豆包)", CHINESE, COMPLETIONS, "https://ark.cn-beijing.volces.com/api/v3", "ARK_API_KEY"],
  ["qianfan", "百度千帆", CHINESE, COMPLETIONS, "https://qianfan.baidubce.com/v2", "QIANFAN_API_KEY"],
  ["stepfun", "阶跃星辰 StepFun", CHINESE, COMPLETIONS, "https://api.stepfun.com/v1", "STEPFUN_API_KEY"],
  ["hunyuan", "腾讯混元", CHINESE, COMPLETIONS, "https://api.hunyuan.cloud.tencent.com/v1", "HUNYUAN_API_KEY"],
  ["xai", "xAI (Grok)", ACCELERATION, COMPLETIONS, "https://api.x.ai/v1", "XAI_API_KEY", "xai"],
  ["mistral", "Mistral AI", ACCELERATION, COMPLETIONS, "https://api.mistral.ai/v1", "MISTRAL_API_KEY", "mistral"],
  ["groq", "Groq", ACCELERATION, COMPLETIONS, "https://api.groq.com/openai/v1", "GROQ_API_KEY", "groq"],
  ["cerebras", "Cerebras", ACCELERATION, COMPLETIONS, "https://api.cerebras.ai/v1", "CEREBRAS_API_KEY", "cerebras"],
  ["together", "Together AI", ACCELERATION, COMPLETIONS, "https://api.together.xyz/v1", "TOGETHER_API_KEY", "together"],
  ["fireworks", "Fireworks AI", ACCELERATION, COMPLETIONS, "https://api.fireworks.ai/inference/v1", "FIREWORKS_API_KEY", "fireworks"],
  ["nvidia", "NVIDIA NIM", ACCELERATION, COMPLETIONS, "https://integrate.api.nvidia.com/v1", "NVIDIA_API_KEY", "nvidia"],
  ["huggingface", "Hugging Face", ACCELERATION, COMPLETIONS, "https://router.huggingface.co/v1", "HF_TOKEN", "huggingface"],
  ["openrouter", "OpenRouter", GATEWAY, COMPLETIONS, "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", "openrouter"],
  ["vercel-ai-gateway", "Vercel AI Gateway", GATEWAY, COMPLETIONS, "https://ai-gateway.vercel.sh/v1", "AI_GATEWAY_API_KEY", "vercel-ai-gateway"],
  ["cloudflare-ai-gateway", "Cloudflare AI Gateway", GATEWAY, COMPLETIONS, "https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/compat", "CLOUDFLARE_API_TOKEN", "cloudflare-ai-gateway"],
  ...cliPresetDefinitions.map(({ protocol, displayName, defaultBaseUrl }) => [protocol, displayName, LOCAL, protocol, defaultBaseUrl] as const),
  ["ollama", "Ollama (本地)", LOCAL, COMPLETIONS, "http://127.0.0.1:11434/v1"],
  ["lmstudio", "LM Studio (本地)", LOCAL, COMPLETIONS, "http://127.0.0.1:1234/v1"],
  ["vllm", "vLLM (本地)", LOCAL, COMPLETIONS, "http://127.0.0.1:8000/v1"],
] as const satisfies readonly (readonly [string, string, string, ProviderProtocol, string, string?, PiProvider?])[];

export function boundedInteger(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max ? value : undefined;
}

function piModels(provider: PiProvider | undefined): ProviderCatalogModel[] {
  if (provider === undefined) return [];
  const catalog: Readonly<Record<string, PiChatModel>> = PI_CHAT_MODELS[provider];
  return Object.values(catalog)
    .filter(({ id }) => id.length > 0 && id.length <= MAX_MODEL_ID_LENGTH && !CONTROL_CHARACTER.test(id))
    .slice(0, MAX_ENABLED_MODELS)
    .map((model): ProviderCatalogModel => {
      const contextWindow = boundedInteger(model.contextWindow, MAX_CONTEXT_WINDOW);
      const maxTokens = boundedInteger(model.maxTokens, Math.min(MAX_OUTPUT_TOKENS, contextWindow ?? MAX_OUTPUT_TOKENS));
      return {
        id: model.id,
        label: model.name.slice(0, 200),
        contextWindow,
        maxTokens,
        ...(model.reasoning ? { reasoningEffort: "medium" } : {}),
      };
    });
}

const CATEGORY_KEYS: Readonly<Record<string, string>> = {
  [OFFICIAL]: "backend.providerPreset.category.official",
  [CHINESE]: "backend.providerPreset.category.chinese",
  [ACCELERATION]: "backend.providerPreset.category.acceleration",
  [GATEWAY]: "backend.providerPreset.category.gateway",
  [LOCAL]: "backend.providerPreset.category.local",
};

const DISPLAY_NAME_KEYS: Readonly<Partial<Record<string, string>>> = {
  "zhipu-cn": "backend.providerPreset.displayName.zhipu-cn",
  "zai-global": "backend.providerPreset.displayName.zai-global",
  "qwen-cn": "backend.providerPreset.displayName.qwen-cn",
  "minimax-cn": "backend.providerPreset.displayName.minimax-cn",
  "minimax-global": "backend.providerPreset.displayName.minimax-global",
  "siliconflow-cn": "backend.providerPreset.displayName.siliconflow-cn",
  "siliconflow-global": "backend.providerPreset.displayName.siliconflow-global",
  "volcengine": "backend.providerPreset.displayName.volcengine",
  "qianfan": "backend.providerPreset.displayName.qianfan",
  "stepfun": "backend.providerPreset.displayName.stepfun",
  "hunyuan": "backend.providerPreset.displayName.hunyuan",
  "codex-cli": "backend.providerPreset.displayName.codex-cli",
  "agy-cli": "backend.providerPreset.displayName.agy-cli",
  "gemini-cli": "backend.providerPreset.displayName.gemini-cli",
  "claude-cli": "backend.providerPreset.displayName.claude-cli",
  "opencode-cli": "backend.providerPreset.displayName.opencode-cli",
  "dsh-cli": "backend.providerPreset.displayName.dsh-cli",
  "ollama": "backend.providerPreset.displayName.ollama",
  "lmstudio": "backend.providerPreset.displayName.lmstudio",
  "vllm": "backend.providerPreset.displayName.vllm",
};

let cachedPresets: ProviderPreset[] | undefined;

export function getProviderPresets(): ProviderPreset[] {
  cachedPresets ??= DEFINITIONS.map(([id, displayName, category, protocol, baseUrl, apiKeyEnv, piProvider]) => ({
    id, displayName, category, protocol, baseUrl, apiKeyEnv,
    models: cliFallbackModels(protocol) ?? piModels(piProvider),
  }));
  return cachedPresets.map((preset) => {
    const displayNameKey = DISPLAY_NAME_KEYS[preset.id];
    return {
      ...preset,
      category_i18n: uiI18n(CATEGORY_KEYS[preset.category]!),
      ...(displayNameKey === undefined ? {} : { displayName_i18n: uiI18n(displayNameKey) }),
      models: preset.models.map((model) => ({ ...model })),
    };
  });
}
