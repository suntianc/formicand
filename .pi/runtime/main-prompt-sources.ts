import {
  availableAgents,
  customAgentsPrompt,
  processAgentLocations
} from "../../dist/src/runtime/agent-definitions.js";
import { configuredWebTools } from "../../dist/src/runtime/web-search-config.js";
import { builtinAgentSettings } from "../../dist/src/runtime/role-models.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { processSkillLocations, resolveSkillCatalog } from "../../dist/src/runtime/skill-registry.js";
import {
  MAIN_PROMPT_REUSE,
  readMainPromptSnapshot,
  takeMainPromptRefresh,
  writeMainPromptSnapshot,
  type MainPromptSnapshot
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
    readMemoryIndex
  }: {
    config: ReturnType<typeof loadConfig>;
    workspaceRoot: string;
    taskId: string;
    projectDirectory: string;
    harnessRoot: string;
    promptModel: () => string;
    readMemoryIndex: () => Promise<string>;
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
  // The prompt this conversation was given; see MainPromptSnapshot.
  let promptSnapshot: MainPromptSnapshot | undefined;
  // Servers registered while the extension loads connect when the session
  // starts; the configuration is read again only when the prompt is generated,
  // and a reused prompt keeps the servers it named.
  const mcpServers = createMcpRegistration(pi, undefined, () =>
    promptSnapshot ? promptSnapshot.mcpServers : mainSettings.mcp === "all" ? undefined : mainSettings.mcp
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
  /**
   * The settings-derived prompt for the turn that is starting.
   *
   * Generated once per conversation and kept across turns, so a skill, server,
   * Agent or memory added meanwhile does not rewrite the cached prefix. It is
   * generated again for another model, after a reload request, and in a process
   * that did not replace a running Main (idle wake, app restart). A process that
   * replaced one (edit, retry, next Run) reuses the saved snapshot.
   */
  const currentPromptSnapshot = async (notify: (problem: string) => void): Promise<MainPromptSnapshot> => {
    const refresh = await takeMainPromptRefresh(workspaceRoot, taskId);
    const model = promptModel();
    if (promptSnapshot && !refresh && promptSnapshot.model === model) return promptSnapshot;
    if (!promptSnapshot && !refresh && process.env[MAIN_PROMPT_REUSE] === "1") {
      const saved = await readMainPromptSnapshot(workspaceRoot, taskId).catch((error) => {
        // An unreadable snapshot only costs this conversation its cached prefix once.
        console.error(`[Formicand] Prompt snapshot: ${errorMessage(error)}`);
        return undefined;
      });
      if (saved?.model === model) {
        promptSnapshot = saved;
        syncWebToolLoadout(saved.webSearch);
        const problem = await mcpServers.sync();
        if (problem) notify(problem);
        return saved;
      }
    }
    mainSettings = builtinAgentSettings(loadConfig(), "main", projectDirectory);
    syncWebToolLoadout();
    promptSnapshot = undefined;
    const problem = await mcpServers.sync();
    if (problem) notify(problem);
    const agents = await availableAgents(await processAgentLocations(projectDirectory));
    const next: MainPromptSnapshot = {
      version: 1,
      model,
      skills: await skillCatalogNow(),
      customAgents: agents.length ? customAgentsPrompt(agents) : "",
      memory: await readMemoryIndex(),
      userMainInstructions: mainSettings.prompt,
      mcpServers: mcpServers.registered(),
      webSearch: Boolean(web)
    };
    promptSnapshot = next;
    await writeMainPromptSnapshot(workspaceRoot, taskId, next).catch((error) => {
      console.error(`[Formicand] Prompt snapshot write: ${errorMessage(error)}`);
    });
    return next;
  };

  return {
    currentPromptSnapshot,
    get web() {
      return web;
    },
    skillCatalogNow: async () => promptSnapshot?.skills ?? (await skillCatalogNow())
  };
}
