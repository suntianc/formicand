import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDashboard } from "./dashboard-fixture.mjs";
import { startLocalProvider } from "./fixtures/pi-process-fixture.mjs";
import { humanDecision, withoutMainState } from "./fixtures/main-state.mjs";

/**
 * Main installing and removing a skill the user asked for. A real Main
 * launched by the backend calls the tool; the question is answered through the
 * backend route the page uses, and the next turn's request shows the change.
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
    if (!pending.length && !detail.runtime.active && detail.task.status === "completed") return questions;
  }
}

/** One turn of scripted tool calls; `installed` puts the fixture skill in the global folder first. */
async function skillTurn(t, answer, calls, { installed = false } = {}) {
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
  if (installed)
    await cp(source, join(dashboard.root, "home", "skills", "fixture-skill"), { recursive: true });
  const projectDirectory = join(dashboard.root, "project");
  await mkdir(projectDirectory, { recursive: true });
  const { project } = await api(dashboard, "/api/projects", { projectName: "Skills", projectDirectory });
  await api(dashboard, "/api/tasks", {
    taskId: TASK_ID,
    goal: "skills",
    projectId: project.projectId
  });
  const questions = await turn(dashboard, "处理这个技能", answer);
  let decision;
  if (questions.length) {
    const receipt = JSON.parse(results[1]);
    assert.equal(receipt.status, "pending");
    assert.equal(receipt.requestId, questions[0].requestId);
    decision = humanDecision(provider.requests, receipt.requestId);
  }
  return {
    dashboard,
    provider,
    results,
    decision,
    questions,
    installed: join(dashboard.root, "home", "skills")
  };
}

// The source is relative to the project, which sits beside it under the dashboard root.
const CALLS = [
  { name: "enable_tools", arguments: { groups: ["setup"] } },
  { name: "install_skill", arguments: { source: "../source/fixture-skill" } }
];
const removeCalls = (args) => [
  { name: "enable_tools", arguments: { groups: ["setup"] } },
  { name: "remove_skill", arguments: { name: "fixture-skill", ...args } }
];

test(
  "a confirmed skill is installed after the user saw its scripts, and the next turn lists it",
  { timeout: 120_000 },
  async (t) => {
    const { dashboard, provider, decision, questions, installed } = await skillTurn(
      t,
      (request) => request.options[0],
      CALLS
    );
    assert.equal(questions.length, 1);
    assert.equal(questions[0].question, "安装技能：fixture-skill");
    assert.deepEqual(questions[0].options, ["确认安装", "拒绝"]);
    assert.equal(questions[0].recommended, undefined, "nothing is pre-chosen for the person");
    assert.ok(questions[0].proposal.stagingId);
    assert.deepEqual(questions[0].proposal, {
      kind: "skill",
      stagingId: questions[0].proposal.stagingId,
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
    const outcome = decision.proposalOutcome;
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
  const { decision, questions, installed } = await skillTurn(t, (request) => request.options[1], CALLS);
  assert.equal(questions.length, 1);
  assert.equal(decision.proposalOutcome.applied, false);
  assert.equal(existsSync(join(installed, "fixture-skill")), false);
});

test(
  "a confirmed removal takes the skill off the list and keeps its files, and the next turn follows",
  { timeout: 120_000 },
  async (t) => {
    const { dashboard, provider, decision, questions, installed } = await skillTurn(
      t,
      (request) => request.options[0],
      removeCalls({}),
      { installed: true }
    );
    assert.equal(questions.length, 1);
    assert.equal(questions[0].question, "从索引移除技能：fixture-skill");
    assert.deepEqual(questions[0].options, ["确认移除", "拒绝"]);
    assert.equal(questions[0].recommended, undefined, "nothing is pre-chosen for the person");
    assert.match(questions[0].proposal.revision, /^[a-f0-9]{64}$/);
    assert.deepEqual(questions[0].proposal, {
      kind: "skill_removal",
      revision: questions[0].proposal.revision,
      directory: join(installed, "fixture-skill"),
      action: "remove",
      scope: "global",
      name: "fixture-skill",
      description: "Formats fixture reports.",
      displayPath: join(installed, "fixture-skill", "SKILL.md")
    });
    assert.equal(decision.proposalOutcome.applied, true);
    assert.equal(existsSync(join(installed, "fixture-skill", "SKILL.md")), true, "the files stay");
    const listed = await api(dashboard, "/api/skills?scope=global");
    assert.equal(listed.skills.find((skill) => skill.name === "fixture-skill").removed, true);
    assert.match(messageText(provider.requests[0].messages[0]), /fixture-skill/, "it was listed before");
    const before = provider.requests.length;
    await turn(dashboard, "再看一下技能", () => assert.fail("no question on the next turn"));
    const update = JSON.stringify(provider.requests[before].messages).match(
      /<settings_update>.*?<\/settings_update>/
    )?.[0];
    assert.ok(update, "the next turn carries a settings update");
    assert.doesNotMatch(update, /fixture-skill/);
  }
);

test("a confirmed delete removes the folder Formicand installed", { timeout: 120_000 }, async (t) => {
  const { decision, questions, installed } = await skillTurn(
    t,
    (request) => request.options[0],
    removeCalls({ delete: true }),
    { installed: true }
  );
  assert.equal(questions[0].question, "删除技能：fixture-skill");
  assert.equal(questions[0].proposal.action, "delete");
  assert.equal(decision.proposalOutcome.applied, true);
  assert.equal(existsSync(join(installed, "fixture-skill")), false);
});

test(
  "a bundled skill cannot be deleted, by the tool or through the backend",
  { timeout: 120_000 },
  async (t) => {
    const { dashboard, results, questions } = await skillTurn(t, () => assert.fail("nothing to confirm"), [
      { name: "enable_tools", arguments: { groups: ["setup"] } },
      { name: "remove_skill", arguments: { name: "codebase-design", delete: true } }
    ]);
    assert.equal(questions.length, 0, "the user is not asked about a delete that cannot happen");
    const refused = JSON.parse(results[1]);
    assert.equal(refused.changed, false);
    assert.match(refused.error, /只能删除 Formicand 安装的技能/);
    const bundled = (await api(dashboard, "/api/skills?scope=global")).skills.find(
      (skill) => skill.name === "codebase-design" && skill.source === "bundled"
    );
    assert.equal(bundled.deletable, false);
    const response = await fixtureFetch(`${dashboard.base}/api/skills/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: { scope: "global" }, directory: bundled.directory })
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "skill_not_deletable");
    assert.equal(existsSync(join(bundled.directory, "SKILL.md")), true);
  }
);
