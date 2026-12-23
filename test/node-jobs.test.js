import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FileCommandRunner } from "../dist/src/dashboard/management-commands.js";
import { createNodeJobs } from "../dist/src/dashboard/node-jobs.js";
import { handleNodeRequest } from "../dist/src/dashboard/node-routes.js";
import { HumanRequestStore } from "../dist/src/runtime/human.js";
import { readSleep, writeSleep } from "../dist/src/runtime/main-sleep.js";
import { InboxStore } from "../dist/src/runtime/scheduler.js";
import { listJobs } from "../dist/src/tools/jobs.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { killFixtureMain } from "./fixtures/main-processes.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

// One real backend with a real Main and a local model that follows the last thing it was told.
let dashboard, model;
/** Holds back the answers to 慢慢来 and 先交差. */
let release = Promise.withResolvers();
/** Lets them go until the job is in this state. */
async function letGo(id, state) {
  release.resolve();
  const job = await reaches(id, state);
  release = Promise.withResolvers();
  return job;
}

/** A message's own text, without the state the runtime adds for the model. */
const said = (message) =>
  (typeof message.content === "string"
    ? message.content
    : (message.content ?? []).map((part) => part.text ?? "").join("\n")
  )
    .replace(/<formicand_main_context>[\s\S]*?<\/formicand_main_context>/g, "")
    .trim();
const lastSaid = (messages) => messages.map(said).findLast(Boolean) ?? "";

/** What the person last asked, and how many tools have answered since. */
function toolsUsed(messages) {
  const at = messages.findLastIndex((message) => message.role === "user" && said(message));
  return {
    asked: at < 0 ? "" : said(messages[at]),
    used: messages.slice(at + 1).filter((message) => message.role === "tool").length
  };
}
const BACKGROUND = [
  ["enable_tools", { groups: ["jobs"] }],
  ["start_job", { command: `"${process.execPath}" -e "setTimeout(() => {}, 120000)"` }]
].map(([name, args], step) => ({ name, arguments: args, callId: `background-${step}` }));

before(async () => {
  model = await modelProtocolFixture("openai-completions", async (body) => {
    const last = lastSaid(body.messages);
    if (/human\.answer/.test(last)) return { text: `收到答复：${/红色/.test(last) ? "红色" : "没看到"}` };
    const step = toolsUsed(body.messages);
    if (/问一下颜色/.test(step.asked) && step.used) return { text: "先做别的，等你答复" };
    if (/问一下颜色/.test(step.asked))
      return {
        name: "askhuman",
        arguments: { questions: [{ question: "用什么颜色？", required: true, options: ["红色", "蓝色"] }] }
      };
    if (/慢慢来/.test(last)) await release.promise;
    if (/后台跑着/.test(step.asked) && step.used < BACKGROUND.length) return BACKGROUND[step.used];
    if (/先交差/.test(step.asked)) {
      if (step.used === 0) return { name: "finish_task", arguments: { summary: "交差" } };
      await release.promise;
      return { text: "总结写完了" };
    }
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
const none = () => Promise.resolve(undefined);
/** Nothing waits for a slot. */
const mainCapacity = { waiting: none, waitingFor: none, cancelTask: none, cancelRequest: none };
/** The jobs of one conversation, without a backend around them. */
async function jobsOf(root, id, ports) {
  const { taskId } = ports.task;
  const path = join(root, "node-jobs.json");
  const record = { projectId: "p", title: "派来的活", at: "", taskId };
  await writeFile(path, JSON.stringify({ version: 1, jobs: { [id]: record }, residents: [] }));
  return createNodeJobs({
    path,
    locateTask: () => Promise.resolve({ task: ports.task, workspaceRoot: root, projectId: "p" }),
    mainProcessRunning: () => true,
    mainCapacity,
    ...ports
  });
}

function job(message, more = {}) {
  return { id: randomUUID(), projectId: dashboard.projectId, title: "派来的活", message, ...more };
}
async function started(message, more) {
  const sent = job(message, more);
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
async function until(check) {
  for (let tries = 0; tries < 600; tries += 1) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(`timed out: ${check}`);
}
const board = async (root = dashboard.root) =>
  JSON.parse(await readFile(join(root, "node-jobs.json"), "utf8"));
/** The conversation a job is in. */
const conversation = async (id) => {
  const { taskId } = (await board()).jobs[id];
  return (await conversations()).find((task) => task.taskId === taskId);
};
/** Main has said what it could; what it asked or started may still be open. */
const turnEnds = async (id) => {
  const { taskId } = await conversation(id);
  await until(async () => !(await call(`/api/tasks/${taskId}`)).body.runtime.active);
};
const mainDirectory = (task, root = dashboard.workspaceRoot) =>
  join(root, task.taskId, "runs", task.activeRunId, "agents", "main");
/** Ends the conversation's Main process, as an idle one ends by itself. */
async function endMain(task) {
  const record = JSON.parse(await readFile(join(mainDirectory(task), "process.json"), "utf8"));
  // One that only waited for an answer may just have left.
  await killFixtureMain(record).catch((error) => {
    if (error.code !== "ESRCH") throw error;
  });
  await until(async () => !(await call(`/api/tasks/${task.taskId}`)).body.runtime.mainRunning);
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
  const tasks = await conversations();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].dispatchedBy, "queen");
  assert.equal(tasks[0].title, "派来的活");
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
  await turnEnds(id);
  assert.equal(asking.questions.length, 1);
  assert.deepEqual(asking.questions[0].parts[0].options, ["红色", "蓝色"]);
  assert.equal(asking.questions[0].ownerOnly, undefined);

  const task = await conversation(id);
  const human = new HumanRequestStore(dashboard.workspaceRoot);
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
  await node(`/${slow.id}/message`, { messageId: randomUUID(), message: "接着做" });
  assert.equal((await reaches(slow.id, "done")).reply, "做完了：接着做");

  const asking = await started("问一下颜色");
  await reaches(asking.id, "asking");
  await turnEnds(asking.id);
  await node(`/${asking.id}/stop`, {});
  assert.equal((await reaches(asking.id, "stopped")).questions, undefined);
});

test("stopping also ends background commands and a set wake, and nothing wakes it again", async () => {
  const { id } = await started("后台跑着");
  const task = await conversation(id);
  const jobs = join(mainDirectory(task), "jobs");
  await until(async () => (await listJobs({ directory: jobs })).length === 1);
  await turnEnds(id);
  assert.equal((await node(`/${id}`)).body.state, "working");
  const at = new Date();
  await writeSleep(dashboard.workspaceRoot, task.taskId, {
    runId: task.activeRunId,
    reason: "等构建",
    parkedAt: at.toISOString(),
    wakeAt: new Date(at.getTime() + 3_600_000).toISOString()
  });
  const asked = model.requests.length;
  assert.equal((await node(`/${id}/stop`, {})).body.state, "stopped");
  assert.equal((await listJobs({ directory: jobs }))[0].state, "exited");
  assert.equal(await readSleep(dashboard.workspaceRoot, task.taskId), undefined);
  await delay(2_000);
  assert.equal(model.requests.length, asked);
  assert.equal((await node(`/${id}`)).body.state, "stopped");
  // What was stopped is told with the next message.
  await node(`/${id}/message`, { messageId: randomUUID(), message: "接着做" });
  await reaches(id, "done");
  assert.match(JSON.stringify(model.requests.at(-1).body.messages), /stoppedBy/);
});

test("what was added just before a stop waits for the next message", async () => {
  const before = model.requests.length;
  const { id } = await started("慢慢来");
  // Added any earlier, it would be part of what is asked first, and answered at once.
  await until(() => model.requests.length > before);
  await node(`/${id}/message`, { messageId: randomUUID(), message: "顺便改标题" });
  const inbox = new InboxStore(join(mainDirectory(await conversation(id)), "inbox-store.json"));
  await until(async () => (await inbox.list("main")).at(-1).state === "leased");
  await node(`/${id}/stop`, {});
  await letGo(id, "stopped");
  await node(`/${id}/message`, { messageId: randomUUID(), message: "接着做" });
  await reaches(id, "done");
  assert.match(JSON.stringify(model.requests.at(-1).body.messages), /顺便改标题/);
});

test("a stopped job's Main still leaves when it has nothing to do", async (t) => {
  const brief = await startDashboard({
    modelEndpoint: new URL(model.baseUrl).origin,
    model: "protocol-fixture",
    env: { FORMICAND_MAIN_IDLE_TIMEOUT_MS: "1500" }
  });
  t.after(() => brief.stop());
  const sent = job("后台跑着", { projectId: brief.projectId });
  await call("/api/node/jobs", sent, brief.base);
  const detail = async () => (await call(`/api/tasks/queen-${sent.id}`, undefined, brief.base)).body;
  await until(async () => {
    const { jobs, runtime } = await detail();
    return jobs.length === 1 && !runtime.active;
  });
  assert.equal((await call(`/api/node/jobs/${sent.id}/stop`, {}, brief.base)).body.state, "stopped");
  await until(async () => !(await detail()).runtime.mainRunning);
  assert.equal((await call(`/api/node/jobs/${sent.id}`, undefined, brief.base)).body.state, "stopped");
});

test("a job is not done before its answer is written", async () => {
  const { id } = await started("先交差");
  await until(async () => (await conversation(id)).status === "completed");
  assert.equal((await node(`/${id}`)).body.state, "working");
  assert.equal((await letGo(id, "done")).reply, "总结写完了");
});

test("messages that arrive while Main is starting are all taken", async () => {
  const { id } = await started("先看看");
  await reaches(id, "done");
  await endMain(await conversation(id));
  const sent = ["第一句", "第二句", "第三句"];
  const answers = await Promise.all(
    sent.map((message) => node(`/${id}/message`, { messageId: randomUUID(), message }))
  );
  assert.deepEqual(
    answers.map((answer) => answer.status),
    [200, 200, 200],
    JSON.stringify(answers)
  );
  await until(() => {
    const seen = JSON.stringify(model.requests.at(-1).body.messages);
    return sent.every((message) => seen.includes(message));
  });
  await reaches(id, "done");
});

test("a job whose start was cut short begins when it is sent again", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "fnj-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { project } = (await call("/api/projects", { projectName: "单独的", projectDirectory: directory }))
    .body;
  const sent = await started("慢慢来", { projectId: project.projectId });
  await reaches(sent.id, "working");
  await node(`/${sent.id}/stop`, {});
  await reaches(sent.id, "stopped");
  const task = await conversation(sent.id);
  await endMain(task);
  // As the backend leaves it when it goes away before handing the message over.
  await rm(join(mainDirectory(task), "inbox-store.json"));
  await rm(join(dashboard.workspaceRoot, task.taskId, "sessions"), { recursive: true });
  assert.equal((await node("", sent)).status, 200);
  assert.equal((await letGo(sent.id, "done")).reply, "做完了：慢慢来");
  assert.equal((await conversations()).filter((entry) => entry.projectId === project.projectId).length, 1);
});

test("a conversation paused at the computer is continued only there", async () => {
  const { id } = await started("慢慢来");
  await reaches(id, "working");
  const { taskId } = await conversation(id);
  assert.equal((await call(`/api/tasks/${taskId}/action`, { action: "pause" })).status, 200);
  const refused = await node(`/${id}/message`, { messageId: randomUUID(), message: "继续" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "job_paused");
  // Nor may a stop drop the pause that has not taken effect yet.
  assert.equal((await node(`/${id}/stop`, {})).body.code, "job_paused");
  await letGo(id, "stopped");
  assert.equal((await conversation(id)).status, "paused");
});

test("the first answer to a question stands, and sending it again is no conflict", async () => {
  const { id } = await started("问一下颜色");
  const question = (await reaches(id, "asking")).questions[0].id;
  await turnEnds(id);
  const { taskId } = await conversation(id);
  assert.equal(
    (await call(`/api/tasks/${taskId}/human/${question}/answer`, { parts: ["蓝色"] })).status,
    200
  );
  const late = await node(`/${id}/answer/${question}`, { answers: ["红色"] });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, "already_answered");
  assert.match(late.body.error, /蓝色/);
  assert.equal((await node(`/${id}/answer/${question}`, { answers: ["蓝色"] })).status, 200);
  await reaches(id, "done");
});

test("a project taken off the list gets no work, and damaged records hide no other job", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "fnj-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { project } = (await call("/api/projects", { projectName: "旧项目", projectDirectory: directory }))
    .body;
  const old = job("看看", { projectId: project.projectId });
  const asking = job("问一下颜色", { projectId: project.projectId });
  await Promise.all([node("", old), node("", asking)]);
  await reaches(old.id, "done");
  const question = (await reaches(asking.id, "asking")).questions[0].id;
  await turnEnds(asking.id);
  const archived = await call(`/api/projects/${project.projectId}/archive`, {});
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(
    (await node("", job("再看看", { projectId: project.projectId }))).body.code,
    "project_missing"
  );
  const more = await node(`/${old.id}/message`, { messageId: randomUUID(), message: "再看看" });
  assert.equal(more.body.code, "project_missing");
  const late = await node(`/${asking.id}/answer/${question}`, { answers: ["红色"] });
  assert.equal(late.body.code, "project_missing");

  const [good, bad] = [await started("好的"), await started("问一下颜色")];
  await reaches(good.id, "done");
  await reaches(bad.id, "asking");
  await turnEnds(bad.id);
  await node(`/${bad.id}/stop`, {});
  await reaches(bad.id, "stopped");
  const task = await conversation(bad.id);
  await endMain(task);
  await writeFile(join(mainDirectory(task), "inbox-store.json"), "{");
  const { jobs } = (await node(`?id=${good.id}&id=${bad.id}`)).body;
  assert.deepEqual(
    jobs.map((entry) => entry.state),
    ["done", "unknown"]
  );
});

test("a message Main has just picked up counts as work under way", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fnj-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = { taskId: "queen-lease-test", activeRunId: "run", dispatchedBy: "queen", updatedAt: "" };
  const jobs = await jobsOf(root, "lease-test", { task, mainTurnActive: () => Promise.resolve(false) });
  const state = async (status) => {
    task.status = status;
    return (await jobs.list(["lease-test"]))[0].state;
  };
  assert.equal(await state("waiting"), "stopped");
  assert.equal(await state("completed"), "done");
  const inbox = new InboxStore(join(mainDirectory(task, root), "inbox-store.json"));
  await inbox.enqueue({
    messageId: "m",
    recipientAgentId: "main",
    kind: "human_command",
    eventId: "e",
    priority: 1,
    state: "ready",
    payload: { type: "human.message", message: "x" },
    createdAt: new Date().toISOString()
  });
  await inbox.leaseMessage("main", "m", 60_000, "reader");
  assert.equal(await state("waiting"), "working");
  assert.equal(await state("completed"), "working");
  // Left over from a turn that was stopped: nothing will take it up by itself.
  task.completion = { signal: "interrupted" };
  assert.equal(await state("waiting"), "stopped");
  await inbox.consume("m");
  assert.equal(await state("completed"), "done");
});

test("a stop cleans up only once the turn has ended, and lets go of its windows", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fnj-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = {
    taskId: "queen-stop-test",
    activeRunId: "run",
    dispatchedBy: "queen",
    status: "waiting",
    updatedAt: ""
  };
  const released = [];
  let checks = 0;
  const jobs = await jobsOf(root, "stop-test", {
    task,
    stopTask: () => Promise.resolve({ stopped: true }),
    computer: { finishTask: (taskId) => released.push(taskId) },
    // The turn sets itself a wake as its last act.
    async mainTurnActive() {
      checks += 1;
      if (checks === 2) {
        const at = new Date().toISOString();
        await writeSleep(root, task.taskId, { runId: "run", reason: "等", parkedAt: at, wakeAt: at });
      }
      return checks < 3;
    }
  });
  assert.equal((await jobs.stop("stop-test")).state, "stopped");
  assert.equal(await readSleep(root, task.taskId), undefined);
  assert.deepEqual(released, [task.taskId]);
});

test("a message counts as there only once it has started something", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-node-jobs-said-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = { taskId: "queen-said", activeRunId: "run", dispatchedBy: "queen", status: "completed" };
  const id = randomUUID();
  let starts;
  const jobs = await jobsOf(root, id, {
    task,
    commands: new FileCommandRunner(join(root, "operations")),
    listProjects: () => Promise.resolve([{ projectId: "p" }]),
    mainTurnActive: () => Promise.resolve(false),
    mainProcessRunning: () => false,
    launchMainRun: () => starts(),
    events: { task: () => {} },
    taskListItem: () => Promise.resolve({ taskId: task.taskId, projectId: "p" })
  });
  const heard = async () => (await jobs.read(id)).messageId;
  const send = (messageId) => jobs.message(id, { messageId, message: "再改一点" });
  starts = () => Promise.reject(new Error("起不来"));
  await assert.rejects(send(randomUUID()), /起不来/);
  assert.equal(await heard(), undefined);

  const messageId = randomUUID();
  let before = "not asked";
  starts = async () => {
    before = await heard();
  };
  await send(messageId);
  assert.equal(before, undefined);
  assert.equal(await heard(), messageId);
});

test("a message during a turn joins it", async () => {
  const { id } = await started("慢慢来");
  await reaches(id, "working");
  const run = async () => (await conversation(id)).activeRunId;
  const before = await run();
  assert.equal(
    (await node(`/${id}/message`, { messageId: randomUUID(), message: "顺便改标题" })).status,
    200
  );
  await letGo(id, "done");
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

test("jobs beyond what this computer may run wait in line, and its own conversations do not", async (t) => {
  const line = await startDashboard({
    modelEndpoint: new URL(model.baseUrl).origin,
    model: "protocol-fixture",
    config: { mainCapacity: { resident: 1, continuation: 0 } }
  });
  t.after(() => line.stop());
  const at = (path, body) => call(`/api/node/jobs${path}`, body, line.base);
  const seen = async (id) => (await at(`/${id}`)).body;
  const becomes = (id, state) => until(async () => (await seen(id)).state === state);
  const send = async (message) => {
    const sent = job(message, { projectId: line.projectId });
    return { ...sent, answer: (await at("", sent)).body };
  };

  const first = await send("慢慢来");
  await becomes(first.id, "working");
  const second = await send("排第一");
  const third = await send("排第二");
  assert.deepEqual([second.answer.state, second.answer.position], ["queued", 1]);
  assert.deepEqual([third.answer.state, third.answer.position], ["queued", 2]);
  const { answer: _, ...again } = second;
  assert.deepEqual((await at("", again)).body.position, 1);
  const early = await at(`/${second.id}/message`, { messageId: randomUUID(), message: "再加一条" });
  assert.equal(early.body.code, "job_queued");

  // The person at this computer is not held up by what Queen sent.
  const own = await call("/api/tasks", { projectId: line.projectId, goal: "我自己的" }, line.base);
  const run = await call(`/api/tasks/${own.body.taskId}/run`, { prompt: "我自己的" }, line.base);
  assert.equal(run.body.status, "running", JSON.stringify(run.body));

  // Stopped in line, it never starts.
  assert.equal((await at(`/${second.id}/stop`, {})).body.state, "stopped");
  assert.equal((await seen(third.id)).position, 1);
  const late = await at(`/${second.id}/message`, { messageId: randomUUID(), message: "接着做" });
  assert.equal(late.body.code, "job_not_started");

  release.resolve();
  await becomes(first.id, "done");
  release = Promise.withResolvers();
  await becomes(third.id, "done");
  assert.equal((await seen(third.id)).reply, "做完了：排第二");

  // Without slots of their own, follow-ups wait in the same line, once however often they are sent.
  const busy = await send("慢慢来");
  await becomes(busy.id, "working");
  const more = { messageId: randomUUID(), message: "可以合入了" };
  for (let times = 0; times < 2; times += 1)
    assert.equal((await at(`/${third.id}/message`, more)).body.state, "queued");
  release.resolve();
  await becomes(third.id, "done");
  release = Promise.withResolvers();
  assert.equal((await seen(third.id)).reply, "做完了：可以合入了");

  const { running, queued } = (await call("/api/main-capacity", undefined, line.base)).body;
  assert.deepEqual([running, queued], [[], []]);
  const asked = model.requests.map(({ body }) => lastSaid(body.messages));
  assert.equal(asked.filter((text) => text.includes("排第一")).length, 0);
  assert.equal(asked.filter((text) => text.includes("可以合入了")).length, 1);
});
