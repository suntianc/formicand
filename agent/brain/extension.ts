import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MEMORY_LIMITS } from "../../src/kit/memory/memory-store.js";
import { createFormicandModel } from "../../src/kit/model/model-profile.js";
import { createModelStreams } from "../../src/kit/model/model-provider.js";
import { sessionHandoff } from "../../src/kit/session/context-handoff.js";
import { registerContextWindows, registerToolResultTrim } from "../../src/kit/session/context-windows.js";
import { summaryInstructions } from "../../src/kit/session/handoff-summary.js";
import { shellTools } from "../../src/kit/shell-tools.js";
import { registerWebSearchTools } from "../../src/kit/web/web-search-tools.js";
import { brainToolRefusal } from "./guard.js";
import { brainMemoryIndex, memoryDirectory, registerMemoryTool } from "./memory.js";
import {
  BRAIN_CONNECTION,
  BRAIN_HOME_ENV,
  BRAIN_KEY_ENV,
  BRAIN_MODEL_ENV,
  brainPaths,
  type BrainModel
} from "./launch.js";

/** Pi's own tools the brain works with; on Windows the shell is PowerShell where bash is missing. */
const BRAIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find"];
/** The extension's tools: they reach the web or the memory folder by themselves, never a path the model names. */
const OWN_TOOLS = ["search", "visit", "memory"];

/** The first paragraph of a new context window. */
const HANDOFF_INTRO =
  "This conversation continues from an earlier context window. The summary below covers what came before; the messages you received follow it verbatim. Carry on from where it stopped without repeating what is done.";

/**
 * The brain's Pi extension: it declares the one model the service chose,
 * gives it Pi's shell and file tools behind the guard that keeps them out of
 * the Agent's own data, web search and its memory, and replaces Pi's
 * compaction with the kit's handoff windows, so the one long session never
 * runs out of room. Pi loads it only
 * because the service names it on the command line.
 */
export default function brainExtension(pi: ExtensionAPI) {
  const saved = process.env[BRAIN_MODEL_ENV];
  const apiKey = process.env[BRAIN_KEY_ENV];
  const home = process.env[BRAIN_HOME_ENV];
  if (!saved || !apiKey || !home) throw new Error("personal Agent 的大脑只能由它的服务启动");
  // Commands the brain runs inherit this environment: the key stays with the
  // provider, and nothing points them at the data home.
  delete process.env[BRAIN_MODEL_ENV];
  delete process.env[BRAIN_KEY_ENV];
  delete process.env[BRAIN_HOME_ENV];
  delete process.env.FORMICAND_AGENT_HOME;
  const { work } = brainPaths(home);
  const settings = JSON.parse(saved) as BrainModel;
  process.title = "Formicand Agent Brain";
  const model = createFormicandModel({
    baseUrl: settings.baseUrl,
    connectionId: BRAIN_CONNECTION,
    api: settings.api,
    model: settings.model,
    maxTokens: settings.maxTokens,
    contextWindow: settings.contextWindow,
    supportsImages: settings.images,
    supportsReasoningEffort: settings.supportsReasoningEffort
  });
  const streams = createModelStreams(model.api, { supportsPromptCacheKey: false });
  pi.registerProvider(model.provider, {
    baseUrl: model.baseUrl,
    apiKey,
    api: model.api,
    streamSimple: streams.streamSimple,
    models: [model]
  });
  const memories = memoryDirectory(home);
  // Exa's public endpoint needs no key.
  registerWebSearchTools(pi, { provider: "exa" });
  registerMemoryTool(pi, memories);
  pi.on("session_start", () => {
    pi.setActiveTools([...shellTools(BRAIN_TOOLS), ...OWN_TOOLS]);
  });
  pi.on("tool_call", (event) => {
    if (OWN_TOOLS.includes(event.toolName)) return undefined;
    const reason = brainToolRefusal(event.toolName, event.input, home, work);
    return reason ? { block: true, reason } : undefined;
  });
  /** The memory index, or why it could not be read: memory adds to a turn and never stops one. */
  const memoryText = () =>
    brainMemoryIndex(memories).catch(
      (error: unknown) =>
        `The memory index could not be read: ${error instanceof Error ? error.message : String(error)}`
    );
  // Read once per process, so the prompt a provider caches stays the same;
  // memories saved later are in the conversation, and each handoff page lists them again.
  let promptMemory: Promise<string> | undefined;
  pi.on("before_agent_start", async (event) => {
    const index = await (promptMemory ??= memoryText());
    return index ? { systemPrompt: `${event.systemPrompt}\n\n## Memory\n\n${index}` } : undefined;
  });
  registerToolResultTrim(pi);
  registerContextWindows(pi, {
    summaryInstructions: summaryInstructions("every message it received, verbatim and with its source"),
    handoff: async ({ ctx, ...rest }) => {
      const index = await memoryText();
      return sessionHandoff({
        entries: ctx.sessionManager.getBranch(),
        intro: HANDOFF_INTRO,
        sections: index
          ? [{ heading: "Memory", text: index, share: 0.15, maxChars: MEMORY_LIMITS.index }]
          : [],
        ...rest
      });
    }
  });
}
