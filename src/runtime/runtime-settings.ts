import { modelSettingsEnv, type ModelSettingsConfig } from "../kit/model/model-settings.js";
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
/** Questions one delegated call may raise. Blocking already rate-limits this. */
export const DEFAULT_SUBAGENT_MAX_QUESTIONS = 3;
export interface RuntimeSettingsConfig extends ModelSettingsConfig {
  workspaceRoot?: string;
  mainTimeoutMs?: number;
  /** How long a resident Main stays idle before it exits and keeps its state. */
  mainIdleTimeoutMs?: number;
  subagentTimeoutMs?: number;
  mainMaxTurns?: number;
  subagentMaxTurns?: number;
  commandTimeoutMs?: number;
  maxAttempts?: number;
  subagentQuestionTimeoutMs?: number;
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
    ["mainTimeoutMs", "FORMICAND_MAIN_TIMEOUT_MS"],
    ["mainIdleTimeoutMs", "FORMICAND_MAIN_IDLE_TIMEOUT_MS"],
    ["subagentTimeoutMs", "FORMICAND_SUBAGENT_TIMEOUT_MS"],
    ["mainMaxTurns", "FORMICAND_MAIN_MAX_TURNS"],
    ["subagentMaxTurns", "FORMICAND_MAX_TURNS"],
    ["commandTimeoutMs", "FORMICAND_COMMAND_TIMEOUT_MS"],
    ["maxAttempts", "FORMICAND_MAX_ATTEMPTS"],
    ["subagentQuestionTimeoutMs", "FORMICAND_SUBAGENT_QUESTION_TIMEOUT_MS"],
    ["subagentMaxQuestions", "FORMICAND_SUBAGENT_MAX_QUESTIONS"]
  ];
  for (const [configKey, envKey] of values) {
    if (env[envKey] === undefined && config[configKey] !== undefined) env[envKey] = String(config[configKey]);
  }
  return modelSettingsEnv(config, env);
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
export function configuredSubagentMaxQuestions(env: NodeJS.ProcessEnv = process.env): number {
  return positiveCappedEnv(env, "FORMICAND_SUBAGENT_MAX_QUESTIONS", DEFAULT_SUBAGENT_MAX_QUESTIONS, 20);
}
