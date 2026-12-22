import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { handleNodeRequest } from "../dist/src/dashboard/node-routes.js";
import { HumanRequestStore } from "../dist/src/runtime/human.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

// One real backend with a real Main and a local model that follows the last thing it was told.
let dashboard, model;
/** Ends the answers held back by a message that says 慢慢来. */
let release = Promise.withResolvers();

/** A message's own text, without the state the runtime adds for the model. */
const said = (message) =>
  (typeof message.content === "string"
    ? message.content
    : (message.content ?? []).map((part) => part.text ?? "").join("\n")
  )
    .replace(/<formicand_main_context>[\s\S]*?<\/formicand_main_context>/g, "")
    .trim();
const lastSaid = (messages) => messages.map(said).findLast(Boolean) ?? "";

before(async () => {
  model = await modelProtocolFixture("openai-completions", async (body) => {
    const last = lastSaid(body.messages);
    if (/human\.answer/.test(last)) return { text: `收到答复：${/红色/.test(last) ? "红色" : "没看到"}` };
    if (/"status":"pending"/.test(last)) return { text: "先做别的，等你答复" };
    if (/问一下颜色/.test(last))
      return {
        name: "askhuman",
        arguments: { questions: [{ question: "用什么颜色？", required: true, options: ["红色", "蓝色"] }] }
      };
    if (/慢慢来/.test(last)) await release.promise;
    if (/钥匙过期/.test(last)) return { status: 401, error: { message: "Your API key has expired." } };
    return { text: `做完了：${last.split("\n").at(-1)}` };
  });
  dashboard = await startDashboard({
    modelEndpoint: new URL(model.baseUrl).origin,
    model: "protocol-fixture"
  });
});
after(async () => {
  release.resolve();
  await dashboard?.stop();
  await model?.close();
});

async function call(path, body, base = dashboard.base) {
  const response = await fixtureFetch(`${base}${path}`, {
    ...(body === undefined
      ? {}
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000)
  });
  return { status: response.status, body: await response.json() };
}
const node = (path, body) => call(`/api/node/jobs${path}`, body);

function job(message, more = {}) {
  return { id: randomUUID(), projectId: dashboard.projectId, title: "派来的活", message, ...more };
}
async function started(message) {
  const sent = job(message);
  const answer = await node("", sent);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return sent;
}
/** The job once it is in this state. */
async function reaches(id, state) {
  let seen;
  for (let tries = 0; tries < 600; tries += 1) {
    seen = (await node(`/${id}`)).body;
    if (seen.state === state) return seen;
    await delay(50);
  }
  throw new Error(`${id} did not become ${state}: ${JSON.stringify(seen)}`);
}
const conversations = async () =>
  (await call("/api/tasks")).body.projects.flatMap((project) => project.tasks);

test("a job sent several times is one conversation, marked as Queen's, that starts at once", async () => {
  const sent = job("修一下导出");
  const answers = await Promise.all([node("", sent), node("", sent), node("", sent)]);
  assert.deepEqual(
    answers.map((answer) => answer.status),
    [200, 200, 200]
  );
  const done = await reaches(sent.id, "done");
  assert.equal(done.reply, "做完了：修一下导出");
  assert.equal(done.title, "派来的活");
  assert.equal(done.projectId, dashboard.projectId);
  // Sent once more after it is finished, as when only the answer was lost.
  assert.equal((await node("", sent)).body.state, "done");
  const tasks = (await conversations()).filter((task) => task.taskId.includes(sent.id));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].dispatchedBy, "queen");
  assert.equal(
    model.requests.filter(({ body }) => JSON.stringify(body.messages).includes("修一下导出")).length,
    1
  );
  const elsewhere = await node("", { ...sent, projectId: "project_other" });
  assert.equal(elsewhere.status, 409);
});

test("a message goes on with the same conversation, and once however often it is sent", async () => {
  const { id } = await started("先看看");
  await reaches(id, "done");
  const messageId = randomUUID();
  for (let times = 0; times < 2; times += 1) {
    const answer = await node(`/${id}/message`, { messageId, message: "可以合入" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    await reaches(id, "done");
  }
  assert.equal((await node(`/${id}`)).body.reply, "做完了：可以合入");
  assert.equal(model.requests.filter(({ body }) => lastSaid(body.messages).includes("可以合入")).length, 1);
});

test("a question reaches Queen and her answer goes back, but a change to confirm is the owner's", async () => {
  const { id } = await started("问一下颜色");
  const asking = await reaches(id, "asking");
  assert.equal(asking.questions.length, 1);
  assert.deepEqual(asking.questions[0].parts[0].options, ["红色", "蓝色"]);
  assert.equal(asking.questions[0].ownerOnly, undefined);

  const task = (await conversations()).find((entry) => entry.taskId.includes(id));
  const human = new HumanRequestStore(join(dashboard.workspaceRoot));
  const proposal = await human.create({
    taskId: task.taskId,
    runId: task.activeRunId,
    question: "添加 MCP 服务器 gh？",
    context: "gh-mcp --token",
    options: ["确认添加", "拒绝"],
    delivery: "inbox",
    proposal: {
      kind: "mcp",
      name: "gh",
      config: { command: "gh-mcp" },
      secrets: [],
      onTestFailure: "discard"
    }
  });
  const both = (await node(`/${id}`)).body.questions;
  assert.deepEqual(both.find((question) => question.ownerOnly)?.parts, [
    { question: "添加 MCP 服务器 gh？" }
  ]);
  const refused = await node(`/${id}/answer/${proposal.requestId}`, { answers: ["确认添加"] });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "owner_only");
  assert.equal((await human.read(task.taskId, proposal.requestId)).status, "pending");
  await human.cancel(task.taskId, proposal.requestId);

  const question = asking.questions[0].id;
  assert.equal((await node(`/${id}/answer/${question}`, { answers: [null] })).status, 400);
  assert.equal((await node(`/${id}/answer/human_none`, { answers: ["红色"] })).status, 404);
  assert.equal((await node(`/${id}/answer/${question}`, { answers: ["红色"] })).status, 200);
  assert.equal((await reaches(id, "done")).reply, "收到答复：红色");
});

test("stopping ends the turn or drops the open question, and a message starts it again", async () => {
  const slow = await started("慢慢来");
  await reaches(slow.id, "working");
  assert.equal((await node(`/${slow.id}/stop`, {})).status, 200);
  await reaches(slow.id, "stopped");
  assert.equal((await node(`/${slow.id}/stop`, {})).body.state, "stopped");
  release.resolve();
  release = Promise.withResolvers();
  await node(`/${slow.id}/message`, { messageId: randomUUID(), message: "接着做" });
  assert.equal((await reaches(slow.id, "done")).reply, "做完了：接着做");

  const asking = await started("问一下颜色");
  await reaches(asking.id, "asking");
  await delay(500);
  await node(`/${asking.id}/stop`, {});
  assert.equal((await reaches(asking.id, "stopped")).questions, undefined);
});

test("a message during a turn joins it", async () => {
  const { id } = await started("慢慢来");
  await reaches(id, "working");
  const run = async () => (await conversations()).find((task) => task.taskId.includes(id)).activeRunId;
  const before = await run();
  assert.equal(
    (await node(`/${id}/message`, { messageId: randomUUID(), message: "顺便改标题" })).status,
    200
  );
  release.resolve();
  release = Promise.withResolvers();
  await reaches(id, "done");
  assert.match(lastSaid(model.requests.at(-1).body.messages), /顺便改标题/);
  assert.equal(await run(), before);
});

test("a job that cannot go on says why", async () => {
  const { id } = await started("钥匙过期");
  assert.match((await reaches(id, "failed")).error, /expired/);
});

test("only Queen's own jobs are within reach, and only under her name", async () => {
  const id = randomUUID();
  await call("/api/tasks", { taskId: `queen-${id}`, goal: "我自己的会话", projectId: dashboard.projectId });
  assert.equal((await node(`/${id}`)).status, 404);
  assert.equal((await node(`/${id}/stop`, {})).status, 404);
  assert.equal((await node(`/${id}/message`, { message: "你好" })).status, 404);
  assert.deepEqual((await node(`?id=${id}`)).body, { jobs: [] });
  assert.notEqual((await node("", job("占用这个编号", { id }))).status, 200);
  for (const bad of [
    { id: undefined },
    { id: "../../x" },
    { title: "" },
    { message: " " },
    { title: "两\n行" }
  ])
    assert.equal((await node("", job("要做的事", bad))).status, 400, JSON.stringify(bad));
  assert.equal((await node("/x/y")).status, 404);
  await assert.rejects(
    handleNodeRequest({ method: "GET" }, {}, new URL("http://127.0.0.1/api/node/jobs"), {
      access: { isRunRequest: () => true }
    }),
    { status: 403 }
  );
});

test("a job this computer cannot start leaves no empty conversation", async (t) => {
  const bare = await startDashboard();
  t.after(() => bare.stop());
  const refused = await call("/api/node/jobs", job("做不了", { projectId: bare.projectId }), bare.base);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /模型 API 未配置/);
  const { projects } = (await call("/api/tasks", undefined, bare.base)).body;
  assert.deepEqual(
    projects.flatMap((project) => project.tasks),
    []
  );
});
