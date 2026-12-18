import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { deferCleanup } from "./fixtures/cleanup.mjs";
import { startDashboard } from "./dashboard-fixture.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { saveTestConnection } from "./model-provider-fixture.mjs";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

/**
 * A resident Main adopts the model configuration saved for its next turn.
 *
 * One Run keeps one Pi process, so a connection saved after a finished turn
 * reaches that same process only if it re-reads the host configuration at the
 * turn boundary. Two strict local providers make the connection, protocol and
 * model visible in the request each one receives, and a per-message reasoning
 * choice must win for that turn only. Nothing here is an in-process stand-in.
 */

const waitFor = async (check, message, timeout = 30_000) => {
  const until = Date.now() + timeout;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= until) assert.fail(message);
    await delay(25);
  }
};

function client(dashboard) {
  return async (path, body) => {
    const response = await fixtureFetch(`${dashboard.base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const payload = await response.json();
    assert.ok(response.ok, `${path} ${response.status} ${JSON.stringify(payload)}`);
    return payload;
  };
}

/** Save a connection through the provider settings with this file's client. */
const saveConnection = (request, value) =>
  saveTestConnection(async (path, body) => ({ status: 200, body: await request(path, body) }), value);

/** The newest Main process record this Task started. */
async function mainRecord(dashboard, taskId) {
  const runs = await readdir(join(dashboard.workspaceRoot, taskId, "runs")).catch(() => []);
  const records = [];
  for (const runId of runs) {
    const value = await readFile(
      join(dashboard.workspaceRoot, taskId, "runs", runId, "agents", "main", "process.json"),
      "utf8"
    )
      .then((text) => JSON.parse(text))
      .catch(() => undefined);
    if (value?.pid) records.push(value);
  }
  records.sort((left, right) => String(left.launchedAt).localeCompare(String(right.launchedAt)));
  return records.at(-1);
}

async function settle(request, taskId, provider, expectedRequests) {
  // The preceding turn can still look idle immediately after a new turn is queued.
  await provider.waitForCount(expectedRequests);
  return waitFor(async () => {
    const detail = await request(`/api/tasks/${taskId}`);
    return detail.runtime.active ? undefined : detail;
  }, `Main ${taskId} to settle its turn`);
}

for (const mode of ["resident", "restart", "legacy restart"]) {
  test(
    `a human answer keeps the selected model, effort and context (${mode})`,
    { timeout: 90_000 },
    async (t) => {
      const calls = [];
      const summaries = [];
      const provider = await modelProtocolFixture(
        "openai-responses",
        (body) => {
          if (!body.tools?.length) {
            summaries.push(body.model);
            return { text: "Window handoff" };
          }
          calls.push([body.model, body.reasoning?.effort]);
          if (calls.length === 1) {
            return {
              name: "askhuman",
              arguments: { questions: [{ question: "选择输出格式", options: ["PDF", "HTML"] }] }
            };
          }
          return {
            text: calls.length === 2 ? "等待确认。" : "已收到。",
            usage: { input_tokens: 470_600, output_tokens: 42, total_tokens: 470_642 }
          };
        },
        {
          signal: t.signal,
          models: [
            { id: "short-model", context_window: 272_000 },
            { id: "long-model", context_window: 1_000_000 }
          ]
        }
      );
      deferCleanup(t, () => provider.close());
      const dashboard = await startDashboard({
        config: { mainIdleTimeoutMs: mode === "resident" ? 60_000 : 1000 }
      });
      deferCleanup(t, () => dashboard.stop());
      const request = client(dashboard);
      const short = await saveConnection(request, {
        profileName: "窗口测试",
        baseUrl: provider.baseUrl,
        api: "openai-responses",
        model: "short-model",
        apiKey: "fixture-key",
        reasoningEffort: "low",
        supportsReasoningEffort: true
      });
      await request("/api/model-settings/models", {
        providerId: short.profileId.split("#")[0],
        models: [{ id: "long-model", reasoningEffort: "low", supportsReasoningEffort: true }]
      });
      const id = "question-model";
      const path = "/api/tasks/" + id;
      await request("/api/tasks", { taskId: id, goal: "回答后保留会话模型" });
      await request(path + "/run", { prompt: "导出", model: "long-model", thinkingLevel: "high" });
      await settle(request, id, provider, 2);
      const waiting = await request(path);
      assert.equal(waiting.humanRequests[0].status, "pending");
      assert.equal(waiting.contextUsage.contextWindow, 1_000_000);
      assert.equal(Math.round(waiting.contextUsage.tokens / 10_000), 47);
      const choice = {
        profileId: short.profileId.replace("#short-model", "#long-model"),
        thinkingLevel: "high"
      };
      assert.deepEqual(waiting.task.mainSelection, choice);
      if (mode !== "resident") {
        await waitFor(async () => !(await request(path)).runtime.mainRunning, "idle process exit");
        if (mode === "legacy restart") {
          // Pre-upgrade conversations have only task.model, the launch record and the last input.
          const store = new LocalWorkspaceStore(dashboard.workspaceRoot);
          await store.updateTask(id, { mainSelection: undefined });
          assert.equal((await store.readTask(id)).mainSelection, undefined);
        }
        await dashboard.restart({ newPort: true });
      }
      await request(path + "/human/" + waiting.humanRequests[0].requestId + "/answer", { answer: "PDF" });
      await waitFor(() => calls.length >= 3, "Main to receive the decision");
      await waitFor(async () => !(await request(path)).runtime.active, "answer to settle");
      const done = await request(path);
      assert.deepEqual(
        calls,
        Array.from({ length: 3 }, () => ["long-model", "high"])
      );
      assert.deepEqual(summaries, []);
      assert.deepEqual(done.task.mainSelection, choice);
      assert.equal(done.runtime.model, "long-model");
      assert.equal(done.contextUsage.contextWindow, 1_000_000);
      assert.equal(done.contextUsage.window, 1);
      assert.equal(done.humanRequests[0].status, "answered");
    }
  );
}

test(
  "pause and resume retain the selected account even when Main has a namesake model",
  {
    timeout: 90_000
  },
  async (t) => {
    const release = Promise.withResolvers();
    const first = await modelProtocolFixture(
      "openai-responses",
      async (_body, requests) => {
        if (requests.length === 1) {
          await release.promise;
          return { name: "bash", arguments: { command: "echo ready" } };
        }
        return { text: "已继续" };
      },
      { signal: t.signal }
    );
    deferCleanup(t, () => first.close());
    const second = await modelProtocolFixture("openai-responses", () => ({ text: "已切换" }), {
      signal: t.signal
    });
    deferCleanup(t, () => second.close());
    const dashboard = await startDashboard();
    deferCleanup(t, () => dashboard.stop());
    const request = client(dashboard);
    const shared = {
      model: "same-model",
      api: "openai-responses",
      apiKey: "fixture-key",
      supportsReasoningEffort: true,
      reasoningEffort: "low"
    };
    const a = await saveConnection(request, { ...shared, profileName: "甲", baseUrl: first.baseUrl });
    const b = await saveConnection(request, { ...shared, profileName: "乙", baseUrl: second.baseUrl });
    const taskId = "same-model";
    const path = "/api/tasks/" + taskId;
    await request("/api/tasks", { taskId, goal: "继续原供应商" });
    try {
      await request(path + "/run", {
        prompt: "开始",
        profileId: a.profileId,
        model: shared.model,
        thinkingLevel: "high"
      });
      await first.waitForCount(1);
      await request(path + "/action", { action: "pause" });
    } finally {
      release.resolve();
    }
    await waitFor(async () => (await request(path)).task.status === "paused", "pause after first step");
    await request(path + "/run", { resume: true });
    await settle(request, taskId, first, 2);
    assert.deepEqual(
      first.requests.map(({ body }) => body.reasoning.effort),
      ["high", "high"]
    );
    assert.equal(second.requests.length, 0);
    await request(path + "/run", { prompt: "调低思考等级", thinkingLevel: "medium" });
    await settle(request, taskId, first, 3);
    assert.equal(first.requests.at(-1).body.reasoning.effort, "medium");
    assert.deepEqual((await request(path)).task.mainSelection, {
      profileId: a.profileId,
      thinkingLevel: "medium"
    });
    await request(path + "/run", { prompt: "切到乙", profileId: b.profileId, model: shared.model });
    await settle(request, taskId, second, 1);
    assert.equal(second.requests.at(-1).body.reasoning.effort, "low");
    assert.equal((await request(path)).task.mainSelection.profileId, b.profileId);
  }
);

test(
  "AC: the same resident Main sends the next turn with the saved protocol, model and reasoning level",
  { timeout: 180_000 },
  async (t) => {
    const completions = await modelProtocolFixture(
      "openai-completions",
      (_body, requests) => ({
        text: `第一回合完成 ${requests.length}`
      }),
      { signal: t.signal }
    );
    deferCleanup(t, () => completions.close());
    const responses = await modelProtocolFixture(
      "openai-responses",
      (_body, requests) => ({
        text: `第二回合完成 ${requests.length}`
      }),
      { signal: t.signal }
    );
    deferCleanup(t, () => responses.close());
    const dashboard = await startDashboard();
    deferCleanup(t, () => dashboard.stop());
    const request = client(dashboard);
    const keyA = "{{SECRET_q4m6x2vd}}";
    const keyB = "{{SECRET_r8n1c7zk}}";

    const first = await saveConnection(request, {
      profileId: "",
      profileName: "连接 A",
      baseUrl: completions.baseUrl,
      api: "openai-completions",
      model: "model-a",
      apiKey: keyA,
      reasoningEffort: "low",
      supportsReasoningEffort: true,
      supportsImages: false
    });
    assert.ok(first.profiles[0].id, "the first connection is the active one");

    await request("/api/tasks", { taskId: "resident-model", goal: "常驻 Main 采用最新模型配置" });
    const run = await request("/api/tasks/resident-model/run", { prompt: "FIRST_TURN_INPUT" });
    await settle(request, "resident-model", completions, 1);
    const turn = await request("/api/tasks/resident-model");
    assert.equal(turn.task.status, "completed");
    assert.equal(completions.requests.length, 1);
    assert.equal(completions.requests[0].path, "/v1/chat/completions");
    assert.equal(completions.requests[0].body.model, "model-a");
    assert.equal(completions.requests[0].body.reasoning_effort, "low");
    assert.match(JSON.stringify(completions.requests[0].body.messages), /FIRST_TURN_INPUT/);
    const record = await mainRecord(dashboard, "resident-model");
    assert.ok(record?.pid, "the first turn ran in a Main process");

    // A connection saved between turns names another protocol, model and
    // default level. The resident process reads it at the next turn boundary.
    const switched = await saveConnection(request, {
      profileId: "",
      profileName: "连接 B",
      baseUrl: responses.baseUrl,
      api: "openai-responses",
      model: "model-b",
      apiKey: keyB,
      reasoningEffort: "max",
      supportsReasoningEffort: true,
      supportsImages: false,
      activate: true
    });
    assert.equal(switched.activeProfileId, switched.profiles.find((entry) => entry.name === "连接 B").id);

    const second = await request("/api/tasks/resident-model/run", {
      prompt: "SECOND_TURN_INPUT",
      thinkingLevel: "high"
    });
    assert.equal(second.runId, run.runId, "the message joins the Run the same process owns");
    await settle(request, "resident-model", responses, 1);
    assert.equal((await mainRecord(dashboard, "resident-model")).pid, record.pid, "no new Main was started");
    assert.equal(completions.requests.length, 1, "the previous connection gets no further request");
    assert.equal(responses.requests.length, 1);
    assert.equal(responses.requests[0].path, "/v1/responses", "the saved protocol reached the same process");
    assert.equal(responses.requests[0].body.model, "model-b", "the saved model reached the same process");
    assert.equal(
      responses.requests[0].body.reasoning.effort,
      "high",
      "the message's explicit level wins for this turn"
    );
    assert.match(
      JSON.stringify(responses.requests[0].body.input),
      /FIRST_TURN_INPUT/,
      "the session continued"
    );

    // The explicit pick was this turn's only. The next turn returns to the
    // saved connection's own level in the same process.
    await request("/api/tasks/resident-model/run", { prompt: "THIRD_TURN_INPUT" });
    await settle(request, "resident-model", responses, 2);
    assert.equal((await mainRecord(dashboard, "resident-model")).pid, record.pid);
    assert.equal(responses.requests.length, 2);
    assert.equal(responses.requests[1].body.reasoning.effort, "max");
  }
);

/** The output cap each request asked for; Pi may send either spelling. */
const askedTokens = (request) => request.body.max_completion_tokens ?? request.body.max_tokens;
const toolNames = (request) => request.body.tools.map((tool) => tool.function.name);

test(
  "AC: every turn keeps the endpoint limits its launch applied, and a saved switch takes the new endpoint's",
  { timeout: 180_000 },
  async (t) => {
    // A advertises a small window, a large output cap and image input; B a
    // larger window, a smaller output cap and text only. The numbers are the
    // provider's, not the host file's default of 256000/8192.
    const completions = await modelProtocolFixture(
      "openai-completions",
      (_body, requests) =>
        requests.length === 1
          ? { name: "enable_tools", arguments: { groups: ["computer", "images", "browser"] } }
          : { text: `limits turn ${requests.length}` },
      {
        signal: t.signal,
        models: [
          {
            id: "limits-a",
            context_window: 40000,
            max_output_tokens: 128000,
            modalities: { input: ["text", "image"] }
          }
        ]
      }
    );
    deferCleanup(t, () => completions.close());
    const textOnly = await modelProtocolFixture(
      "openai-completions",
      (_body, requests) => ({ text: `B ${requests.length}` }),
      {
        signal: t.signal,
        models: [{ id: "limits-b", context_window: 120000, max_output_tokens: 30000 }]
      }
    );
    deferCleanup(t, () => textOnly.close());
    const dashboard = await startDashboard();
    deferCleanup(t, () => dashboard.stop());
    const request = client(dashboard);

    await saveConnection(request, {
      profileId: "",
      profileName: "端点 A",
      baseUrl: completions.baseUrl,
      api: "openai-completions",
      model: "limits-a",
      apiKey: "{{SECRET_q4m6x2vd}}"
    });
    await request("/api/tasks", { taskId: "resident-limits", goal: "回合沿用端点上限" });
    await request("/api/tasks/resident-limits/run", { prompt: "LIMITS_ONE" });
    await settle(request, "resident-limits", completions, 2);

    // Turn one: the enable_tools call is answered, so the second request shows
    // the tool the image capability added. A 40k window caps output at 20000.
    assert.equal(completions.requests.length, 2);
    assert.ok(askedTokens(completions.requests[1]) > 8192, "the endpoint output cap replaced 8192");
    assert.ok(
      askedTokens(completions.requests[1]) <= 20000,
      "the output cap stays within half the 40k window"
    );
    assert.ok(
      toolNames(completions.requests[1]).includes("computer_status"),
      "the host's status is available"
    );
    assert.ok(toolNames(completions.requests[1]).includes("read_image"));
    const record = await mainRecord(dashboard, "resident-limits");
    assert.ok(record?.pid);

    // Two more turns in the same process re-read the saved connection and must
    // keep what the endpoint advertised instead of falling back to 256000/8192.
    for (const prompt of ["LIMITS_TWO", "LIMITS_THREE"]) {
      const expected = completions.requests.length + 1;
      await request("/api/tasks/resident-limits/run", { prompt });
      await settle(request, "resident-limits", completions, expected);
      const latest = completions.requests.at(-1);
      assert.ok(askedTokens(latest) > 8192, `${prompt} kept the endpoint output cap`);
      assert.ok(askedTokens(latest) <= 20000, `${prompt} kept the endpoint context window`);
      assert.ok(toolNames(latest).includes("computer_status"), `${prompt} kept the desktop status tool`);
    }
    assert.equal(completions.requests.length, 4);
    assert.equal(
      (await mainRecord(dashboard, "resident-limits")).pid,
      record.pid,
      "all turns used one process"
    );

    // A connection saved between turns brings its own provider limits, and the
    // same process must not keep the previous connection's image capability.
    await saveConnection(request, {
      profileId: "",
      profileName: "端点 B",
      baseUrl: textOnly.baseUrl,
      api: "openai-completions",
      model: "limits-b",
      apiKey: "{{SECRET_r8n1c7zk}}",
      activate: true
    });
    await request("/api/tasks/resident-limits/run", { prompt: "LIMITS_FOUR" });
    await settle(request, "resident-limits", textOnly, 1);
    assert.equal(textOnly.requests.length, 1, "the new connection served the turn");
    assert.ok(askedTokens(textOnly.requests[0]) > 20000, "the new endpoint's larger output cap applied");
    assert.ok(askedTokens(textOnly.requests[0]) <= 30000, "the new endpoint's own cap applied");
    for (const name of ["computer_status", "browser_open", "cua_script"])
      assert.ok(toolNames(textOnly.requests[0]).includes(name), name);
    for (const name of ["read_image", "crop_image"])
      assert.ok(!toolNames(textOnly.requests[0]).includes(name), name);
    assert.equal((await mainRecord(dashboard, "resident-limits")).pid, record.pid, "no new Main was started");
  }
);
