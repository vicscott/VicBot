import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PI_SDK_VERSION, piAgentDir } from "../harness/pi";

export type PiApiProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface PiModelSpec {
  id: string;
  name?: string;
}

export interface PiProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  api: PiApiProtocol;
  models: PiModelSpec[];
  placeholderKey: string;
}

export interface PiConfiguredProviderView {
  id: string;
  name: string;
  baseUrl: string;
  api: string;
  models: PiModelSpec[];
  hasKey: boolean;
  keyPreview: string | null;
  authType: "api_key" | "oauth" | "none";
}

export interface PiProvidersView {
  sdkVersion: string;
  defaultProvider: string | null;
  defaultModel: string | null;
  providers: PiConfiguredProviderView[];
  presets: PiProviderPreset[];
  canImportUserPi: boolean;
}

export const PI_PROVIDER_PRESETS: PiProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    api: "openai-completions",
    models: [
      { id: "deepseek-chat", name: "DeepSeek Chat" },
      { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
    ],
    placeholderKey: "sk-...",
  },
  {
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-responses",
    models: [
      { id: "gpt-5.4", name: "GPT-5.4" },
      { id: "gpt-4.1", name: "GPT-4.1" },
      { id: "o4-mini", name: "o4-mini" },
    ],
    placeholderKey: "sk-...",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    models: [
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
    ],
    placeholderKey: "sk-ant-...",
  },
  {
    id: "google",
    name: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    api: "google-generative-ai",
    models: [
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ],
    placeholderKey: "AIza...",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    api: "openai-completions",
    models: [
      { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4" },
      { id: "openai/gpt-4.1", name: "GPT-4.1" },
      { id: "deepseek/deepseek-chat-v3-0324", name: "DeepSeek V3" },
    ],
    placeholderKey: "sk-or-...",
  },
  {
    id: "moonshot",
    name: "Moonshot / Kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    api: "openai-completions",
    models: [
      { id: "kimi-k2-0711-preview", name: "Kimi K2" },
      { id: "moonshot-v1-128k", name: "Moonshot 128K" },
    ],
    placeholderKey: "sk-...",
  },
  {
    id: "zhipu",
    name: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    api: "openai-completions",
    models: [
      { id: "glm-4.5", name: "GLM-4.5" },
      { id: "glm-4.5-air", name: "GLM-4.5 Air" },
    ],
    placeholderKey: "...",
  },
  {
    id: "dashscope",
    name: "通义千问 DashScope",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    api: "openai-completions",
    models: [
      { id: "qwen-max", name: "Qwen Max" },
      { id: "qwen-plus", name: "Qwen Plus" },
    ],
    placeholderKey: "sk-...",
  },
  {
    id: "siliconflow",
    name: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    api: "openai-completions",
    models: [
      { id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek V3" },
      { id: "Qwen/Qwen2.5-72B-Instruct", name: "Qwen 2.5 72B" },
    ],
    placeholderKey: "sk-...",
  },
];

const VALID_APIS = new Set<string>([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const MODEL_ID_RE = /^[A-Za-z0-9._:/@-]{1,120}$/;

function readJsonObject(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeJsonAtomic(path: string, data: unknown): void {
  const dir = piAgentDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

function maskKey(raw: string | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

function userPiDir(): string {
  return join(homedir(), ".pi", "agent");
}

function canImportUserPiDir(): boolean {
  const source = userPiDir();
  const target = piAgentDir();
  if (source === target) return false;
  return existsSync(join(source, "models.json")) || existsSync(join(source, "auth.json"));
}

export function piProvidersView(): PiProvidersView {
  const dir = piAgentDir();
  const modelsDoc = readJsonObject(join(dir, "models.json"));
  const authDoc = readJsonObject(join(dir, "auth.json"));
  const settingsDoc = readJsonObject(join(dir, "settings.json"));
  const providersMap =
    modelsDoc.providers && typeof modelsDoc.providers === "object" && !Array.isArray(modelsDoc.providers)
      ? (modelsDoc.providers as Record<string, unknown>)
      : {};

  const ids = new Set<string>([...Object.keys(providersMap), ...Object.keys(authDoc)]);
  const providers: PiConfiguredProviderView[] = [];
  for (const id of [...ids].sort()) {
    const raw = providersMap[id];
    const entry = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const credRaw = authDoc[id];
    const cred = credRaw && typeof credRaw === "object" && !Array.isArray(credRaw)
      ? (credRaw as Record<string, unknown>)
      : null;
    const preset = PI_PROVIDER_PRESETS.find((p) => p.id === id);
    const models: PiModelSpec[] = [];
    if (Array.isArray(entry.models)) {
      for (const m of entry.models) {
        if (!m || typeof m !== "object" || Array.isArray(m)) continue;
        const rec = m as Record<string, unknown>;
        if (typeof rec.id === "string" && rec.id.trim()) {
          models.push({
            id: rec.id.trim(),
            ...(typeof rec.name === "string" && rec.name.trim() ? { name: rec.name.trim() } : {}),
          });
        }
      }
    }
    const authType: "api_key" | "oauth" | "none" =
      cred?.type === "oauth"
        ? "oauth"
        : cred?.type === "api_key" && typeof cred.key === "string" && cred.key.trim()
          ? "api_key"
          : typeof entry.apiKey === "string" && entry.apiKey.trim()
            ? "api_key"
            : "none";
    const keyPreview =
      cred?.type === "api_key" && typeof cred.key === "string"
        ? maskKey(cred.key)
        : typeof entry.apiKey === "string"
          ? maskKey(entry.apiKey)
          : null;
    providers.push({
      id,
      name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : preset?.name ?? id,
      baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl.trim() : preset?.baseUrl ?? "",
      api: typeof entry.api === "string" && entry.api.trim() ? entry.api.trim() : preset?.api ?? "openai-completions",
      models,
      hasKey: authType !== "none",
      keyPreview,
      authType,
    });
  }

  return {
    sdkVersion: PI_SDK_VERSION,
    defaultProvider:
      typeof settingsDoc.defaultProvider === "string" && settingsDoc.defaultProvider.trim()
        ? settingsDoc.defaultProvider.trim()
        : null,
    defaultModel:
      typeof settingsDoc.defaultModel === "string" && settingsDoc.defaultModel.trim()
        ? settingsDoc.defaultModel.trim()
        : null,
    providers,
    presets: PI_PROVIDER_PRESETS,
    canImportUserPi: canImportUserPiDir(),
  };
}

export interface UpsertPiProviderInput {
  id: string;
  name?: string;
  baseUrl: string;
  api?: string;
  apiKey?: string;
  models: Array<string | PiModelSpec>;
  defaultModel?: string;
  setDefault?: boolean;
}

export function upsertPiProvider(input: UpsertPiProviderInput): PiProvidersView {
  const id = (input.id ?? "").trim().toLowerCase();
  if (!PROVIDER_ID_RE.test(id)) {
    throw new Error("服务商 ID 仅支持字母、数字、点、横线和下划线。");
  }
  const baseUrlRaw = (input.baseUrl ?? "").trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrlRaw);
  } catch {
    throw new Error("请输入有效的 Base URL（例如 https://api.deepseek.com/v1）。");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("Base URL 必须以 http:// 或 https:// 开头。");
  }
  const baseUrl = baseUrlRaw.replace(/\/+$/, "");
  const api = (input.api ?? "openai-completions").trim();
  if (!VALID_APIS.has(api)) {
    throw new Error("不支持的 API 协议类型。");
  }
  const normalizedModels: PiModelSpec[] = [];
  const seenModelIds = new Set<string>();
  for (const item of Array.isArray(input.models) ? input.models : []) {
    const rawId = typeof item === "string" ? item : item?.id;
    const modelId = (rawId ?? "").trim();
    if (!modelId || !MODEL_ID_RE.test(modelId) || seenModelIds.has(modelId)) continue;
    seenModelIds.add(modelId);
    const label = typeof item === "object" && typeof item?.name === "string" && item.name.trim() ? item.name.trim() : undefined;
    normalizedModels.push({ id: modelId, ...(label ? { name: label } : {}) });
  }
  if (!normalizedModels.length) {
    throw new Error("请至少填写一个模型 ID。");
  }

  const dir = piAgentDir();
  const modelsPath = join(dir, "models.json");
  const authPath = join(dir, "auth.json");
  const settingsPath = join(dir, "settings.json");

  const modelsDoc = readJsonObject(modelsPath);
  const providersMap =
    modelsDoc.providers && typeof modelsDoc.providers === "object" && !Array.isArray(modelsDoc.providers)
      ? { ...(modelsDoc.providers as Record<string, unknown>) }
      : {};
  const existing =
    providersMap[id] && typeof providersMap[id] === "object" && !Array.isArray(providersMap[id])
      ? ({ ...(providersMap[id] as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  delete existing.apiKey;
  providersMap[id] = {
    ...existing,
    name: (input.name ?? "").trim() || PI_PROVIDER_PRESETS.find((p) => p.id === id)?.name || id,
    baseUrl,
    api,
    models: normalizedModels,
  };
  writeJsonAtomic(modelsPath, { ...modelsDoc, providers: providersMap });

  const authDoc = readJsonObject(authPath);
  const key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (key) {
    authDoc[id] = { type: "api_key", key };
    writeJsonAtomic(authPath, authDoc);
  } else if (!authDoc[id]) {
    throw new Error("首次添加服务商时请填写 API Key。");
  }

  const settingsDoc = readJsonObject(settingsPath);
  const hasDefault =
    typeof settingsDoc.defaultProvider === "string" &&
    settingsDoc.defaultProvider.trim() &&
    typeof settingsDoc.defaultModel === "string" &&
    settingsDoc.defaultModel.trim();
  const chosenDefault =
    typeof input.defaultModel === "string" && seenModelIds.has(input.defaultModel.trim())
      ? input.defaultModel.trim()
      : normalizedModels[0]!.id;
  if (input.setDefault === true || !hasDefault) {
    settingsDoc.defaultProvider = id;
    settingsDoc.defaultModel = chosenDefault;
    writeJsonAtomic(settingsPath, settingsDoc);
  }

  return piProvidersView();
}

export function deletePiProvider(rawId: string): PiProvidersView {
  const id = rawId.trim().toLowerCase();
  if (!PROVIDER_ID_RE.test(id)) throw new Error("无效的服务商 ID。");

  const dir = piAgentDir();
  const modelsPath = join(dir, "models.json");
  const authPath = join(dir, "auth.json");
  const settingsPath = join(dir, "settings.json");

  const modelsDoc = readJsonObject(modelsPath);
  const providersMap =
    modelsDoc.providers && typeof modelsDoc.providers === "object" && !Array.isArray(modelsDoc.providers)
      ? { ...(modelsDoc.providers as Record<string, unknown>) }
      : {};
  delete providersMap[id];
  writeJsonAtomic(modelsPath, { ...modelsDoc, providers: providersMap });

  const authDoc = readJsonObject(authPath);
  if (Object.hasOwn(authDoc, id)) {
    delete authDoc[id];
    writeJsonAtomic(authPath, authDoc);
  }

  const settingsDoc = readJsonObject(settingsPath);
  if (settingsDoc.defaultProvider === id) {
    const nextEntry = Object.entries(providersMap).find(
      ([, v]) => v && typeof v === "object" && Array.isArray((v as { models?: unknown }).models) && ((v as { models: unknown[] }).models.length > 0),
    );
    if (nextEntry) {
      const firstModel = ((nextEntry[1] as { models: Array<{ id?: string }> }).models[0]?.id ?? "").trim();
      settingsDoc.defaultProvider = nextEntry[0];
      if (firstModel) settingsDoc.defaultModel = firstModel;
      else delete settingsDoc.defaultModel;
    } else {
      delete settingsDoc.defaultProvider;
      delete settingsDoc.defaultModel;
    }
    writeJsonAtomic(settingsPath, settingsDoc);
  }

  return piProvidersView();
}

export function importFromUserPi(): PiProvidersView {
  const source = userPiDir();
  const target = piAgentDir();
  if (source === target) return piProvidersView();
  if (!existsSync(join(source, "models.json")) && !existsSync(join(source, "auth.json"))) {
    throw new Error("未在本机找到 ~/.pi/agent 配置文件。");
  }
  const srcModels = readJsonObject(join(source, "models.json"));
  const dstModels = readJsonObject(join(target, "models.json"));
  const mergedProviders = {
    ...(dstModels.providers && typeof dstModels.providers === "object" ? (dstModels.providers as Record<string, unknown>) : {}),
    ...(srcModels.providers && typeof srcModels.providers === "object" ? (srcModels.providers as Record<string, unknown>) : {}),
  };
  if (Object.keys(mergedProviders).length) {
    writeJsonAtomic(join(target, "models.json"), { ...dstModels, providers: mergedProviders });
  }

  const srcAuth = readJsonObject(join(source, "auth.json"));
  const dstAuth = readJsonObject(join(target, "auth.json"));
  if (Object.keys(srcAuth).length) {
    writeJsonAtomic(join(target, "auth.json"), { ...dstAuth, ...srcAuth });
  }

  const srcSettings = readJsonObject(join(source, "settings.json"));
  const dstSettings = readJsonObject(join(target, "settings.json"));
  if (!dstSettings.defaultProvider && typeof srcSettings.defaultProvider === "string") {
    dstSettings.defaultProvider = srcSettings.defaultProvider;
    if (typeof srcSettings.defaultModel === "string") dstSettings.defaultModel = srcSettings.defaultModel;
    writeJsonAtomic(join(target, "settings.json"), dstSettings);
  }

  return piProvidersView();
}
