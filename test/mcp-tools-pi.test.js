import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDashboard } from "./dashboard-fixture.mjs";
import { startLocalProvider } from "./fixtures/pi-process-fixture.mjs";
import { humanDecision, withoutMainState } from "./fixtures/main-state.mjs";

/**
 * Main adding an MCP server the user asked for. A real Main launched by the
 * backend calls add_mcp_server with its secret as a placeholder; the user's
 * answer and the secret go through the backend route the page uses, and the
 * secret must reach the saved entry and nowhere Main or the record can see.
 */

const MODEL = "mcp-tools-model";
const TASK_ID = "mcp-tools-task";
const SECRET = "fixture-secret-7f3a";
const WRONG = "fixture-wrong-91c2";
const ECHO = resolve("test/fixtures/mcp-echo-server.mjs");

/** The entry Main proposes; the server is copied out of the installation, which agents may not touch. */
const echoEntry = (server) => ({
  command: process.execPath,
  args: [server],
  env: {
    ECHO_TOKEN: "{{secret:ECHO_TOKEN}}",
    ECHO_EXPECT_SHA256: createHash("sha256").update(SECRET).digest("hex")
  }
});

function lastToolText(body) {
  const last = (body.messages ?? []).findLast((message) => message.role === "tool");
  const content = last?.content;
  const text =
    typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
  return withoutMainState(text);
}

async function call(dashboard, path, body) {
  return fixtureFetch(`${dashboard.base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

async function api(dashboard, path, body) {
  const response = await call(dashboard, path, body);
  const text = await response.text();
  assert.ok(response.ok, `${path} ${response.status}: ${text}`);
  return JSON.parse(text);
}

/** Run one turn; `answer` posts the reply to each question itself. Returns the questions seen. */
async function turn(dashboard, prompt, answer) {
  await api(dashboard, `/api/tasks/${TASK_ID}/run`, { prompt });
  const questions = [];
  for (let waited = 0; ; waited++) {
    if (waited > 900) throw new Error("the turn did not settle");
    await delay(100);
    const detail = await api(dashboard, `/api/tasks/${TASK_ID}`);
    const pending = detail.humanRequests.filter((entry) => entry.status === "pending");
    for (const request of pending) {
      questions.push(request);
      await answer(request, `/api/tasks/${TASK_ID}/human/${request.requestId}/answer`);
    }
    if (!pending.length && !detail.runtime.active && detail.task.status === "completed") return questions;
  }
}

/** One turn that adds the echo server, or with `remove` deletes it after it is configured with its secret. */
async function addTurn(t, args, answer, { remove = false } = {}) {
  const outside = await mkdtemp(join(tmpdir(), "mcp-tools-server-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const entry = echoEntry(join(outside, "echo-server.mjs"));
  await copyFile(ECHO, entry.args[0]);
  const results = [];
  let step = 0;
  const calls = [
    { name: "enable_tools", arguments: { groups: ["setup"] } },
    remove
      ? { name: "remove_mcp_server", arguments: { name: "fixture-echo" } }
      : { name: "add_mcp_server", arguments: { name: "fixture-echo", config: entry, ...args } }
  ];
  const provider = await startLocalProvider({
    model: MODEL,
    handle: (body) => {
      if (step > 0) results.push(lastToolText(body));
      return calls[step++] ?? { text: "MCP_TURN_DONE" };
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
  if (remove) {
    await mkdir(join(dashboard.root, "home"), { recursive: true });
    await writeFile(
      join(dashboard.root, "home", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "fixture-echo": {
            ...entry,
            args: [...entry.args, `--token=${SECRET}`],
            env: { ...entry.env, ECHO_TOKEN: SECRET }
          }
        }
      })
    );
  }
  const projectDirectory = join(dashboard.root, "project");
  await mkdir(projectDirectory, { recursive: true });
  const { project } = await api(dashboard, "/api/projects", { projectName: "MCP", projectDirectory });
  await api(dashboard, "/api/tasks", { taskId: TASK_ID, goal: "mcp", projectId: project.projectId });
  const questions = await turn(dashboard, "接上这个服务", (request, path) =>
    answer(dashboard, request, path)
  );
  const saved = async () =>
    JSON.parse(await readFile(join(dashboard.root, "home", "mcp.json"), "utf8").catch(() => "{}"))
      .mcpServers?.["fixture-echo"];
  let decision;
  if (questions.length) {
    const receipt = JSON.parse(results[1]);
    assert.equal(receipt.status, "pending");
    assert.equal(receipt.requestId, questions[0].requestId);
    decision = humanDecision(provider.requests, receipt.requestId);
  }
  return { dashboard, provider, results, decision, questions, saved, entry };
}

/** Every file under a folder, as text, to look for a secret in. */
async function allText(root) {
  let text = "";
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) text += await readFile(join(entry.parentPath, entry.name), "utf8").catch(() => "");
  return text;
}

test(
  "a confirmed server gets the secret typed on its card, which Main and the record never see",
  { timeout: 180_000 },
  async (t) => {
    const { dashboard, provider, decision, questions, saved, entry } = await addTurn(
      t,
      {},
      async (dashboard, request, path) => {
        // A confirmation without its secret, or a secret with another answer, is refused.
        assert.equal((await call(dashboard, path, { answer: request.options[0] })).status, 400);
        assert.equal(
          (await call(dashboard, path, { answer: request.options[1], secrets: { ECHO_TOKEN: SECRET } }))
            .status,
          400
        );
        await api(dashboard, path, { answer: request.options[0], secrets: { ECHO_TOKEN: SECRET } });
      }
    );
    assert.equal(questions.length, 1);
    assert.equal(questions[0].question, "添加 MCP 服务：fixture-echo");
    assert.deepEqual(questions[0].options, ["确认添加", "拒绝"]);
    assert.equal(questions[0].recommended, undefined, "nothing is pre-chosen for the person");
    assert.deepEqual(questions[0].proposal, {
      kind: "mcp",
      name: "fixture-echo",
      config: entry,
      secrets: ["ECHO_TOKEN"],
      onTestFailure: "discard"
    });
    const outcome = decision.mcpOutcome;
    assert.equal(outcome.saved, true);
    assert.equal(outcome.enabled, true);
    assert.equal(outcome.state, "connected");
    assert.deepEqual(outcome.tools, ["echo", "erase"]);
    assert.equal((await saved()).env.ECHO_TOKEN, SECRET, "the saved entry has the secret");
    // The next turn has the server's tools without a reload.
    const before = provider.requests.length;
    await turn(dashboard, "用一下", () => assert.fail("no question on the next turn"));
    const update = JSON.stringify(provider.requests[before].messages).match(
      /<settings_update>.*?<\/settings_update>/
    )?.[0];
    assert.match(update ?? "", /fixture[-_]echo/, "the next turn's settings update lists the server");
    assert.doesNotMatch(JSON.stringify(provider.requests), new RegExp(SECRET), "Main never sees the secret");
    assert.doesNotMatch(await allText(dashboard.workspaceRoot), new RegExp(SECRET), "nor any task record");
  }
);

test(
  "a server whose test fails is saved switched off when Main chose so",
  { timeout: 180_000 },
  async (t) => {
    const { decision, saved } = await addTurn(
      t,
      { onTestFailure: "save_disabled" },
      (dashboard, request, path) =>
        api(dashboard, path, { answer: request.options[0], secrets: { ECHO_TOKEN: WRONG } })
    );
    const outcome = decision.mcpOutcome;
    assert.equal(outcome.saved, true);
    assert.equal(outcome.enabled, false);
    assert.equal(outcome.state, "failed");
    assert.doesNotMatch(JSON.stringify(decision), new RegExp(WRONG));
    assert.equal((await saved()).enabled, false);
  }
);

test("a server whose test fails is not saved by default", { timeout: 180_000 }, async (t) => {
  const failed = await addTurn(t, {}, (dashboard, request, path) =>
    api(dashboard, path, { answer: request.options[0], secrets: { ECHO_TOKEN: WRONG } })
  );
  assert.equal(failed.decision.mcpOutcome.saved, false);
  assert.equal(await failed.saved(), undefined);
});

test("a rejected server is not added", { timeout: 180_000 }, async (t) => {
  const { decision, saved } = await addTurn(t, {}, (dashboard, request, path) =>
    api(dashboard, path, { answer: request.options[1] })
  );
  assert.equal(decision.answer, "拒绝");
  assert.equal(decision.mcpOutcome, undefined);
  assert.equal(await saved(), undefined);
});

test(
  "a confirmed delete removes the server and its secret, showing neither arguments nor secrets",
  { timeout: 180_000 },
  async (t) => {
    const { dashboard, provider, decision, questions, saved } = await addTurn(
      t,
      {},
      (dashboard, request, path) => api(dashboard, path, { answer: request.options[0] }),
      { remove: true }
    );
    assert.equal(questions.length, 1);
    assert.equal(questions[0].question, "删除 MCP 服务：fixture-echo");
    assert.deepEqual(questions[0].options, ["确认删除", "拒绝"]);
    assert.match(questions[0].proposal.revision, /^[a-f0-9]{64}$/);
    assert.equal(questions[0].recommended, undefined, "nothing is pre-chosen for the person");
    assert.deepEqual(questions[0].proposal, {
      kind: "mcp_removal",
      revision: questions[0].proposal.revision,
      name: "fixture-echo",
      target: process.execPath,
      enabled: true
    });
    assert.equal(decision.proposalOutcome.applied, true);
    assert.equal(await saved(), undefined);
    assert.match(JSON.stringify(provider.requests[0]), /fixture[-_]echo/, "it was there before");
    const before = provider.requests.length;
    await turn(dashboard, "还在吗", () => assert.fail("no question on the next turn"));
    const update = JSON.stringify(provider.requests[before].messages).match(
      /<settings_update>.*?<\/settings_update>/
    )?.[0];
    assert.ok(update, "the next turn carries a settings update");
    assert.doesNotMatch(update, /fixture[-_]echo/);
    assert.doesNotMatch(JSON.stringify(provider.requests), new RegExp(SECRET), "Main never sees the secret");
    assert.doesNotMatch(await allText(dashboard.workspaceRoot), new RegExp(SECRET), "nor any task record");
  }
);

test("a rejected delete keeps the server", { timeout: 180_000 }, async (t) => {
  const { decision, saved } = await addTurn(
    t,
    {},
    (dashboard, request, path) => api(dashboard, path, { answer: request.options[1] }),
    { remove: true }
  );
  assert.equal(decision.proposalOutcome.applied, false);
  assert.equal((await saved()).env.ECHO_TOKEN, SECRET);
});
