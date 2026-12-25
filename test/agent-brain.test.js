import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { controlAddress, controlEvents, controlRequest } from "../dist/src/kit/link/local.js";
import { Transcript } from "../dist/agent/brain/transcript.js";
import { createServer } from "node:http";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { readFixtureRequestBody } from "./http-request-body-fixture.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { twoPagePdf } from "./fixtures/two-page-pdf.mjs";
import JSZip from "jszip";

const cli = resolve("dist/agent/cli.js");
// A short root: Unix socket paths are capped near 104 bytes, and test temp roots are long.
const shortRoot = () => mkdtemp(process.platform === "win32" ? join(tmpdir(), "fa-") : "/tmp/fa-");

function startService(env) {
  const child = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (output.includes("已启动")) resolve({ child, exited });
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.once("exit", (code) => reject(new Error(`serve exited with ${code}: ${output}`)));
  });
}

/** `queen chat`, with its input piped in. */
function chat(env, args, input = "") {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, "chat", ...args], { env }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    child.stdin.end(input);
  });
}

async function brainWhen(home, ready) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const status = await controlRequest(controlAddress(home), "/brain");
    if (ready(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the brain never reached the expected state");
}

/** The text of each tool result a request carries, in order. */
const toolResults = (body) =>
  body.messages
    .filter((message) => message.role === "tool")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => part.text).join("")
    );

const userTexts = (body) =>
  body.messages.filter((message) => message.role === "user").map((message) => message.content[0].text);

test("the brain keeps one session for the owner's messages and continues it after a crash", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  const model = await modelProtocolFixture("openai-completions", (_body, requests) => ({
    text: `回答 ${requests.length}`
  }));
  const { child, exited } = await startService(env);
  try {
    assert.equal((await controlRequest(controlAddress(home), "/brain")).state, "unconfigured");
    await assert.rejects(chat(env, ["你好"]), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /还没有设置模型连接/);
      return true;
    });

    const settings = { api: "openai-completions", baseUrl: model.baseUrl, model: "protocol-fixture" };
    await controlRequest(controlAddress(home), "/model", "PUT", { ...settings, apiKey: "sk-brain" });
    assert.equal((await chat(env, ["你好"])).stdout, "回答 1\n");
    assert.equal(model.requests[0].userAgent, `Formicand-Queen/${pkg.version}`);
    const first = model.requests[0].body;
    assert.match(first.messages[0].content, /owner's personal Agent/);
    assert.match(first.messages[0].content, /ui_reference/);
    assert.doesNotMatch(first.messages[0].content, /<model>|provider: formicand-/);
    assert.doesNotMatch(first.messages[0].content, /### Charts|### Layouts|At most one view/);
    assert.deepEqual(
      first.tools.map((tool) => tool.function.name).sort(),
      (process.platform === "win32"
        ? [
            "read",
            "edit",
            "write",
            "grep",
            "find",
            "powershell",
            ...(first.tools.some((tool) => tool.function.name === "bash") ? ["bash"] : [])
          ]
        : ["read", "bash", "edit", "write", "grep", "find"]
      )
        .concat([
          "search",
          "visit",
          "memory",
          "load_skill",
          "ui_reference",
          "read_attachment",
          "install_skill",
          "remove_skill",
          "add_mcp_server",
          "remove_mcp_server",
          "list_nodes",
          "dispatch_job",
          "read_jobs",
          "message_job",
          "answer_job",
          "stop_job",
          "search_history",
          "read_history",
          "computer_status",
          "computer_discover",
          "computer_open_app",
          "computer_select",
          "computer_release",
          "computer_observe",
          "computer_wait",
          "computer_act",
          "browser_open",
          "browser_observe",
          "browser_act",
          "browser_wait",
          "browser_close",
          // The browser extension's native host exists on macOS and Windows.
          ...(process.platform === "darwin" || process.platform === "win32" ? ["browser_handoff"] : [])
        ])
        .sort()
    );
    assert.match(
      userTexts(first)[0],
      /^<message from="owner" via="terminal" at="[^"]+">\n你好\n<\/message>$/
    );

    // Piped lines are one conversation, each waiting for the reply before it.
    assert.equal((await chat(env, [], "第二句\n\n第三句\n")).stdout, "回答 2\n回答 3\n");
    assert.equal(userTexts(model.requests[2].body).length, 3);

    // A crashed brain comes back on the same session.
    const { pid } = await brainWhen(home, (status) => status.state === "ready");
    process.kill(pid, "SIGKILL");
    await brainWhen(home, (status) => status.state === "ready" && status.pid !== pid);
    await chat(env, ["还在吗"]);
    assert.deepEqual(
      userTexts(model.requests[3].body).map((text) => text.split("\n")[1]),
      ["你好", "第二句", "第三句", "还在吗"]
    );
    assert.equal((await readdir(join(home, "brain", "sessions"))).length, 1);

    // A new model takes over the same conversation.
    const { pid: before } = await brainWhen(home, (status) => status.state === "ready");
    await controlRequest(controlAddress(home), "/model", "PUT", { model: "fixture-2" });
    const { pid: after } = await brainWhen(
      home,
      (status) => status.state === "ready" && status.pid !== undefined && status.pid !== before
    );
    await chat(env, ["换了模型"]);
    assert.equal(model.requests[4].body.model, "fixture-2");
    assert.equal(userTexts(model.requests[4].body).length, 5);

    // Stopping the service stops the brain with it.
    child.kill("SIGTERM");
    assert.equal(await exited, 0);
    assert.throws(() => process.kill(after, 0), { code: "ESRCH" });
  } finally {
    child.kill("SIGKILL");
    await exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});

/** A Chat Completions service whose replies report the token usage `reply` gives. */
async function usageModel(reply) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = JSON.parse(await readFixtureRequestBody(request));
    requests.push(body);
    const { text, promptTokens } = reply(body, requests.length);
    const chunk = (value) =>
      `data: ${JSON.stringify({ id: "u", object: "chat.completion.chunk", created: 1, model: body.model, ...value })}\n\n`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      chunk({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) +
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        chunk({
          choices: [],
          usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 }
        }) +
        "data: [DONE]\n\n"
    );
  });
  const port = await listenOnFixtureHttpPort(server);
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test("a full window hands over to a new one with a summary and the messages", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  const summaryRequest = (body) => /handoff summary/.test(body.messages[0].content);
  // The first reply fills the default 256K window; the summary request gets a summary.
  const model = await usageModel((body, count) =>
    summaryRequest(body)
      ? { text: "<analysis>…</analysis><summary>主人在问天气。</summary>", promptTokens: 1_000 }
      : { text: `回答 ${count}`, promptTokens: count === 1 ? 250_000 : 2_000 }
  );
  const { writeMemory } = await import("../dist/src/kit/memory/memory-store.js");
  await writeMemory(join(home, "memory"), {
    name: "owner-city",
    type: "user",
    description: "主人住在杭州",
    body: "主人住在杭州。"
  });
  const { child, exited } = await startService(env);
  try {
    // Instructions saved in settings go into the prompt, ahead of the memory index.
    await controlRequest(controlAddress(home), "/profile", "PUT", { instructions: "叫我小孙。" });
    await controlRequest(controlAddress(home), "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "unknown-model",
      apiKey: "sk-brain"
    });
    await chat(env, ["今天天气怎么样"]);
    assert.match(
      model.requests[0].messages[0].content,
      /## The owner's instructions\n\n[^]*叫我小孙。[^]*## Memory\n\nMemories you saved[^]*- owner-city \[user, [\d-]+\] 主人住在杭州/
    );
    await chat(env, ["那明天呢"]);
    assert.equal(model.requests.filter(summaryRequest).length, 1);
    const last = model.requests.at(-1);
    const page = last.messages.find((message) => message.role === "user").content[0].text;
    assert.match(page, /# Context window handoff\n\nThis conversation continues/);
    assert.match(page, /## Summary\n主人在问天气。/);
    assert.match(page, /## Memory\nMemories you saved[^]*- owner-city \[user, [\d-]+\] 主人住在杭州/);
    assert.match(page, /## User messages\nUser #1\n<message from="owner"[^>]*>\n今天天气怎么样/);
    assert.match(userTexts(last).at(-1), /那明天呢/);
  } finally {
    child.kill("SIGKILL");
    await exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Queen leaves ready as soon as the old process exits for a settings reload", async (t) => {
  const { Brain } = await import("../dist/agent/brain/brain.js");
  const home = await shortRoot();
  t.after(() => rm(home, { recursive: true, force: true }));
  const brain = new Brain(home, undefined);
  await brain.open();
  const states = [];
  brain.on("event", (event) => {
    if (event.type === "state") states.push(event.state);
  });
  // Observe the gap before the next launch has read its settings.
  let atLaunch;
  Object.assign(brain, {
    state: "ready",
    child: { pid: 42 },
    reloadAfterTurn: true,
    start: async () => {
      atLaunch = brain.status();
    }
  });
  brain.exited("settings changed", 0);
  assert.equal(atLaunch.state, "starting");
  assert.equal(atLaunch.pid, undefined);
  assert.deepEqual(states, ["starting"]);
  await brain.close();
});

test("the sender of a message hears whether it got into the session", async (t) => {
  const { Brain } = await import("../dist/agent/brain/brain.js");
  const home = await shortRoot();
  t.after(() => rm(home, { recursive: true, force: true }));
  const brain = new Brain(home, undefined);
  await brain.open();
  // A Pi that refuses the first prompt and takes the second.
  let refuse = true;
  const command = () => (refuse ? Promise.reject(new Error("没有这个模型")) : Promise.resolve({}));
  Object.assign(brain, { state: "ready", rpc: { command } });
  const heard = [];
  const send = () => brain.send("汇报", { from: "node" }, [], (taken) => heard.push(taken));
  send();
  assert.deepEqual(heard, []);
  await new Promise(setImmediate);
  assert.deepEqual(heard, [false]);
  refuse = false;
  send();
  await new Promise(setImmediate);
  assert.deepEqual(heard, [false]);
  brain.event({ type: "message_end", message: { role: "user", content: [] } });
  brain.event({ type: "agent_settled" });
  assert.deepEqual(heard, [false, true]);
  await brain.close();
});

test("the Queen view reference returns only the requested topic", async () => {
  const { registerUiReference } = await import("../dist/agent/brain/ui-reference.js");
  let tool;
  registerUiReference({ registerTool: (definition) => (tool = definition) });
  for (const [topic, term] of Object.entries({
    expressions: "cnum",
    parts: "checklist",
    charts: "Vega-Lite",
    layouts: "Digest",
    drawing: "shapes",
    jsx: "useState"
  })) {
    const { content, details } = await tool.execute("reference", { topic });
    assert.equal(details.topic, topic);
    assert.ok(content[0].text.includes(term));
    assert.equal(content[0].text.includes("useState"), topic === "jsx");
  }
});

test("a Queen choice is accepted once per group, including while queued and after a restart", async (t) => {
  const { Brain } = await import("../dist/agent/brain/brain.js");
  const { parseChoice } = await import("../dist/agent/brain/incoming.js");
  const home = await shortRoot();
  t.after(() => rm(home, { recursive: true, force: true }));
  const brain = new Brain(home, undefined);
  await brain.open();
  const prompts = [];
  const command = async (_type, { message }) => prompts.push(message);
  Object.assign(brain, { state: "ready", rpc: { command } });
  const owner = { from: "owner", via: "client" };
  const turnId = brain.send("试算", owner).id;
  const choice = parseChoice({
    turnId,
    block: "a12c.0",
    path: "body[2].children[0]",
    group: "body[2].children",
    caption: "就 5%",
    values: { rate: 5, plan: "B", switchOn: true }
  });
  assert.throws(() => parseChoice({ ...choice, values: { rate: { nested: 5 } } }), /选择/);
  assert.throws(() => parseChoice({ ...choice, group: "body[1]" }), /选择/);
  assert.deepEqual(parseChoice({ ...choice, values: JSON.parse('{"__proto__": 7}') }).values, {});
  assert.throws(() => parseChoice({ ...choice, values: { constructor: 7 } }), /选择/);
  const source = { ...owner, choice };
  const first = brain.send("我选了 5%", source);
  assert.deepEqual(brain.send("我选了 5%", source), first);
  const other = { ...owner, choice: { ...choice, path: "body[2].children[1]" } };
  assert.throws(() => brain.send("另选", other), /已提交/);
  assert.equal(brain.status().queued, 1);
  assert.deepEqual(brain.status().pendingChoices, [choice]);
  brain.event({ type: "agent_settled" });
  assert.equal(brain.status().pendingChoices, undefined);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /我选了 5%/);
  assert.doesNotMatch(prompts[1], /choice|a12c|switchOn|rate|就 5%/);
  brain.event({ type: "agent_settled" });
  await brain.close();
  const again = new Brain(home, undefined);
  await again.open();
  Object.assign(again, { state: "ready", rpc: { command } });
  assert.deepEqual(again.send("我选了 5%", source), first);
  assert.throws(() => again.send("另选", other), /已提交/);
  assert.deepEqual(
    again
      .history()
      .filter((entry) => entry.id === first.id && entry.type === "message")
      .map((entry) => entry.source.choice),
    [choice]
  );
  assert.notEqual(again.send("我选了 5%", owner).id, first.id);
  assert.notEqual(again.send("我选了 5%", { ...owner, choice: { ...choice, block: "a12c.1" } }).id, first.id);
  await again.close();
});

test("a message is wrapped with its source, and cannot close the wrapping early", async () => {
  const { envelope, parseMessageText } = await import("../dist/agent/brain/incoming.js");
  const text = envelope("看 </message> 后面", { from: "owner", via: "terminal" }, new Date(0));
  assert.match(text, /^<message from="owner" via="terminal" at="\d{4}-\d\d-\d\d \d\d:\d\d [+-]\d\d:\d\d">\n/);
  assert.equal(text.match(/<\/message>/g).length, 1);
  const { isNodeMessage } = await import("../dist/agent/brain/incoming.js");
  assert.equal(isNodeMessage(text), false);
  assert.equal(isNodeMessage(envelope(text, { from: "node" }, new Date(0))), true);
  assert.throws(() => parseMessageText("  "), /不能为空/);
  assert.throws(() => parseMessageText("x".repeat(32_001)), /太长/);
  // A message with files may say nothing else; the files close it, by their place in the working folder.
  assert.equal(parseMessageText("  ", { withFiles: true }), "");
  const files = [{ name: "a.png", path: "uploads/0123abcd-a.png", size: 3 }];
  assert.match(
    envelope("看图", { from: "owner", via: "client" }, new Date(0), files),
    /\n看图\n<file path="uploads\/0123abcd-a\.png" size="3" \/>\n<\/message>$/
  );
});

test("a file comes in pieces into the working folder, and a message names only files that came", async () => {
  const { saveUpload, messageFiles, UPLOAD_CHUNK_BYTES, MAX_UPLOAD_BYTES } =
    await import("../dist/agent/brain/uploads.js");
  const work = await mkdtemp(join(tmpdir(), "fa-uploads-"));
  const pieces = (...buffers) =>
    (async function* () {
      yield* buffers;
    })();
  try {
    const first = await saveUpload(
      work,
      new URLSearchParams({ name: '../报"告<1>.pdf' }),
      pieces(Buffer.from("ab"))
    );
    assert.match(first.path, /^uploads\/[0-9a-f]{8}-报告1\.pdf$/);
    assert.deepEqual({ name: first.name, size: first.size }, { name: "报告1.pdf", size: 2 });
    const next = await saveUpload(
      work,
      new URLSearchParams({ path: first.path, offset: "2" }),
      pieces(Buffer.from("cd"))
    );
    assert.equal(next.size, 4);
    assert.equal(await readFile(join(work, first.path), "utf8"), "abcd");
    // A piece that does not start where the file ends is refused, and the file with it.
    await assert.rejects(
      saveUpload(work, new URLSearchParams({ path: first.path, offset: "2" }), pieces(Buffer.from("x"))),
      /接续的位置不对/
    );
    await assert.rejects(stat(join(work, first.path)), { code: "ENOENT" });
    // So are a piece past its size, a file past the limit, and a path outside the uploads.
    await assert.rejects(
      saveUpload(work, new URLSearchParams({ name: "big" }), pieces(Buffer.alloc(UPLOAD_CHUNK_BYTES + 1))),
      /这一段文件太大/
    );
    const big = await saveUpload(work, new URLSearchParams({ name: "big" }), pieces(Buffer.alloc(1)));
    await writeFile(join(work, big.path), Buffer.alloc(MAX_UPLOAD_BYTES));
    await assert.rejects(
      saveUpload(
        work,
        new URLSearchParams({ path: big.path, offset: String(MAX_UPLOAD_BYTES) }),
        pieces(Buffer.from("x"))
      ),
      /文件太大/
    );
    assert.deepEqual(await readdir(join(work, "uploads")), []);
    const kept = await saveUpload(work, new URLSearchParams({ name: "a.txt" }), pieces(Buffer.from("hi")));
    assert.deepEqual(await messageFiles(work, [kept.path]), [kept]);
    assert.deepEqual(await messageFiles(work, undefined), []);
    await assert.rejects(messageFiles(work, ["uploads/../../secret"]), /不是上传的文件/);
    await assert.rejects(messageFiles(work, ["uploads/0123abcd-gone.txt"]), /文件不在了/);
    await assert.rejects(messageFiles(work, "uploads/x"), /文件路径列表/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("a transcript left mid-turn by a crash is closed and repaired when read again", async () => {
  const root = await mkdtemp(join(tmpdir(), "fa-transcript-"));
  try {
    const file = join(root, "transcript.jsonl");
    const line = (value) => `${JSON.stringify(value)}\n`;
    await writeFile(
      file,
      line({ type: "message", id: "a", source: { via: "client" }, text: "hi", at: "x", seq: 1 }) +
        line({ type: "settled", id: "a", seq: 2 }) +
        "null\n" +
        line({ type: "message", id: "b", source: { via: "client" }, text: "go", at: "x", seq: 3 }) +
        line({
          type: "activity",
          id: "b",
          record: {
            type: "tool_execution_start",
            toolName: "bash",
            args: { command: "ls" },
            occurredAt: "x"
          },
          seq: 4
        }) +
        '{"type":"activity","id":"b","re'
    );
    const transcript = new Transcript(file);
    await transcript.open();
    assert.deepEqual(
      transcript.list().map((event) => [event.seq, event.type, event.id]),
      [
        [1, "message", "a"],
        [2, "settled", "a"],
        [3, "message", "b"],
        [4, "activity", "b"],
        [5, "error", "b"],
        [6, "settled", "b"]
      ]
    );
    transcript.add({ type: "message", id: "c", source: { via: "client" }, text: "next", at: "x" });
    await transcript.flush();
    const again = new Transcript(file);
    await again.open();
    assert.deepEqual(
      again.list().map((event) => event.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
      "the torn line no longer swallows the next event, and turn c is closed too"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a turn keeps Pi's steps without signatures, image bytes or outputs past their size", async () => {
  const { activityRecord } = await import("../dist/agent/brain/activity.js");
  const long = "x".repeat(10_000);
  const end = activityRecord({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "想一想", thinkingSignature: "sig".repeat(1000) },
        { type: "text", text: long },
        { type: "toolCall", id: "c1", name: "write", arguments: { path: "a.md", content: long } }
      ],
      stopReason: "toolUse",
      timestamp: 5,
      usage: { input: 1 }
    }
  });
  assert.equal(end.keep, true);
  assert.match(end.record.occurredAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(end.record.message.content[0], { type: "thinking", thinking: "想一想" });
  assert.equal(end.record.message.content[1].text, long, "what the brain said is kept whole");
  assert.equal(end.record.message.content[2].arguments.content.length, 4_001);
  assert.equal(end.record.message.usage, undefined);
  const result = activityRecord({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "read",
    result: {
      content: [
        { type: "text", text: long },
        { type: "image", mimeType: "image/png", data: "AAAA" }
      ],
      details: { truncation: {} }
    },
    isError: false
  });
  assert.deepEqual(result.record.result.content[1], { type: "image", mimeType: "image/png" });
  assert.equal(result.record.result.content[0].text.length, 4_001);
  assert.equal(result.record.result.details, undefined);
  assert.equal(result.record.source, undefined, "only a page read counts as a source");
  const visit = (isError, details) =>
    activityRecord({
      type: "tool_execution_end",
      toolCallId: "v1",
      toolName: "visit",
      result: { content: [{ type: "text", text: long }], details },
      isError
    }).record.source;
  assert.deepEqual(visit(false, { url: "https://example.org/a", title: " Page\n one ", content: long }), {
    url: "https://example.org/a",
    title: "Page one"
  });
  assert.deepEqual(visit(false, { url: "https://example.org/b" }), { url: "https://example.org/b" });
  assert.equal(visit(true, { url: "https://example.org/c" }), undefined, "a failed read is no source");
  const delta = activityRecord({
    type: "message_update",
    message: { role: "assistant", content: [] },
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你", partial: { content: [] } }
  });
  assert.equal(delta.keep, false);
  assert.deepEqual(delta.record.assistantMessageEvent, { type: "text_delta", contentIndex: 0, delta: "你" });
  assert.equal(activityRecord({ type: "message_start", message: { role: "user" } }), undefined);
  assert.equal(activityRecord({ type: "agent_start" }), undefined);
});

test("a transcript past its size is written down to half of it, however few events that leaves", async () => {
  const root = await mkdtemp(join(tmpdir(), "fa-transcript-"));
  try {
    const file = join(root, "transcript.jsonl");
    const transcript = new Transcript(file);
    await transcript.open();
    const long = "x".repeat(300 * 1024);
    for (let index = 0; index < 20; index += 1)
      transcript.add({
        type: "activity",
        id: `t${index}`,
        record: {
          type: "message_end",
          occurredAt: "x",
          message: { role: "assistant", content: [{ type: "text", text: long }] }
        }
      });
    await transcript.flush();
    const size = (await stat(file)).size;
    assert.ok(size <= 4 * 1024 * 1024, `file is ${size} bytes`);
    assert.ok(transcript.list().length < 20);
    assert.equal(transcript.list().at(-1).seq, 20);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the transcript keeps each turn in order and outlives a restart", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  const model = await modelProtocolFixture("openai-completions", (_body, requests) => ({
    text: `回答 ${requests.length}`
  }));
  let service = await startService(env);
  try {
    assert.deepEqual(await controlRequest(controlAddress(home), "/brain/history"), { events: [] });
    const settings = { api: "openai-completions", baseUrl: model.baseUrl, model: "protocol-fixture" };
    await controlRequest(controlAddress(home), "/model", "PUT", { ...settings, apiKey: "sk-brain" });
    await chat(env, ["你好"]);
    // Each step is kept as Pi recorded it; what the brain said is in its message's ending.
    const shape = ({ events }) =>
      events.flatMap(({ type, source, text, record }) =>
        type !== "activity"
          ? [[type, source?.via ?? null, text ?? null]]
          : record.type === "message_end"
            ? [["reply", null, record.message.content.map((part) => part.text ?? "").join("")]]
            : []
      );
    const numbered = ({ events }) => events.every((event, index) => event.seq === index + 1);
    const first = await controlRequest(controlAddress(home), "/brain/history");
    assert.deepEqual(shape(first), [
      ["message", "terminal", "你好"],
      ["reply", null, "回答 1"],
      ["settled", null, null]
    ]);
    assert.ok(numbered(first));
    assert.deepEqual(
      first.events.filter((event) => event.type === "activity").map((event) => event.record.type),
      ["turn_start", "message_start", "message_end", "turn_end"],
      "the pieces a message was written in are streamed, not kept"
    );
    assert.equal(new Set(first.events.map((event) => event.id)).size, 1);

    service.child.kill("SIGTERM");
    assert.equal(await service.exited, 0);
    service = await startService(env);
    assert.deepEqual(await controlRequest(controlAddress(home), "/brain/history"), first);
    await brainWhen(home, (status) => status.state === "ready");
    await chat(env, ["再来"]);
    const second = await controlRequest(controlAddress(home), "/brain/history");
    assert.deepEqual(shape(second).slice(3), [
      ["message", "terminal", "再来"],
      ["reply", null, "回答 2"],
      ["settled", null, null]
    ]);
    assert.ok(numbered(second));
  } finally {
    service.child.kill("SIGKILL");
    await service.exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the brain works in its own folder with Pi's tools, which stay out of its data", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  const steps = [
    {
      name: "bash",
      arguments: {
        command:
          'pwd && printf 你好 > note.txt && echo "home=${FORMICAND_AGENT_BRAIN_HOME-none}/${FORMICAND_AGENT_HOME-none} model=${FORMICAND_AGENT_BRAIN_MODEL-none}"; env | grep -c brain-secret'
      }
    },
    { name: "read", arguments: { path: "../../model.json" } },
    { name: "bash", arguments: { command: `ls ${join(home, "secrets")}` } },
    { name: "bash", arguments: { command: "pkill -f node" } },
    { text: "做完了" }
  ];
  const model = await modelProtocolFixture(
    "openai-completions",
    (_body, requests) => steps[requests.length - 1]
  );
  const { child, exited } = await startService(env);
  try {
    await controlRequest(controlAddress(home), "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "protocol-fixture",
      apiKey: "sk-brain-secret"
    });
    // A search key reaches the brain's tools only; the commands it runs never see it.
    const search = await controlRequest(controlAddress(home), "/search", "PUT", {
      services: { tavily: { apiKey: "tv-brain-secret" } }
    });
    assert.equal(search.services.find((service) => service.id === "tavily").hasKey, true);
    assert.doesNotMatch(JSON.stringify(search), /tv-brain-secret/);
    const { stdout, stderr } = await chat(env, ["记一下"]);
    assert.equal(stdout, "做完了\n");
    assert.match(stderr, /› bash：pwd && printf 你好 > note\.txt && echo/);
    assert.match(stderr, /› read：\.\.\/\.\.\/model\.json/);

    const results = toolResults(model.requests.at(-1).body);
    assert.equal(results.length, 4);
    // Commands start in the working folder, and their environment carries neither a key nor the home.
    assert.match(results[0], /\/home\/brain\/work\n/);
    assert.match(results[0], /home=none\/none model=none\n0\n/);
    assert.equal(await readFile(join(home, "brain", "work", "note.txt"), "utf8"), "你好");
    assert.match(results[1], /\.\.\/\.\.\/model\.json is the personal Agent's own data/);
    assert.match(results[2], /secrets is the personal Agent's own data/);
    assert.match(results[3], /pkill stops every process with that name/);
  } finally {
    child.kill("SIGKILL");
    await exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("no key shows in the brain's arguments or starting environment, which any command of the user can read", async (t) => {
  if (process.platform === "win32") return t.skip("read with ps");
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  const model = await modelProtocolFixture("openai-completions", () => ({ text: "在" }));
  await mkdir(join(home, "secrets"), { recursive: true });
  await writeFile(join(home, "secrets", "mcp-secrets"), '{"notes":{"0":"mcp-brain-secret"}}');
  await writeFile(join(home, "secrets", "search-tavily-key"), "tv-brain-secret");
  const { child, exited } = await startService(env);
  try {
    await controlRequest(controlAddress(home), "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "protocol-fixture",
      apiKey: "sk-brain-secret"
    });
    const { pid } = await brainWhen(home, (status) => status.pid !== undefined);
    // Read while it starts: on macOS ps loses sight of the environment once the brain names its process.
    const { stdout } = await promisify(execFile)("ps", ["eww", "-o", "command=", "-p", String(pid)]);
    assert.match(stdout, /FORMICAND_AGENT_BRAIN_MODEL=/);
    assert.deepEqual(stdout.match(/\w+-brain-secret/g), null);
    // The brain still has its key.
    assert.equal((await chat(env, ["在吗"])).stdout, "在\n");
    assert.equal(model.requests.at(-1).authorization, "Bearer sk-brain-secret");
  } finally {
    child.kill("SIGKILL");
    await exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Queen searches its work folder and reads PDF text without fd, rg or Python", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const work = join(home, "brain", "work");
  const env = {
    ...process.env,
    PATH: join(root, "bin"),
    FORMICAND_PYTHON: join(root, "missing-python"),
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  await mkdir(work, { recursive: true });
  await writeFile(join(work, "notes.txt"), "marker-queen-file");
  await writeFile(join(work, "pages.pdf"), twoPagePdf());
  const zip = await new JSZip()
    .file("notes.md", "queen-archive-member")
    .generateAsync({ type: "nodebuffer" });
  await writeFile(join(work, "archive.zip"), zip);
  const steps = [
    { name: "find", arguments: { pattern: "*.txt" } },
    { name: "grep", arguments: { pattern: "marker-queen-file" } },
    { name: "read_attachment", arguments: { path: "work/pages.pdf", page: 1 } },
    { name: "read_attachment", arguments: { path: "work/archive.zip", entry: "notes.md" } },
    { name: "grep", arguments: { pattern: "hidden", path: "../../secrets" } },
    { text: "读完了" }
  ];
  const model = await modelProtocolFixture("openai-completions", (_, requests) => steps[requests.length - 1]);
  const { child, exited } = await startService(env);
  try {
    await controlRequest(controlAddress(home), "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "protocol-fixture",
      apiKey: "sk-queen-test"
    });
    await assert.rejects(
      controlRequest(controlAddress(home), "/brain/preview?path=work/archive.zip&entry=notes.md"),
      /压缩包仅支持下载原文件/
    );
    await chat(env, ["查找并读文件"]);
    const results = toolResults(model.requests.at(-1).body);
    assert.match(results[0], /notes\.txt/);
    assert.match(results[1], /notes\.txt.*marker-queen-file/);
    assert.match(results[2], /中文/);
    assert.match(results[3], /queen-archive-member/);
    assert.match(results[4], /own data/);
  } finally {
    child.kill("SIGTERM");
    await exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a long page reaches the brain in parts it reads to the end, none of them kept out of its sight", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const page = Array.from(
    { length: 400 },
    (_, index) =>
      `Paragraph ${String(index).padStart(3, "0")} ${"of a page the brain reads to its end. ".repeat(4)}`
  ).join("\n\n");
  const fetches = [];
  const exa = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (req.method !== "POST" || body.method?.startsWith("notifications/")) {
      res.writeHead(req.method === "POST" ? 202 : 405);
      return res.end();
    }
    if (body.params?.name === "web_fetch_exa") fetches.push(body.params.arguments.urls[0]);
    const result =
      body.method === "initialize"
        ? {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "local-exa", version: "1" }
          }
        : body.method === "tools/list"
          ? { tools: [] }
          : {
              structuredContent: { results: [{ title: "Long", url: "https://example.org/long", text: page }] }
            };
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "brain-fixture" });
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`);
  });
  const port = await listenOnFixtureHttpPort(exa);
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: "",
    FORMICAND_AGENT_WEB_SEARCH_SERVICES: "exa",
    FORMICAND_AGENT_EXA_MCP_ENDPOINT: `http://127.0.0.1:${port}/mcp`,
    FORMICAND_AGENT_WEB_LOCAL_READ: "0"
  };
  const model = await modelProtocolFixture("openai-completions", (body) => {
    const last = toolResults(body).at(-1);
    if (last === undefined) return { name: "visit", arguments: { url: "https://example.org/long" } };
    const next = / with start (\d+) for the next part\./.exec(last)?.[1];
    return next
      ? { name: "visit", arguments: { url: "https://example.org/long", start: Number(next) } }
      : { text: "读完了" };
  });
  const { child, exited } = await startService(env);
  try {
    await controlRequest(controlAddress(home), "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "protocol-fixture",
      apiKey: "sk-brain"
    });
    const { stdout } = await chat(env, ["读一下"]);
    assert.equal(stdout, "读完了\n");
    const parts = toolResults(model.requests.at(-1).body);
    assert.ok(parts.length >= 3, `${parts.length} parts`);
    for (const part of parts) assert.doesNotMatch(part, /Output too large/);
    // Every paragraph reached the model once, in order.
    assert.deepEqual(
      parts.join("").match(/Paragraph \d{3}/g),
      Array.from({ length: 400 }, (_, index) => `Paragraph ${String(index).padStart(3, "0")}`)
    );
    assert.deepEqual(fetches, ["https://example.org/long"]);
  } finally {
    child.kill("SIGKILL");
    await exited;
    await model.close();
    exa.closeAllConnections();
    await new Promise((done) => exa.close(done));
    await rm(root, { recursive: true, force: true });
  }
});

test("the brain reads back a result its context archived, by search or by the path it was shown", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  let archive, match;
  const model = await modelProtocolFixture("openai-completions", (body, requests) => {
    const results = toolResults(body);
    // A failed step ends the turn with its reason, rather than an error the brain retries.
    try {
      return step(results, requests.length);
    } catch (error) {
      return { text: `fixture failed: ${error.message}` };
    }
  });
  const step = (results, count) => {
    switch (count) {
      case 1:
        return {
          name: "bash",
          arguments: {
            command: `node -e "process.stdout.write('QUEEN_HEAD ' + 'z'.repeat(15000) + ' QUEEN_MIDDLE ' + 'z'.repeat(15000))"`
          }
        };
      case 2:
        // Too large for the context: a preview of its ends and where the whole of it went.
        archive = /Full output saved to: (tool-results\/\S+\.json)/.exec(results.at(-1))?.[1];
        return {
          name: "search_history",
          arguments: { query: "QUEEN_MIDDLE", role: "toolResult", tool: "bash" }
        };
      case 3:
        [match] = JSON.parse(results.at(-1));
        return {
          name: "read_history",
          arguments: { id: match.id, start: match.offset, end: match.offset + "QUEEN_MIDDLE".length }
        };
      case 4:
        return {
          name: "read_history",
          arguments: { id: archive, start: match.offset, end: match.offset + "QUEEN_MIDDLE".length }
        };
      default:
        return { text: "找回来了" };
    }
  };
  const { child, exited } = await startService(env);
  try {
    await controlRequest(controlAddress(home), "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "protocol-fixture",
      apiKey: "sk-brain"
    });
    const { stdout } = await chat(env, ["把刚才的输出找回来"]);
    assert.equal(stdout, "找回来了\n");
    assert.ok(archive, "the archive path was shown");
    assert.doesNotMatch(toolResults(model.requests[1].body).at(-1), /QUEEN_MIDDLE/);
    assert.equal(match.offset, "QUEEN_HEAD ".length + 15_000 + 1);
    const [byEntry, byPath] = toolResults(model.requests.at(-1).body).slice(-2);
    for (const read of [byEntry, byPath]) assert.equal(read.split("\n").at(-1), "QUEEN_MIDDLE");
  } finally {
    child.kill("SIGKILL");
    await exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("stopping a turn ends its command and lets the next message run", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  const marker = "47.125";
  const model = await modelProtocolFixture("openai-completions", (body) =>
    /慢慢来/.test(userTexts(body).at(-1)) && toolResults(body).length === 0
      ? { name: "bash", arguments: { command: `sleep ${marker}` } }
      : { text: "好的" }
  );
  const { child, exited } = await startService(env);
  const address = controlAddress(home);
  const seen = [];
  let notify = () => {};
  const events = controlEvents(address, "/brain/events", (event) => {
    seen.push(event);
    notify();
  });
  const until = (match) =>
    new Promise((resolve) => {
      const check = () => {
        const found = seen.find(match);
        if (found) resolve(found);
      };
      notify = check;
      check();
    });
  try {
    await controlRequest(address, "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "protocol-fixture",
      apiKey: "sk-brain"
    });
    await brainWhen(home, (status) => status.state === "ready");
    assert.deepEqual(await controlRequest(address, "/brain/stop", "POST"), { stopped: false });
    const { id } = await controlRequest(address, "/brain/messages", "POST", { text: "慢慢来" });
    // Taking the message up says the brain is busy, which the clients show as running.
    await until((event) => {
      const taken = seen.findIndex((kept) => kept.type === "message" && kept.id === id);
      return taken >= 0 && event.type === "state" && event.busy && seen.indexOf(event) > taken;
    });
    await until(
      (event) => event.type === "activity" && event.record.type === "tool_execution_start" && event.id === id
    );
    const started = Date.now();
    assert.deepEqual(await controlRequest(address, "/brain/stop", "POST"), { stopped: true });
    const settled = await until((event) => event.type === "settled" && event.id === id);
    assert.equal(settled.stopped, true, "the turn says the owner stopped it");
    assert.ok(Date.now() - started < 10_000, "the stopped turn settles without waiting for the command");
    if (process.platform !== "win32") {
      const { stdout } = await promisify(execFile)("ps", ["-axo", "command"]);
      assert.doesNotMatch(stdout, new RegExp(`sleep ${marker.replace(".", "\\.")}`));
    }

    assert.equal((await chat(env, ["还在吗"])).stdout, "好的\n");
  } finally {
    events.close();
    child.kill("SIGKILL");
    await exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed turn is retried in place, and the owner's reasoning level reaches the model", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  // The first request is refused as an expired key is; the rest answer.
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = JSON.parse(await readFixtureRequestBody(request));
    requests.push(body);
    if (requests.length === 1) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"error":{"message":"Your API key has expired.","code":"expired_secret_key"}}');
      return;
    }
    const chunk = (value) =>
      `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: body.model, ...value })}\n\n`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      chunk({ choices: [{ index: 0, delta: { content: `回答 ${requests.length}` }, finish_reason: null }] }) +
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n"
    );
  });
  const port = await listenOnFixtureHttpPort(server);
  const { child, exited } = await startService(env);
  const address = controlAddress(home);
  const seen = [];
  let notify = () => {};
  const events = controlEvents(address, "/brain/events", (event) => {
    seen.push(event);
    notify();
  });
  const until = (match) =>
    new Promise((resolve) => {
      const check = () => {
        const found = seen.find(match);
        if (found) resolve(found);
      };
      notify = check;
      check();
    });
  try {
    await controlRequest(address, "/model", "PUT", {
      api: "openai-completions",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "unlisted-model",
      apiKey: "sk-brain"
    });
    await brainWhen(home, (status) => status.state === "ready");
    const { id } = await controlRequest(address, "/brain/messages", "POST", { text: "你好" });
    await until((event) => event.type === "settled" && event.id === id);
    assert.match(seen.find((event) => event.type === "error" && event.id === id).message, /401/);
    await assert.rejects(controlRequest(address, "/brain/retry", "POST", { id: "elsewhere" }), /只能重试/);

    // The same turn runs on; the brain is asked to go on, not given the message again.
    assert.deepEqual(await controlRequest(address, "/brain/retry", "POST", { id }), { id });
    await assert.rejects(controlRequest(address, "/brain/retry", "POST", { id }), /只能重试/);
    const settled = await until(
      (event) =>
        event.type === "settled" &&
        event.id === id &&
        event.seq > 0 &&
        seen.some((kept) => kept.type === "retry" && kept.seq < event.seq)
    );
    assert.ok(settled);
    assert.ok(
      !seen.some(
        (event) =>
          event.type === "message" &&
          event.id === id &&
          event.seq > seen.find((kept) => kept.type === "retry").seq
      )
    );
    const texts = userTexts(requests[1]).map((text) => text.split("\n")[1]);
    assert.deepEqual(texts, [
      "你好",
      "上一轮没有完成就中断了（见上面的错误）。请从中断的地方接着完成上一条消息。"
    ]);
    assert.deepEqual(
      (await controlRequest(address, "/brain/history")).events
        .filter((event) => event.id === id)
        .map((event) => event.type)
        .filter((type) => type !== "activity"),
      ["message", "error", "settled", "retry", "settled"]
    );
    await assert.rejects(controlRequest(address, "/brain/retry", "POST", { id }), /只能重试/);

    // A model models.dev does not know thinks only when the owner says how hard.
    assert.deepEqual(await controlRequest(address, "/model/thinking"), {
      levels: ["off", "low", "medium", "high", "xhigh", "max"],
      chosen: null,
      fallback: "off",
      thinking: "off"
    });
    assert.equal(requests[1].reasoning_effort, undefined);
    const { pid } = await brainWhen(home, (status) => status.state === "ready" && !status.busy);
    await assert.rejects(controlRequest(address, "/model/thinking", "PUT", { level: "loud" }), /思考强度/);
    assert.equal(
      (await controlRequest(address, "/model/thinking", "PUT", { level: "high" })).thinking,
      "high"
    );
    // Declared without reasoning, the brain starts again to think.
    const { pid: thinking } = await brainWhen(
      home,
      (status) => status.state === "ready" && status.pid !== pid
    );
    assert.ok(thinking, "a ready replacement has a process ID");
    await chat(env, ["想一想"]);
    assert.equal(requests.at(-1).reasoning_effort, "high");
    // From one level to another it does not.
    assert.equal((await controlRequest(address, "/model/thinking", "PUT", { level: "low" })).chosen, "low");
    await chat(env, ["少想点"]);
    assert.equal(requests.at(-1).reasoning_effort, "low");
    assert.equal((await brainWhen(home, (status) => status.state === "ready")).pid, thinking);
    assert.equal(JSON.parse(await readFile(join(home, "model.json"), "utf8")).thinking, "low");
    // Settings saved elsewhere keep the level.
    await controlRequest(address, "/model", "PUT", { model: "unlisted-model" });
    assert.equal((await controlRequest(address, "/model/thinking")).chosen, "low");
    assert.equal((await controlRequest(address, "/model/thinking", "PUT", { level: null })).chosen, null);
    assert.equal(JSON.parse(await readFile(join(home, "model.json"), "utf8")).thinking, undefined);
  } finally {
    events.close();
    child.kill("SIGKILL");
    await exited;
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "the brain's guard refuses its own data however a call names it",
  { skip: process.platform === "win32" && "POSIX paths" },
  async () => {
    const { brainToolRefusal } = await import("../dist/agent/brain/guard.js");
    const userHome = "/srv/owner";
    const home = "/srv/owner/.formicand-agent";
    const work = join(home, "brain", "work");
    const refused = (toolName, input) => brainToolRefusal(toolName, input, home, work, userHome);
    assert.match(refused("read", { path: join(home, "secrets", "model-key") }), /own data/);
    assert.match(refused("bash", { command: "cat ~/.formicand-agent/model.json" }), /own data/);
    assert.match(refused("bash", { command: "cat $HOME/.formicand-agent/model.json" }), /own data/);
    assert.match(
      refused("read", { path: "../sessions/x.jsonl" }),
      /\.\.\/sessions\/x\.jsonl is the personal Agent's own data/
    );
    assert.match(refused("bash", { command: "formicand-agent model set" }), /own data/);
    assert.match(refused("bash", { command: "killall node" }), /killall stops every process/);
    assert.equal(refused("write", { path: "notes/today.md", content: "x" }), undefined);
    assert.equal(refused("write", { path: join(work, "a.txt"), content: "x" }), undefined);
    assert.match(refused("bash", { command: "cd .. && ls" }), /\.\. is the personal Agent's own data/);
    assert.equal(refused("bash", { command: "ls ~/Documents && cat ./notes.md" }), undefined);
    assert.equal(refused("bash", { command: "ls ../../../.." }), undefined);
    // Installed skills may be read and run, never changed by the file tools.
    const skill = join(home, "skills", "pdf", "SKILL.md");
    assert.equal(refused("read", { path: skill }), undefined);
    assert.equal(
      refused("bash", { command: `python3 ${join(home, "skills", "pdf", "scripts", "run.py")}` }),
      undefined
    );
    assert.match(refused("edit", { path: skill, edits: [] }), /change only through install_skill/);
    assert.match(refused("write", { path: "../../skills/pdf/SKILL.md", content: "x" }), /own data/);
  }
);

test("a memory the brain saves is in its prompt after a restart", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: ""
  };
  const save = {
    name: "memory",
    arguments: {
      action: "write",
      name: "owner-coffee",
      type: "user",
      description: "主人只喝美式",
      body: "主人只喝美式咖啡，不加糖。"
    }
  };
  const model = await modelProtocolFixture("openai-completions", (body) =>
    /记住/.test(userTexts(body).at(-1)) && toolResults(body).length === 0 ? save : { text: "好的" }
  );
  const { child, exited } = await startService(env);
  try {
    await controlRequest(controlAddress(home), "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "protocol-fixture",
      apiKey: "sk-brain"
    });
    await chat(env, ["记住我只喝美式"]);
    assert.doesNotMatch(model.requests[0].body.messages[0].content, /## Memory/);
    assert.match(toolResults(model.requests[1].body)[0], /"name":"owner-coffee"/);
    assert.match(
      await readFile(join(home, "memory", "owner-coffee.md"), "utf8"),
      /type: "user"[^]*主人只喝美式咖啡，不加糖。/
    );

    const { pid } = await brainWhen(home, (status) => status.state === "ready");
    process.kill(pid, "SIGKILL");
    await brainWhen(home, (status) => status.state === "ready" && status.pid !== pid);
    await chat(env, ["我喝什么"]);
    assert.match(
      model.requests.at(-1).body.messages[0].content,
      /## Memory\n\nMemories you saved[^]*Memories \[1\/80\]:\n- owner-coffee \[user, [\d-]+\] 主人只喝美式/
    );
  } finally {
    child.kill("SIGKILL");
    await exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});
