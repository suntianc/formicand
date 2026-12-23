import { RequestInputError } from "../request-input-error.js";
import { proxyEnvironment, type HttpProxyConfig } from "./http-transport.js";

/** Model connection knobs every application that talks to a model reads the same way. */

export const DEFAULT_CONTEXT_WINDOW = 256_000;
export const DEFAULT_MAX_TOKENS = 65_536;
export const DEFAULT_REASONING_EFFORT = "high";
export type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const REASONING_LEVELS: readonly PiThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];

const MODEL_APIS = ["openai-completions", "openai-responses", "anthropic-messages"] as const;
export type FormicandModelApi = (typeof MODEL_APIS)[number];

/** A replay must name its original protocol, even where legacy settings allow a default. */
export function isModelApi(value: unknown): value is FormicandModelApi {
  return MODEL_APIS.some((api) => api === value);
}

/** Missing legacy runtime settings keep their original protocol; new connections use NEW_CONNECTION_PROFILE. */
export function normalizeModelApi(value: unknown): FormicandModelApi {
  if (value === undefined) return "openai-completions";
  if (isModelApi(value)) return value;
  throw new RequestInputError("接口格式须为 Chat Completions、Responses 或 Anthropic Messages");
}

/** Why a saved key is not used for an address on another server than the one it was given for. */
export const KEY_FOR_ANOTHER_SERVER = "API 地址换到了别的服务器，请重新填写 API Key";

/** Whether two model addresses are on one server: the same scheme, host and port, whatever the path. */
export function sameModelServer(left: string | undefined, right: string): boolean {
  if (left === undefined || !URL.canParse(left) || !URL.canParse(right)) return false;
  return new URL(left).origin === new URL(right).origin;
}

export function configuredModelApi(env: NodeJS.ProcessEnv = process.env): FormicandModelApi {
  return normalizeModelApi(env.FORMICAND_MODEL_API);
}

export interface ModelSettingsConfig extends HttpProxyConfig {
  api?: FormicandModelApi;
  reasoningEffort?: PiThinkingLevel;
  /** Levels chosen for a connection whose models the provider and Pi do not describe (#27). */
  reasoningLevels?: PiThinkingLevel[];
  autoLimits?: Array<"contextWindow" | "maxTokens" | "images">;
  supportsReasoningEffort?: boolean;
  supportsImages?: boolean;
  supportsPromptCacheKey?: boolean;
  contextWindow?: number;
  /** Output limits for an application's main session and its delegated agents. */
  mainMaxTokens?: number;
  subagentMaxTokens?: number;
}

/**
 * Model settings from local config written into `env` where the environment
 * does not already set them, plus the proxy variables. Returns `env`.
 */
export function modelSettingsEnv(config: ModelSettingsConfig, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const values: Array<[keyof ModelSettingsConfig, string]> = [
    ["api", "FORMICAND_MODEL_API"],
    ["reasoningEffort", "FORMICAND_REASONING_EFFORT"],
    ["supportsReasoningEffort", "FORMICAND_SUPPORTS_REASONING_EFFORT"],
    ["supportsImages", "FORMICAND_SUPPORTS_IMAGES"],
    ["supportsPromptCacheKey", "FORMICAND_SUPPORTS_PROMPT_CACHE_KEY"],
    ["contextWindow", "FORMICAND_CONTEXT_WINDOW"],
    ["mainMaxTokens", "FORMICAND_MAIN_MAX_TOKENS"],
    ["subagentMaxTokens", "FORMICAND_MAX_TOKENS"]
  ];
  for (const [configKey, envKey] of values) {
    if (env[envKey] === undefined && config[configKey] !== undefined) env[envKey] = String(config[configKey]);
  }
  return proxyEnvironment(config, env);
}

/** Reject misspellings before Pi can silently clamp an unknown level to off. */
export function normalizeReasoningEffort(value: unknown, source = "reasoningEffort"): PiThinkingLevel {
  if (value === undefined) return DEFAULT_REASONING_EFFORT;
  if (typeof value === "string" && REASONING_LEVELS.includes(value.trim() as PiThinkingLevel)) {
    return value.trim() as PiThinkingLevel;
  }
  throw new RequestInputError(`${source} must be one of: ${REASONING_LEVELS.join(", ")}`);
}

export function configuredReasoningEffort(env: NodeJS.ProcessEnv = process.env): PiThinkingLevel {
  return normalizeReasoningEffort(
    env.FORMICAND_REASONING_EFFORT,
    "FORMICAND_REASONING_EFFORT / reasoningEffort"
  );
}

/** Opt out only for gateways that reject the reasoning_effort request field. */
export function configuredSupportsReasoningEffort(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.FORMICAND_SUPPORTS_REASONING_EFFORT?.trim();
  if (value === undefined || value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new RequestInputError(
    "FORMICAND_SUPPORTS_REASONING_EFFORT / supportsReasoningEffort must be true, false, 1 or 0"
  );
}

/** Image input is explicit: a custom endpoint must not receive images it cannot accept. */
export function configuredSupportsImages(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.FORMICAND_SUPPORTS_IMAGES?.trim();
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new RequestInputError("FORMICAND_SUPPORTS_IMAGES / supportsImages must be true, false, 1 or 0");
}

/** Unknown fields stay opt-in on third-party OpenAI-compatible services. */
export function configuredSupportsPromptCacheKey(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.FORMICAND_SUPPORTS_PROMPT_CACHE_KEY?.trim();
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new RequestInputError(
    "FORMICAND_SUPPORTS_PROMPT_CACHE_KEY / supportsPromptCacheKey must be true, false, 1 or 0"
  );
}

/** Local capacity for context budgeting; never an inference request parameter. */
export function normalizeContextWindow(value: unknown): number {
  if (value === undefined) return DEFAULT_CONTEXT_WINDOW;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new RequestInputError("上下文窗口（contextWindow）须为 1–9007199254740991 的整数（token）");
  return value;
}

export function configuredContextWindow(env: NodeJS.ProcessEnv = process.env): number {
  return normalizeContextWindow(
    env.FORMICAND_CONTEXT_WINDOW === undefined ? undefined : Number(env.FORMICAND_CONTEXT_WINDOW)
  );
}

export function positiveCappedEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  cap: number
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.min(cap, Math.floor(value)) : fallback;
}

export function configuredMainMaxTokens(env: NodeJS.ProcessEnv = process.env): number {
  return positiveCappedEnv(env, "FORMICAND_MAIN_MAX_TOKENS", DEFAULT_MAX_TOKENS, DEFAULT_MAX_TOKENS);
}

export function configuredSubagentMaxTokens(env: NodeJS.ProcessEnv = process.env): number {
  return positiveCappedEnv(env, "FORMICAND_MAX_TOKENS", DEFAULT_MAX_TOKENS, DEFAULT_MAX_TOKENS);
}
