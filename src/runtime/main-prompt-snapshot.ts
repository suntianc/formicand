import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "../storage/atomic-file.js";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { mainContextPaths } from "./main-context.js";
import { skillCatalogPrompt, type SkillMetadata } from "../kit/skills/skill-catalog.js";
import { MCP_DISCOVERY_GUIDANCE, WEB_RESEARCH_GUIDANCE } from "../kit/web/web-guidance.js";

/**
 * The parts of Main's system prompt that come from the user's settings.
 *
 * A context window keeps the prompt it started with until it changes model,
 * so the provider's cached prefix survives. Settings saved meanwhile (a skill,
 * MCP server, Agent or memory) are read again when a process starts that does
 * not replace a running Main (idle wake, app restart) or after a reload, and
 * reach the model as a settings update appended to the conversation. A new
 * context window starts from a prompt written with the settings of that
 * moment. Holds no secrets: the MCP servers and the search provider are kept
 * by name only.
 */
export interface MainPromptSnapshot {
  version: 2;
  /** `provider/id` of the model the prompt was generated for. */
  model: string;
  /** The compaction entry that opened the context window it was written for; none for the first. */
  window?: string;
  /** When it was written, in ms: a settings update older than this is already part of it. */
  writtenAt: number;
  skills: SkillMetadata[];
  customAgents: string;
  memory: string;
  userMainInstructions: string;
  mcpServers: string[];
  webSearch: boolean;
}

/** The settings part of a snapshot: what a settings update carries and replaces. */
export type MainPromptSettings = Omit<MainPromptSnapshot, "version" | "model" | "window" | "writtenAt">;

export function promptSettings({
  version: _version,
  model: _model,
  window: _window,
  writtenAt: _writtenAt,
  ...settings
}: MainPromptSnapshot) {
  return settings satisfies MainPromptSettings;
}

/** A hidden message that tells Main which settings replace those in its system prompt. */
export const MAIN_SETTINGS_UPDATE_TYPE = "formicand-settings-update";

export interface MainSettingsUpdate {
  customType: typeof MAIN_SETTINGS_UPDATE_TYPE;
  content: string;
  display: false;
  details: { settings: MainPromptSettings };
}

/** The window a compaction-aware context belongs to: the compaction that opened it. */
export function contextWindowId(entries: readonly SessionEntry[]): string | undefined {
  const first = entries.at(0);
  return first?.type === "compaction" ? first.id : undefined;
}

/** True for a settings update the prompt was written after, and so already holds. */
export function settingsUpdateIsStale(timestamp: number, head: MainPromptSnapshot): boolean {
  return timestamp < head.writtenAt;
}

/**
 * The settings the model sees in the context it is about to receive: the
 * latest update newer than the prompt, or else the prompt's own. Read from
 * the context rather than kept on the side, so an edit, a fork or a new
 * context window that leaves an update behind gets it again.
 */
export function settingsInContext(
  entries: readonly SessionEntry[],
  head: MainPromptSnapshot
): MainPromptSettings {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (
      entry.type === "custom_message" &&
      entry.customType === MAIN_SETTINGS_UPDATE_TYPE &&
      !settingsUpdateIsStale(Date.parse(entry.timestamp), head)
    )
      return (entry.details as MainSettingsUpdate["details"]).settings;
  }
  return promptSettings(head);
}

const sections: {
  [Key in keyof MainPromptSettings]: { tag: string; body: (value: MainPromptSettings[Key]) => string };
} = {
  userMainInstructions: { tag: "user_main_instructions", body: (text) => text || "None." },
  customAgents: { tag: "custom_agents", body: (text) => text || "No custom Agents are available now." },
  webSearch: {
    tag: "web_search",
    body: (enabled) =>
      enabled
        ? "Built-in web search is on. Use `search` to find public sources and `visit` to read them."
        : "Built-in web search is off. Skip `search` and `visit` even though listed. MCP tools are unaffected."
  },
  skills: {
    tag: "skills",
    body: (skills) => skillCatalogPrompt(skills) || "No skills are available now."
  },
  mcpServers: {
    tag: "mcp_servers",
    body: (names) =>
      names.length
        ? `Registered MCP servers: ${names.join(", ")}. ${MCP_DISCOVERY_GUIDANCE}`
        : "Registered MCP servers: none."
  },
  memory: { tag: "memory", body: (text) => text || "The memory index is empty." }
};

function tag(name: string, body: string) {
  return `<${name}>\n${body}\n</${name}>`;
}

function render(key: keyof MainPromptSettings, settings: MainPromptSettings): string {
  const section = sections[key] as { tag: string; body: (value: unknown) => string };
  return tag(section.tag, section.body(settings[key]));
}

/**
 * Main's system prompt sections, in the order the provider's prefix cache
 * wants: what changes least comes first, so a prompt written again for a new
 * context window still matches up to its first changed section. The fixed
 * parts come from Formicand (the base prompt), the project (its path and its
 * own instructions file) and the Task.
 */
export function mainPromptSections(
  settings: MainPromptSettings,
  fixed: { preamble: string; workspace: string; projectContext?: string }
): Record<string, string> {
  return {
    preamble: fixed.preamble,
    research: WEB_RESEARCH_GUIDANCE,
    user_main_instructions: render("userMainInstructions", settings),
    current_workspace: tag("current_workspace", fixed.workspace),
    ...(fixed.projectContext ? { project_context: fixed.projectContext } : {}),
    custom_agents: render("customAgents", settings),
    web_search: render("webSearch", settings),
    skills: render("skills", settings),
    mcp_servers: render("mcpServers", settings),
    memory: render("memory", settings)
  };
}

/** The update that brings what the model sees to `target`, or nothing when they match. */
export function settingsUpdate(
  seen: MainPromptSettings,
  target: MainPromptSettings
): MainSettingsUpdate | undefined {
  const changed = (Object.keys(sections) as (keyof MainPromptSettings)[]).filter(
    (key) => JSON.stringify(seen[key]) !== JSON.stringify(target[key])
  );
  if (!changed.length) return;
  return {
    customType: MAIN_SETTINGS_UPDATE_TYPE,
    content: [
      "<settings_update>",
      "Formicand, not the user: settings changed after this conversation's system prompt was written. From here on each section below replaces the section of the same name there.",
      ...changed.map((key) => render(key, target)),
      "</settings_update>"
    ].join("\n"),
    display: false,
    details: { settings: target }
  };
}

/** Set by the backend when it replaces a running Main (edit, retry, next Run): reuse the prompt. */
export const MAIN_PROMPT_REUSE = "FORMICAND_MAIN_PROMPT_REUSE";

function paths(workspaceRoot: string, taskId: string) {
  const { directory } = mainContextPaths(workspaceRoot, taskId);
  return { snapshot: join(directory, "prompt-snapshot.json"), refresh: join(directory, "prompt-refresh") };
}

export async function readMainPromptSnapshot(
  workspaceRoot: string,
  taskId: string
): Promise<MainPromptSnapshot | undefined> {
  let text: string;
  try {
    text = await readFile(paths(workspaceRoot, taskId).snapshot, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const value = JSON.parse(text) as Partial<MainPromptSnapshot>;
  // A snapshot this version cannot read is generated again, not guessed at.
  return value.version === 2 ? (value as MainPromptSnapshot) : undefined;
}

export async function writeMainPromptSnapshot(
  workspaceRoot: string,
  taskId: string,
  snapshot: MainPromptSnapshot
): Promise<void> {
  await atomicWrite(paths(workspaceRoot, taskId).snapshot, `${JSON.stringify(snapshot, null, 2)}\n`);
}

/** Ask the Main serving this Task to read its settings again at its next turn. */
export async function requestMainPromptRefresh(workspaceRoot: string, taskId: string): Promise<void> {
  await mkdir(mainContextPaths(workspaceRoot, taskId).directory, { recursive: true });
  await writeFile(paths(workspaceRoot, taskId).refresh, `${new Date().toISOString()}\n`);
}

/** Consume a pending refresh request; true when one was waiting. */
export async function takeMainPromptRefresh(workspaceRoot: string, taskId: string): Promise<boolean> {
  try {
    await rm(paths(workspaceRoot, taskId).refresh);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
