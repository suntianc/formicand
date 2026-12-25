import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { readFixtureRequestBody } from "./http-request-body-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, createProvider, normalizeContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
const { MainRequestStore, mainRequestPath } = await import("../dist/src/storage/main-request-store.js");
const { MainRequestRetry } = await import("../dist/src/runtime/main-request-retry.js");
const { ModelRequestRecorder, parseModelRequestArchive } =
  await import("../dist/src/storage/model-request-recorder.js");
const { recordModelRequests } = await import("../dist/src/runtime/model-request-recording.js");
const { createFormicandModel } = await import("../dist/src/kit/model/model-profile.js");
const { createModelStreams } = await import("../dist/src/kit/model/model-provider.js");
import { startDashboard } from "./dashboard-fixture.mjs";
import { protocolStream } from "./model-protocol-fixture.mjs";
import { installedPiVersion } from "./pi-version-fixture.mjs";

const tool = {
  name: "fixture_tool",
  description: "Fixture tool",
  parameters: { type: "object", properties: {} }
};
async function storage(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "formicand-request-retry-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MainRequestStore(mainRequestPath(root, "task"), "task");
  const model = createFormicandModel({
    baseUrl: "http://fixture.test",
    model: "fixture",
    supportsReasoningEffort: false
  });
  const executionScope = { version: 1, taskStorageRoot: root, projectDirectory: root, application: null };
  const environment = { projectDirectory: root, binding: "fixture-binding", executionScope };
  const context = normalizeContext({
    systemPrompt: "Original system",
    tools: [tool],
    messages: [{ role: "user", content: "Original input", timestamp: 1 }]
  });
  const input = {
    runId: "run",
    requestId: "request",
    model,
    context,
    environment: { projectDirectory: root, binding: "fixture-binding" },
    executionScope,
    endpoint: "http://fixture.test/v1/chat/completions",
    piVersion: installedPiVersion,
    body: '{ "message": "USER_LITERAL_SECRET", "temperature": 0.4 }'
  };
  return { root, store, model, environment, context, input };
}

test("private retry state retains exact bytes, excludes model auth headers and survives reload", async (t) => {
  const f = await storage(t);
  await f.store.begin({ ...f.input, model: { ...f.model, headers: { Authorization: "PRIVATE_AUTH" } } });
  const reloaded = new MainRequestStore(f.store.filePath, "task");
  assert.equal((await reloaded.pending()).body, f.input.body);
  assert.equal((await reloaded.read()).model.headers, undefined);
  assert.ok((await readFile(f.store.filePath, "utf8")).includes("USER_LITERAL_SECRET"));
  assert.ok(!(await readFile(f.store.filePath, "utf8")).includes("PRIVATE_AUTH"));
  if (process.platform !== "win32") assert.equal((await stat(f.store.filePath)).mode & 0o777, 0o600);
  await reloaded.settle("request", "failed");
  assert.equal((await reloaded.pending()).state, "failed");
  await reloaded.settle("request", "completed");
  assert.equal(await reloaded.pending(), undefined);
});

test("corrupted body or Task identity is refused without deleting recovery evidence", async (t) => {
  const f = await storage(t);
  await f.store.begin(f.input);
  const original = await readFile(f.store.filePath, "utf8");
  const bad = { ...JSON.parse(original), body: "{}" };
  await writeFile(f.store.filePath, JSON.stringify(bad));
  await assert.rejects(f.store.pending(), /快照损坏/);
  assert.equal(await readFile(f.store.filePath, "utf8"), JSON.stringify(bad));
  await writeFile(f.store.filePath, original);
  await assert.rejects(new MainRequestStore(f.store.filePath, "another-task").pending(), /快照损坏/);
});

test("late settlement cannot replace a newer request or recreate a cleared user turn", async (t) => {
  const f = await storage(t);
  await f.store.begin(f.input);
  await f.store.begin({ ...f.input, requestId: "newer" });
  const newerBytes = await readFile(f.store.filePath, "utf8");
  await f.store.settle("request", "completed");
  assert.equal(await readFile(f.store.filePath, "utf8"), newerBytes);
  await assert.rejects(readFile(f.store.statePath), { code: "ENOENT" });
  assert.equal((await f.store.pending()).requestId, "newer");
  await f.store.settle("request", "failed");
  assert.equal(await readFile(f.store.filePath, "utf8"), newerBytes);
  await assert.rejects(readFile(f.store.statePath), { code: "ENOENT" });
  await f.store.clear();
  await f.store.settle("newer", "failed");
  await f.store.settle("newer", "completed");
  assert.equal(await f.store.read(), undefined);
  await assert.rejects(readFile(f.store.filePath), { code: "ENOENT" });
  await assert.rejects(readFile(f.store.statePath), { code: "ENOENT" });
});

test("a dead snapshot writer does not block immediate process recovery", { timeout: 5000 }, async (t) => {
  const f = await storage(t);
  await f.store.begin(f.input);
  const lockModule = new URL("../dist/src/storage/file-lock.js", import.meta.url).href;
  await promisify(execFile)(process.execPath, [
    "--input-type=module",
    "-e",
    `import { withFileLock } from ${JSON.stringify(lockModule)}; await withFileLock(${JSON.stringify(f.store.filePath)}, () => process.exit(0), { recoverDeadOwner: true });`
  ]);
  await f.store.settle("request", "failed");
  assert.equal((await f.store.pending()).state, "failed");
});

function modelsFor(model, api) {
  const models = createModels();
  models.setProvider(
    createProvider({
      id: model.provider,
      name: "Retry fixture",
      baseUrl: model.baseUrl,
      auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: "local-fixture" } }) } },
      models: [model],
      api
    })
  );
  return models;
}

test("official GPT tool calls keep reasoning via Responses without changing other Chat requests", async () => {
  const base = "https://api.openai.com/v1";
  const streams = createModelStreams("openai-completions");
  for (const [baseUrl, id, tools, responses] of [
    [base, "gpt-6.3-astra", [tool], true],
    [base, "gpt-5.4-mini", [tool], true],
    [base, "gpt-5.3-chat-latest", [tool], false],
    [base, "gpt-6.3-astra", [], false],
    [base + "/custom", "gpt-6.3-astra", [tool], false],
    ["https://api.openai.com.example/v1", "gpt-6.3-astra", [tool], false]
  ]) {
    const model = createFormicandModel({ baseUrl, model: id, supportsReasoningEffort: true });
    const context = normalizeContext({ messages: [{ role: "user", content: "Test", timestamp: 1 }], tools });
    const api = responses ? "openai-responses" : "openai-completions";
    let sent;
    const result = await streams
      .streamSimple(model, context, {
        apiKey: "local-fixture",
        maxRetries: 0,
        reasoning: "high",
        fetch: async (input, init) => {
          sent = { url: String(input), body: JSON.parse(init.body) };
          return new Response(protocolStream(api, { text: "ok" }), {
            headers: { "content-type": "text/event-stream" }
          });
        }
      })
      .result();
    assert.equal(sent.url, baseUrl + (responses ? "/responses" : "/chat/completions"), id);
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.equal(result.api, api);
    assert.equal(model.api, "openai-completions");
    assert.equal(responses ? sent.body.reasoning.effort : sent.body.reasoning_effort, "high");
    if (responses) {
      assert.equal(sent.body.store, false);
      assert.equal(sent.body.tools[0].name, tool.name);
      assert.equal(sent.body.tools[0].strict, false);
      assert.equal(sent.body.reasoning_effort, undefined);
    }
  }
});

test("an unexpected archived OpenAI path cannot be redirected to Responses", async (t) => {
  const f = await storage(t);
  const baseUrl = "https://api.openai.com/v1";
  const model = createFormicandModel({ baseUrl, model: "gpt-6.3-astra", supportsReasoningEffort: true });
  await f.store.begin({ ...f.input, model, endpoint: baseUrl + "/other/chat/completions" });
  const retry = new MainRequestRetry(f.store, "run", async () => f.environment, f.input.requestId);
  await assert.rejects(retry.prepare(model, f.context), /模型发送地址已变化/);
  assert.equal((await f.store.pending()).body, f.input.body);
});

test("retrying an official GPT Chat tool conflict uses archived context and captures a reusable Responses request", async (t) => {
  const f = await storage(t);
  const baseUrl = "https://api.openai.com/v1";
  const model = createFormicandModel({ baseUrl, model: "gpt-6.3-astra", supportsReasoningEffort: true });
  const body = JSON.stringify({
    model: model.id,
    messages: [{ role: "user", content: "Original input" }],
    tools: [{ type: "function", function: tool }],
    reasoning_effort: "high",
    max_completion_tokens: 789,
    stream: true
  });
  await f.store.begin({
    ...f.input,
    model,
    body,
    sessionId: "old-session",
    endpoint: baseUrl + "/chat/completions"
  });
  await f.store.settle(f.input.requestId, "failed");
  const path = join(f.root, "requests.jsonl");
  const recorder = new ModelRequestRecorder(path, { taskId: "task", runId: "run", agentId: "main" });
  const sent = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const pending = await f.store.pending();
    const retry = new MainRequestRetry(f.store, "run", async () => f.environment, pending.requestId);
    const streams = recordModelRequests(createModelStreams(pending.model.api), recorder, retry);
    const result = await streams
      .streamSimple(
        pending.model,
        normalizeContext({
          messages: [{ role: "user", content: "Later input", timestamp: 2 }],
          tools: [tool]
        }),
        {
          apiKey: "local-fixture",
          reasoning: "low",
          maxTokens: 450,
          maxRetries: 0,
          fetch: async (input, init) => {
            sent.push(init.body);
            const snapshot = await f.store.read();
            assert.equal(String(input), baseUrl + "/responses");
            assert.equal(snapshot.endpoint, String(input));
            assert.equal(snapshot.body, init.body);
            assert.equal(snapshot.model.api, "openai-responses");
            assert.equal(snapshot.retryOf, f.input.requestId);
            if (!attempt) return new Response('{"error":{"message":"fixture failure"}}', { status: 400 });
            return new Response(protocolStream("openai-responses", { text: "ok" }), {
              headers: { "content-type": "text/event-stream" }
            });
          }
        }
      )
      .result();
    assert.equal(result.stopReason, attempt ? "stop" : "error", result.errorMessage);
    assert.equal(sent.length, attempt + 1, result.errorMessage);
    if (!attempt) assert.match(result.errorMessage, /fixture failure/);
  }
  assert.equal(sent[0], sent[1]);
  const wire = JSON.parse(sent[0]);
  assert.match(JSON.stringify(wire.input), /Original input/);
  assert.doesNotMatch(JSON.stringify(wire.input), /Later input/);
  assert.equal(wire.tools[0].name, tool.name);
  assert.equal(wire.reasoning.effort, "high");
  assert.equal(wire.max_output_tokens, 789);
  assert.equal(wire.prompt_cache_key, "old-session");
  const rows = parseModelRequestArchive(await readFile(path, "utf8")).filter(
    (row) => row.type === "model_request"
  );
  assert.equal(rows.length, 2);
  for (const { payload } of rows) {
    assert.equal(payload.model.api, "openai-responses");
    assert.deepEqual(payload.request, wire);
  }
  assert.equal(await f.store.pending(), undefined);
});

test("a snapshot persistence failure prevents HTTP transmission", async (t) => {
  const f = await storage(t);
  await mkdir(f.store.filePath, { recursive: true });
  const retry = new MainRequestRetry(f.store, "run", async () => f.environment);
  const models = modelsFor(
    f.model,
    recordModelRequests(
      openAICompletionsApi(),
      new ModelRequestRecorder(join(f.root, "archive.jsonl"), {
        taskId: "task",
        runId: "run",
        agentId: "main"
      }),
      retry
    )
  );
  let sent = 0;
  const result = await models.completeSimple(f.model, f.context, {
    maxRetries: 0,
    apiKey: "local-fixture",
    fetch: async () => {
      sent++;
      throw new Error("Unexpected send");
    }
  });
  assert.equal(sent, 0);
  assert.equal(result.stopReason, "error");
});

test("an unsupported Main protocol cannot replace the last snapshot or send HTTP", async (t) => {
  const f = await storage(t);
  await f.store.begin(f.input);
  const original = await readFile(f.store.filePath, "utf8");
  const streams = recordModelRequests(
    openAICompletionsApi(),
    new ModelRequestRecorder(join(f.root, "archive.jsonl"), {
      taskId: "task",
      runId: "run",
      agentId: "main"
    }),
    new MainRequestRetry(f.store, "run", async () => f.environment)
  );
  let sent = 0;
  const result = await streams
    .streamSimple({ ...f.model, api: "unknown-api" }, f.context, {
      maxRetries: 0,
      apiKey: "local-fixture",
      fetch: async () => {
        sent++;
        throw new Error("Unexpected send");
      }
    })
    .result();
  assert.equal(sent, 0);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /模型记录无法用于原请求重试/);
  assert.equal(await readFile(f.store.filePath, "utf8"), original);
});

test("a completed provider response keeps its terminal state when its first settlement reports a disk failure", async (t) => {
  const f = await storage(t);
  const local = await provider(t, () => ({ text: "provider completed" }));
  const model = createFormicandModel({
    baseUrl: local.base,
    model: "fixture",
    supportsReasoningEffort: false
  });
  const archive = new ModelRequestRecorder(join(f.root, "requests.jsonl"), {
    taskId: "task",
    runId: "run",
    agentId: "main"
  });
  const settle = f.store.settle.bind(f.store);
  const attempts = [];
  t.mock.method(f.store, "settle", async (id, state) => {
    await settle(id, state);
    attempts.push(state);
    if (attempts.length === 1) throw Object.assign(new Error("fixture directory sync"), { code: "EIO" });
  });
  const models = modelsFor(
    model,
    recordModelRequests(
      openAICompletionsApi(),
      archive,
      new MainRequestRetry(f.store, "run", async () => f.environment)
    )
  );
  const result = await models.completeSimple(model, f.context, { apiKey: "local-fixture", maxRetries: 0 });
  assert.match(result.errorMessage, /fixture directory sync/);
  assert.deepEqual(attempts, ["completed", "completed"]);
  assert.equal(local.requests.length, 1);
  await f.store.materialize();
  assert.equal(JSON.parse(await readFile(f.store.filePath)).state, "completed");
  assert.equal(await f.store.pending(), undefined);
});

async function provider(t, handle) {
  const requests = [],
    failures = [];
  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET") return response.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
      const raw = await readFixtureRequestBody(request);
      const item = {
        raw,
        body: JSON.parse(raw),
        api: request.url.endsWith("/responses") ? "openai-responses" : "openai-completions"
      };
      requests.push(item);
      const reply = await handle(item, requests.length, response);
      if (reply) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(protocolStream(item.api, reply).replaceAll("call_protocol", `call_${requests.length}`));
      }
    } catch (error) {
      failures.push(error.stack);
      response.destroy(error);
    }
  });
  const port = await listenOnFixtureHttpPort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  return { base: `http://127.0.0.1:${port}/v1`, requests, failures };
}
async function api(dashboard, path, body, signal) {
  const response = await fixtureFetch(dashboard.base + path, {
    signal,
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const value = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
}
async function settle(dashboard, taskId, status, signal) {
  // A live Main can have no new runtime events while it starts or awaits its provider.
  // The enclosing test bounds the restart and replay, including each detail request.
  for (;;) {
    const detail = await api(dashboard, `/api/tasks/${taskId}`, undefined, signal);
    if (!detail.runtime.active) {
      assert.equal(detail.task.status, status, JSON.stringify(detail.task));
      return detail;
    }
    await delay(100, undefined, { signal });
  }
}
const tokenLimit = (body) => body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens;
const reject = (response) => {
  response.writeHead(400, { "content-type": "application/json" });
  response.end('{"error":{"message":"fixture request rejection"}}');
};

for (const protocol of ["openai-completions", "openai-responses"]) {
  test(
    `${protocol}: Main replays exact bytes after restart and setting changes, then accepts a fresh turn`,
    { timeout: 120_000 },
    async (t) => {
      let dashboard, store;
      const local = await provider(t, async (item, count, response) => {
        const saved = await store.read();
        assert.equal(saved.state, "pending");
        assert.equal(saved.body, item.raw);
        if (count === 1) {
          reject(response);
          return;
        }
        return { text: "完整恢复成功" };
      });
      dashboard = await startDashboard({ modelEndpoint: local.base, model: "fixture-model" });
      t.after(() => dashboard.stop());
      await writeFile(
        join(dashboard.root, "config.json"),
        JSON.stringify({ api: protocol, mainMaxTokens: 777 })
      );
      await api(dashboard, "/api/tasks", { taskId: "exact", goal: "Test complete request replay" });
      store = new MainRequestStore(mainRequestPath(dashboard.workspaceRoot, "exact"), "exact");
      const first = await api(dashboard, "/api/tasks/exact/run", { prompt: "你好！请保留这份原始输入。" });
      await settle(dashboard, "exact", "failed", t.signal);
      const failed = await store.pending();
      assert.equal(failed.model.api, protocol);
      assert.equal(tokenLimit(local.requests[0].body), 777);
      assert.ok(!JSON.stringify(failed).includes("local-fixture"));
      const nextProtocol = protocol === "openai-responses" ? "openai-completions" : "openai-responses";
      await writeFile(
        join(dashboard.root, "config.json"),
        JSON.stringify({ api: nextProtocol, mainMaxTokens: 37 })
      );
      await dashboard.restart();
      const resumed = await api(dashboard, "/api/tasks/exact/run", { resume: true, model: "new-selection" });
      const completed = await settle(dashboard, "exact", "completed", t.signal);
      assert.equal(resumed.model, "fixture-model");
      assert.equal(local.requests[1].api, protocol);
      assert.equal(local.requests[1].raw, local.requests[0].raw);
      assert.deepEqual(local.requests[1].body, local.requests[0].body);
      assert.equal(completed.messages.filter((m) => m.role === "user").length, 1);
      assert.equal(await store.pending(), undefined);
      const originalArchive = parseModelRequestArchive(
        await readFile(
          join(dashboard.workspaceRoot, "exact/sessions/main", `${first.runId}-requests.jsonl`),
          "utf8"
        )
      ).find((row) => row.type === "model_request");
      const replayArchive = parseModelRequestArchive(
        await readFile(
          join(dashboard.workspaceRoot, "exact/sessions/main", `${resumed.runId}-requests.jsonl`),
          "utf8"
        )
      ).find((row) => row.type === "model_request" && row.payload.retryOf === failed.requestId);
      assert.deepEqual(replayArchive.payload.request, originalArchive.payload.request);
      assert.equal(replayArchive.payload.retryOf, failed.requestId);
      await api(dashboard, "/api/tasks/exact/run", { prompt: "这是新的请求。", model: "new-selection" });
      const fresh = await settle(dashboard, "exact", "completed", t.signal);
      assert.equal(local.requests[2].body.model, "new-selection");
      assert.equal(local.requests[2].api, nextProtocol);
      assert.equal(tokenLimit(local.requests[2].body), 37);
      assert.equal(fresh.messages.filter((m) => m.role === "user").length, 2);
      assert.notEqual(local.requests[2].raw, local.requests[1].raw);
      assert.deepEqual(local.failures, []);
    }
  );
}

test(
  "optional tools are restored for the failed request and subsequent tool calls run once",
  { timeout: 120_000 },
  async (t) => {
    const local = await provider(t, (_item, count, response) => {
      if (count === 1) return { name: "enable_tools", arguments: { groups: ["delivery"] } };
      if (count === 2)
        return { name: "publish_artifact", arguments: { sourcePath: "report.md", name: "report.md" } };
      if (count === 3) {
        reject(response);
        return;
      }
      if (count === 4) return { name: "read", arguments: { path: "report.md" } };
      return { text: "已核对保留的产物。" };
    });
    const dashboard = await startDashboard({ modelEndpoint: local.base, model: "fixture-model" });
    t.after(() => dashboard.stop());
    await writeFile(join(dashboard.workspaceRoot, "report.md"), "已有结果");
    await api(dashboard, "/api/tasks", { taskId: "tools", goal: "Publish and verify one artifact" });
    await api(dashboard, "/api/tasks/tools/run", { prompt: "发布一次产物并核对。" });
    await settle(dashboard, "tools", "failed", t.signal);
    assert.equal(local.requests.length, 3);
    await dashboard.restart();
    await api(dashboard, "/api/tasks/tools/run", { resume: true });
    const completed = await settle(dashboard, "tools", "completed", t.signal);
    assert.equal(local.requests.length, 5);
    assert.equal(local.requests[3].raw, local.requests[2].raw);
    assert.notEqual(local.requests[4].raw, local.requests[3].raw);
    assert.ok(JSON.stringify(local.requests[4].body).includes("已有结果"));
    const published = completed.runtimeEvents.filter(
      (event) => event.payload.type === "tool_execution_end" && event.payload.toolName === "publish_artifact"
    );
    assert.equal(published.length, 1);
    assert.ok(completed.artifacts.some((artifact) => artifact.relativePath === "report.md"));
    assert.deepEqual(local.failures, []);
  }
);

test("auxiliary summaries do not consume or replace a pending Main request", async (t) => {
  const f = await storage(t);
  const local = await provider(t, (_item, count, response) => {
    if (count === 1) {
      reject(response);
      return;
    }
    return { text: count === 2 ? "Auxiliary summary" : "Replayed Main reply" };
  });
  const model = createFormicandModel({
    baseUrl: local.base,
    model: "fixture",
    supportsReasoningEffort: false
  });
  const archive = new ModelRequestRecorder(join(f.root, "requests.jsonl"), {
    taskId: "task",
    runId: "run",
    agentId: "main"
  });
  let models = modelsFor(
    model,
    recordModelRequests(
      openAICompletionsApi(),
      archive,
      new MainRequestRetry(f.store, "run", async () => f.environment)
    )
  );
  await models.completeSimple(model, f.context, { apiKey: "local-fixture", maxRetries: 0 });
  const pending = await f.store.pending();
  assert.ok(pending);
  models = modelsFor(
    model,
    recordModelRequests(
      openAICompletionsApi(),
      archive,
      new MainRequestRetry(f.store, "retry", async () => f.environment, pending.requestId)
    )
  );
  const summary = await models.completeSimple(
    model,
    { systemPrompt: "Summary only", messages: [{ role: "user", content: "Summarize", timestamp: 2 }] },
    { apiKey: "local-fixture" }
  );
  assert.equal(summary.stopReason, "stop");
  assert.equal((await f.store.pending()).requestId, pending.requestId);
  await models.completeSimple(
    model,
    {
      systemPrompt: "Changed live system",
      tools: [tool],
      messages: [{ role: "user", content: "Changed live input", timestamp: 3 }]
    },
    { apiKey: "local-fixture" }
  );
  assert.equal(local.requests[2].raw, local.requests[0].raw);
  assert.notEqual(local.requests[1].raw, local.requests[0].raw);
  assert.equal(await f.store.pending(), undefined);
});

test(
  "changed project or binding and damaged snapshots reject retry before spawning or sending",
  { timeout: 120_000 },
  async (t) => {
    const local = await provider(t, (_item, count, response) => {
      if (count === 1) {
        reject(response);
        return;
      }
      return { text: "Restored original request" };
    });
    const dashboard = await startDashboard({ modelEndpoint: local.base, model: "fixture-model" });
    t.after(() => dashboard.stop());
    await api(dashboard, "/api/tasks", { taskId: "guard", goal: "Retry the original context" });
    await api(dashboard, "/api/tasks/guard/run", { prompt: "原始输入" });
    const original = await settle(dashboard, "guard", "failed", t.signal);
    const store = new MainRequestStore(mainRequestPath(dashboard.workspaceRoot, "guard"), "guard");
    const saved = await readFile(store.filePath, "utf8");
    const attempt = async (status, code, text) => {
      const response = await fixtureFetch(dashboard.base + "/api/tasks/guard/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"resume":true}'
      });
      const body = await response.json();
      assert.equal(response.status, status);
      assert.equal(body.code, code);
      assert.match(body.error, text);
      assert.equal(local.requests.length, 1);
      const unchanged = await api(dashboard, "/api/tasks/guard");
      assert.equal(unchanged.task.activeRunId, original.task.activeRunId);
      assert.equal(unchanged.task.status, "failed");
    };
    const patchProject = async (projectDirectory) => {
      const response = await fixtureFetch(dashboard.base + "/api/projects/" + original.projectId, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectDirectory })
      });
      assert.ok(response.ok, await response.text());
    };
    const nextDirectory = join(dashboard.root, "new-project");
    await mkdir(nextDirectory);
    await patchProject(nextDirectory);
    await attempt(409, "main_retry_context_changed", /项目目录已变化/);
    assert.equal(await readFile(store.filePath, "utf8"), saved);
    await patchProject(original.projectDirectory);
    const damaged = JSON.stringify({ ...JSON.parse(saved), body: "{}" });
    await writeFile(store.filePath, damaged);
    await attempt(400, "main_retry_snapshot_invalid", /快照损坏/);
    assert.equal(await readFile(store.filePath, "utf8"), damaged);
    await writeFile(store.filePath, saved);
    await api(dashboard, "/api/tasks/guard/run", { resume: true });
    await settle(dashboard, "guard", "completed", t.signal);
    assert.equal(local.requests[1].raw, local.requests[0].raw);
  }
);

test(
  "a callback arriving after failure waits until exact replay succeeds and is then processed once",
  { timeout: 120_000 },
  async (t) => {
    let inbox, stateDuringReplay;
    const local = await provider(t, async (item, count, response) => {
      if (count === 1) {
        reject(response);
        return;
      }
      if (count === 2) {
        stateDuringReplay = (await inbox.list("main"))[0].state;
        return { text: "原请求已完成。" };
      }
      assert.ok(JSON.stringify(item.body).includes("NEWS_AFTER_FAILURE"));
      return { text: "新回调已处理。" };
    });
    const dashboard = await startDashboard({ modelEndpoint: local.base, model: "fixture-model" });
    t.after(() => dashboard.stop());
    await api(dashboard, "/api/tasks", { taskId: "late", goal: "Preserve incoming callbacks during replay" });
    await api(dashboard, "/api/tasks/late/run", { prompt: "处理原始请求，保留后续回调。" });
    await settle(dashboard, "late", "failed", t.signal);
    const { InboxStore } = await import("../dist/src/runtime/scheduler.js");
    const runId = "replay-with-news";
    inbox = new InboxStore(join(dashboard.workspaceRoot, "late/runs", runId, "agents/main/inbox-store.json"));
    await inbox.enqueue({
      messageId: "news",
      eventId: "news-event",
      recipientAgentId: "main",
      kind: "external_event",
      priority: 1,
      state: "ready",
      payload: { type: "watch.event", marker: "NEWS_AFTER_FAILURE" },
      createdAt: new Date().toISOString()
    });
    await api(dashboard, "/api/tasks/late/run", { resume: true, runId });
    const completed = await settle(dashboard, "late", "completed", t.signal);
    assert.equal(stateDuringReplay, "ready", "a callback absent from the replay body must not be consumed");
    assert.equal(local.requests.length, 3);
    assert.equal(local.requests[1].raw, local.requests[0].raw);
    assert.equal((await inbox.list("main"))[0].state, "consumed");
    assert.equal(completed.messages.filter((message) => message.role === "user").length, 1);
    assert.equal(
      completed.events.filter(
        (event) => event.type === "inbox.consumed" && event.payload.messageId === "news"
      ).length,
      1
    );
    assert.deepEqual(local.failures, []);
  }
);

test(
  "already persisted new input is processed after replay without creating another user message",
  { timeout: 120_000 },
  async (t) => {
    const local = await provider(t, (item, count, response) => {
      if (count === 1) {
        reject(response);
        return;
      }
      if (count === 2) return { text: "原请求恢复完成。" };
      assert.ok(JSON.stringify(item.body).includes("PRESAVED_NEWS"));
      return { text: "已处理持久新输入。" };
    });
    const dashboard = await startDashboard({ modelEndpoint: local.base, model: "fixture-model" });
    t.after(() => dashboard.stop());
    await api(dashboard, "/api/tasks", {
      taskId: "persisted",
      goal: "Replay before handling persisted new input"
    });
    await api(dashboard, "/api/tasks/persisted/run", { prompt: "恢复原始输入。" });
    const failed = await settle(dashboard, "persisted", "failed", t.signal);
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const sessions = join(dashboard.workspaceRoot, "persisted/sessions/main/pi");
    const [latest] = await SessionManager.listAll(sessions);
    assert.ok(latest, "real Main saved its failed session");
    const session = SessionManager.open(latest.path, sessions);
    session.appendCustomMessageEntry("formicand-watch", "PRESAVED_NEWS", false);
    await writeFile(
      session.getSessionFile(),
      [session.getHeader(), ...session.getEntries()].map(JSON.stringify).join("\n") + "\n"
    );
    await api(dashboard, "/api/tasks/persisted/run", { resume: true });
    const completed = await settle(dashboard, "persisted", "completed", t.signal);
    assert.equal(local.requests.length, 3);
    assert.equal(local.requests[1].raw, local.requests[0].raw);
    assert.equal(
      completed.messages.filter((message) => message.role === "user").length,
      failed.messages.filter((message) => message.role === "user").length
    );
    assert.deepEqual(local.failures, []);
  }
);
