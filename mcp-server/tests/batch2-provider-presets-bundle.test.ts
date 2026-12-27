import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import type { BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
import { getProviderPresets, type ProviderPreset } from "../src/external/provider-presets.js";

// Independent preset metadata in UI order: legacy HTTP presets plus all local CLI presets.
const LEGACY_PRESETS = [
  ["deepseek", "DeepSeek", "official", "openai-completions", "https://api.deepseek.com/v1", "DEEPSEEK_API_KEY", "deepseek"],
  ["openai", "OpenAI", "official", "openai-responses", "https://api.openai.com/v1", "OPENAI_API_KEY", "openai"],
  ["openai-compatible", "OpenAI Compatible", "official", "openai-completions", "https://api.openai.com/v1", "OPENAI_API_KEY", "openai"],
  ["anthropic", "Anthropic", "official", "anthropic", "https://api.anthropic.com", "ANTHROPIC_API_KEY", "anthropic"],
  ["google", "Google Gemini", "official", "google", "https://generativelanguage.googleapis.com", "GEMINI_API_KEY", "google"],
  ["moonshot", "Moonshot AI (Kimi)", "chinese", "openai-completions", "https://api.moonshot.cn/v1", "MOONSHOT_API_KEY", "moonshotai-cn"],
  ["kimi-coding", "Kimi For Coding", "chinese", "anthropic", "https://api.kimi.com/coding", "KIMI_API_KEY", "kimi-coding"],
  ["zhipu-cn", "智谱 GLM (国内)", "chinese", "openai-completions", "https://open.bigmodel.cn/api/paas/v4", "ZHIPU_API_KEY", "zai", true],
  ["zai-global", "Z.AI (GLM 国际)", "chinese", "openai-completions", "https://api.z.ai/api/paas/v4", "ZAI_API_KEY", "zai", true],
  ["qwen-cn", "通义千问 DashScope", "chinese", "openai-completions", "https://dashscope.aliyuncs.com/compatible-mode/v1", "DASHSCOPE_API_KEY", undefined, true],
  ["minimax-cn", "MiniMax (国内)", "chinese", "openai-completions", "https://api.minimaxi.com/v1", "MINIMAX_API_KEY", "minimax-cn", true],
  ["minimax-global", "MiniMax (国际)", "chinese", "openai-completions", "https://api.minimax.io/v1", "MINIMAX_API_KEY", "minimax", true],
  ["siliconflow-cn", "硅基流动 (国内)", "chinese", "openai-completions", "https://api.siliconflow.cn/v1", "SILICONFLOW_API_KEY", undefined, true],
  ["siliconflow-global", "SiliconFlow (国际)", "chinese", "openai-completions", "https://api.siliconflow.com/v1", "SILICONFLOW_API_KEY", undefined, true],
  ["volcengine", "火山方舟 (豆包)", "chinese", "openai-completions", "https://ark.cn-beijing.volces.com/api/v3", "ARK_API_KEY", undefined, true],
  ["qianfan", "百度千帆", "chinese", "openai-completions", "https://qianfan.baidubce.com/v2", "QIANFAN_API_KEY", undefined, true],
  ["stepfun", "阶跃星辰 StepFun", "chinese", "openai-completions", "https://api.stepfun.com/v1", "STEPFUN_API_KEY", undefined, true],
  ["hunyuan", "腾讯混元", "chinese", "openai-completions", "https://api.hunyuan.cloud.tencent.com/v1", "HUNYUAN_API_KEY", undefined, true],
  ["xai", "xAI (Grok)", "acceleration", "openai-completions", "https://api.x.ai/v1", "XAI_API_KEY", "xai"],
  ["mistral", "Mistral AI", "acceleration", "openai-completions", "https://api.mistral.ai/v1", "MISTRAL_API_KEY", "mistral"],
  ["groq", "Groq", "acceleration", "openai-completions", "https://api.groq.com/openai/v1", "GROQ_API_KEY", "groq"],
  ["cerebras", "Cerebras", "acceleration", "openai-completions", "https://api.cerebras.ai/v1", "CEREBRAS_API_KEY", "cerebras"],
  ["together", "Together AI", "acceleration", "openai-completions", "https://api.together.xyz/v1", "TOGETHER_API_KEY", "together"],
  ["fireworks", "Fireworks AI", "acceleration", "openai-completions", "https://api.fireworks.ai/inference/v1", "FIREWORKS_API_KEY", "fireworks"],
  ["nvidia", "NVIDIA NIM", "acceleration", "openai-completions", "https://integrate.api.nvidia.com/v1", "NVIDIA_API_KEY", "nvidia"],
  ["huggingface", "Hugging Face", "acceleration", "openai-completions", "https://router.huggingface.co/v1", "HF_TOKEN", "huggingface"],
  ["openrouter", "OpenRouter", "gateway", "openai-completions", "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", "openrouter"],
  ["vercel-ai-gateway", "Vercel AI Gateway", "gateway", "openai-completions", "https://ai-gateway.vercel.sh/v1", "AI_GATEWAY_API_KEY", "vercel-ai-gateway"],
  ["cloudflare-ai-gateway", "Cloudflare AI Gateway", "gateway", "openai-completions", "https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/compat", "CLOUDFLARE_API_TOKEN", "cloudflare-ai-gateway"],
  ["codex-cli", "Codex CLI (本地订阅)", "local", "codex-cli", "http://127.0.0.1/codex-cli", undefined, undefined, true],
  ["agy-cli", "AGY CLI (本地订阅)", "local", "agy-cli", "http://127.0.0.1/agy-cli", undefined, undefined, true],
  ["gemini-cli", "Gemini CLI (本地)", "local", "gemini-cli", "http://127.0.0.1/gemini-cli", undefined, undefined, true],
  ["claude-cli", "Claude Code CLI (本地)", "local", "claude-cli", "http://127.0.0.1/claude-cli", undefined, undefined, true],
  ["opencode-cli", "OpenCode CLI (本地)", "local", "opencode-cli", "http://127.0.0.1/opencode-cli", undefined, undefined, true],
  ["dsh-cli", "DeepSeek Harness CLI (本地)", "local", "dsh-cli", "http://127.0.0.1/dsh-cli", undefined, undefined, true],
  ["ollama", "Ollama (本地)", "local", "openai-completions", "http://127.0.0.1:11434/v1", undefined, undefined, true],
  ["lmstudio", "LM Studio (本地)", "local", "openai-completions", "http://127.0.0.1:1234/v1", undefined, undefined, true],
  ["vllm", "vLLM (本地)", "local", "openai-completions", "http://127.0.0.1:8000/v1", undefined, undefined, true],
] as const satisfies readonly (readonly [string, string, string, ProviderPreset["protocol"], string, string | undefined, BuiltinProvider?, boolean?])[];

const CATEGORY_NAMES = { official: "官方主力", chinese: "国产模型", acceleration: "国际加速", gateway: "聚合网关", local: "本地推理" } as const;
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

function bounded(value: number, limit: number): number | undefined {
  return Number.isInteger(value) && value > 0 && value <= limit ? value : undefined;
}

function cliModels(...rows: [string, number, string?, "high"?][]) {
  return rows.map(([id, contextWindow, label, reasoningEffort]) => ({
    id, contextWindow, maxTokens: 32_768,
    ...(label === undefined ? {} : { label }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }));
}

const CLI_MODELS: Partial<Record<ProviderPreset["protocol"], ReturnType<typeof cliModels>>> = {
  "codex-cli": cliModels(
    ["default", 200_000, "Inherit ~/.codex/config.toml"],
    ["gpt-6.2-sol", 200_000, undefined, "high"], ["gpt-6.3-astra", 200_000, undefined, "high"],
    ["gpt-5.3-codex", 200_000, undefined, "high"], ["gpt-5.2-codex", 200_000, undefined, "high"],
  ),
  "agy-cli": cliModels(
    ["default", 200_000, "Inherit AGY CLI default"], ["gemini-3-pro", 1_000_000], ["gemini-3-flash", 1_000_000],
    ["claude-sonnet-4-6", 200_000], ["claude-opus-4-6", 200_000],
  ),
  "gemini-cli": cliModels(
    ["default", 1_000_000, "Inherit Gemini CLI default"], ["gemini-2.5-pro", 1_000_000], ["gemini-2.5-flash", 1_000_000],
    ["gemini-3-pro-preview", 1_000_000], ["gemini-3-flash-preview", 1_000_000],
  ),
  "claude-cli": cliModels(
    ["default", 200_000, "Inherit Claude Code default"], ["sonnet", 200_000], ["opus", 200_000], ["haiku", 200_000],
  ),
  "opencode-cli": cliModels(["default", 200_000, "Inherit OpenCode default"]),
  "dsh-cli": cliModels(["default", 128_000, "Inherit DSH_HOME config"]),
};

async function legacyPresets(): Promise<ProviderPreset[]> {
  const { getBuiltinModels } = await import("@earendil-works/pi-ai/providers/all");
  return LEGACY_PRESETS.map(([id, displayName, category, protocol, baseUrl, apiKeyEnv, provider, localizeName]) => ({
    id, displayName, category: CATEGORY_NAMES[category], protocol, baseUrl, apiKeyEnv,
    category_i18n: { key: `backend.providerPreset.category.${category}` },
    ...(localizeName ? { displayName_i18n: { key: `backend.providerPreset.displayName.${id}` } } : {}),
    models: CLI_MODELS[protocol] ?? (provider === undefined ? [] : getBuiltinModels(provider)
      .filter(({ id }) => id.length > 0 && id.length <= 200 && !Array.from(id).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
      .slice(0, 64)
      .map(({ id, name, contextWindow, maxTokens, reasoning }) => {
        const context = bounded(contextWindow, 10_000_000);
        return {
          id, label: name.slice(0, 200), contextWindow: context,
          maxTokens: bounded(maxTokens, Math.min(1_000_000, context ?? 1_000_000)),
          ...(reasoning ? { reasoningEffort: "medium" } : {}),
        };
      })),
  }));
}

function providerJsons(paths: string[]): string[] {
  return paths.flatMap((path) => {
    const match = /(?:^|\/)@earendil-works\/pi-ai\/dist\/providers\/data\/([^/]+\.json)$/u.exec(path.replaceAll("\\", "/"));
    return match ? [match[1]!] : [];
  }).sort();
}

const usedProviderJsons = [...new Set(LEGACY_PRESETS.flatMap((row) => row[6] ? [`${row[6]}.json`] : []))].sort();

const BUNDLE_ENTRIES = [
  "mcp-server/src/external/provider-presets.ts",
] as const;

describe("provider presets catalog split", () => {
  it("preserves every preset field and fallback model in catalog order", async () => {
    expect(getProviderPresets()).toStrictEqual(await legacyPresets());
  });

  it("does not expose cached presets, descriptors, or models to callers", async () => {
    const returned = getProviderPresets();
    const expected = await legacyPresets();
    const openai = returned.find((row) => row.id === "openai")!;
    const ollama = returned.find((row) => row.id === "ollama")!;
    openai.displayName = "changed";
    Object.assign(openai.category_i18n!, { key: "changed" });
    Object.assign(ollama.displayName_i18n!, { key: "changed" });
    openai.models[0]!.id = "changed";
    openai.models.pop();
    returned.reverse();
    expect(getProviderPresets()).toStrictEqual(expected);
  });

  it("projects models lazily once, filtering invalid IDs before truncating", async () => {
    const model = { name: "x".repeat(201), contextWindow: 1024, maxTokens: 2048, reasoning: true };
    const validId = "m".repeat(200);
    const readModel = vi.fn(() => ({ ...model, id: validId }));
    const catalog = {
      empty: { ...model, id: "" }, oversized: { ...model, id: `${validId}x` },
      control: { ...model, id: "m\u001F" }, del: { ...model, id: "m\u007F" },
      get first() { return readModel(); },
      ...Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`key-${i}`, { ...model, id: `m-${i}` }])),
    };
    vi.resetModules();
    vi.doMock("@earendil-works/pi-ai/providers/deepseek.models", () => ({ DEEPSEEK_MODELS: catalog }));
    try {
      const { getProviderPresets: getFreshPresets } = await import("../src/external/provider-presets.js");
      expect(readModel).not.toHaveBeenCalled();
      const deepseek = getFreshPresets().find((row) => row.id === "deepseek")!;
      expect(deepseek.models.map(({ id }) => id)).toEqual([validId, ...Array.from({ length: 63 }, (_, i) => `m-${i}`)]);
      expect(deepseek.models[0]).toStrictEqual({
        id: validId, label: "x".repeat(200), contextWindow: 1024, maxTokens: undefined, reasoningEffort: "medium",
      });
      getFreshPresets();
      expect(readModel).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("@earendil-works/pi-ai/providers/deepseek.models");
      vi.resetModules();
    }
  });

  it.each(BUNDLE_ENTRIES)("ships only the used provider JSON in %s", async (entry) => {
    const result = await build({
      absWorkingDir: repoRoot, entryPoints: [entry], bundle: true, platform: "browser", target: "es2022", format: "esm",
      write: false, metafile: true,
    });
    expect(result.outputFiles).toHaveLength(1);
    const imports = Object.values(result.metafile.outputs).flatMap(output => output.imports);
    expect(imports.filter(({ path }) => path.startsWith("node:"))).toEqual([]);
    const bytes = result.outputFiles[0]!.contents.length;
    const inputJsons = providerJsons(Object.keys(result.metafile.inputs));
    const emittedJsons = providerJsons(Object.values(result.metafile.outputs).flatMap(({ inputs }) =>
      Object.entries(inputs).filter(([, input]) => input.bytesInOutput > 0).map(([path]) => path),
    ));
    console.info(`${entry}: ${bytes} bytes, ${inputJsons.length} provider JSON inputs`);
    expect(inputJsons).toEqual(usedProviderJsons);
    expect(emittedJsons).toEqual(usedProviderJsons);
  });
});
