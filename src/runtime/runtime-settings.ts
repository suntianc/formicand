import { RequestInputError } from "../domain/request-input-error.js";
import { proxyEnvironment, type HttpProxyConfig } from "./http-transport.js";
import { formicandDataPaths } from "../../scripts/data-home.cjs";

/**
 * Centralized runtime knobs.  Main and Subagent deadlines are intentionally
 * separate: a long-running delegated job must not accidentally inherit the
 * interactive Main deadline (or vice versa).
 */

export const DEFAULT_MAX_TURNS = 200;
/**
 * Main runs the outer loop, so it spends turns across many rounds rather than
 * one task: reading results, revising a pipeline, launching work, polling it.
 * A limit sized for a single request would end an optimization mid-run.
 */
export const DEFAULT_MAIN_MAX_TURNS = 2_000;
export const DEFAULT_MAX_TOKENS = 65_536;
export const DEFAULT_CONTEXT_WINDOW = 256_000;
/**
 * Deadline for one tool-invoked command when nothing supervises it.
 *
 * A Task granted `longRunning` gets a supervised command instead: the model
 * watches for output and decides whether a quiet job is working or wedged,
 * which a fixed number cannot tell apart. This value is the fallback for
 * everything else. Thirty minutes covers a test suite, a dependency install or
 * a build without a hung command holding a turn open forever; a genuinely long
 * job belongs in start_job.
 */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30 * 60_000;
/** Attempts per delegated call. A Task expecting expensive jobs lowers it to one. */
export const DEFAULT_MAX_ATTEMPTS = 3;
/**
 * How long a Subagent waits for Main to answer a question before continuing
 * under its own stated assumption.
 *
 * The wait is bounded because Main may be busy, restarting or gone, and a
 * Subagent blocked forever is worse than one that proceeds on a declared guess.
 * Three minutes is long enough for Main to finish a turn and read the question,
 * short enough that a dead Main costs one wait rather than a whole run.
 */
export const DEFAULT_SUBAGENT_QUESTION_TIMEOUT_MS = 3 * 60_000;
/**
 * How long `askhuman` waits for the person before deciding for itself.
 *
 * Short on purpose. Blocking is what makes the answer an ordinary tool result
 * rather than a fabricated user turn, but a person may take days and a Main
 * process cannot be held open for that — so the timeout hands the decision back
 * to the model, which proceeds on the recommended option and says so.
 */
export const DEFAULT_HUMAN_ANSWER_TIMEOUT_MS = 60_000;
/** Questions one delegated call may raise. Blocking already rate-limits this. */
export const DEFAULT_SUBAGENT_MAX_QUESTIONS = 3;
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

export type FormicandModelApi = "openai-completions" | "openai-responses" | "anthropic-messages";
/**
 * How a Chat Completions request asks for reasoning: `openai` sends
 * reasoning_effort, `zai` GLM's thinking object, `qwen` enable_thinking, and
 * `deepseek` DeepSeek's thinking object. `auto` reads it from the address and
 * model (`model-profile.ts`).
 */
export type FormicandThinkingFormat = "auto" | "openai" | "zai" | "qwen" | "deepseek";
const THINKING_FORMATS: readonly FormicandThinkingFormat[] = ["auto", "openai", "zai", "qwen", "deepseek"];

/** Preserve SDK detection unless a connection explicitly selects a wire format. */
export function normalizeThinkingFormat(value: unknown): FormicandThinkingFormat {
  if (value === undefined) return "auto";
  const format = THINKING_FORMATS.find((known) => known === value);
  if (format) return format;
  throw new RequestInputError("thinkingFormat must be auto, openai, zai, qwen, or deepseek");
}

export function configuredThinkingFormat(env: NodeJS.ProcessEnv = process.env): FormicandThinkingFormat {
  return normalizeThinkingFormat(env.FORMICAND_THINKING_FORMAT);
}

/** Missing legacy runtime settings keep their original protocol; new connections use NEW_CONNECTION_PROFILE. */
export function normalizeModelApi(value: unknown): FormicandModelApi {
  if (value === undefined) return "openai-completions";
  if (value === "openai-completions" || value === "openai-responses" || value === "anthropic-messages")
    return value;
  throw new RequestInputError("接口格式须为 Chat Completions、Responses 或 Anthropic Messages");
}

export function configuredModelApi(env: NodeJS.ProcessEnv = process.env): FormicandModelApi {
  return normalizeModelApi(env.FORMICAND_MODEL_API);
}

export interface RuntimeSettingsConfig extends HttpProxyConfig {
  api?: FormicandModelApi;
  thinkingFormat?: FormicandThinkingFormat;
  reasoningEffort?: PiThinkingLevel;
  /** Levels chosen for a connection whose models the provider and Pi do not describe (#27). */
  reasoningLevels?: PiThinkingLevel[];
  autoLimits?: Array<"contextWindow" | "maxTokens" | "images">;
  supportsReasoningEffort?: boolean;
  supportsImages?: boolean;
  supportsPromptCacheKey?: boolean;
  workspaceRoot?: string;
  mainTimeoutMs?: number;
  /** How long a resident Main stays idle before it exits and keeps its state. */
  mainIdleTimeoutMs?: number;
  subagentTimeoutMs?: number;
  mainMaxTurns?: number;
  subagentMaxTurns?: number;
  mainMaxTokens?: number;
  subagentMaxTokens?: number;
  contextWindow?: number;
  commandTimeoutMs?: number;
  maxAttempts?: number;
  subagentQuestionTimeoutMs?: number;
  humanAnswerTimeoutMs?: number;
  subagentMaxQuestions?: number;
}

/** Resolve the task workspace once, with environment taking precedence over config. */
export function configuredWorkspaceRoot(
  config: Pick<RuntimeSettingsConfig, "workspaceRoot"> = {},
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd()
): string {
  return formicandDataPaths(env, config, cwd).workspaceRoot;
}

/** Process environment with optional local config values as lower precedence. */
export function runtimeSettingsEnv(config: RuntimeSettingsConfig = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const values: Array<[keyof RuntimeSettingsConfig, string]> = [
    ["api", "FORMICAND_MODEL_API"],
    ["thinkingFormat", "FORMICAND_THINKING_FORMAT"],
    ["reasoningEffort", "FORMICAND_REASONING_EFFORT"],
    ["supportsReasoningEffort", "FORMICAND_SUPPORTS_REASONING_EFFORT"],
    ["supportsImages", "FORMICAND_SUPPORTS_IMAGES"],
    ["supportsPromptCacheKey", "FORMICAND_SUPPORTS_PROMPT_CACHE_KEY"],
    ["mainTimeoutMs", "FORMICAND_MAIN_TIMEOUT_MS"],
    ["mainIdleTimeoutMs", "FORMICAND_MAIN_IDLE_TIMEOUT_MS"],
    ["subagentTimeoutMs", "FORMICAND_SUBAGENT_TIMEOUT_MS"],
    ["mainMaxTurns", "FORMICAND_MAIN_MAX_TURNS"],
    ["subagentMaxTurns", "FORMICAND_MAX_TURNS"],
    ["mainMaxTokens", "FORMICAND_MAIN_MAX_TOKENS"],
    ["subagentMaxTokens", "FORMICAND_MAX_TOKENS"],
    ["contextWindow", "FORMICAND_CONTEXT_WINDOW"],
    ["commandTimeoutMs", "FORMICAND_COMMAND_TIMEOUT_MS"],
    ["maxAttempts", "FORMICAND_MAX_ATTEMPTS"],
    ["subagentQuestionTimeoutMs", "FORMICAND_SUBAGENT_QUESTION_TIMEOUT_MS"],
    ["humanAnswerTimeoutMs", "FORMICAND_HUMAN_ANSWER_TIMEOUT_MS"],
    ["subagentMaxQuestions", "FORMICAND_SUBAGENT_MAX_QUESTIONS"]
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

function nonNegativeEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function positiveCappedEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, cap: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.min(cap, Math.floor(value)) : fallback;
}

/** Main Agent wall-clock deadline.  Zero means unlimited. */
export function configuredMainTimeout(env: NodeJS.ProcessEnv = process.env): number {
  return nonNegativeEnv(env, "FORMICAND_MAIN_TIMEOUT_MS", 0);
}

/**
 * How long a resident Main may sit with no turn and no Subagent running.
 *
 * Exiting is a state-preserving stop: the Pi session, the Task and its Inbox
 * stay on disk, and the next message or callback starts a Main again. A
 * resident Main holds a capacity slot and a model process while it waits, so
 * "forever" is the wrong default for a session nobody is using.
 */
export const DEFAULT_MAIN_IDLE_TIMEOUT_MS = 5 * 60_000;

export function configuredMainIdleTimeout(env: NodeJS.ProcessEnv = process.env): number {
  return nonNegativeEnv(env, "FORMICAND_MAIN_IDLE_TIMEOUT_MS", DEFAULT_MAIN_IDLE_TIMEOUT_MS);
}

/** Subagent wall-clock deadline. */
export function configuredSubagentTimeout(env: NodeJS.ProcessEnv = process.env): number {
  return nonNegativeEnv(env, "FORMICAND_SUBAGENT_TIMEOUT_MS", 0);
}

/**
 * Deadline for a single tool-invoked local command.  Zero means unlimited, so
 * long jobs such as a training or evaluation run are not killed at an
 * interactive deadline.  This is independent of the model wall-clock timeouts
 * above: a command may outlive the Agent turn that started it.
 */
export function configuredCommandTimeout(env: NodeJS.ProcessEnv = process.env): number {
  return nonNegativeEnv(env, "FORMICAND_COMMAND_TIMEOUT_MS", DEFAULT_COMMAND_TIMEOUT_MS);
}

/**
 * Attempts per delegated call, including the first.  One disables the retry:
 * an expensive or side-effecting job — a training run, say — should surface a
 * failure for judgment rather than silently repeat it.
 */
export function configuredMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  return positiveCappedEnv(env, "FORMICAND_MAX_ATTEMPTS", DEFAULT_MAX_ATTEMPTS, 20);
}

export function configuredMainMaxTurns(env: NodeJS.ProcessEnv = process.env): number {
  return positiveCappedEnv(env, "FORMICAND_MAIN_MAX_TURNS", DEFAULT_MAIN_MAX_TURNS, 10_000);
}

export function configuredSubagentMaxTurns(env: NodeJS.ProcessEnv = process.env): number {
  return positiveCappedEnv(env, "FORMICAND_MAX_TURNS", DEFAULT_MAX_TURNS, 10_000);
}

export function configuredMainMaxTokens(env: NodeJS.ProcessEnv = process.env): number {
  return positiveCappedEnv(env, "FORMICAND_MAIN_MAX_TOKENS", DEFAULT_MAX_TOKENS, DEFAULT_MAX_TOKENS);
}

export function configuredSubagentMaxTokens(env: NodeJS.ProcessEnv = process.env): number {
  return positiveCappedEnv(env, "FORMICAND_MAX_TOKENS", DEFAULT_MAX_TOKENS, DEFAULT_MAX_TOKENS);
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

/**
 * How long a Subagent blocks waiting for Main to answer its question.
 *
 * Zero disables upward questions entirely: the tool is not offered, and a
 * Subagent behaves as it did before — declaring an assumption and continuing.
 * Capped at an hour so a misconfiguration cannot park a delegation indefinitely.
 */
export function configuredSubagentQuestionTimeout(env: NodeJS.ProcessEnv = process.env): number {
  const value = nonNegativeEnv(
    env,
    "FORMICAND_SUBAGENT_QUESTION_TIMEOUT_MS",
    DEFAULT_SUBAGENT_QUESTION_TIMEOUT_MS
  );
  return Math.min(value, 60 * 60_000);
}

/**
 * Questions one delegated call may raise.  Blocking is itself the main limit;
 * this bounds a Subagent that would rather ask than decide.
 */
export function configuredHumanAnswerTimeout(env: NodeJS.ProcessEnv = process.env): number {
  // Capped at ten minutes: past that the durable path is the right answer, not
  // a process sitting on an open question.
  const value = nonNegativeEnv(env, "FORMICAND_HUMAN_ANSWER_TIMEOUT_MS", DEFAULT_HUMAN_ANSWER_TIMEOUT_MS);
  return Math.min(value, 10 * 60_000);
}

export function configuredSubagentMaxQuestions(env: NodeJS.ProcessEnv = process.env): number {
  return positiveCappedEnv(env, "FORMICAND_SUBAGENT_MAX_QUESTIONS", DEFAULT_SUBAGENT_MAX_QUESTIONS, 20);
}
