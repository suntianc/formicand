import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "../storage/atomic-file.js";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { mainContextPaths } from "./main-context.js";
import { skillCatalogPrompt, type SkillMetadata } from "./skill-registry.js";

/**
 * The parts of Main's system prompt that come from the user's settings.
 *
 * A conversation keeps the prompt it was given until it changes model, so the
 * provider's cached prefix survives. Settings saved meanwhile (a skill, MCP
 * server, Agent or memory) are read again when a process starts that does not
 * replace a running Main (idle wake, app restart) or after a reload, and reach
 * the model as a settings update appended to the conversation. Holds no
 * secrets: the MCP servers and the search provider are kept by name only.
 */
export interface MainPromptSnapshot {
  version: 1;
  /** `provider/id` of the model the prompt was generated for. */
  model: string;
  skills: SkillMetadata[];
  customAgents: string;
  memory: string;
  userMainInstructions: string;
  mcpServers: string[];
  webSearch: boolean;
}

/** The settings part of a snapshot: what a settings update carries and replaces. */
export type MainPromptSettings = Omit<MainPromptSnapshot, "version" | "model">;

export function promptSettings({ version: _version, model: _model, ...settings }: MainPromptSnapshot) {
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

/**
 * The settings the model sees in the context it is about to receive: the
 * latest update still in it, or else the system prompt's own. Read from the
 * context rather than kept on the side, so an edit, a fork or a new context
 * window that leaves an update behind gets it again.
 */
export function settingsInContext(
  entries: readonly SessionEntry[],
  head: MainPromptSnapshot
): MainPromptSettings {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type === "custom_message" && entry.customType === MAIN_SETTINGS_UPDATE_TYPE)
      return (entry.details as MainSettingsUpdate["details"]).settings;
  }
  return promptSettings(head);
}

const sections: {
  [Key in keyof MainPromptSettings]: (value: MainPromptSettings[Key]) => string;
} = {
  skills: (skills) => tag("skills", skillCatalogPrompt(skills) || "No skills are available now."),
  customAgents: (text) => tag("custom_agents", text || "No custom Agents are available now."),
  memory: (text) => tag("memory", text || "The memory index is empty."),
  userMainInstructions: (text) => tag("user_main_instructions", text || "None."),
  mcpServers: (names) => tag("mcp_servers", `Connected MCP servers: ${names.join(", ") || "none"}.`),
  webSearch: (enabled) =>
    tag(
      "web_search",
      enabled
        ? "Web search is on: search and visit work."
        : "Web search is off: search and visit fail until the user switches it on in settings."
    )
};

function tag(name: string, body: string) {
  return `<${name}>\n${body}\n</${name}>`;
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
  const render = (key: keyof MainPromptSettings) =>
    (sections[key] as (value: MainPromptSettings[typeof key]) => string)(target[key]);
  return {
    customType: MAIN_SETTINGS_UPDATE_TYPE,
    content: [
      "<settings_update>",
      "Formicand, not the user: settings changed after this conversation's system prompt was written. From here on each section below replaces the section of the same name there, or adds to it.",
      ...changed.map(render),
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
  return value.version === 1 ? (value as MainPromptSnapshot) : undefined;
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
