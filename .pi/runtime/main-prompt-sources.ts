import {
  availableAgents,
  customAgentsPrompt,
  processAgentLocations
} from "../../dist/src/runtime/agent-definitions.js";
import { configuredWebTools } from "../../dist/src/runtime/web-search-config.js";
import { builtinAgentSettings } from "../../dist/src/runtime/role-models.js";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { processSkillLocations, resolveSkillCatalog } from "../../dist/src/runtime/skill-registry.js";
import {
  MAIN_PROMPT_REUSE,
  readMainPromptSnapshot,
  settingsInContext,
  settingsUpdate,
  takeMainPromptRefresh,
  writeMainPromptSnapshot,
  type MainPromptSettings,
  type MainPromptSnapshot,
  type MainSettingsUpdate
} from "../../dist/src/runtime/main-prompt-snapshot.js";
import { errorMessage, loadConfig } from "./helpers.ts";
import { registerWebSearchTools } from "./tools/web-search.ts";
import { createMcpRegistration } from "./mcp.ts";

export async function createMainPromptSources(
  pi: ExtensionAPI,
  {
    config,
    workspaceRoot,
    taskId,
    projectDirectory,
    harnessRoot,
    promptModel,
    readMemoryIndex,
    replaying
  }: {
    config: ReturnType<typeof loadConfig>;
    workspaceRoot: string;
    taskId: string;
    projectDirectory: string;
    harnessRoot: string;
    promptModel: () => string;
    readMemoryIndex: () => Promise<string>;
    /** A retry is replaying the request it failed on, which must not gain a message. */
    replaying: () => boolean;
  }
) {
  let web = configuredWebTools(config);
  /**
   * The one skill catalog Main sees in its prompt and loads with load_skill.
   *
   * Pi's own discovery is switched off at launch (`--no-skills`); Formicand
   * resolves the sources, the trust decision and the removed index itself, so
   * a Subagent in the same project sees the same list.
   */
  // What the user set for Main in the Agent page, read again whenever the prompt is generated.
  let mainSettings = builtinAgentSettings(config, "main", projectDirectory);
  const skillCatalogNow = async () => {
    const allowed = mainSettings.skills;
    return (await resolveSkillCatalog(await processSkillLocations(harnessRoot, projectDirectory))).filter(
      (skill) => allowed === "all" || allowed.includes(skill.name)
    );
  };
  // The system prompt this conversation was given, and the settings Main is to
  // see now: the prompt's own, or newer ones carried by a settings update.
  let head: MainPromptSnapshot | undefined;
  let target: MainPromptSettings | undefined;
  // Servers registered while the extension loads connect when the session
  // starts; the configuration is read again only with the other settings, and
  // the servers Main is to see stay connected in between.
  const mcpServers = createMcpRegistration(pi, undefined, () =>
    target ? target.mcpServers : mainSettings.mcp === "all" ? undefined : mainSettings.mcp
  );
  await mcpServers.sync();
  /**
   * Apply the saved search configuration when the prompt is generated.
   *
   * A changed provider replaces the two tool definitions, and turning search
   * off removes them from the active loadout so the model is not offered a
   * provider the user switched off. `enabled: false` keeps a reused prompt's
   * choice to have no search.
   */
  const syncWebToolLoadout = (enabled = true) => {
    const latest = enabled ? configuredWebTools(loadConfig()) : undefined;
    // These three are everything `configuredWebTools` derives a provider from, so
    // an unchanged turn does not rebuild the tool definitions.
    const unchanged =
      latest?.provider === web?.provider &&
      latest?.exaApiKey === web?.exaApiKey &&
      latest?.exaEndpoint === web?.exaEndpoint;
    if (unchanged) return;
    web = latest;
    const active = pi.getActiveTools();
    if (!latest) {
      pi.setActiveTools(active.filter((name) => name !== "search" && name !== "visit"));
      return;
    }
    registerWebSearchTools(pi, latest);
    pi.setActiveTools([...new Set([...active, "search", "visit"])]);
  };
  /** Read every setting the prompt names, and connect the tools they choose. */
  const readSettings = async (notify: (problem: string) => void): Promise<MainPromptSettings> => {
    mainSettings = builtinAgentSettings(loadConfig(), "main", projectDirectory);
    syncWebToolLoadout();
    target = undefined;
    const problem = await mcpServers.sync();
    if (problem) notify(problem);
    const agents = await availableAgents(await processAgentLocations(projectDirectory));
    return {
      skills: await skillCatalogNow(),
      customAgents: agents.length ? customAgentsPrompt(agents) : "",
      memory: await readMemoryIndex(),
      userMainInstructions: mainSettings.prompt,
      mcpServers: mcpServers.registered(),
      webSearch: Boolean(web)
    };
  };
  /**
   * The system prompt for the turn that is starting, and the settings update
   * the turn carries when Main's context does not show the current settings.
   *
   * The prompt is generated once per conversation and model and never
   * rewritten, so the provider's cached prefix survives. Settings are read
   * again in a process that did not replace a running Main (idle wake, app
   * restart) and after a reload; what changed is appended to the conversation.
   * A process that replaced one (edit, retry, next Run) keeps what Main saw.
   * `context` is the compaction-aware session the turn continues.
   */
  const currentPrompt = async (
    notify: (problem: string) => void,
    context: readonly SessionEntry[]
  ): Promise<{ head: MainPromptSnapshot; update?: MainSettingsUpdate }> => {
    const model = promptModel();
    // A retry sends its failed request again unchanged; a reload waits for the turn after it.
    const replay = replaying();
    const refresh = !replay && (await takeMainPromptRefresh(workspaceRoot, taskId));
    let prompt = head;
    if (!prompt) {
      prompt = head = await savedPrompt(model);
      if (prompt && !refresh && (replay || process.env[MAIN_PROMPT_REUSE] === "1"))
        await keep(prompt, context, notify);
    }
    let settings = target;
    if (!settings || refresh || prompt?.model !== model) {
      settings = await readSettings(notify);
      target = settings;
      if (prompt?.model !== model) {
        prompt = head = { version: 1, model, ...settings };
        await writeMainPromptSnapshot(workspaceRoot, taskId, prompt).catch((error) => {
          console.error(`[Formicand] Prompt snapshot write: ${errorMessage(error)}`);
        });
      }
    }
    // Checked every turn: a new context window can drop an update Main was given.
    return {
      head: prompt,
      update: replay ? undefined : settingsUpdate(settingsInContext(context, prompt), settings)
    };
  };
  /** The prompt this conversation was given by an earlier process, for the model in use. */
  const savedPrompt = async (model: string) => {
    const saved = await readMainPromptSnapshot(workspaceRoot, taskId).catch((error) => {
      // An unreadable snapshot only costs this conversation its cached prefix once.
      console.error(`[Formicand] Prompt snapshot: ${errorMessage(error)}`);
      return undefined;
    });
    return saved?.model === model ? saved : undefined;
  };
  /** Keep the settings Main already sees, with the tools they chose. */
  const keep = async (
    prompt: MainPromptSnapshot,
    context: readonly SessionEntry[],
    notify: (problem: string) => void
  ) => {
    target = settingsInContext(context, prompt);
    syncWebToolLoadout(target.webSearch);
    const problem = await mcpServers.sync();
    if (problem) notify(problem);
  };

  return {
    currentPrompt,
    get web() {
      return web;
    },
    skillCatalogNow: async () => target?.skills ?? (await skillCatalogNow())
  };
}
