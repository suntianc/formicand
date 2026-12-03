import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDashboard } from "./dashboard-fixture.mjs";
import { startLocalProvider } from "./fixtures/pi-process-fixture.mjs";
import { withoutMainState } from "./fixtures/main-state.mjs";

/**
 * Main installing a skill the user asked for. A real Main launched by the
 * backend calls install_skill; the question is answered through the backend
 * route the page uses, and the next turn's request shows the new skill.
 */

const MODEL = "skill-install-model";
const TASK_ID = "skill-install-task";

function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
}

function lastToolText(body) {
  const last = (body.messages ?? []).findLast((message) => message.role === "tool");
  return last ? withoutMainState(messageText(last)) : "";
}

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

/**
 * Run one turn, answering any question the way the page does, and return the
 * questions seen once the turn settles.
 */
async function turn(dashboard, prompt, answer) {
  await api(dashboard, `/api/tasks/${TASK_ID}/run`, { prompt });
  const questions = [];
  for (let waited = 0; ; waited++) {
    if (waited > 600) throw new Error("the turn did not settle");
    await delay(100);
    const detail = await api(dashboard, `/api/tasks/${TASK_ID}`);
    const pending = detail.humanRequests.filter((entry) => entry.status === "pending");
    for (const request of pending) {
      questions.push(request);
      await api(dashboard, `/api/tasks/${TASK_ID}/human/${request.requestId}/answer`, {
        answer: answer(request)
      });
    }
    if (!pending.length && !detail.runtime.active && detail.task.status !== "running") return questions;
  }
}

async function installTurn(t, answer, calls) {
  const results = [];
  let step = 0;
  const provider = await startLocalProvider({
    model: MODEL,
    handle: (body) => {
      if (step > 0) results.push(lastToolText(body));
      const call = calls[step++];
      return call ?? { text: "SKILL_TURN_DONE" };
    }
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
  const source = join(dashboard.root, "source", "fixture-skill");
  await mkdir(join(source, "scripts"), { recursive: true });
  await writeFile(
    join(source, "SKILL.md"),
    "---\nname: fixture-skill\ndescription: Formats fixture reports.\n---\n\nFormat the report.\n"
  );
  await writeFile(join(source, "scripts", "format.sh"), "#!/bin/sh\necho formatted\n");
  const projectDirectory = join(dashboard.root, "project");
  await mkdir(projectDirectory, { recursive: true });
  const { project } = await api(dashboard, "/api/projects", { projectName: "Skills", projectDirectory });
  await api(dashboard, "/api/tasks", {
    taskId: TASK_ID,
    goal: "install a skill",
    projectId: project.projectId
  });
  const questions = await turn(dashboard, "装这个技能", answer);
  return { dashboard, provider, results, questions, installed: join(dashboard.root, "home", "skills") };
}

// The source is relative to the project, which sits beside it under the dashboard root.
const CALLS = [
  { name: "enable_tools", arguments: { groups: ["setup"] } },
  { name: "install_skill", arguments: { source: "../source/fixture-skill" } }
];

test(
  "a confirmed skill is installed after the user saw its scripts, and the next turn lists it",
  { timeout: 120_000 },
  async (t) => {
    const { dashboard, provider, results, questions, installed } = await installTurn(
      t,
      (request) => request.options[0],
      CALLS
    );
    assert.equal(questions.length, 1);
    assert.equal(questions[0].question, "安装技能：fixture-skill");
    assert.deepEqual(questions[0].options, ["确认安装", "拒绝"]);
    assert.deepEqual(questions[0].recommended, [1], "a timeout does not install");
    assert.deepEqual(questions[0].proposal, {
      kind: "skill",
      source: "../source/fixture-skill",
      scope: "global",
      displayDestination: join(dashboard.root, "home", "skills"),
      skills: [
        {
          name: "fixture-skill",
          description: "Formats fixture reports.",
          scripts: ["format.sh"],
          replaces: false
        }
      ]
    });
    const outcome = JSON.parse(results[1]);
    assert.deepEqual(outcome.installed, ["fixture-skill"]);
    assert.match(
      await readFile(join(installed, "fixture-skill", "SKILL.md"), "utf8"),
      /Formats fixture reports/
    );
    // The skill reaches the next turn without a reload, appended rather than in the prompt.
    const before = provider.requests.length;
    await turn(dashboard, "再看一下技能", () => assert.fail("no question on the next turn"));
    const next = JSON.stringify(provider.requests[before].messages);
    assert.match(next, /<settings_update>[^]*fixture-skill/);
    assert.doesNotMatch(messageText(provider.requests[before].messages[0]), /fixture-skill/);
  }
);

test("a rejected skill is not installed", { timeout: 120_000 }, async (t) => {
  const { results, questions, installed } = await installTurn(t, (request) => request.options[1], CALLS);
  assert.equal(questions.length, 1);
  assert.equal(JSON.parse(results[1]).installed, false);
  assert.equal(existsSync(join(installed, "fixture-skill")), false);
});
