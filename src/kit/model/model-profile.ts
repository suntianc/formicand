import { createHash } from "node:crypto";
import type { Api, Model, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import {
  configuredContextWindow,
  normalizeContextWindow,
  normalizeModelApi,
  type FormicandModelApi
} from "./model-settings.js";
import { modelsDevModel } from "./models-dev.js";
import { requestBaseUrl } from "./connection-profile.js";

/** Distinguish service/account contexts even when both advertise the same model ID. */
export function formicandProviderId(baseUrl: string, connectionId: string | undefined): string {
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
  /** The saved connection; undefined keeps the provider name older sessions recorded. */
  connectionId: string | undefined;
  api?: FormicandModelApi;
  model?: string;
  maxTokens?: number;
  contextWindow?: number;
  supportsImages?: boolean;
  supportsReasoningEffort: boolean;
}): Model<FormicandModelApi> {
  const base = options.baseUrl.replace(/\/+$/, "");
  const model = options.model ?? "glm-5.3";
  const api = normalizeModelApi(options.api);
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
            ...thinkingWire(base, model)
          }
        : { supportsDeveloperRole: false, ...anthropicToolChanges(base, api, model) }
  };
}

type ThinkingWire = Pick<
  OpenAICompletionsCompat,
  | "thinkingFormat"
  | "supportsReasoningEffort"
  | "requiresReasoningContentOnAssistantMessages"
  | "chatTemplateKwargs"
  | "chatTemplateArgs"
>;

/**
 * Services Pi neither lists nor tells from the address, and the field their
 * models that can think or not switch it with: Alibaba Model Studio and
 * SiliconFlow take enable_thinking, Volcengine Ark and BytePlus DeepSeek's
 * thinking object.
 */
const HOST_FORMATS: Array<[RegExp, NonNullable<OpenAICompletionsCompat["thinkingFormat"]>]> = [
  [/^(?:coding(?:-intl)?\.)?dashscope(?:-intl|-us)?\.aliyuncs\.com$/, "qwen"],
  [/^token-plan\.maas\.(?:qianwenaiapi|qwencloudapi)\.com$/, "qwen"],
  [/^api\.siliconflow\.(?:cn|com)$/, "qwen"],
  [/^ark\.[a-z0-9-]+\.(?:volces|bytepluses)\.com$/, "deepseek"]
];

let piWire: Map<string, ThinkingWire> | undefined;

const isCompletions = (model: Model<Api>): model is Model<"openai-completions"> =>
  model.api === "openai-completions";

/** Pi's built-in Chat Completions models, by address host and model id (any case), with how each asks for reasoning. */
function builtinWire(): Map<string, ThinkingWire> {
  if (piWire) return piWire;
  piWire = new Map();
  for (const provider of getBuiltinProviders())
    for (const listed of getBuiltinModels(provider)) {
      const entry: Model<Api> = listed;
      if (!isCompletions(entry) || !URL.canParse(entry.baseUrl)) continue;
      const compat = entry.compat;
      piWire.set(`${new URL(entry.baseUrl).host.toLowerCase()} ${entry.id.toLowerCase()}`, {
        ...(compat?.thinkingFormat ? { thinkingFormat: compat.thinkingFormat } : {}),
        ...(compat?.supportsReasoningEffort === false ? { supportsReasoningEffort: false } : {}),
        ...(compat?.requiresReasoningContentOnAssistantMessages
          ? { requiresReasoningContentOnAssistantMessages: true }
          : {}),
        ...(compat?.chatTemplateKwargs ? { chatTemplateKwargs: compat.chatTemplateKwargs } : {}),
        ...(compat?.chatTemplateArgs ? { chatTemplateArgs: compat.chatTemplateArgs } : {})
      });
    }
  return piWire;
}

/**
 * How a Chat Completions request to this model asks for reasoning, as Pi
 * would for its own providers: Pi's entry for the model at this address
 * (Kimi's older models switch thinking with DeepSeek's thinking object and
 * take no level, its newer ones take reasoning_effort), else the address's
 * field for a model models.dev names levels for. A model that always thinks
 * (models.dev names no levels) or one not known is left to Pi, which reads
 * the address and otherwise sends reasoning_effort.
 */
function thinkingWire(base: string, model: string): ThinkingWire {
  if (!URL.canParse(base)) return {};
  const host = new URL(base).host.toLowerCase();
  const listed = builtinWire().get(`${host} ${model.toLowerCase()}`);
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
