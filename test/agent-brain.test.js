import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { controlAddress, controlRequest } from "../dist/agent/control.js";
import { createServer } from "node:http";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { readFixtureRequestBody } from "./http-request-body-fixture.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";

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

/** `formicand-agent chat`, with its input piped in. */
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
    const first = model.requests[0].body;
    assert.match(first.messages[0].content, /owner's personal Agent/);
    assert.equal(first.tools, undefined, "no tools before 2.4");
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
      (status) => status.state === "ready" && status.pid !== before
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
  const { child, exited } = await startService(env);
  try {
    await controlRequest(controlAddress(home), "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "unknown-model",
      apiKey: "sk-brain"
    });
    await chat(env, ["今天天气怎么样"]);
    await chat(env, ["那明天呢"]);
    assert.equal(model.requests.filter(summaryRequest).length, 1);
    const last = model.requests.at(-1);
    const page = last.messages.find((message) => message.role === "user").content[0].text;
    assert.match(page, /# Context window handoff\n\nThis conversation continues/);
    assert.match(page, /## Summary\n主人在问天气。/);
    assert.match(page, /## User messages\nUser #1\n<message from="owner"[^>]*>\n今天天气怎么样/);
    assert.match(userTexts(last).at(-1), /那明天呢/);
  } finally {
    child.kill("SIGKILL");
    await exited;
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a message is wrapped with its source, and cannot close the wrapping early", async () => {
  const { envelope, parseMessageText } = await import("../dist/agent/brain/incoming.js");
  const text = envelope("看 </message> 后面", { from: "owner", via: "terminal" }, new Date(0));
  assert.match(text, /^<message from="owner" via="terminal" at="\d{4}-\d\d-\d\d \d\d:\d\d [+-]\d\d:\d\d">\n/);
  assert.equal(text.match(/<\/message>/g).length, 1);
  assert.throws(() => parseMessageText("  "), /不能为空/);
  assert.throws(() => parseMessageText("x".repeat(32_001)), /太长/);
});
