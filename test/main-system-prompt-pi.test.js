import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDashboard } from "./dashboard-fixture.mjs";
import { startLocalProvider } from "./fixtures/pi-process-fixture.mjs";

/**
 * The system prompt a real Main sends: Formicand's own prompt first, then the
 * sections ordered from what changes least to what changes most, written once
 * per context window so the provider's cached prefix survives.
 */

const MODEL = "system-prompt-model";
const TASK_ID = "system-prompt-task";
const ORDER = [
  "user_main_instructions",
  "current_workspace",
  "custom_agents",
  "web_search",
  "skills",
  "mcp_servers",
  "memory"
];

async function api(dashboard, path, body) {
  const response = await fixtureFetch(`${dashboard.base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  assert.ok(response.ok, `${path} ${response.status}: ${text}`);
  return JSON.parse(text);
}

async function turn(dashboard, prompt) {
  await api(dashboard, `/api/tasks/${TASK_ID}/run`, { prompt });
  for (let waited = 0; waited < 900; waited++) {
    await delay(100);
    const detail = await api(dashboard, `/api/tasks/${TASK_ID}`);
    if (!detail.runtime.active && detail.task.status !== "running") return;
  }
  throw new Error("the turn did not settle");
}

/** A Main whose model answers each tool-carrying request from `script`; a summary request gets a summary. */
async function mainWith(t, script) {
  let step = 0;
  const provider = await startLocalProvider({
    model: MODEL,
    handle: (body) =>
      body.tools?.length ? (script[step++] ?? { text: "DONE" }) : { text: "Window summary." }
  });
  t.after(() => provider.close());
  const dashboard = await startDashboard({
    modelEndpoint: provider.baseUrl.replace(/\/v1$/, ""),
    model: MODEL,
    defaultProject: false
  });
  t.after(() => dashboard.stop());
  await writeFile(join(dashboard.root, "config.json"), JSON.stringify({ api: "openai-completions" }));
  await mkdir(join(dashboard.root, "pi"), { recursive: true });
  await writeFile(
    join(dashboard.root, "pi", "settings.json"),
    JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } })
  );
  const projectDirectory = join(dashboard.root, "project");
  await mkdir(projectDirectory, { recursive: true });
  await writeFile(join(projectDirectory, "AGENTS.md"), "PROJECT_RULE: keep it small.\n");
  const { project } = await api(dashboard, "/api/projects", { projectName: "P", projectDirectory });
  await api(dashboard, "/api/tasks", { taskId: TASK_ID, goal: "prompt", projectId: project.projectId });
  const requests = () => provider.requests.filter((request) => request.tools?.length);
  return { dashboard, requests };
}

const system = (request) => request.messages[0].content;
const sectionTags = (text) => [...text.matchAll(/^<([a-z_]+)>$/gm)].map((match) => match[1]);

test(
  "Main's system prompt is Formicand's own, in a fixed order, and enabling tools leaves it as it was",
  { timeout: 180_000 },
  async (t) => {
    const { dashboard, requests } = await mainWith(t, [
      { name: "enable_tools", arguments: { groups: ["setup"] } },
      { text: "FIRST_DONE" }
    ]);
    await turn(dashboard, "看看这个项目");
    const sent = requests();
    assert.equal(sent.length, 2);
    const prompt = system(sent[0]);
    assert.match(prompt, /^# Formicand Maestro\n/);
    assert.match(prompt, /proactively use `call_subagent`/i);
    assert.match(prompt, /no-network and source limits across all tools and delegates/);
    assert.equal(prompt.match(/## Web research/g)?.length, 1);
    assert.match(prompt, /<web_search>\nBuilt-in web search is on/);
    const delegate = sent[0].tools.find((tool) => tool.function.name === "call_subagent").function;
    assert.match(delegate.description, /network and provider limits.*evidence or URLs/);
    assert.deepEqual(
      sectionTags(prompt).filter((name) => name !== "available_skills"),
      [...ORDER.slice(0, 2), "project_context", ...ORDER.slice(2)]
    );
    assert.match(prompt, /PROJECT_RULE: keep it small/, "the project's AGENTS.md is in its own section");
    for (const gone of ["tools", "rules", "cwd", "addendum", "docs"])
      assert.doesNotMatch(prompt, new RegExp(`^<${gone}>$`, "m"), `no ${gone} section`);
    assert.equal(sent[1].messages.filter((message) => message.role === "system").length, 1);
    assert.ok(sent[1].tools.length > sent[0].tools.length, "the setup group was loaded");
    assert.equal(system(sent[1]), prompt, "loading tools does not touch the system prompt");
    // A tool's guidance travels in its own description.
    const ask = sent[0].tools.find((tool) => tool.function.name === "askhuman").function.description;
    assert.match(ask, /\n- Ask only when/);
    assert.match(ask, /Continue work independent of the reply/);
    assert.match(ask, /skipped item never grants permission/);
  }
);

test(
  "a new context window starts from a prompt written with the settings of that moment",
  { timeout: 180_000 },
  async (t) => {
    const { dashboard, requests } = await mainWith(t, [
      {
        name: "memory",
        arguments: {
          action: "write",
          scope: "user",
          name: "prefers-tables",
          type: "user",
          description: "MEMORY_LINE likes results in tables",
          body: "The user asked for tables."
        }
      },
      { name: "clear_context", arguments: { reason: "next phase" } },
      { text: "FIRST_DONE" },
      { text: "SECOND_DONE" }
    ]);
    await turn(dashboard, "记住我喜欢表格");
    await turn(dashboard, "继续");
    const sent = requests();
    assert.equal(sent.length, 4);
    const before = system(sent[0]);
    assert.doesNotMatch(before, /MEMORY_LINE/);
    // The request right after the window changed, still inside the same turn.
    const after = system(sent[2]);
    assert.match(after, /<memory>\n[^]*MEMORY_LINE[^]*<\/memory>$/);
    assert.equal(
      after.slice(0, after.indexOf("<memory>")),
      before.slice(0, before.indexOf("<memory>")),
      "only the changed section differs"
    );
    assert.equal(system(sent[3]), after, "the next turn keeps the window's prompt");
    for (const request of sent)
      assert.doesNotMatch(JSON.stringify(request.messages), /<settings_update>/, "no update was needed");
  }
);
