import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MEMORY_LIMITS } from "../../src/kit/memory/memory-store.js";
import { createFormicandModel } from "../../src/kit/model/model-profile.js";
import { createModelStreams } from "../../src/kit/model/model-provider.js";
import { plainUserText, sessionHandoff } from "../../src/kit/session/context-handoff.js";
import { registerContextWindows, registerToolResultTrim } from "../../src/kit/session/context-windows.js";
import { HISTORY_TOOLS, registerHistoryTools } from "../../src/kit/session/history-tools.js";
import { summaryInstructions } from "../../src/kit/session/handoff-summary.js";
import { withoutMcpSecrets } from "../../src/kit/mcp/mcp-secrets.js";
import { shellTools } from "../../src/kit/shell-tools.js";
import { skillCatalogPrompt } from "../../src/kit/skills/skill-catalog.js";
import { WEB_RESEARCH_GUIDANCE, webToolGuidance } from "../../src/kit/web/web-guidance.js";
import { registerWebSearchTools } from "../../src/kit/web/web-search-tools.js";
import type { WebToolOptions } from "../../src/kit/web/web-tools.js";
import { ISOLATED_BROWSER_TOOLS, registerIsolatedBrowser } from "../../src/kit/browser/browser-tools.js";
import { registerFileSearch } from "./file-search.js";
import { isNodeMessage } from "./incoming.js";
import { COMPUTER_TOOLS, registerComputer } from "./computer.js";
import { brainToolRefusal } from "./guard.js";
import {
  BRAIN_CONNECTION,
  BRAIN_HOME_ENV,
  BRAIN_KEY_ENV,
  BRAIN_MCP_SECRETS_ENV,
  BRAIN_MODEL_ENV,
  BRAIN_SEARCH_ENV,
  brainPaths,
  type BrainModel
} from "./launch.js";
import { mcpSecretValues, parseMcpSecrets } from "./installed.js";
import { registerBrainMcp } from "./mcp.js";
import { brainMemoryIndex, memoryDirectory, registerMemoryTool } from "./memory.js";
import { readProfile } from "../profile.js";
import { registerAttachmentTool } from "./attachments.js";
import { JOB_TOOLS, registerNodeTools } from "./node-tools.js";
import { registerSetupTools } from "./setup-tools.js";
import { brainSkills, registerSkillTool } from "./skills.js";
import { registerUiReference } from "./ui-reference.js";

/** Pi's own tools the brain works with; on Windows the shell is PowerShell where bash is missing. */
const BRAIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find"];
/**
 * The extension's tools: they reach the web, the memory folder, the installed
 * skills, the desktop, the owner's browser, the brain's own session or the
 * service by themselves, never a path in the data home the model names; the service checks the
 * folders proposed for install, and browser uploads read only the working folder.
 */
const OWN_TOOLS = [
  "search",
  "visit",
  "memory",
  "load_skill",
  "ui_reference",
  "read_attachment",
  "install_skill",
  "remove_skill",
  "add_mcp_server",
  "remove_mcp_server",
  "list_nodes",
  ...JOB_TOOLS,
  ...HISTORY_TOOLS,
  ...COMPUTER_TOOLS,
  ...ISOLATED_BROWSER_TOOLS,
  "browser_handoff"
];
/** Tools Pi's MCP support adds, kept when the brain sets its tools. */
const MCP_TOOL = /^(mcp__|tool_search$|list_mcp_resources$|list_mcp_resource_templates$|read_mcp_resource$)/;

/** The first paragraph of a new context window. */
const HANDOFF_INTRO =
  "This conversation continues from an earlier context window. The summary below covers what came before; the messages you received follow it verbatim, and search_history and read_history reach everything else it held. Carry on from where it stopped without repeating what is done.";

/**
 * The brain's Pi extension: it declares the one model the service chose,
 * gives it Pi's shell and file tools behind the guard that keeps them out of
 * the Agent's own data, web search, its memory, the skills and MCP servers
 * the owner approved and the tools that propose more, the desktop's windows
 * and the owner's browser, and replaces Pi's
 * compaction with the kit's handoff windows, so the one long session never
 * runs out of room. Pi loads it only
 * because the service names it on the command line.
 */
export default async function brainExtension(pi: ExtensionAPI) {
  const saved = process.env[BRAIN_MODEL_ENV];
  const apiKey = process.env[BRAIN_KEY_ENV];
  const home = process.env[BRAIN_HOME_ENV];
  const mcpSecrets = process.env[BRAIN_MCP_SECRETS_ENV] ?? "";
  const search = JSON.parse(process.env[BRAIN_SEARCH_ENV] ?? "null") as WebToolOptions | null;
  if (!saved || !apiKey || !home) throw new Error("personal Agent 的大脑只能由它的服务启动");
  // Commands the brain runs inherit this environment: the keys stay with the
  // provider and the MCP servers, and nothing points them at the data home.
  delete process.env[BRAIN_MODEL_ENV];
  delete process.env[BRAIN_KEY_ENV];
  delete process.env[BRAIN_HOME_ENV];
  delete process.env[BRAIN_MCP_SECRETS_ENV];
  delete process.env[BRAIN_SEARCH_ENV];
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
  const streams = createModelStreams(model.api, { client: "Formicand-Queen", supportsPromptCacheKey: false });
  pi.registerProvider(model.provider, {
    baseUrl: model.baseUrl,
    apiKey,
    api: model.api,
    streamSimple: streams.streamSimple,
    models: [model]
  });
  const memories = memoryDirectory(home);
  // This switch controls only the built-in pair. The owner's MCP tools load separately.
  if (search) registerWebSearchTools(pi, search);
  registerMemoryTool(pi, memories);
  // Its own session only: the way back to results cleared or archived and to windows left behind.
  registerHistoryTools(pi);
  registerAttachmentTool(pi, home, settings.images);
  registerFileSearch(pi, work);
  const skills = await brainSkills(home);
  registerSkillTool(pi, skills);
  registerUiReference(pi);
  registerSetupTools(pi, home, work);
  registerNodeTools(pi, home);
  registerComputer(pi, home, work);
  const browser = registerIsolatedBrowser(pi, work, settings.images);
  pi.on("session_shutdown", () => browser.dispose());
  for (const problem of await registerBrainMcp(pi, home, mcpSecrets))
    console.error(`MCP 服务未能注册：${problem}`);
  // A failing server's error can echo the secret it was started with.
  const secretValues = mcpSecretValues(parseMcpSecrets(mcpSecrets));
  if (Object.keys(secretValues).length > 0)
    pi.on("tool_result", (event) =>
      MCP_TOOL.test(event.toolName)
        ? {
            content: event.content.map((part) =>
              part.type === "text" ? { ...part, text: withoutMcpSecrets(part.text, secretValues) } : part
            )
          }
        : undefined
    );
  pi.on("session_start", async (event) => {
    if (event.reason !== "startup") await browser.reset();
    const mcp = pi.getActiveTools().filter((name) => MCP_TOOL.test(name));
    // browser_handoff exists only where the extension's host does (macOS and Windows).
    const own = OWN_TOOLS.filter((name) => pi.getAllTools().some((tool) => tool.name === name));
    pi.setActiveTools([...shellTools(BRAIN_TOOLS), ...own, ...mcp]);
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
  // Skills change only through an install, which starts the brain again.
  const catalog = skillCatalogPrompt(skills);
  // Saving new instructions in settings starts the brain again too.
  const { instructions } = await readProfile(home);
  pi.on("before_agent_start", async (event) => {
    const index = await (promptMemory ??= memoryText());
    const sections = [
      event.systemPrompt,
      WEB_RESEARCH_GUIDANCE,
      webToolGuidance(pi.getActiveTools()),
      ...(instructions
        ? [
            `## The owner's instructions\n\nThe owner wrote these for you in settings. Follow them, except where they would skip confirming an irreversible action.\n\n${instructions}`
          ]
        : []),
      ...(catalog ? [`## Skills\n\n${catalog}`] : []),
      ...(index ? [`## Memory\n\n${index}`] : [])
    ];
    return { systemPrompt: sections.join("\n\n") };
  });
  registerToolResultTrim(pi, { refetchable: ["read_attachment", "ui_reference"] });
  registerContextWindows(pi, {
    summaryInstructions: summaryInstructions("every message it received, verbatim and with its source"),
    handoff: async ({ ctx, ...rest }) => {
      const index = await memoryText();
      return sessionHandoff({
        entries: ctx.sessionManager.getBranch(),
        // Reports on jobs would crowd out what the owner said; read_jobs still has them.
        userText: (entry) => {
          const text = plainUserText(entry);
          return text !== undefined && isNodeMessage(text) ? undefined : text;
        },
        intro: HANDOFF_INTRO,
        sections: index
          ? [{ heading: "Memory", text: index, share: 0.15, maxChars: MEMORY_LIMITS.index }]
          : [],
        ...rest
      });
    }
  });
}
