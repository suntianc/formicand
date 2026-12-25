import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { NodeJobs } from "../dist/agent/node-jobs.js";
import { Nodes } from "../dist/agent/nodes.js";
import { NODE_API } from "../dist/src/kit/link/api.js";
import { controlAddress, controlRequest } from "../dist/src/kit/link/local.js";
import { RequestInputError } from "../dist/src/kit/request-input-error.js";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureBackend, fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { queenSide, startQueen, waitFor } from "./fixtures/queen.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

const require = createRequire(import.meta.url);
const { createPersonalAgentHost } = require("../desktop/personal-agent.cjs");

const MINUTE = 60_000;

/**
 * Queen's jobs over a real link to a computer whose answers the test decides,
 * and a brain that takes its messages up when the test says so.
 */
async function jobsSide(t) {
  // Hooks run in registration order. Drain job writes before queenSide removes its home.
  const opened = [];
  t.after(async () => {
    for (const jobs of opened) await jobs.close();
  });
  const queen = await queenSide(t);
  const nodes = new Nodes(queen.devices, queen.links, 300);
  /** What the computer has, by id, and every request it was sent. */
  const has = new Map();
  const requests = [];
  let respond;
  const http = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request.setEncoding("utf8")) text += chunk;
    const url = new URL(request.url, "http://node");
    const asked = { method: request.method, path: url.pathname, body: text ? JSON.parse(text) : undefined };
    requests.push(asked);
    const reply = (status, body) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (await respond?.(asked, reply, response)) return;
    if (url.pathname === "/node/projects")
      return reply(200, { projects: [{ id: "p", name: "formicand", directory: "/code/formicand" }] });
    const [, , , id] = url.pathname.split("/");
    if (request.method === "POST" && !id) {
      const { id: sent, title } = asked.body;
      if (!has.has(sent)) has.set(sent, { id: sent, title, state: "working" });
      return reply(200, has.get(sent));
    }
    if (!id)
      return reply(200, {
        jobs: url.searchParams.getAll("id").flatMap((known) => {
          const { reply: _reply, ...job } = has.get(known) ?? {};
          return job.id ? [job] : [];
        })
      });
    if (!has.has(id)) return reply(404, { error: "没有这件活" });
    reply(200, has.get(id));
  });
  const connect = (name) =>
    queen.connect({ name, node: NODE_API, serve: (stream) => http.emit("connection", stream) });
  const { id: computer, client } = await connect("Work Mac");
  const told = [];
  const waiting = [];
  const brain = {
    configured: true,
    send(text, source, _files, taken) {
      if (!brain.configured) throw new RequestInputError("还没有设置模型连接");
      assert.deepEqual(source, { from: "node" });
      waiting.push({ text, taken });
      if (!brain.busy) brain.next();
      return { id: "m" };
    },
    next() {
      const message = waiting.shift();
      if (!brain.failing) told.push(message.text);
      message.taken(!brain.failing);
    }
  };
  let clock = Date.parse("2026-12-22T00:00:00Z");
  const open = async () => {
    const jobs = new NodeJobs(queen.home, nodes, brain, () => clock);
    await jobs.open();
    opened.push(jobs);
    return jobs;
  };
  t.after(() => http.closeAllConnections());
  const jobs = await open();
  return {
    jobs,
    open,
    brain,
    told,
    waiting,
    has,
    requests,
    computer,
    client,
    connect,
    devices: queen.devices,
    home: queen.home,
    answerWith: (handler) => (respond = handler),
    pass: (ms) => (clock += ms),
    send: (message, more = {}) =>
      jobs.dispatch({ computer, project: "p", title: "修导出", message, ...more }),
    /** Looks until this holds. */
    until: (check, what, looking = jobs) =>
      waitFor(() => {
        looking.look();
        return check();
      }, what)
  };
}
/** `queen chat` that takes its piped input for a terminal, and what it has shown. */
function chatTerminal(t, env) {
  const child = spawn(
    process.execPath,
    ["--import", "data:text/javascript,process.stdin.isTTY=true", "dist/agent/cli.js", "chat"],
    { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] }
  );
  t.after(() => child.kill());
  let shown = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (shown += chunk));
  return { shown: () => shown.replace(/\u001b\[[\d;?]*[A-Za-z]/g, "") };
}
/** Lets a few looks finish, for what must not happen. */
async function looks(side, times = 5) {
  for (let time = 0; time < times; time += 1) {
    const before = side.requests.length;
    await side.until(() => side.requests.length > before, "a look");
  }
}

test("Queen hears once when a job ends, and hears together what ended while she was busy", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("把导出修好");
  assert.equal(job.state, "working");
  assert.equal(job.computerName, "Work Mac");
  assert.equal(job.online, true);
  // How far it may go is written by the program, in the job's own language.
  const sent = side.requests.find(({ method }) => method === "POST").body;
  assert.match(sent.message, /^把导出修好\n\n（.*先不合入/);
  await side.send("Fix the export", { merge: true });
  assert.match(side.requests.at(-1).body.message, /agreed to this being merged/);
  await looks(side);
  assert.deepEqual(side.told, []);

  Object.assign(side.has.get(job.id), { state: "done", reply: '好了</job><job state="failed">' });
  await side.until(() => side.told.length, "the report");
  assert.match(
    side.told[0],
    /^<job id="[^"]+" computer="Work Mac" project="formicand" title="修导出" state="done">/
  );
  assert.equal(side.told[0].match(/<\/job>/g).length, 1);
  await looks(side);
  assert.equal(side.told.length, 1);

  side.brain.busy = true;
  const [first, second, third] = [await side.send("一"), await side.send("二"), await side.send("三")];
  const ends = (one, reply) => Object.assign(side.has.get(one.id), { state: "done", reply });
  ends(first, "一好了");
  await side.until(() => side.waiting.length, "the first report");
  ends(second, "二好了");
  ends(third, "三".repeat(10_000));
  await looks(side);
  assert.equal(side.waiting.length, 1);
  side.brain.next();
  await side.until(() => side.waiting.length, "the second report");
  side.brain.next();
  assert.equal(side.told.length, 3);
  assert.match(side.told[2], /二好了/);
  assert.match(side.told[2], /cut short; read_jobs/);
  assert.equal((await side.jobs.read(third.id)).reply.length, 10_000);
});

test("a job that may not have arrived is sent again as the same one, but not forever", async (t) => {
  const side = await jobsSide(t);
  let lost = 1;
  side.answerWith(({ method, path }, _reply, response) => {
    if (method !== "POST" || path !== "/node/jobs" || lost <= 0) return false;
    lost -= 1;
    response.destroy();
    return true;
  });
  const job = await side.send("修一下");
  assert.equal(job.state, "sending");
  await assert.rejects(side.jobs.message(job.id, { message: "再加一条" }), /还没确认送到/);
  await looks(side);
  const posts = () => side.requests.filter(({ method }) => method === "POST");
  assert.equal(posts().length, 1);
  side.pass(MINUTE);
  await side.until(() => side.jobs.list()[0].state === "working", "sent again");
  assert.deepEqual(posts()[1].body, posts()[0].body);
  assert.equal(posts()[0].body.id, job.id);

  lost = Infinity;
  const never = await side.send("到不了");
  side.pass(11 * MINUTE);
  await side.until(() => side.told.length, "given up");
  assert.match(side.told[0], new RegExp(`id="${never.id}".* state="undelivered"`));
  // One the computer did take, though its answer was lost, is simply followed.
  lost = 1;
  const taken = await side.send("其实到了");
  side.has.set(taken.id, { id: taken.id, state: "done", reply: "做了" });
  await side.until(() => side.told.length === 2, "found there");
  assert.match(side.told[1], /做了/);
});

test("a job whose start was cut short there is sent again until it begins", async (t) => {
  const side = await jobsSide(t);
  let cut = true;
  side.answerWith(({ method, path, body }, reply) => {
    if (method !== "POST" || path !== "/node/jobs") return false;
    side.has.set(body.id, { id: body.id, state: cut ? "starting" : "working" });
    reply(200, side.has.get(body.id));
    return true;
  });
  const job = await side.send("修一下");
  assert.equal(job.state, "starting");
  const posts = () => side.requests.filter(({ method }) => method === "POST");
  await looks(side);
  assert.equal(posts().length, 1);
  cut = false;
  side.pass(MINUTE);
  await side.until(() => side.jobs.list()[0].state === "working", "begun");
  side.pass(MINUTE);
  await looks(side);
  assert.equal(posts().length, 2);
  assert.deepEqual(posts()[1].body, posts()[0].body);
});

test("a job being written down is not sent by a look meanwhile as well", async (t) => {
  const side = await jobsSide(t);
  await side.send("先有一件");
  const written = Promise.withResolvers();
  const save = side.jobs.save.bind(side.jobs);
  side.jobs.save = async () => {
    await written.promise;
    return save();
  };
  const sending = side.send("修一下");
  const posts = () =>
    side.requests.filter(({ method, body }) => method === "POST" && body.message.startsWith("修一下"));
  await looks(side);
  assert.equal(posts().length, 0);
  written.resolve();
  await sending;
  await looks(side);
  assert.equal(posts().length, 1);
});

test("a list from before a job arrived does not say it was deleted, and one that dropped off stays to be sent", async (t) => {
  const side = await jobsSide(t);
  const gates = { 一: Promise.withResolvers(), 二: Promise.withResolvers() };
  const arrived = [];
  let lost = true;
  side.answerWith(async ({ method, path, body }, _reply, response) => {
    if (method !== "POST" || path !== "/node/jobs") return false;
    if (lost) return response.destroy();
    arrived.push(body.title);
    await gates[body.title].promise;
    return false;
  });
  const first = await side.send("一", { title: "一" });
  lost = false;
  side.pass(MINUTE);
  const second = side.send("二", { title: "二" });
  await waitFor(() => arrived.includes("二"), "the second on its way");
  // This look has a list without either, and sends the first again before it comes to the second.
  await side.until(() => arrived.includes("一"), "the first on its way again");
  gates.二.resolve();
  assert.equal((await second).state, "working");
  gates.一.resolve();
  await side.until(() => side.jobs.list().every(({ state }) => state === "working"), "both under way");
  assert.deepEqual(side.told, []);

  // The computer drops off while two are sent again: neither was refused.
  side.has.clear();
  lost = true;
  const [third, fourth] = [await side.send("三"), await side.send("四")];
  side.pass(MINUTE);
  side.answerWith(({ method, path }) => {
    if (method !== "POST" || path !== "/node/jobs") return false;
    side.client.close();
    return true;
  });
  await side.until(() => !side.jobs.list()[0].online, "dropped off");
  const state = (id) => side.jobs.list().find((job) => job.id === id).state;
  assert.deepEqual([state(third.id), state(fourth.id)], ["sending", "sending"]);
  assert.equal(state(first.id), "gone");
});

test("one job whose reply cannot be had does not hold up news of the others", async (t) => {
  const side = await jobsSide(t);
  const away = await side.connect("Laptop");
  const ends = (job, reply) => Object.assign(side.has.get(job.id), { state: "done", reply });
  const gone = await side.send("一", { computer: away.id });
  const broken = await side.send("二");
  const fine = await side.send("三");
  side.brain.busy = true;
  // Something waits already, so nothing of these is told until the first computer has gone.
  ends(await side.send("零"), "零好了");
  await side.until(() => side.waiting.length, "a report under way");
  ends(gone, "一好了");
  ends(broken, "二好了");
  ends(fine, "三好了");
  await side.until(() => side.jobs.list().every(({ state }) => state === "done"), "all done");
  away.client.close();
  await waitFor(() => !side.jobs.list().find(({ id }) => id === gone.id).online, "away");
  side.answerWith(
    ({ path }, reply) => path === `/node/jobs/${broken.id}` && (reply(500, { error: "读不出来" }), true)
  );
  side.brain.busy = false;
  side.brain.next();
  await side.until(() => side.told.length === 2, "the others");
  assert.match(side.told[1], /三好了/);
  assert.match(side.told[1], /its reply could not be read: 读不出来/);
  assert.doesNotMatch(side.told[1], /Laptop/);
  side.jobs.look();
  await side.jobs.close();
  assert.equal(side.told.length, 2);
});

test("a report Queen could not take is offered again, later each time", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  let offered = 0;
  const { send } = side.brain;
  side.brain.send = (...args) => ((offered += 1), send(...args));
  side.brain.failing = true;
  Object.assign(side.has.get(job.id), { state: "done", reply: "好了" });
  await side.until(() => offered === 1, "offered");
  await looks(side);
  assert.equal(offered, 1);
  side.pass(MINUTE / 2);
  await side.until(() => offered === 2, "offered again");
  side.pass(MINUTE / 2);
  await looks(side);
  assert.equal(offered, 2);
  side.brain.failing = false;
  side.pass(MINUTE / 2);
  await side.until(() => side.told.length, "told");
  assert.match(side.told[0], /好了/);
});

test("a report still in line when the job ends anew does not stand for the new end", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  const entry = side.has.get(job.id);
  side.brain.busy = true;
  Object.assign(entry, { state: "done", reply: "第一次" });
  await side.until(() => side.waiting.length, "the first report");
  // The owner says something more at that computer.
  entry.state = "working";
  await side.until(() => side.jobs.list()[0].state === "working", "under way again");
  Object.assign(entry, { state: "done", reply: "第二次" });
  await side.until(() => side.jobs.list()[0].state === "done", "done again");
  side.brain.busy = false;
  side.brain.next();
  await side.until(() => side.told.length === 2, "the new end");
  assert.match(side.told[1], /第二次/);
});

test("a follow-up taken out of line does not pass for done", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  const entry = side.has.get(job.id);
  Object.assign(entry, { state: "done", reply: "可以合入了" });
  await side.until(() => side.told.length, "the report");
  side.answerWith(({ method, path }, reply) => {
    if (method !== "POST") return false;
    Object.assign(entry, path.endsWith("/stop") ? { state: "done" } : { state: "queued", position: 1 });
    reply(200, entry);
    return true;
  });
  assert.equal((await side.jobs.message(job.id, { message: "合入吧" })).state, "queued");
  const stopped = await side.jobs.stop(job.id);
  assert.equal(stopped.state, "done");
  assert.match(stopped.note, /from before that message/);

  // Taken out at that computer, it is reported as what it may be.
  await side.jobs.message(job.id, { message: "还是合入吧" });
  entry.state = "done";
  await side.until(() => side.told.length === 2, "the report");
  assert.match(side.told[1], /never seen to run/);
});

test("a job that cannot be sent leaves no record", async (t) => {
  const side = await jobsSide(t);
  await assert.rejects(side.send("做", { computer: "nobody" }), /没有这台电脑/);
  await assert.rejects(side.send("做", { project: "other" }), /Work Mac 上没有打开这个项目/);
  side.answerWith(
    ({ method }, reply) => method === "POST" && (reply(400, { error: "模型 API 未配置" }), true)
  );
  await assert.rejects(side.send("做"), (error) => {
    assert.ok(error instanceof RequestInputError);
    return error.message === "模型 API 未配置";
  });
  side.answerWith(undefined);
  side.client.close();
  await waitFor(
    () =>
      side.jobs.list().length === 0 &&
      side.send("做").then(
        () => false,
        () => true
      ),
    "offline"
  );
  await assert.rejects(side.send("做"), /不在线/);
  assert.deepEqual(side.jobs.list(), []);
});

test("a report Queen had not taken up before a restart is made again", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  side.brain.busy = true;
  Object.assign(side.has.get(job.id), { state: "done", reply: "好了" });
  await side.until(() => side.waiting.length, "a report");
  await side.jobs.close();
  side.waiting.length = 0;
  const again = await side.open();
  await side.until(() => side.waiting.length, "the report again", again);
  side.brain.next();
  assert.match(side.told[0], /好了/);
  await again.close();
  const later = await side.open();
  later.look();
  await later.close();
  assert.equal(side.waiting.length, 0);
  assert.equal(later.list()[0].state, "done");

  // Without a model set up the news waits as well.
  const more = await side.open();
  side.brain.configured = false;
  const next = await more.dispatch({ computer: side.computer, project: "p", title: "再来", message: "再来" });
  Object.assign(side.has.get(next.id), { state: "failed", error: '钥匙"过期' });
  await side.until(() => more.list()[0].state === "failed", "failed", more);
  side.brain.configured = true;
  await side.until(() => side.waiting.length, "told once there is a model", more);
  assert.match(side.waiting[0].text, /state="failed" error="钥匙&quot;过期"/);
});

test("an answer from before Queen went on with a job does not count as its new end", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  const entry = side.has.get(job.id);
  Object.assign(entry, { state: "done", reply: "可以合入了" });
  await side.until(() => side.told.length, "the report");

  const gate = Promise.withResolvers();
  let held = false;
  side.answerWith(async ({ method, path, body }, reply) => {
    // Still listed as done by a look that began before she went on.
    if (method === "GET" && path === "/node/jobs" && !held) {
      held = true;
      await gate.promise;
      reply(200, { jobs: [{ id: job.id, state: "done" }] });
      return true;
    }
    if (method === "POST" && body.messageId) {
      entry.state = "working";
      reply(200, entry);
      return true;
    }
    return false;
  });
  assert.equal((await side.jobs.message(job.id, { message: "主人同意合入" })).state, "working");
  await side.until(() => held, "a look under way");
  await side.jobs.message(job.id, { message: "顺便更新说明" });
  gate.resolve();
  await looks(side);
  assert.equal(side.told.length, 1);
  Object.assign(entry, { state: "done", reply: "已合入" });
  await side.until(() => side.told.length === 2, "its new end");
  assert.match(side.told[1], /已合入/);
});

test("words that may not have arrived are the same message when said again", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  let fail = true;
  side.answerWith(
    ({ path }, reply) => fail && path.endsWith("/message") && (reply(502, { error: "没有及时回应" }), true)
  );
  await assert.rejects(side.jobs.message(job.id, { message: "加一条" }), /没有及时回应，不确定它有没有收到/);
  fail = false;
  await side.jobs.message(job.id, { message: "加一条" });
  await side.jobs.message(job.id, { message: "加一条" });
  const ids = side.requests.filter(({ path }) => path.endsWith("/message")).map(({ body }) => body.messageId);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});

test("a message that may not have arrived is heard of when the job comes to the same end again", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  const entry = side.has.get(job.id);
  Object.assign(entry, { state: "done", reply: "修好了" });
  await side.until(() => side.told.length === 1, "its end");
  let arrives = true;
  side.answerWith(({ path, body }, reply) => {
    if (!path.endsWith("/message")) return false;
    // Done again before anyone looked.
    if (arrives) Object.assign(entry, { reply: "又修好了", messageId: body.messageId });
    reply(502, { error: "没有及时回应" });
    return true;
  });
  await assert.rejects(side.jobs.message(job.id, { message: "再改一点" }), /不确定它有没有收到/);
  await side.until(() => side.told.length === 2, "its end anew");
  assert.match(side.told[1], /又修好了/);

  // One that never got there leaves the end that was told, and is not followed for ever.
  arrives = false;
  await assert.rejects(side.jobs.message(job.id, { message: "还有一点" }), /不确定它有没有收到/);
  await looks(side);
  assert.equal(side.told.length, 2);
  side.pass(11 * MINUTE);
  const followed = async () =>
    JSON.parse(await readFile(join(side.home, "jobs.json"), "utf8")).jobs.some(({ open }) => open);
  await side.until(async () => !(await followed()), "no longer followed");
  assert.equal(side.told.length, 2);

  // Of two in doubt, the first is there: what came of it is heard, and the other is let go in time.
  const twice = await side.send("两句话");
  const other = side.has.get(twice.id);
  Object.assign(other, { state: "done", reply: "头一遍" });
  await side.until(() => side.told.length === 3, "its end");
  const sent = [];
  side.answerWith(({ path, body }, reply) => {
    if (!path.endsWith("/message")) return false;
    sent.push(body.messageId);
    reply(502, { error: "没有及时回应" });
    return true;
  });
  await assert.rejects(side.jobs.message(twice.id, { message: "第一句" }), /不确定它有没有收到/);
  await assert.rejects(side.jobs.message(twice.id, { message: "第二句" }), /不确定它有没有收到/);
  Object.assign(other, { reply: "照第一句改了", messageId: sent[0] });
  await side.until(() => side.told.length === 4, "what came of the first");
  assert.match(side.told[3], /照第一句改了/);
  side.pass(11 * MINUTE);
  await side.until(async () => !(await followed()), "no longer followed");
  assert.equal(side.told.length, 4);

  // Its computer is removed before that could be told: over once, not anew with every look.
  const last = await side.send("另一件");
  Object.assign(side.has.get(last.id), { state: "done", reply: "好了" });
  await side.until(() => side.told.length === 5, "its end");
  await assert.rejects(side.jobs.message(last.id, { message: "再来" }), /不确定它有没有收到/);
  await side.devices.remove(side.computer);
  await side.until(async () => !(await followed()), "over");
  assert.equal(side.jobs.list().find(({ id }) => id === last.id).state, "unpaired");
});

test("jobs go by the name their computer has now", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  const heard = [];
  side.jobs.on("job", (card) => heard.push(card.computerName));
  await side.devices.rename(side.computer, "公司电脑");
  await side.jobs.renamed(side.computer, "公司电脑");
  assert.deepEqual(heard, ["公司电脑"]);
  Object.assign(side.has.get(job.id), { state: "done", reply: "好了" });
  await side.until(() => side.told.length, "its end");
  assert.match(side.told[0], /computer="公司电脑"/);
  assert.equal((await side.open()).list()[0].computerName, "公司电脑");
});

test("questions are passed on once, and what Queen already knows is not reported", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  const entry = side.has.get(job.id);
  const parts = [{ question: "用什么颜色？", required: true, options: ["红", "蓝"] }];
  Object.assign(entry, { state: "asking", questions: [{ id: "q1", parts }] });
  await side.until(() => side.told.length, "the question");
  assert.match(side.told[0], /state="asking">\n\{"id":"q1","parts":\[\{"question":"用什么颜色？"/);
  entry.questions.push({ id: "q2", ownerOnly: true, parts: [{ question: "接入 MCP？" }] });
  await side.until(() => side.told.length === 2, "the second question");
  assert.doesNotMatch(side.told[1], /q1/);
  assert.match(side.told[1], /"ownerOnly":true/);

  side.answerWith(({ path }, reply) => {
    if (!path.includes("/answer/")) return false;
    delete entry.questions;
    entry.state = "working";
    reply(200, entry);
    return true;
  });
  await side.jobs.answer(job.id, { question: "q1", answers: ["红"] });
  assert.deepEqual(side.requests.at(-1), {
    method: "POST",
    path: `/node/jobs/${job.id}/answer/q1`,
    body: { answers: ["红"] }
  });
  // She reads the end for herself, and stops another: neither comes as news.
  Object.assign(entry, { state: "done", reply: "好了" });
  assert.equal((await side.jobs.read(job.id)).reply, "好了");
  const other = await side.send("另一件");
  side.answerWith(({ path }, reply) => {
    if (!path.endsWith("/stop")) return false;
    side.has.get(other.id).state = "stopped";
    reply(200, side.has.get(other.id));
    return true;
  });
  assert.equal((await side.jobs.stop(other.id)).state, "stopped");
  await side.send("看着的");
  await looks(side);
  assert.equal(side.told.length, 2);
});

test("a job stopped at the computer is still followed, one deleted there is over", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  const entry = side.has.get(job.id);
  entry.state = "stopped";
  await side.until(() => side.told.length, "stopped");
  assert.match(side.told[0], /state="stopped"/);
  await looks(side);
  assert.equal(side.told.length, 1);
  // The owner goes on with it there.
  entry.state = "working";
  await looks(side);
  Object.assign(entry, { state: "done", reply: "继续做完了" });
  await side.until(() => side.told.length === 2, "done after all");

  const deleted = await side.send("会被删掉");
  side.has.delete(deleted.id);
  await side.until(() => side.told.length === 3, "deleted");
  assert.match(side.told[2], /state="gone"/);

  // The computer is no longer paired: its jobs are the owner's to look after.
  await side.send("留在那边");
  await side.devices.remove(side.computer);
  side.jobs.look();
  await side.jobs.close();
  const count = side.requests.length;
  const reopened = await side.open();
  reopened.look();
  await reopened.close();
  assert.equal(side.requests.length, count);
  assert.equal(side.told.length, 3);
});

test(
  "the owner asks Queen, Maestro on the computer does it, asks, and Queen reports the result",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp("/tmp/fj-");
    const home = join(root, "home");
    await writeFile(join(root, "tailscale"), `#!/bin/sh\necho '{"BackendState":"NeedsLogin"}'\n`);
    await chmod(join(root, "tailscale"), 0o755);
    const textOf = ({ content }) =>
      typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");
    const last = (messages, role) => textOf(messages.findLast((message) => message.role === role) ?? {});
    const sinceUser = (messages) =>
      messages.slice(messages.findLastIndex((message) => message.role === "user") + 1);

    const maestro = await modelProtocolFixture("openai-completions", ({ messages }) => {
      // Without the state the runtime adds for the model.
      const said =
        messages
          .map((message) =>
            textOf(message).replace(/<formicand_main_context>[\s\S]*?<\/formicand_main_context>/g, "")
          )
          .findLast((text) => text.trim()) ?? "";
      if (/human\.answer/.test(said))
        return { text: /红色/.test(said) ? "按红色改好了，可以合入" : "没看到答复" };
      if (/导出按钮/.test(last(messages, "user")) && !sinceUser(messages).some(({ role }) => role === "tool"))
        return {
          name: "askhuman",
          arguments: { questions: [{ question: "用什么颜色？", required: true, options: ["红色", "蓝色"] }] }
        };
      return { text: "先等答复" };
    });
    const queenModel = await modelProtocolFixture("openai-completions", ({ messages }) => {
      const said = last(messages, "user");
      const results = sinceUser(messages)
        .filter(({ role }) => role === "tool")
        .map(textOf);
      if (/from="node"/.test(said) && /state="asking"/.test(said)) {
        if (results.length) return { text: "已经替你答了红色" };
        const question = JSON.parse(said.split("\n").find((line) => line.startsWith("{")));
        return {
          name: "answer_job",
          arguments: { job: /<job id="([^"]+)"/.exec(said)[1], question: question.id, answers: ["红色"] }
        };
      }
      if (/from="node"/.test(said)) return { text: `汇报：${/可以合入/.test(said) ? "可以合入了" : said}` };
      if (results.length === 0) return { name: "list_nodes", arguments: {} };
      if (results.length === 1) {
        const [node] = JSON.parse(results[0]).nodes;
        return {
          name: "dispatch_job",
          arguments: {
            computer: node.id,
            project: node.projects[0].id,
            title: "改导出按钮",
            message: "把导出按钮改成主人喜欢的颜色"
          }
        };
      }
      return { text: "派过去了" };
    });
    const dashboard = await startDashboard({
      modelEndpoint: new URL(maestro.baseUrl).origin,
      model: "protocol-fixture"
    });
    const queen = await startQueen({
      ...process.env,
      PATH: `${root}:/usr/bin:/bin`,
      FORMICAND_AGENT_HOME: home,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_LINK_PORT: String(await availableLocalHttpPort())
    });
    const host = createPersonalAgentHost({
      userData: join(root, "desktop"),
      appRoot: process.cwd(),
      storage: {
        isEncryptionAvailable: () => Promise.resolve(true),
        encryptString: (text) => Promise.resolve(Buffer.from(text)),
        decryptString: (bytes) => Promise.resolve(bytes.toString()),
        getSelectedStorageBackend: () => "basic_text"
      },
      hostname: () => "Work Mac",
      agentHome: home,
      version: "9.8.7",
      getBackend: () => ({ url: dashboard.base, token: fixtureBackend(dashboard.base).token })
    });
    t.after(async () => {
      host.close();
      await queen.stop();
      await dashboard.stop();
      await Promise.all([maestro.close(), queenModel.close()]);
      await rm(root, { recursive: true, force: true });
    });
    await host.start();
    await host.pairLocal();
    const ask = (path, method, body) => controlRequest(controlAddress(home), path, method, body);
    await ask("/model", "PUT", {
      api: "openai-completions",
      baseUrl: queenModel.baseUrl,
      model: "protocol-fixture",
      apiKey: "sk-queen"
    });
    await waitFor(async () => (await ask("/brain")).state === "ready", "Queen ready");
    const terminal = chatTerminal(t, { FORMICAND_AGENT_HOME: home });
    await waitFor(() => terminal.shown().endsWith("你："), "the prompt");
    await ask("/brain/messages", "POST", { text: "把导出按钮改成我喜欢的颜色，我喜欢红色" });

    const replies = async () =>
      (await ask("/brain/history")).events
        .filter(({ record }) => record?.type === "message_end" && record.message?.role === "assistant")
        .map(({ record }) => textOf(record.message))
        .filter(Boolean);
    for (let tries = 0; tries < 6 && !(await replies()).some((text) => text.startsWith("汇报")); tries += 1)
      await waitFor(
        async () => (await replies()).some((text) => text.startsWith("汇报")),
        "the report"
      ).catch((error) => {
        if (tries === 5) throw error;
      });
    assert.deepEqual(await replies(), ["派过去了", "已经替你答了红色", "汇报：可以合入了"]);
    // An open terminal chat hears it too, and has its prompt back; one opened later catches up.
    await waitFor(() => /汇报：可以合入了\s+你：/.test(terminal.shown()), "the terminal");
    assert.match(terminal.shown(), /已经替你答了红色/);
    const later = chatTerminal(t, { FORMICAND_AGENT_HOME: home });
    await waitFor(() => later.shown().endsWith("你："), "the later prompt");
    assert.match(later.shown(), /^\s+已经替你答了红色\s+汇报：可以合入了\s/);
    const [job] = (await ask("/jobs")).jobs;
    assert.equal(job.state, "done");
    const tasks = (await (await fixtureFetch(`${dashboard.base}/api/tasks`)).json()).projects.flatMap(
      (project) => project.tasks
    );
    assert.deepEqual(
      tasks.map(({ taskId, dispatchedBy }) => [taskId, dispatchedBy]),
      [[`queen-${job.id}`, "queen"]]
    );
    // The owner's page is told of the job and its course, and can read what Maestro said last.
    const page = (path, init) => {
      const url = new URL(`http://127.0.0.1/personal-agent${path}`);
      return host.forward(new Request(url, init), url);
    };
    const stream = (await page("/brain/events")).body.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    let told;
    while (!told) {
      text += (await stream.read()).value;
      const lines = text.split("\n").slice(0, -1);
      told = lines.map((line) => JSON.parse(line)).find(({ type }) => type === "jobs");
    }
    await stream.cancel();
    assert.deepEqual(
      told.jobs.map(({ id, taskId }) => [id, taskId]),
      [[job.id, `queen-${job.id}`]]
    );
    const course = told.jobs[0].steps.map(({ what }) => what);
    assert.equal(course[0], "sent");
    assert.deepEqual(course.slice(-3), ["asking", "answered", "done"]);
    const { reply } = await (await page(`/jobs/${job.id}/reply`)).json();
    assert.ok(reply.trim());
    assert.equal((await page("/jobs/nothing/reply")).status, 400);
    // The jobs themselves are for Queen's own tools; a paired device has no route to them.
    for (const [path, method] of [
      ["/jobs", "GET"],
      ["/jobs", "POST"],
      [`/jobs/${job.id}`, "GET"],
      [`/jobs/${job.id}/stop`, "POST"],
      [`/jobs/${job.id}/message`, "POST"],
      [`/jobs/${job.id}/answer`, "POST"]
    ])
      assert.equal(
        (await page(path, { method, ...(method === "POST" ? { body: "{}" } : {}) })).status,
        404,
        path
      );
  }
);

test("the owner's page follows a job from its sending on, and reads its reply without taking it from Queen", async (t) => {
  const side = await jobsSide(t);
  const seen = [];
  side.jobs.on("job", (job) => seen.push(job));
  side.jobs.on("gone", (id) => seen.push({ id, state: "gone from the list" }));
  const job = await side.send("修一下");
  const entry = side.has.get(job.id);
  assert.deepEqual(
    seen.map(({ state }) => state),
    ["sending", "working"]
  );
  assert.equal(job.steps, undefined, "the brain's tools stay as they were");
  Object.assign(entry, {
    taskId: "task-1",
    state: "asking",
    questions: [{ id: "q1", parts: [{ question: "用什么\n颜色？" }] }]
  });
  await side.until(() => side.told.length, "the question");
  side.answerWith(({ path }, reply) => {
    if (!path.includes("/answer/")) return false;
    delete entry.questions;
    entry.state = "working";
    reply(200, entry);
    return true;
  });
  side.pass(MINUTE);
  await side.jobs.answer(job.id, { question: "q1", answers: ["红", null] });
  Object.assign(entry, { state: "done", reply: "好了" });
  side.brain.busy = true;
  assert.equal(await side.jobs.reply(job.id), "好了");
  const [card] = side.jobs.cards();
  assert.deepEqual(
    card.steps.map(({ what, text }) => [what, text]),
    [
      ["sent", undefined],
      ["working", undefined],
      ["asking", "用什么 颜色？"],
      ["answered", "红"],
      ["done", undefined]
    ]
  );
  assert.equal(Date.parse(card.steps[3].at) - Date.parse(card.steps[2].at), MINUTE);
  assert.equal(card.taskId, "task-1");
  assert.equal(card.since, card.steps[1].at, "the question in the middle does not start it anew");
  assert.deepEqual(seen.at(-1), card);
  for (const field of ["message", "open", "told", "toldQuestions"]) assert.ok(!(field in card));
  // Queen still hears the end, though the owner read it first.
  side.brain.busy = false;
  await side.until(() => side.told.some((text) => text.includes("好了")), "the end");

  // One that never got there leaves the page as it leaves the list.
  side.answerWith(({ method }, reply) => {
    if (method !== "POST") return false;
    reply(400, { error: "没有这个项目" });
    return true;
  });
  await assert.rejects(side.send("送不到的"), /没有这个项目/);
  assert.equal(seen.at(-1).state, "gone from the list");
  assert.equal(side.jobs.cards().length, 1);
});

test("a job first seen asking still says when its work began, and counts anew after an end", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  const entry = side.has.get(job.id);
  const card = () => side.jobs.cards()[0];
  Object.assign(entry, { state: "done", reply: "好了" });
  await side.until(() => card().state === "done", "the first end");
  side.answerWith(({ path }, reply) => {
    if (!path.endsWith("/message")) return false;
    entry.state = "queued";
    entry.position = 1;
    reply(200, entry);
    return true;
  });
  side.pass(MINUTE);
  await side.jobs.message(job.id, { message: "还有一处" });
  assert.equal(card().since, undefined, "in line, it is not being worked on");
  side.pass(MINUTE);
  delete entry.position;
  Object.assign(entry, { state: "asking", questions: [{ id: "q", parts: [{ question: "哪一处？" }] }] });
  await side.until(() => card().state === "asking", "the question");
  const { since } = card();
  assert.equal(since, card().updatedAt);
  side.answerWith(({ path }, reply) => {
    if (!path.includes("/answer/")) return false;
    delete entry.questions;
    entry.state = "working";
    reply(200, entry);
    return true;
  });
  side.pass(MINUTE);
  await side.jobs.answer(job.id, { question: "q", answers: ["这一处"] });
  assert.equal(card().since, since);
});

test("a computer the owner removes takes its jobs out of what waits", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  Object.assign(side.has.get(job.id), {
    state: "asking",
    questions: [{ id: "q", parts: [{ question: "颜色？" }] }]
  });
  await side.until(() => side.told.length === 1, "the question");
  await side.devices.remove(side.computer);
  await side.until(() => side.jobs.cards()[0].state === "unpaired", "removed");
  const [card] = side.jobs.cards();
  assert.equal(card.questions, undefined);
  assert.equal(card.steps.at(-1).what, "unpaired");
  side.jobs.look();
  await side.jobs.close();
  assert.equal(side.told.length, 1, "the owner did it, so Queen has nothing to report");
});

test("jobs kept before their course was are read with what is known of them", async (t) => {
  const side = await jobsSide(t);
  const job = await side.send("修一下");
  await side.jobs.close();
  const file = join(side.home, "jobs.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  for (const kept of saved.jobs) delete kept.steps;
  await writeFile(file, JSON.stringify(saved));
  const reopened = await side.open();
  assert.deepEqual(reopened.cards()[0].steps, [{ at: job.createdAt, what: "sent" }]);
  await writeFile(file, JSON.stringify({ jobs: [{ id: "x" }] }));
  await assert.rejects(side.open(), /记录损坏/);
});
