import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HumanRequestStore } from "../dist/src/runtime/human.js";
import { createResidentMainTurnDelivery } from "../dist/src/dashboard/resident-main-turn-delivery.js";
import { InboxStore } from "../dist/src/runtime/scheduler.js";
import { mainContextPaths } from "../dist/src/runtime/main-context.js";
import { takeMainPromptRefresh } from "../dist/src/runtime/main-prompt-snapshot.js";
import {
  humanAnswer,
  renderHumanQuestion,
  humanAnswerTurn,
  answeredRequestFor
} from "../web/assets/human-questions.js";
import { readAgentModelChoice } from "../dist/src/dashboard/proposal-answer.js";
import { humanAnswerTurn as runtimeAnswerTurn } from "../dist/src/runtime/human-answer-turn.js";

test("model changes are confined to accepting a new or edited Agent proposal", () => {
  const proposal = { kind: "agent", action: "update" };
  const request = { delivery: "inbox", options: ["yes", "no"], proposal };
  const choice = { profile: "local:claude#sonnet", thinking: "high" };
  assert.deepEqual(readAgentModelChoice(request, "yes", choice), choice);
  assert.deepEqual(readAgentModelChoice(request, "yes", {}), {});
  for (const [changes, answer] of [
    [{}, "no"],
    [{}, "other"],
    [{ delivery: "tool" }, "yes"],
    ...["disable", "enable"].map((action) => [{ proposal: { ...proposal, action } }, "yes"]),
    [{ proposal: { kind: "skill", action: "create" } }, "yes"]
  ])
    assert.throws(() => readAgentModelChoice({ ...request, ...changes }, answer, choice), /只能在确认/);
});

test("a submitted answer is recognised as one rather than read as a new request", () => {
  // The bug this pins: the Dashboard resumes the run by sending the answer as
  // an ordinary user turn, which the transcript then drew as a message the
  // person had typed — so their own question came back at them as if they had
  // asked for something twice.
  const request = {
    requestId: "h1",
    status: "answered",
    question: "报告要 Markdown 还是 PDF？",
    answer: "Markdown"
  };
  const resumed = {
    role: "user",
    content: [{ type: "text", text: humanAnswerTurn(request.question, request.answer) }]
  };

  assert.equal(answeredRequestFor(resumed, [request])?.requestId, "h1");
  // Something the person actually typed is still their own message, even when
  // a question is open: recognition is by matching the answer that was stored,
  // not by the words happening to look similar.
  assert.equal(answeredRequestFor({ role: "user", content: "Markdown" }, [request]), undefined);
  assert.equal(
    answeredRequestFor(resumed, []),
    undefined,
    "with no answered request there is nothing to attach to"
  );
  // A request still awaiting an answer must not swallow a message either.
  assert.equal(answeredRequestFor(resumed, [{ ...request, status: "pending" }]), undefined);
});

test("the Dashboard and the transcript agree on the shape of a resumed answer", () => {
  // Two copies, one in TypeScript for the Dashboard and one in the browser
  // module. If they drift, every answer silently renders as a duplicate user
  // message again — which is exactly the failure this pins.
  assert.equal(
    runtimeAnswerTurn("报告要 Markdown 还是 PDF？", "Markdown"),
    humanAnswerTurn("报告要 Markdown 还是 PDF？", "Markdown")
  );
});

test("a ticket card left unanswered before the v17 upgrade is answered as a plain question", () => {
  const request = {
    question: "确认这组票？",
    options: ["确认", "拒绝"],
    proposal: { kind: "tickets", tickets: [] }
  };
  assert.equal(humanAnswer(request, { parts: [{ choices: [0] }] }), "确认");
  assert.doesNotMatch(renderHumanQuestion(request, { parts: [{ choices: [0] }] }), /type="submit" disabled/);
});

test("questions allow an explicit option, free text or a supplemented option, without preselecting a decision", () => {
  const question = { question: "选择报告格式", options: ["Markdown", "PDF"] };
  const answer = (choices, text = "") => humanAnswer(question, { parts: [{ choices, text }] });
  assert.equal(humanAnswer(question), "");
  assert.equal(answer([0]), "Markdown");
  assert.equal(answer([], "  Word  "), "Word");
  assert.equal(answer([1], "需要目录"), "PDF\n\n补充说明：需要目录");
  assert.equal(answer([8]), "");
  const html = renderHumanQuestion(question);
  assert.doesNotMatch(html, / checked/);
  assert.match(html, /type="submit" disabled/);
  assert.match(html, /name="human-text"/);
  assert.match(
    html,
    /<kbd aria-hidden="true">1<\/kbd>[\s\S]*<kbd aria-hidden="true">3<\/kbd>/,
    "options and the typed answer are numbered for the keyboard"
  );
  assert.doesNotMatch(
    renderHumanQuestion({ question: "目标受众？" }, { parts: [{ text: "开发者" }] }),
    /type="submit" disabled/
  );
});

test("a multiple-choice question joins its choices, and several questions are answered together", () => {
  const pages = {
    question: "改哪些页面？",
    options: ["登录", "注册", "设置"],
    multiple: true,
    recommended: [0, 1]
  };
  assert.equal(humanAnswer(pages, { parts: [{ choices: [0, 2] }] }), "登录、设置");
  const html = renderHumanQuestion(pages, { parts: [{ choices: [0, 2] }] });
  assert.equal(html.match(/type="checkbox"/g).length, 3);
  assert.equal(html.match(/推荐/g).length, 2, "every recommended option is marked");
  assert.match(html, /已选 2 项/);

  const request = {
    ...pages,
    questions: [pages, { question: "什么时候上线？", label: "上线时间", options: ["本周", "下周"] }]
  };
  assert.equal(humanAnswer(request, { parts: [{ choices: [0] }] }), "", "every question needs an answer");
  assert.equal(
    humanAnswer(request, { parts: [{ choices: [0] }, { choices: [1], text: "周三前" }] }),
    "1. 改哪些页面？\n登录\n\n2. 什么时候上线？\n下周\n\n补充说明：周三前"
  );
  const first = renderHumanQuestion(request, { step: 0, parts: [{ choices: [0] }] });
  assert.match(first, /data-human-move="1"/, "the first of several moves on instead of sending");
  assert.doesNotMatch(first, /type="submit"/);
  const second = renderHumanQuestion(request, { step: 1, parts: [{ choices: [0] }] });
  assert.match(second, /human-step is-answered[\s\S]*登录/, "an answered step shows its answer");
  assert.match(second, /type="submit" disabled/);
  assert.match(second, /type="radio"/);
});

test("question, option, draft and error content remain plain text", () => {
  const html = renderHumanQuestion(
    { question: '<img src=x onerror="fail()">', context: "<script>bad()</script>", options: ["<iframe>"] },
    { parts: [{ text: "</textarea><script>bad()</script>" }] },
    { error: "<img>" }
  );
  assert.doesNotMatch(html, /<script>|<iframe>|<img/);
  assert.match(html, /&lt;\/textarea&gt;/);
});

test("a skill proposal shows each skill with its scripts and replacements, as plain text", () => {
  const html = renderHumanQuestion({
    question: "安装技能：a、b",
    options: ["确认安装", "拒绝"],
    proposal: {
      kind: "skill",
      source: "https://example.test/<skills>.git",
      scope: "global",
      displayDestination: "~/.formicand/skills",
      skills: [
        { name: "a", description: "<b>first</b>", scripts: ["run.sh"], replaces: false },
        { name: "b", description: "second", scripts: [], replaces: true }
      ]
    }
  });
  assert.match(html, /skill-proposal/);
  assert.equal(html.match(/class="proposal-skill"/g).length, 2);
  assert.match(html, /含 1 个脚本/);
  assert.match(html, /title="scripts\/run\.sh"/);
  assert.match(html, /将替换同名/);
  assert.match(html, /只安装你信任的来源/, "scripts are called out before confirming");
  assert.match(html, /确认安装/);
  assert.doesNotMatch(html, /<b>|<skills>/);
});

test("a skill delete warns that the folder goes for good, and a removal does not", () => {
  const card = (action) =>
    renderHumanQuestion({
      question: "x",
      options: ["确认", "拒绝"],
      proposal: {
        kind: "skill_removal",
        action,
        scope: "global",
        name: "<a>",
        description: "d",
        displayPath: "~/.formicand/skills/a/SKILL.md"
      }
    });
  assert.match(card("delete"), /删除技能[^]*无法撤销/);
  assert.match(card("remove"), /从索引移除技能/);
  assert.doesNotMatch(card("remove"), /无法撤销/);
  assert.doesNotMatch(card("delete"), /<a>/);
});

test("an MCP proposal shows the whole command and a field per secret", () => {
  const card = (config, secrets) =>
    renderHumanQuestion({
      question: "x",
      options: ["确认添加", "拒绝"],
      proposal: { kind: "mcp", name: "gh", config, secrets, onTestFailure: "save_disabled" }
    });
  const local = card(
    { command: "npx", args: ["-y", "<server>"], env: { TOKEN: "{{secret:GITHUB_TOKEN}}" } },
    ["GITHUB_TOKEN"]
  );
  assert.match(local, /npx -y &lt;server&gt;/);
  assert.match(
    local,
    /TOKEN=<span class="proposal-tag">[^]*GITHUB_TOKEN<\/span>/,
    "a placeholder shows its label"
  );
  assert.equal(local.match(/data-human-secret="GITHUB_TOKEN"/g).length, 1);
  assert.match(local, /type="password"/);
  assert.match(local, /在本机运行这条命令/, "a local command is called out");
  assert.match(local, /保存但停用/);
  assert.doesNotMatch(local, /<server>/);
  const remote = card({ url: "https://example.test/mcp", headers: { "X-Team": "a" } }, []);
  assert.match(remote, /https:\/\/example\.test\/mcp/);
  assert.match(remote, /X-Team: a/);
  assert.doesNotMatch(remote, /data-human-secret|在本机运行/);
});

test("an MCP delete names the server and what it runs, and warns it cannot be undone", () => {
  const html = renderHumanQuestion({
    question: "x",
    options: ["确认删除", "拒绝"],
    proposal: { kind: "mcp_removal", name: "<gh>", target: "npx", enabled: false }
  });
  assert.match(html, /删除 MCP 服务/);
  assert.match(html, /<code class="proposal-code">npx<\/code>/);
  assert.match(html, /已停用/);
  assert.match(html, /无法撤销/);
  assert.doesNotMatch(html, /<gh>/);
});

test("a recommended option is offered as a hint the person can accept", async (t) => {
  // Showing it lets a person accept the obvious answer without reading every
  // option; nothing acts on it while the question is open.
  const workspaceRoot = await mkdtemp(join(tmpdir(), "formicand-human-rec-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const store = new HumanRequestStore(workspaceRoot);
  const request = await store.create({
    taskId: "task-1",
    runId: "run-1",
    question: "报告要什么格式？",
    options: ["Markdown", "PDF"],
    recommended: [1]
  });
  assert.deepEqual(request.recommended, [1]);
  const html = renderHumanQuestion(request);
  assert.match(
    html,
    /PDF<\/span>\s*<em class="human-option-mark">推荐/,
    "the recommended option is marked in the UI"
  );

  // An index that points at nothing is dropped rather than stored, so the UI
  // does not have to guard against it.
  const noOptions = await store.create({
    taskId: "task-1",
    runId: "run-1",
    question: "随便说点什么？",
    recommended: [0]
  });
  assert.equal(noOptions.recommended, undefined);
  const outOfRange = await store.create({
    taskId: "task-1",
    runId: "run-1",
    question: "选一个",
    options: ["甲"],
    recommended: [5]
  });
  assert.equal(outOfRange.recommended, undefined);
  assert.doesNotMatch(renderHumanQuestion(outOfRange), /推荐/);
});

test("askhuman waits for the answer, and a delivered answer is not replayed from the Inbox", async (t) => {
  // The point of the change: the answer comes back as the tool's own result, so
  // the transcript records a tool call and its result instead of a fabricated
  // user turn — which is what dragged the supervisor's "Resume this task…"
  // prompt into the conversation as though the person had typed it.
  const workspaceRoot = await mkdtemp(join(tmpdir(), "formicand-human-wait-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const store = new HumanRequestStore(workspaceRoot);
  const request = await store.create({
    taskId: "task-1",
    runId: "run-1",
    question: "继续吗？",
    options: ["继续"],
    recommended: [0]
  });

  // Answered while the tool is still waiting.
  const waiting = store.waitForAnswer("task-1", request.requestId, { pollMs: 50 });
  await store.submitAnswer("task-1", request.requestId, "继续");
  const settled = await waiting;
  assert.equal(settled.status, "answered");
  assert.equal(settled.request.answer, "继续");

  // The durable Inbox copy exists for a restart. Once the waiting tool has the
  // answer it is a duplicate, and left queued it arrived next turn as a second,
  // unprompted instruction to act on a decision already acted on.
  const inbox = new InboxStore(
    join(workspaceRoot, "task-1", "runs", "run-1", "agents", "main", "inbox-store.json")
  );
  assert.equal((await inbox.list("main")).filter((message) => message.state !== "consumed").length, 1);
  await store.consumeAnswerMessage("task-1", request.requestId);
  assert.equal((await inbox.list("main")).filter((message) => message.state !== "consumed").length, 0);
  // Consuming twice, or with nothing queued, is not an error.
  await store.consumeAnswerMessage("task-1", request.requestId);

  // Nobody answers: the wait has no deadline, it keeps waiting.
  const ignored = await store.create({ taskId: "task-1", runId: "run-1", question: "还在吗？" });
  const outcome = await Promise.race([
    store.waitForAnswer("task-1", ignored.requestId, { pollMs: 40, isCancelled: async () => false }),
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 400))
  ]);
  assert.equal(outcome, "still waiting");
  await store.cancel("task-1", ignored.requestId);
});

test("saved human questions survive store recreation, with idempotent durable answer delivery", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-human-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = new HumanRequestStore(root);
  const question = await first.create({
    taskId: "task",
    runId: "run",
    question: "确认交付格式？",
    options: ["PDF", "Markdown"]
  });
  const restored = new HumanRequestStore(root);
  assert.equal((await restored.list("task", "pending"))[0].requestId, question.requestId);
  // Simulate a stop between saving the answer and writing its Inbox message.
  await first.answer("task", question.requestId, "PDF");
  const result = await restored.submitAnswer("task", question.requestId, "Markdown");
  assert.equal(result.request.answer, "PDF");
  const inbox = new InboxStore(join(root, "task", "runs", "run", "agents", "main", "inbox-store.json"));
  const message = await inbox.lease("main");
  await inbox.consume(message.messageId);
  await Promise.all([
    restored.submitAnswer("task", question.requestId, "PDF"),
    first.submitAnswer("task", question.requestId, "PDF")
  ]);
  assert.equal((await inbox.list("main")).length, 1);
  assert.equal((await inbox.list("main"))[0].state, "consumed");
});

test("failed settings refresh after an approval preserves the outcome and retries only delivery", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-human-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const human = new HumanRequestStore(root);
  const { requestId } = await human.create({
    taskId: "task",
    runId: "run",
    question: "删除？",
    delivery: "inbox",
    options: ["确认删除", "拒绝"]
  });
  const marker = join(mainContextPaths(root, "task").directory, "prompt-refresh");
  await mkdir(marker, { recursive: true });
  let applied = 0;
  const change = async () => {
    applied++;
    return { proposalOutcome: { applied: true } };
  };
  await assert.rejects(human.submitAnswer("task", requestId, "确认删除", change), (error) =>
    ["EISDIR", "EACCES", "EPERM"].includes(error.code)
  );
  const stored = await human.read("task", requestId);
  assert.equal(stored.status, "answered");
  assert.equal(stored.proposalOutcome.applied, true);
  const inbox = new InboxStore(join(root, "task", "runs", "run", "agents", "main", "inbox-store.json"));
  assert.deepEqual(await inbox.list("main"), []);
  await rm(marker, { recursive: true });
  const retried = await human.submitAnswer("task", requestId, "拒绝", change);
  assert.equal(retried.request.answer, "确认删除");
  assert.equal(applied, 1);
  assert.equal(await takeMainPromptRefresh(root, "task"), true);
  assert.equal((await inbox.list("main"))[0].payload.proposalOutcome.applied, true);
});

test("an answer consumed while its durable Inbox write is delayed never replays", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-human-delivery-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new HumanRequestStore(root);
  const request = await store.create({ taskId: "task", runId: "run", question: "继续吗？" });
  const enqueue = InboxStore.prototype.enqueue;
  let release;
  let reached;
  const reachedEnqueue = new Promise((resolve) => {
    reached = resolve;
  });
  const delayedWrite = new Promise((resolve) => {
    release = resolve;
  });
  InboxStore.prototype.enqueue = async function (message) {
    if (message.state === "ready") {
      reached();
      await delayedWrite;
    }
    return enqueue.call(this, message);
  };
  t.after(() => {
    release();
    InboxStore.prototype.enqueue = enqueue;
  });

  const submitted = store.submitAnswer("task", request.requestId, "继续");
  await reachedEnqueue;
  assert.equal((await store.waitForAnswer("task", request.requestId)).status, "answered");
  const consumed = store.consumeAnswerMessage("task", request.requestId);
  // The tool can observe the answer before the submitting process queues its
  // durable copy. Hold the enqueue long enough to reproduce that interleaving.
  await new Promise((resolve) => setTimeout(resolve, 60));
  release();
  await Promise.all([submitted, consumed]);
  const inbox = new InboxStore(join(root, "task", "runs", "run", "agents", "main", "inbox-store.json"));
  assert.equal(
    (await inbox.list("main"))[0].state,
    "consumed",
    "the answer already reached the waiting tool"
  );
});

test("a submission retry cannot replay an answer already read directly from disk", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-human-retry-consumed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new HumanRequestStore(root);
  const request = await store.create({ taskId: "task", runId: "run", question: "继续吗？" });
  await store.answer("task", request.requestId, "继续");
  await store.consumeAnswerMessage("task", request.requestId);
  const retried = await store.submitAnswer("task", request.requestId, "停下");
  assert.equal(retried.request.answer, "继续");
  assert.equal(retried.message.state, "consumed", "a lost response retry must not inject another decision");
});

test("cancelling a waiting human question closes its durable pending obligation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-human-cancel-wait-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new HumanRequestStore(root);
  const request = await store.create({ taskId: "task", runId: "run", question: "继续吗？" });
  const result = await store.waitForAnswer("task", request.requestId, { isCancelled: async () => true });
  assert.equal(result.status, "cancelled");
  assert.equal(result.request.status, "cancelled");
  assert.deepEqual(
    await store.list("task", "pending"),
    [],
    "a stopped tool must not prevent the next turn from completing"
  );
});

test("blank choices do not change the question's recommended decision", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-human-choice-normalization-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new HumanRequestStore(root);
  const request = await store.create({
    taskId: "task",
    runId: "run",
    question: "格式？",
    options: [" ", " Markdown ", "PDF"],
    recommended: [1]
  });
  assert.deepEqual(request.options, ["Markdown", "PDF"]);
  assert.equal(
    request.options[request.recommended[0]],
    "Markdown",
    "cleaning an empty choice must preserve which choice was recommended"
  );
  const blank = await store.create({
    taskId: "task",
    runId: "run",
    question: "格式？",
    options: [" ", "PDF"],
    recommended: [0]
  });
  assert.equal(blank.recommended, undefined, "an empty recommendation must not become a different choice");
});

test("an answer Maestro has already taken is not followed by an empty turn", async (t) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "answer-taken-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const task = { taskId: "answered", activeRunId: "run", status: "completed", model: "m" };
  const resident = { taskId: "answered", runId: "run", observed: true, record: Promise.resolve({ pid: 1 }) };
  const inbox = new InboxStore(
    join(workspaceRoot, "answered", "runs", "run", "agents", "main", "inbox-store.json")
  );
  await inbox.enqueue({
    messageId: "answer",
    recipientAgentId: "main",
    kind: "human_command",
    eventId: "answer-event",
    priority: 120,
    state: "ready",
    payload: { type: "human.answer", delivery: "inbox", answer: "红" },
    createdAt: new Date().toISOString()
  });
  const pendingTurns = new Map();
  const { deliverResidentTurn } = createResidentMainTurnDelivery({
    residentMain: () => resident,
    pendingTurns,
    interjectionTargets: new Map()
  });
  const deliver = () =>
    deliverResidentTurn({
      resident,
      task,
      // Touching the Task would reopen one Maestro has finished with.
      location: { workspaceRoot, store: {} },
      prompt: "",
      continuation: true,
      submission: { source: "human" },
      messageId: "wake"
    });
  await inbox.leaseMessage("main", "answer", 60_000, "maestro");
  assert.equal((await deliver()).status, "running");
  await inbox.consume("answer");
  assert.equal((await deliver()).status, "running");
  assert.equal((await inbox.list("main")).length, 1);
  assert.equal(pendingTurns.size, 0);
});
