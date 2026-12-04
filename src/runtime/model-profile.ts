import { RequestInputError } from "../domain/request-input-error.js";
import { createHash } from "node:crypto";
import type { Model, OpenAICompletionsCompat, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { KIMI_CODING_MODELS } from "@earendil-works/pi-ai/providers/kimi-coding.models";
import { MOONSHOTAI_MODELS } from "@earendil-works/pi-ai/providers/moonshotai.models";
import { MOONSHOTAI_CN_MODELS } from "@earendil-works/pi-ai/providers/moonshotai-cn.models";
import { QWEN_TOKEN_PLAN_MODELS } from "@earendil-works/pi-ai/providers/qwen-token-plan.models";
import { QWEN_TOKEN_PLAN_CN_MODELS } from "@earendil-works/pi-ai/providers/qwen-token-plan-cn.models";
import { QWEN_TOKEN_PLAN_INDIVIDUAL_MODELS } from "@earendil-works/pi-ai/providers/qwen-token-plan-individual.models";
import { QWEN_TOKEN_PLAN_INDIVIDUAL_CN_MODELS } from "@earendil-works/pi-ai/providers/qwen-token-plan-individual-cn.models";
import { XIAOMI_MODELS } from "@earendil-works/pi-ai/providers/xiaomi.models";
import { XIAOMI_TOKEN_PLAN_AMS_MODELS } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-ams.models";
import { XIAOMI_TOKEN_PLAN_CN_MODELS } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-cn.models";
import { XIAOMI_TOKEN_PLAN_SGP_MODELS } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-sgp.models";
import {
  configuredModelApi,
  normalizeModelApi,
  type FormicandModelApi,
  configuredThinkingFormat,
  normalizeThinkingFormat,
  type FormicandThinkingFormat,
  configuredMainMaxTokens,
  configuredSubagentMaxTokens,
  configuredContextWindow,
  normalizeContextWindow,
  DEFAULT_CONTEXT_WINDOW,
  configuredReasoningEffort,
  configuredSupportsReasoningEffort,
  configuredSupportsPromptCacheKey,
  normalizeReasoningEffort,
  runtimeSettingsEnv,
  type RuntimeSettingsConfig,
  type PiThinkingLevel
} from "./runtime-settings.js";
import { orderedLevels } from "./model-levels.js";
import { modelsDevModel } from "./models-dev.js";
import { parseAutoLimits, type LimitField } from "./model-limits.js";

/** Only new connections use these defaults; existing deployments retain their runtime settings. */
export const NEW_CONNECTION_PROFILE = {
  api: "openai-responses" as const,
  reasoningEffort: "off" as PiThinkingLevel,
  supportsReasoningEffort: false,
  supportsPromptCacheKey: false,
  mainMaxTokens: 8192,
  subagentMaxTokens: 8192,
  contextWindow: DEFAULT_CONTEXT_WINDOW
};

/** Optional reproducible sampling for programmatic runs; providers default otherwise. */
export interface ModelSampling {
  temperature?: number;
  topP?: number;
}

export function modelSamplingOptions(
  sampling?: ModelSampling
): Pick<SimpleStreamOptions, "temperature" | "samplingParams"> {
  const temperature = sampling?.temperature;
  const topP = sampling?.topP;
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2))
    throw new RequestInputError("sampling.temperature must be between 0 and 2");
  if (topP !== undefined && (!Number.isFinite(topP) || topP <= 0 || topP > 1))
    throw new RequestInputError("sampling.topP must be greater than 0 and at most 1");
  return {
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { samplingParams: { top_p: topP } })
  };
}

export interface ConnectionProfile {
  api: FormicandModelApi;
  thinkingFormat?: FormicandThinkingFormat;
  reasoningEffort: PiThinkingLevel;
  /** Absent means every level; narrowed only for models nothing else describes (#27). */
  reasoningLevels?: PiThinkingLevel[];
  supportsReasoningEffort: boolean;
  supportsPromptCacheKey: boolean;
  mainMaxTokens: number;
  subagentMaxTokens: number;
  contextWindow: number;
  /** Fields that take each model's `/models` value; absent means untouched defaults do (#27). */
  autoLimits?: LimitField[];
}

export function connectionProfile(
  config: RuntimeSettingsConfig & { baseUrl?: string; apiBase?: string }
): ConnectionProfile {
  const existing = Boolean(config.baseUrl || config.apiBase || process.env.FORMICAND_API_BASE);
  const env = runtimeSettingsEnv(existing ? config : { ...NEW_CONNECTION_PROFILE, ...config });
  return {
    api: configuredModelApi(env),
    thinkingFormat: configuredThinkingFormat(env),
    reasoningEffort: configuredReasoningEffort(env),
    supportsReasoningEffort: configuredSupportsReasoningEffort(env),
    supportsPromptCacheKey: configuredSupportsPromptCacheKey(env),
    mainMaxTokens: configuredMainMaxTokens(env),
    subagentMaxTokens: configuredSubagentMaxTokens(env),
    contextWindow: configuredContextWindow(env),
    ...(config.reasoningLevels ? { reasoningLevels: parseReasoningLevels(config.reasoningLevels) } : {}),
    ...(config.autoLimits ? { autoLimits: parseAutoLimits(config.autoLimits) } : {})
  };
}

/** A connection's chosen levels: known names, at least one, kept in Pi's order. */
export function parseReasoningLevels(value: unknown): PiThinkingLevel[] {
  const levels = Array.isArray(value) ? orderedLevels(value) : undefined;
  if (!levels || levels.length !== new Set(value as unknown[]).size)
    throw new RequestInputError("支持的推理档位须至少选择一项，且只能是已知档位");
  return levels;
}

/** Validate form input before writing a key or contacting a model service. */
export function parseConnectionProfile(
  value: Record<string, unknown>,
  fallback: ConnectionProfile
): ConnectionProfile {
  const supportsReasoningEffort = value.supportsReasoningEffort ?? fallback.supportsReasoningEffort;
  if (typeof supportsReasoningEffort !== "boolean") throw new RequestInputError("推理参数支持须为布尔值");
  const supportsPromptCacheKey =
    value.supportsPromptCacheKey === undefined
      ? fallback.supportsPromptCacheKey
      : value.supportsPromptCacheKey;
  if (typeof supportsPromptCacheKey !== "boolean") throw new RequestInputError("缓存键支持须为布尔值");
  const tokens = (name: "mainMaxTokens" | "subagentMaxTokens") => {
    const count = value[name] ?? fallback[name];
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 65536)
      throw new RequestInputError("输出上限须为 1–65536 的整数，并且不超过模型服务支持的上限");
    return count;
  };
  const levelsValue = value.reasoningLevels === undefined ? fallback.reasoningLevels : value.reasoningLevels;
  const reasoningLevels =
    levelsValue === undefined || levelsValue === null ? undefined : parseReasoningLevels(levelsValue);
  const limitsValue = value.autoLimits === undefined ? fallback.autoLimits : value.autoLimits;
  const autoLimits =
    limitsValue === undefined || limitsValue === null ? undefined : parseAutoLimits(limitsValue);
  const reasoningEffort = normalizeReasoningEffort(value.reasoningEffort ?? fallback.reasoningEffort);
  if (reasoningLevels && !reasoningLevels.includes(reasoningEffort))
    throw new RequestInputError("连接默认的推理强度须是支持的档位之一");
  return {
    api: normalizeModelApi(value.api === undefined ? fallback.api : value.api),
    thinkingFormat: normalizeThinkingFormat(
      value.thinkingFormat === undefined ? fallback.thinkingFormat : value.thinkingFormat
    ),
    reasoningEffort,
    ...(reasoningLevels ? { reasoningLevels } : {}),
    supportsReasoningEffort,
    supportsPromptCacheKey,
    mainMaxTokens: tokens("mainMaxTokens"),
    subagentMaxTokens: tokens("subagentMaxTokens"),
    contextWindow: normalizeContextWindow(
      value.contextWindow === undefined ? fallback.contextWindow : value.contextWindow
    ),
    ...(autoLimits ? { autoLimits } : {})
  };
}

/**
 * The base URL requests are sent under.
 *
 * An address with a path is used as written, so `/api/v3`, `/v1beta/openai` and
 * similar provider paths are not rewritten; a bare host gets the usual `/v1`.
 * Anthropic's SDK adds `/v1` itself, so its address is never extended.
 */
export function requestBaseUrl(baseUrl: string, api: FormicandModelApi = "openai-completions"): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (api === "anthropic-messages") return base;
  if (!URL.canParse(base)) return base;
  const path = new URL(base).pathname;
  return path === "/" || path === "" ? `${base}/v1` : base;
}

/** Distinguish service/account contexts even when both advertise the same model ID. */
export function formicandProviderId(
  baseUrl: string,
  connectionId = process.env.FORMICAND_CONNECTION_ID
): string {
  if (!connectionId) return "formicand-glm"; // Existing CLI integrations retain their provider name.
  const endpoint = requestBaseUrl(baseUrl);
  return `formicand-${createHash("sha256")
    .update(JSON.stringify([endpoint, connectionId]))
    .digest("hex")
    .slice(0, 24)}`;
}

/** Main, delegated sessions and connection probes use the same provider declaration. */
export function createFormicandModel(options: {
  baseUrl: string;
  connectionId?: string;
  api?: FormicandModelApi;
  thinkingFormat?: FormicandThinkingFormat;
  model?: string;
  maxTokens?: number;
  contextWindow?: number;
  supportsImages?: boolean;
  supportsReasoningEffort: boolean;
}): Model<FormicandModelApi> {
  const base = options.baseUrl.replace(/\/+$/, "");
  const model = options.model ?? "glm-5.3";
  const api = normalizeModelApi(options.api);
  const thinkingFormat = normalizeThinkingFormat(options.thinkingFormat);
  const contextWindow = normalizeContextWindow(options.contextWindow ?? configuredContextWindow());
  return {
    id: model,
    name: model,
    api,
    provider: formicandProviderId(base, options.connectionId),
    baseUrl: requestBaseUrl(base, api),
    reasoning: api === "openai-completions" || options.supportsReasoningEffort,
    // Off must remain selectable by Pi. Its wire omission is handled by model-provider.
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
    input: options.supportsImages ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: options.maxTokens ?? 65536,
    compat:
      api === "openai-completions"
        ? {
            supportsDeveloperRole: false,
            supportsReasoningEffort: options.supportsReasoningEffort,
            ...(thinkingFormat === "auto" ? thinkingWire(base, model) : { thinkingFormat })
          }
        : { supportsDeveloperRole: false, ...anthropicToolChanges(base, api, model) }
  };
}

type ThinkingWire = Pick<
  OpenAICompletionsCompat,
  "thinkingFormat" | "supportsReasoningEffort" | "requiresReasoningContentOnAssistantMessages"
>;

/**
 * Pi's tables for services whose models ask for reasoning in different ways
 * at one address, which Pi does not tell from the address: Kimi's older
 * models switch thinking with DeepSeek's thinking object and take no level,
 * its newer ones take reasoning_effort; Alibaba's switch it with
 * enable_thinking, some with a level as well.
 */
const PI_TABLES = [
  KIMI_CODING_MODELS,
  MOONSHOTAI_MODELS,
  MOONSHOTAI_CN_MODELS,
  QWEN_TOKEN_PLAN_MODELS,
  QWEN_TOKEN_PLAN_CN_MODELS,
  QWEN_TOKEN_PLAN_INDIVIDUAL_MODELS,
  QWEN_TOKEN_PLAN_INDIVIDUAL_CN_MODELS,
  XIAOMI_MODELS,
  XIAOMI_TOKEN_PLAN_AMS_MODELS,
  XIAOMI_TOKEN_PLAN_CN_MODELS,
  XIAOMI_TOKEN_PLAN_SGP_MODELS
];

/**
 * Services Pi has no table for, by address, and the field their models that
 * can think or not switch it with: Alibaba Model Studio and SiliconFlow take
 * enable_thinking, Volcengine Ark and BytePlus DeepSeek's thinking object.
 */
const HOST_FORMATS: Array<[RegExp, NonNullable<OpenAICompletionsCompat["thinkingFormat"]>]> = [
  [/^(?:coding(?:-intl)?\.)?dashscope(?:-intl|-us)?\.aliyuncs\.com$/, "qwen"],
  [/^token-plan\.maas\.(?:qianwenaiapi|qwencloudapi)\.com$/, "qwen"],
  [/^api\.siliconflow\.(?:cn|com)$/, "qwen"],
  [/^ark\.[a-z0-9-]+\.(?:volces|bytepluses)\.com$/, "deepseek"]
];

let piWire: Map<string, ThinkingWire> | undefined;

/**
 * How a Chat Completions request to this model asks for reasoning, when the
 * connection leaves it automatic: Pi's entry for the model at this address,
 * else the address's field for a model models.dev names levels for. A model
 * that always thinks (models.dev names no levels) or one not known is left to
 * Pi, which reads the address and otherwise sends reasoning_effort.
 */
function thinkingWire(base: string, model: string): ThinkingWire {
  if (!URL.canParse(base)) return {};
  const host = new URL(base).host.toLowerCase();
  if (!piWire) {
    piWire = new Map();
    for (const table of PI_TABLES)
      for (const entry of Object.values(table)) {
        if (entry.api !== "openai-completions" || !URL.canParse(entry.baseUrl)) continue;
        const compat: OpenAICompletionsCompat = entry.compat ?? {};
        piWire.set(`${new URL(entry.baseUrl).host.toLowerCase()} ${entry.id.toLowerCase()}`, {
          ...(compat.thinkingFormat ? { thinkingFormat: compat.thinkingFormat } : {}),
          ...(compat.supportsReasoningEffort === false ? { supportsReasoningEffort: false } : {}),
          ...(compat.requiresReasoningContentOnAssistantMessages
            ? { requiresReasoningContentOnAssistantMessages: true }
            : {})
        });
      }
  }
  const listed = piWire.get(`${host} ${model.toLowerCase()}`);
  if (listed) return listed;
  const format = HOST_FORMATS.find(([pattern]) => pattern.test(host))?.[1];
  const levels = format ? modelsDevModel(base, model)?.levels?.filter((level) => level !== "off") : undefined;
  if (!format || !levels?.length) return {};
  // A model that only switches thinking on is sent the switch alone.
  return { thinkingFormat: format, ...(levels.join() === "high" ? { supportsReasoningEffort: false } : {}) };
}

/**
 * Anthropic's own endpoint can add tools in the middle of a conversation
 * without losing the cached prefix, for the models Pi's catalog verified, so
 * a tool that tool_search loads keeps the cache. Gateways and other providers are left as they are: their support is
 * unknown, and later system messages stay folded into the first.
 */
function anthropicToolChanges(base: string, api: FormicandModelApi, model: string) {
  if (api !== "anthropic-messages" || !URL.canParse(base) || new URL(base).hostname !== "api.anthropic.com")
    return {};
  const compat = (ANTHROPIC_MODELS as Partial<Record<string, Model<"anthropic-messages">>>)[model]?.compat;
  return compat?.supportsMidConvoSystemMessages && compat.supportsMidConvoToolChanges
    ? { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true }
    : {};
}
