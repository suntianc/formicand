import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

// Real backends with real Mains, and a local model that follows the last thing it was told:
// 问 asks a question, 等 answers once it is let go, 改 leaves a draft, anything else is done at once.
let model;
/** Holds back the answers to what waits, by its name. */
const held = new Map();
const holding = (name) => held.get(name) ?? held.set(name, Promise.withResolvers()).get(name);
const letGo = (name) => holding(name).resolve();
const git = promisify(execFile);
const DRAFT = [
  { name: "enable_tools", arguments: { groups: ["project_development"] }, callId: "draft-1" },
  { name: "project_development", arguments: { action: "direct" }, callId: "draft-2" }
];

/** A message's own text, without the state the runtime adds for the model. */
const said = (message) =>
  (typeof message.content === "string"
    ? message.content
    : (message.content ?? []).map((part) => part.text ?? "").join("\n")
  )
    .replace(/<formicand_main_context>[\s\S]*?<\/formicand_main_context>/g, "")
    .trim();

before(async () => {
  model = await modelProtocolFixture("openai-completions", async ({ messages }) => {
    const texts = messages.map(said);
    const last = texts.findLast(Boolean) ?? "";
    if (/human\.answer/.test(last)) return { text: `按答复做完：${/红色/.test(last) ? "红色" : "没看到"}` };
    const at = messages.findLastIndex(({ role }, index) => role === "user" && texts[index]);
    const asked = texts[at] ?? "";
    const answered = messages.slice(at + 1).filter(({ role }) => role === "tool").length;
    if (asked.startsWith("问") && !answered)
      return {
        name: "askhuman",
        arguments: { questions: [{ question: `${asked}？`, required: true, options: ["红色", "蓝色"] }] }
      };
    if (asked.startsWith("问")) return { text: "等你答复" };
    if (asked.startsWith("改") && answered < DRAFT.length) return DRAFT[answered];
    if (last.startsWith("等")) await holding(last.split("\n")[0]).promise;
    return { text: `做完：${asked.split("\n").at(-1)}` };
  });
});
after(async () => {
  for (const { resolve } of held.values()) resolve();
  await model?.close();
});

/** One computer with this many slots, and what its Queen can do there. */
async function computer(t, mainCapacity) {
  const dashboard = await startDashboard({
    modelEndpoint: new URL(model.baseUrl).origin,
    model: "protocol-fixture",
    config: mainCapacity ? { mainCapacity } : {}
  });
  t.after(() => dashboard.stop());
  const call = async (path, body, method = body === undefined ? "GET" : "POST") => {
    const response = await fixtureFetch(`${dashboard.base}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000)
    });
    const answer = await response.json();
    assert.ok(response.ok, `${path}: ${JSON.stringify(answer)}`);
    return answer;
  };
  const read = (id) => call(`/api/node/jobs/${id}`);
  const until = async (check) => {
    let seen;
    for (let tries = 0; tries < 600; tries += 1) {
      seen = await check();
      if (seen === true) return;
      await delay(50);
    }
    throw new Error(`timed out: ${check} ${JSON.stringify(seen)}`);
  };
  const capacity = () => call("/api/main-capacity");
  return {
    dashboard,
    call,
    read,
    until,
    capacity,
    async send(message, projectId = dashboard.projectId) {
      const id = randomUUID();
      return { id, ...(await call("/api/node/jobs", { id, projectId, title: message, message })) };
    },
    say: (id, message) => call(`/api/node/jobs/${id}/message`, { messageId: randomUUID(), message }),
    async becomes(id, state) {
      let seen;
      await until(async () => (seen = await read(id)).state === state || seen);
      return seen;
    },
    /** The question's Main has left, and its slot with it. */
    rests: (id) =>
      until(async () => {
        const { taskId } = await place(dashboard, id);
        return !(await capacity()).running.some((slot) => slot.taskId === taskId);
      }),
    conversations: async () => (await call("/api/tasks")).projects.flatMap((project) => project.tasks),
    place: (id) => place(dashboard, id)
  };
}
/** Where a job is: its conversation, and the end it had there. */
const place = async ({ root }, id) =>
  JSON.parse(await readFile(join(root, "node-jobs.json"), "utf8")).jobs[id];

const requestWith = (text) =>
  model.requests.findLast(({ body }) =>
    said(body.messages.findLast((message) => said(message))).includes(text)
  ).body.messages;

test("a computer runs three new jobs and two that go on, unless it says otherwise", async (t) => {
  const { capacity } = await computer(t);
  assert.deepEqual((await capacity()).settings, { resident: 3, continuation: 2 });
});

test("one conversation takes one job after another, and each keeps its own end", async (t) => {
  const { send, becomes, read, conversations, place, say, capacity, until } = await computer(t);
  const first = await send("甲");
  await becomes(first.id, "done");
  // Its slot is given back a moment after its end shows.
  await until(async () => (await capacity()).running.length === 0);
  const second = await send("乙");
  assert.equal((await becomes(second.id, "done")).reply, "做完：乙");
  assert.equal((await place(first.id)).taskId, (await place(second.id)).taskId);
  const [only, ...others] = await conversations();
  assert.deepEqual(others, []);
  // It goes by what it is at now, and knows what came before.
  assert.equal(only.title, "乙");
  assert.match(JSON.stringify(requestWith("乙")), /做完：甲/);
  assert.equal((await read(first.id)).reply, "做完：甲");

  // Something more about the first goes on from its end, apart from the second.
  await say(first.id, "甲有个问题没修好");
  assert.equal((await becomes(first.id, "done")).reply, "做完：甲有个问题没修好");
  const asked = JSON.stringify(requestWith("甲有个问题没修好"));
  assert.match(asked, /做完：甲/);
  assert.doesNotMatch(asked, /乙/);
  assert.equal((await read(second.id)).reply, "做完：乙");
  assert.deepEqual((await conversations()).map((task) => task.title).sort(), ["乙", "甲"].sort());

  // The next new job is taken up where the last new one was, not there.
  const third = await send("丙");
  await becomes(third.id, "done");
  assert.equal((await place(third.id)).taskId, only.taskId);
  assert.equal((await read(first.id)).reply, "做完：甲有个问题没修好");
  assert.equal((await read(second.id)).reply, "做完：乙");
});

test("a job that asks gives up its slot, and goes on from its own copy once answered", async (t) => {
  const { send, call, becomes, rests, capacity, conversations, place, until } = await computer(t, {
    resident: 1,
    continuation: 1
  });
  const asking = await send("问颜色");
  const question = (await becomes(asking.id, "asking")).questions[0].id;
  await rests(asking.id);

  // The only resident slot is free for the next job, which knows of the one before.
  const next = await send("等下一件");
  assert.notEqual(next.state, "queued");
  await becomes(next.id, "working");
  await until(() => held.has("等下一件"));
  assert.notEqual((await place(next.id)).taskId, (await place(asking.id)).taskId);
  const history = JSON.stringify(requestWith("等下一件"));
  assert.match(history, /问颜色/);
  assert.match(history, /carried on in a conversation of its own/);
  assert.equal((await conversations()).length, 2);

  // The answer needs none of the resident's slots.
  await call(`/api/node/jobs/${asking.id}/answer/${question}`, { answers: ["红色"] });
  assert.equal((await becomes(asking.id, "done")).reply, "按答复做完：红色");
  const { running } = await capacity();
  assert.deepEqual(
    running.map((slot) => [slot.taskId, slot.kind]),
    [[(await place(next.id)).taskId, "regular"]]
  );
  letGo("等下一件");
  assert.equal((await becomes(next.id, "done")).reply, "做完：等下一件");
  // The resident goes on with it in the copy it made.
  const last = await send("丁");
  await becomes(last.id, "done");
  assert.equal((await place(last.id)).taskId, (await place(next.id)).taskId);
});

test("an answer in line when its job is stopped waits for what is said next", async (t) => {
  const { send, call, say, read, becomes, rests, until, place } = await computer(t, {
    resident: 1,
    continuation: 1
  });
  const asking = await send("问停活");
  const question = (await becomes(asking.id, "asking")).questions[0].id;
  await rests(asking.id);
  const other = await send("戊");
  await becomes(other.id, "done");
  await say(other.id, "等占着接续");
  await until(() => held.has("等占着接续"));
  await call(`/api/node/jobs/${asking.id}/answer/${question}`, { answers: ["红色"] });
  await call(`/api/node/jobs/${asking.id}/stop`, {});
  const asked = model.requests.length;
  letGo("等占着接续");
  await becomes(other.id, "done");
  await delay(1_500);
  assert.equal((await read(asking.id)).state, "stopped");
  assert.doesNotMatch(JSON.stringify(model.requests.slice(asked).map(({ body }) => body.messages)), /问停活/);

  // It has not been lost.
  assert.equal((await call(`/api/tasks/${(await place(asking.id)).taskId}`)).humanResumePending, true);
  await say(asking.id, "接着做停活");
  assert.equal((await becomes(asking.id, "done")).reply, "做完：接着做停活");
  assert.match(JSON.stringify(requestWith("接着做停活")), /红色/);
});

/** What was stopped stays so, and its page offers to go on with the answer. */
async function staysStopped(call, taskId, asked) {
  await delay(1_000);
  for (const { body } of model.requests.slice(asked))
    assert.doesNotMatch(body.messages.map(said).findLast(Boolean), /human\.answer/);
  assert.equal((await call(`/api/tasks/${taskId}`)).humanResumePending, true);
}

test("stopping at the computer takes an answer's turn out of line, until the person goes on with it", async (t) => {
  const { send, call, say, becomes, rests, until, place, capacity } = await computer(t, {
    resident: 1,
    continuation: 1
  });
  const waiting = await send("问在排队");
  const question = (await becomes(waiting.id, "asking")).questions[0].id;
  await rests(waiting.id);
  const other = await send("庚");
  await becomes(other.id, "done");
  await say(other.id, "等占着这一位");
  await until(() => held.has("等占着这一位"));
  await call(`/api/node/jobs/${waiting.id}/answer/${question}`, { answers: ["红色"] });
  assert.equal((await capacity()).queued.length, 1);
  const { taskId } = await place(waiting.id);
  const asked = model.requests.length;
  await call(`/api/tasks/${taskId}/action`, { action: "stop" });
  assert.deepEqual((await capacity()).queued, []);
  letGo("等占着这一位");
  await becomes(other.id, "done");
  await staysStopped(call, taskId, asked);
  await call(`/api/tasks/${taskId}/human/resume`, {});
  assert.equal((await becomes(waiting.id, "done")).reply, "按答复做完：红色");
});

test("a turn stopped as it takes an answer goes on in the same Main once the person says so", async (t) => {
  const { dashboard, send, call, say, becomes, rests, until, place, capacity } = await computer(t, {
    resident: 1,
    continuation: 1
  });
  const busy = await send("问先后");
  const question = (await becomes(busy.id, "asking")).questions[0].id;
  await rests(busy.id);
  // Something else is under way as the question is answered.
  await say(busy.id, "等着别的事");
  await until(() => held.has("等着别的事"));
  const { taskId } = await place(busy.id);
  await call(`/api/node/jobs/${busy.id}/answer/${question}`, { answers: ["红色"] });
  // Its Main has taken the answer, for the step that the stop then keeps from coming.
  const { task } = await call(`/api/tasks/${taskId}`);
  const inbox = join(
    dashboard.workspaceRoot,
    taskId,
    "runs",
    task.activeRunId,
    "agents/main/inbox-store.json"
  );
  await until(async () =>
    JSON.parse(await readFile(inbox, "utf8")).some(
      ({ payload, state }) => payload.type === "human.answer" && state === "leased"
    )
  );
  const asked = model.requests.length;
  await call(`/api/tasks/${taskId}/action`, { action: "stop" });
  await becomes(busy.id, "stopped");
  letGo("等着别的事");
  await staysStopped(call, taskId, asked);

  // Gone on with while the slot is taken, it waits, and can be stopped there as well.
  const other = await send("辛");
  await becomes(other.id, "done");
  await say(other.id, "等占着接续");
  await until(() => held.has("等占着接续"));
  await call(`/api/tasks/${taskId}/human/resume`, {});
  assert.equal((await capacity()).queued.length, 1);
  await call(`/api/tasks/${taskId}/action`, { action: "stop" });
  assert.deepEqual((await capacity()).queued, []);
  letGo("等占着接续");
  await becomes(other.id, "done");
  await staysStopped(call, taskId, asked);

  await call(`/api/tasks/${taskId}/human/resume`, {});
  assert.equal((await becomes(busy.id, "done")).reply, "按答复做完：红色");
});

test("a turn stops even where the slots cannot be read", async (t) => {
  const { dashboard, send, call, becomes, until, place } = await computer(t);
  const { id } = await send("等坏掉的名额");
  await until(() => held.has("等坏掉的名额"));
  const { taskId } = await place(id);
  const path = join(dashboard.root, "main-capacity", "state.json");
  const saved = await readFile(path, "utf8");
  await writeFile(path, "{");
  await call(`/api/tasks/${taskId}/action`, { action: "stop" });
  await writeFile(path, saved);
  await becomes(id, "stopped");
  letGo("等坏掉的名额");
});

test("a message that needs another process gets one, though the idle one gave its slot back", async (t) => {
  const { send, call, read, becomes, capacity, place, until } = await computer(t, {
    resident: 1,
    continuation: 1
  });
  const first = await send("己");
  await becomes(first.id, "done");
  await until(async () => (await capacity()).running.length === 0);
  const { taskId } = await place(first.id);
  await call(`/api/tasks/${taskId}/run`, {
    prompt: "换个档位",
    model: "protocol-fixture-2"
  });
  await until(async () => (await read(first.id)).reply === "做完：换个档位");
  await until(async () => (await capacity()).running.length === 0);
});

test("new jobs and follow-ups wait in separate lines", async (t) => {
  const { send, say, becomes, capacity, read } = await computer(t, { resident: 1, continuation: 1 });
  const done = await send("甲");
  await becomes(done.id, "done");
  const also = await send("乙");
  await becomes(also.id, "done");
  const busy = await send("等新活");
  await becomes(busy.id, "working");
  const inLine = await send("丙");
  assert.deepEqual([inLine.state, inLine.position], ["queued", 1]);

  // The full resident slot holds up no follow-up; a second one waits for the first, not for the new job.
  assert.equal((await say(done.id, "等返工")).state, "working");
  const second = await say(also.id, "再改一点");
  assert.deepEqual([second.state, second.position], ["queued", 1]);
  const { running, queued } = await capacity();
  assert.deepEqual(running.map((slot) => slot.kind).sort(), ["continuation", "regular"]);
  assert.deepEqual(queued.map((entry) => [entry.kind, entry.position]).sort(), [
    ["continuation", 1],
    ["regular", 1]
  ]);

  letGo("等返工");
  assert.equal((await becomes(also.id, "done")).reply, "做完：再改一点");
  assert.equal((await read(inLine.id)).state, "queued");
  letGo("等新活");
  assert.equal((await becomes(inLine.id, "done")).reply, "做完：丙");
});

test("what the person says at the computer goes on with the last job and holds up no new one", async (t) => {
  const { send, call, becomes, capacity, place, read, until } = await computer(t, {
    resident: 1,
    continuation: 1
  });
  const first = await send("甲");
  await becomes(first.id, "done");
  const { taskId } = await place(first.id);
  await call(`/api/tasks/${taskId}/run`, { prompt: "等主人插话" });
  assert.deepEqual(
    (await capacity()).running.map((slot) => slot.kind),
    ["continuation"]
  );
  const second = await send("乙");
  assert.equal((await becomes(second.id, "done")).reply, "做完：乙");
  assert.notEqual((await place(second.id)).taskId, taskId);
  assert.equal((await read(first.id)).state, "working");
  letGo("等主人插话");
  assert.equal((await becomes(first.id, "done")).reply, "做完：等主人插话");

  // So does putting it another way there, with every resident slot taken.
  const busy = await send("等第三件");
  await becomes(busy.id, "working");
  await until(async () => Boolean((await call(`/api/tasks/${taskId}`)).editableMessage));
  const { editableMessage } = await call(`/api/tasks/${taskId}`);
  const edit = { ...editableMessage, body: "等改过的话", attachmentIds: [], editId: randomUUID() };
  await call(`/api/tasks/${taskId}/messages/edit`, edit);
  assert.deepEqual((await capacity()).running.map((slot) => slot.kind).sort(), ["continuation", "regular"]);
  letGo("等改过的话");
  assert.equal((await becomes(first.id, "done")).reply, "做完：等改过的话");
  letGo("等第三件");
});

test("a job with changes left to merge keeps its conversation", async (t) => {
  const { send, say, becomes, place, dashboard } = await computer(t);
  const directory = dashboard.project.projectDirectory;
  for (const args of [
    ["init", "-q", "-b", "main"],
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "start"
    ]
  ])
    await git("git", args, { cwd: directory });
  const changed = await send("改标题");
  await becomes(changed.id, "done");
  const { taskId } = await place(changed.id);
  const next = await send("甲");
  await becomes(next.id, "done");
  assert.notEqual((await place(next.id)).taskId, taskId);
  await say(changed.id, "可以合入");
  await becomes(changed.id, "done");
  assert.equal((await place(changed.id)).taskId, taskId);
});

test("a project has no more resident conversations than there are slots, and a deleted one is replaced", async (t) => {
  const { send, becomes, place, call, conversations } = await computer(t, { resident: 2, continuation: 0 });
  const both = [await send("等一"), await send("等二")];
  for (const { id } of both) await becomes(id, "working");
  const rest = [await send("三"), await send("四")];
  assert.deepEqual(
    rest.map((job) => job.position),
    [1, 2]
  );
  letGo("等一");
  letGo("等二");
  for (const { id } of [...both, ...rest]) await becomes(id, "done");
  assert.equal((await conversations()).length, 2);

  for (const { taskId } of await conversations()) await call(`/api/tasks/${taskId}`, undefined, "DELETE");
  const fresh = await send("五");
  assert.equal((await becomes(fresh.id, "done")).reply, "做完：五");
  assert.equal((await place(fresh.id)).taskId, `queen-${fresh.id}`);
});

test("a restart loses no job in line, and what was asked is still answered", async (t) => {
  const { send, call, becomes, rests, dashboard, place } = await computer(t, {
    resident: 1,
    continuation: 1
  });
  const asking = await send("问大小");
  const question = (await becomes(asking.id, "asking")).questions[0].id;
  await rests(asking.id);
  const busy = await send("等重启");
  await becomes(busy.id, "working");
  const inLine = await send("排着");
  assert.equal(inLine.state, "queued");
  await dashboard.restart();
  await call(`/api/node/jobs/${asking.id}/answer/${question}`, { answers: ["红色"] });
  assert.equal((await becomes(asking.id, "done")).reply, "按答复做完：红色");
  letGo("等重启");
  assert.equal((await becomes(busy.id, "done")).reply, "做完：等重启");
  assert.equal((await becomes(inLine.id, "done")).reply, "做完：排着");
  assert.equal((await place(inLine.id)).taskId, (await place(busy.id)).taskId);
});

test("a job taken out of the project list while in line does not start", async (t) => {
  const { send, call, read, becomes, until, conversations, capacity } = await computer(t, {
    resident: 1,
    continuation: 0
  });
  const directory = await mkdtemp(join(tmpdir(), "fnr-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "a.txt"), "a");
  const { project } = await call("/api/projects", { projectName: "旧项目", projectDirectory: directory });
  const busy = await send("等归档");
  await becomes(busy.id, "working");
  const inLine = await send("不该开始", project.projectId);
  assert.equal(inLine.state, "queued");
  await call(`/api/projects/${project.projectId}/archive`, {});
  assert.deepEqual((await capacity()).queued, []);
  assert.equal((await read(inLine.id)).state, "stopped");
  letGo("等归档");
  await becomes(busy.id, "done");
  await until(async () => (await capacity()).running.length === 0);
  assert.equal((await conversations()).length, 1);
});
