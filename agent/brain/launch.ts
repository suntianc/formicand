import { BRAIN_MARK } from "../environment.js";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { formicandProviderId } from "../../src/kit/model/model-profile.js";
import { DEFAULT_LEVELS, fitLevel } from "../../src/kit/model/model-levels.js";
import { DEFAULT_CONTEXT_WINDOW, type PiThinkingLevel } from "../../src/kit/model/model-settings.js";
import { modelsDevModel } from "../../src/kit/model/models-dev.js";
import type { WebToolOptions } from "../../src/kit/web/web-tools.js";
import type { AgentModel } from "../model.js";

/** The connection id that names the brain's provider; it has one connection. */
export const BRAIN_CONNECTION = "personal-agent-brain";
/** The model the extension registers, handed over in the environment. */
export const BRAIN_MODEL_ENV = "FORMICAND_AGENT_BRAIN_MODEL";
/** The key, read and removed by the extension before any tool can see it. */
export const BRAIN_KEY_ENV = "FORMICAND_AGENT_BRAIN_KEY";
/** The data home, which the extension keeps the brain's tools out of. */
export const BRAIN_HOME_ENV = "FORMICAND_AGENT_BRAIN_HOME";
/** The secrets of the installed MCP servers, as stored; the extension fills them in and drops the variable. */
export const BRAIN_MCP_SECRETS_ENV = "FORMICAND_AGENT_BRAIN_MCP_SECRETS";
/** The search services and their keys, as JSON (null when search is off); read and removed like the key. */
export const BRAIN_SEARCH_ENV = "FORMICAND_AGENT_BRAIN_SEARCH";

/** What the extension needs to declare the brain's model to Pi. */
export interface BrainModel extends AgentModel {
  contextWindow: number;
  maxTokens: number;
  images: boolean;
  supportsReasoningEffort: boolean;
  thinking: PiThinkingLevel;
}

const DEFAULT_OUTPUT_TOKENS = 16_384;
const PREFERRED_LEVELS: readonly PiThinkingLevel[] = ["medium", "high", "low"];

/**
 * The thinking levels the brain's model takes (models.dev's, else every
 * level), the one the owner chose, and the one it uses when none was chosen:
 * medium where offered, and off for a model models.dev does not know, whose
 * service may refuse reasoning settings.
 */
export function brainThinking(model: AgentModel): {
  levels: PiThinkingLevel[];
  chosen: PiThinkingLevel | null;
  fallback: PiThinkingLevel;
  thinking: PiThinkingLevel;
} {
  const listed = modelsDevModel(model.baseUrl, model.model)?.levels;
  const reasoning: PiThinkingLevel[] = listed?.filter((level) => level !== "off") ?? [];
  const fallback = PREFERRED_LEVELS.find((level) => reasoning.includes(level)) ?? reasoning.at(0) ?? "off";
  const levels = listed ? [...listed] : [...DEFAULT_LEVELS];
  return {
    levels,
    chosen: model.thinking ?? null,
    fallback,
    thinking: model.thinking ? fitLevel(model.thinking, levels) : fallback
  };
}

/** The model's limits from models.dev, unknown models getting conservative defaults, and its thinking level. */
export function brainModel(model: AgentModel): BrainModel {
  const known = modelsDevModel(model.baseUrl, model.model);
  const { thinking } = brainThinking(model);
  return {
    ...model,
    contextWindow: known?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: Math.min(known?.maxTokens ?? DEFAULT_OUTPUT_TOKENS, DEFAULT_OUTPUT_TOKENS * 4),
    images: known?.images ?? false,
    supportsReasoningEffort: thinking !== "off",
    thinking
  };
}

/** Pi's command-line entry, wherever npm laid the package out. */
export function piEntry(): string {
  return fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
}

/** Where the brain keeps its Pi state, sessions and working folder. */
export function brainPaths(home: string) {
  const root = join(home, "brain");
  return {
    piDirectory: join(root, "pi"),
    sessions: join(root, "sessions"),
    work: join(root, "work")
  };
}

const sourceFile = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/**
 * One brain process: Pi in RPC mode, continuing the latest session, with
 * nothing of Pi's own discovery. Its model, prompt, tools and MCP servers come
 * only from the personal Agent's extension and prompt; a file left in its
 * working folder adds nothing, and its Pi directory is in the data home, out
 * of the tools' reach. Commands and relative paths start in the working folder.
 */
export function brainLaunch(
  home: string,
  model: BrainModel,
  key: string,
  mcpSecrets = "",
  search: WebToolOptions | null = null
) {
  const paths = brainPaths(home);
  const args = [
    piEntry(),
    "--mode",
    "rpc",
    "--no-approve",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--extension",
    sourceFile("./extension.js"),
    // --no-extensions also drops Pi's built-in ones; these connect the approved MCP servers.
    "--extension",
    "builtin:mcp",
    "--extension",
    "builtin:tool-search",
    "--provider",
    formicandProviderId(model.baseUrl, BRAIN_CONNECTION),
    "--model",
    model.model,
    "--thinking",
    model.thinking,
    "--system-prompt",
    // The prompt is shipped as source next to the compiled code's source folder.
    sourceFile("../../../agent/brain/system-prompt.md"),
    "--session-dir",
    paths.sessions,
    "--continue"
  ];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: paths.piDirectory,
    PI_OFFLINE: "1",
    [BRAIN_MARK]: "1",
    [BRAIN_MODEL_ENV]: JSON.stringify(model),
    [BRAIN_KEY_ENV]: key,
    [BRAIN_HOME_ENV]: home,
    [BRAIN_MCP_SECRETS_ENV]: mcpSecrets,
    [BRAIN_SEARCH_ENV]: JSON.stringify(search)
  };
  return { args, env, cwd: paths.work, paths };
}
