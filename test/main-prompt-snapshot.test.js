import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contextWindowId,
  MAIN_SETTINGS_UPDATE_TYPE,
  mainPromptSections,
  promptSettings,
  readMainPromptSnapshot,
  requestMainPromptRefresh,
  settingsInContext,
  settingsUpdate,
  takeMainPromptRefresh,
  writeMainPromptSnapshot
} from "../dist/src/runtime/main-prompt-snapshot.js";

const WRITTEN = Date.parse("2026-12-01T00:00:00Z");
const snapshot = {
  version: 2,
  model: "provider/model",
  window: "compaction-1",
  writtenAt: WRITTEN,
  skills: [{ name: "a", description: "A", path: "/s/a/SKILL.md", directory: "/s/a" }],
  customAgents: "",
  memory: "MEMORY_INDEX",
  userMainInstructions: "",
  mcpServers: ["docs"],
  webSearch: true
};

test("a conversation's prompt snapshot round-trips and a reload request is consumed once", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-prompt-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(await readMainPromptSnapshot(root, "task"), undefined, "no snapshot before the first turn");
  assert.equal(await takeMainPromptRefresh(root, "task"), false);

  // A reload asked for before Main ever ran still reaches its first turn.
  await requestMainPromptRefresh(root, "task");
  assert.equal(await takeMainPromptRefresh(root, "task"), true);
  assert.equal(await takeMainPromptRefresh(root, "task"), false, "one request, one regeneration");

  await writeMainPromptSnapshot(root, "task", snapshot);
  assert.deepEqual(await readMainPromptSnapshot(root, "task"), snapshot);
});

test("a snapshot of another version is generated again rather than read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-prompt-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "task", "agents", "main", "context");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "prompt-snapshot.json"), JSON.stringify({ ...snapshot, version: 1 }));
  assert.equal(await readMainPromptSnapshot(root, "task"), undefined);
});

test("a settings update names only what changed and is what Main sees from then on", () => {
  const seen = promptSettings(snapshot);
  assert.equal(settingsUpdate(seen, structuredClone(seen)), undefined, "no change, no message");

  const target = {
    ...seen,
    skills: [
      ...seen.skills,
      { name: "b", description: "B & more", path: "/s/b/SKILL.md", directory: "/s/b" }
    ],
    memory: "",
    webSearch: false
  };
  const update = settingsUpdate(seen, target);
  assert.equal(update.customType, MAIN_SETTINGS_UPDATE_TYPE);
  assert.equal(update.display, false, "hidden from the conversation the user reads");
  assert.deepEqual(update.details.settings, target);
  assert.match(update.content, /^<settings_update>\n[^]*<\/settings_update>$/);
  assert.match(update.content, /<skills>\n[^]*<name>a<\/name>[^]*<description>B &amp; more<\/description>/);
  assert.match(update.content, /<memory>\nThe memory index is empty\.\n<\/memory>/);
  assert.match(update.content, /<web_search>\nBuilt-in web search is off.*MCP tools are unaffected/);
  assert.doesNotMatch(update.content, /## Web research/, "only availability changes on reload");
  assert.doesNotMatch(update.content, /<custom_agents>|<user_main_instructions>|<mcp_servers>/);

  // The latest update newer than the prompt wins; without one, the prompt's own settings.
  const entry = (details, customType = MAIN_SETTINGS_UPDATE_TYPE, at = WRITTEN + 1000) => ({
    type: "custom_message",
    customType,
    content: "",
    display: false,
    details,
    timestamp: new Date(at).toISOString()
  });
  assert.deepEqual(settingsInContext([], snapshot), seen);
  assert.deepEqual(
    settingsInContext(
      [
        entry(update.details),
        entry({ settings: { ...seen } }, "formicand-agent-message"),
        { type: "message" }
      ],
      snapshot
    ),
    target
  );
  const newer = { ...target, memory: "NEWER" };
  assert.deepEqual(settingsInContext([entry(update.details), entry({ settings: newer })], snapshot), newer);
  // A context window that left the update behind shows the prompt's own again,
  // so the next turn carries the update once more.
  assert.deepEqual(settingsUpdate(settingsInContext([], snapshot), target), update);
  // An update from before the prompt was written is already part of it.
  assert.deepEqual(
    settingsInContext([entry(update.details, MAIN_SETTINGS_UPDATE_TYPE, WRITTEN - 1000)], snapshot),
    seen
  );
});

test("the prompt's sections run from what changes least to what changes most", () => {
  const sections = mainPromptSections(promptSettings(snapshot), {
    preamble: "BASE",
    workspace: "PATHS",
    projectContext: "<project_context>\nRULES\n</project_context>"
  });
  assert.deepEqual(Object.keys(sections), [
    "preamble",
    "research",
    "user_main_instructions",
    "current_workspace",
    "project_context",
    "custom_agents",
    "web_search",
    "skills",
    "mcp_servers",
    "memory"
  ]);
  assert.equal(sections.preamble, "BASE");
  assert.match(sections.mcp_servers, /docs.*tool_search/);
  assert.equal(sections.current_workspace, "<current_workspace>\nPATHS\n</current_workspace>");
  // Every settings section is there even when empty, so an update always has one to replace.
  assert.equal(
    sections.custom_agents,
    "<custom_agents>\nNo custom Agents are available now.\n</custom_agents>"
  );
  assert.equal(sections.memory, "<memory>\nMEMORY_INDEX\n</memory>");
  assert.equal(
    "project_context" in
      mainPromptSections(promptSettings(snapshot), { preamble: "BASE", workspace: "PATHS" }),
    false
  );
});

test("a context window is named by the compaction that opened it", () => {
  assert.equal(contextWindowId([]), undefined);
  assert.equal(contextWindowId([{ type: "message", id: "m1" }]), undefined);
  assert.equal(
    contextWindowId([
      { type: "compaction", id: "c1" },
      { type: "message", id: "m1" }
    ]),
    "c1"
  );
});
