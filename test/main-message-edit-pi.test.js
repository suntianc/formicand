import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { startDashboard } from "./dashboard-fixture.mjs";
import { listenOnLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { protocolStream } from "./model-protocol-fixture.mjs";
import {
  MainRequestStore,
  mainRequestPath,
  mainRequestStatePath
} from "../dist/src/storage/main-request-store.js";
import { HumanRequestStore } from "../dist/src/runtime/human.js";

async function fixture(t, api, handle, env = {}) {
  const requests = [];
  const provider = createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ data: [{ id: "edit-fixture" }] }));
    }
    let raw = "";
    for await (const chunk of request.setEncoding("utf8")) raw += chunk;
    requests.push({ path: request.url, raw, body: JSON.parse(raw) });
    const reply = await handle(requests);
    if (reply.reject) {
      response.writeHead(400, { "content-type": "application/json" });
      return response.end(JSON.stringify({ error: { message: "isolated rejected original" } }));
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(protocolStream(api, reply));
  });
  const modelPort = await listenOnLocalHttpPort(provider);
  let dashboard;
  t.after(async () => {
    try {
      await dashboard?.stop();
    } finally {
      provider.closeAllConnections();
      await new Promise((done) => provider.close(done));
    }
  });
  dashboard = await startDashboard({
    modelEndpoint: `http://127.0.0.1:${modelPort}`,
    model: "edit-fixture",
    defaultProject: false,
    env
  });
  await writeFile(join(dashboard.root, "config.json"), JSON.stringify({ api, mainMaxTokens: 64 }));
  await mkdir(join(dashboard.root, "pi"), { recursive: true });
  await writeFile(
    join(dashboard.root, "pi", "settings.json"),
    JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } })
  );
  async function call(path, body) {
    const response = await fixtureFetch(`${dashboard.base}/api/tasks/edit-task${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    return { status: response.status, payload: await response.json() };
  }
  async function detail() {
    const response = await fixtureFetch(`${dashboard.base}/api/tasks/edit-task`);
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  }
  async function settle(expected) {
    for (let attempt = 0; attempt < 500; attempt++) {
      const value = await detail();
      if (!value.runtime.active) {
        if (value.task.status !== expected) {
          const runDirectory = join(dashboard.workspaceRoot, "edit-task", "runs", value.task.activeRunId);
          const logs = await Promise.all(
            ["runtime-stderr.log", "runtime-output.log", "agents/main/agent-stderr.log"].map(async (name) => {
              try {
                return `${name}: ${(await readFile(join(runDirectory, name), "utf8")).slice(-5000)}`;
              } catch (error) {
                if (error.code !== "ENOENT") throw error;
                return "";
              }
            })
          );
          assert.equal(
            value.task.status,
            expected,
            `${JSON.stringify(value.events)}\n${logs.filter(Boolean).join("\n")}`
          );
        }
        return value;
      }
      await delay(50);
    }
    assert.fail("Real Pi edit run did not settle");
  }
  const created = await fixtureFetch(`${dashboard.base}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ taskId: "edit-task", goal: "PREFIX_INPUT" })
  });
  assert.equal(created.status, 201);
  const edit = (value, body, ids = [], editId = randomUUID()) =>
    call("/messages/edit", { ...value.editableMessage, body, attachmentIds: ids, editId });
  return { dashboard, requests, call, detail, settle, edit };
}
test("editing a follow-up retires an earlier pending decision from the old Run", async (t) => {
  const f = await fixture(t, "openai-completions", async (requests) =>
    requests.length === 1
      ? { name: "askhuman", arguments: { questions: [{ question: "导出格式？" }] } }
      : { text: "已完成独立检查。" }
  );
  await f.call("/run", { prompt: "FIRST", body: "FIRST" });
  const original = await f.settle("waiting");
  const question = original.humanRequests[0];
  await f.call("/run", { prompt: "FOLLOWUP", body: "FOLLOWUP" });
  const next = await f.settle("waiting");
  assert.equal(next.humanRequests[0].status, "pending");
  assert.equal((await f.edit(next, "REVISED")).status, 202);
  const done = await f.settle("completed");
  assert.equal(done.humanRequests.find((q) => q.requestId === question.requestId).status, "cancelled");
  assert.equal((await f.call(`/human/${question.requestId}/answer`, { answer: "STALE" })).status, 409);
});

for (const api of ["openai-completions", "openai-responses"]) {
  for (const pause of ["restart", "stop"]) {
    test(`real Pi ${api}: editing a human question after ${pause} retires it with the old branch`, async (t) => {
      const f = await fixture(t, api, async (requests) =>
        requests.length === 1
          ? { name: "askhuman", arguments: { questions: [{ question: "OLD_CITY_QUESTION" }] } }
          : { text: "NEW_WEATHER_ANSWER" }
      );
      assert.equal(
        (await f.call("/run", { prompt: "OLD_WEATHER_INPUT", body: "OLD_WEATHER_INPUT" })).status,
        202
      );
      let original = await f.settle("waiting");
      assert.equal(original.humanRequests[0]?.status, "pending");
      const question = original.humanRequests[0];
      if (pause === "restart") {
        await f.dashboard.restart();
        original = await f.detail();
        assert.equal(original.runtime.active, false, "no turn runs until an answer or follow-up arrives");
      } else {
        assert.equal((await f.call("/action", { action: "cancel" })).status, 200);
        original = await f.settle("cancelled");
      }
      const previousStatus = pause === "stop" ? "cancelled" : "pending";
      assert.equal(original.humanRequests[0].status, previousStatus);
      const stale = await f.edit(
        { ...original, editableMessage: { ...original.editableMessage, scopeToken: "0".repeat(64) } },
        "STALE_EDIT"
      );
      assert.equal(stale.status, 409);
      assert.equal((await f.detail()).humanRequests[0].status, previousStatus);
      const editId = randomUUID();
      const accepted = await f.edit(original, "NEW_WEATHER_INPUT_BEIJING", [], editId);
      assert.equal(accepted.status, 202, JSON.stringify(accepted));
      // A history reader may keep the selected transcript open while its new Main starts.
      const versions = JSON.parse(
        await readFile(
          join(f.dashboard.workspaceRoot, "edit-task", "sessions", "main", "versions.json"),
          "utf8"
        )
      );
      const reader = await open(versions.sessionFile, "r");
      const edited = await f.settle("completed").finally(() => reader.close());
      assert.equal(edited.humanRequests[0].status, "cancelled");
      assert.equal(edited.humanResumePending, false);
      assert.equal(f.requests.length, 3);
      const context = JSON.stringify(f.requests.at(-1).body.input ?? f.requests.at(-1).body.messages);
      assert.match(context, /NEW_WEATHER_INPUT_BEIJING/);
      assert.doesNotMatch(context, /OLD_WEATHER_INPUT|OLD_CITY_QUESTION/);
      assert.equal(
        (await f.call(`/human/${question.requestId}/answer`, { answer: "STALE_CITY_ANSWER" })).status,
        409
      );
      assert.equal((await f.edit(original, "NEW_WEATHER_INPUT_BEIJING", [], editId)).status, 202);
      assert.equal(f.requests.length, 3);
      const archive = await (
        await fixtureFetch(
          `${f.dashboard.base}/api/tasks/edit-task/message-versions/${edited.conversationVersions[0].versionId}`
        )
      ).json();
      assert.match(JSON.stringify(archive), /OLD_CITY_QUESTION/);
      await f.dashboard.restart();
      assert.equal((await f.detail()).humanRequests[0].status, "cancelled");
      assert.equal(
        (await f.call("/run", { prompt: "FOLLOWING_INPUT", body: "FOLLOWING_INPUT" })).status,
        202
      );
      await f.settle("completed");
      assert.equal(f.requests.length, 4);
      assert.doesNotMatch(
        JSON.stringify(f.requests.at(-1).body.input ?? f.requests.at(-1).body.messages),
        /OLD_WEATHER_INPUT|OLD_CITY_QUESTION|STALE_CITY_ANSWER/
      );
    });
  }
  test(`real Pi ${api}: edited branch excludes old input, assistant and tool results through restart`, async (t) => {
    const f = await fixture(t, api, async (requests) =>
      requests.length === 1
        ? { text: "PREFIX_ANSWER" }
        : requests.length === 2
          ? { name: "bash", arguments: { command: "printf OLD_TOOL_RESULT" } }
          : { text: requests.length === 3 ? "OLD_ANSWER" : "NEW_ANSWER" }
    );
    assert.equal((await f.call("/run", { prompt: "PREFIX_INPUT", body: "PREFIX_INPUT" })).status, 202);
    await f.settle("completed");
    assert.equal(
      (await f.call("/run", { prompt: "OLD_INPUT\nLINE_TWO", body: "OLD_INPUT\nLINE_TWO" })).status,
      202
    );
    const original = await f.settle("completed");
    assert.equal(f.requests.length, 3);
    assert.match(f.requests[2].raw, /OLD_TOOL_RESULT/);
    const sourceMessageId = original.editableMessage.messageId;
    const accepted = await f.edit(original, "NEW_INPUT\nNEW_LINE");
    assert.equal(accepted.status, 202, JSON.stringify(accepted));
    const edited = await f.settle("completed");
    assert.equal(f.requests.length, 4);
    const context = JSON.stringify(
      api === "openai-responses" ? f.requests[3].body.input : f.requests[3].body.messages
    );
    for (const included of ["PREFIX_INPUT", "PREFIX_ANSWER", "NEW_INPUT", "NEW_LINE"])
      assert.match(context, new RegExp(included));
    for (const excluded of ["OLD_INPUT", "LINE_TWO", "OLD_ANSWER", "OLD_TOOL_RESULT"])
      assert.doesNotMatch(context, new RegExp(excluded));
    assert.equal(edited.conversationVersions[0].currentMessageId, edited.editableMessage.messageId);
    assert.equal(edited.conversationVersions[0].messages, undefined);
    assert.equal(edited.conversationVersions[0].runtimeEvents, undefined);
    const archiveResponse = await fixtureFetch(
      `${f.dashboard.base}/api/tasks/edit-task/message-versions/${edited.conversationVersions[0].versionId}`
    );
    assert.equal(archiveResponse.status, 200);
    const archive = await archiveResponse.json();
    assert.ok(archive.messages.some((message) => message.id === sourceMessageId));
    assert.match(JSON.stringify(archive), /OLD_ANSWER/);
    const missing = await fixtureFetch(
      `${f.dashboard.base}/api/tasks/edit-task/message-versions/${randomUUID()}`
    );
    assert.equal(missing.status, 404);
    const malformed = await fixtureFetch(
      `${f.dashboard.base}/api/tasks/edit-task/message-versions/invalid%2Fpath`
    );
    assert.equal(malformed.status, 400);
    assert.doesNotMatch(JSON.stringify(edited.messages), /OLD_INPUT|OLD_ANSWER/);
    const versions = JSON.parse(
      await readFile(
        join(f.dashboard.workspaceRoot, "edit-task", "sessions", "main", "versions.json"),
        "utf8"
      )
    );
    assert.match(await readFile(versions.archives[0].sessionFile, "utf8"), /OLD_TOOL_RESULT/);
    assert.match(await readFile(versions.archives[0].retrySnapshotPath, "utf8"), /OLD_INPUT/);
    await f.dashboard.restart();
    assert.equal((await f.call("/run", { prompt: "FOLLOWING_INPUT", body: "FOLLOWING_INPUT" })).status, 202);
    await f.settle("completed");
    const following = JSON.stringify(
      api === "openai-responses" ? f.requests[4].body.input : f.requests[4].body.messages
    );
    assert.match(following, /NEW_INPUT/);
    assert.match(following, /NEW_ANSWER/);
    assert.doesNotMatch(following, /OLD_INPUT|OLD_TOOL_RESULT|OLD_ANSWER/);
    const stale = await f.edit(original, "MISDIRECTED");
    assert.equal(stale.status, 409);
    assert.equal(f.requests.length, 5);
  });
  test(`real Pi ${api}: original exact retry and modified resend keep independent request bodies`, async (t) => {
    const f = await fixture(t, api, async (requests) =>
      requests.length <= 2 ? { reject: true } : { text: "MODIFIED_ANSWER" }
    );
    await f.call("/run", { prompt: "FAILED_ORIGINAL", body: "FAILED_ORIGINAL" });
    const failed = await f.settle("failed");
    assert.equal(failed.editableMessage.body, "FAILED_ORIGINAL");
    assert.equal(
      (await f.call("/run", { resume: true, retryRequestId: failed.retryRequest.requestId })).status,
      202
    );
    const retried = await f.settle("failed");
    assert.equal(f.requests[1].raw, f.requests[0].raw);
    const editId = randomUUID();
    const modified = await f.edit(retried, "MODIFIED_INPUT", [], editId);
    assert.equal(
      modified.status,
      202,
      JSON.stringify({ modified, editable: retried.editableMessage, error: retried.editableMessageError })
    );
    await f.settle("completed");
    const context = JSON.stringify(
      api === "openai-responses" ? f.requests[2].body.input : f.requests[2].body.messages
    );
    assert.match(context, /MODIFIED_INPUT/);
    assert.doesNotMatch(context, /FAILED_ORIGINAL/);
    assert.notEqual(f.requests[2].raw, f.requests[0].raw);
    const duplicate = await f.edit(retried, "MODIFIED_INPUT", [], editId);
    assert.equal(duplicate.status, 202);
    assert.equal(f.requests.length, 3);
    const originalRetry = await f.call("/run", {
      resume: true,
      retryRequestId: failed.retryRequest.requestId
    });
    assert.equal(originalRetry.status, 400);
    const current = await new MainRequestStore(
      mainRequestPath(f.dashboard.workspaceRoot, "edit-task"),
      "edit-task"
    ).read();
    assert.equal(current.state, "completed");
    assert.match(current.body, /MODIFIED_INPUT/);
  });
}

test(
  "real Pi: askhuman publishes flushed tool context before returning and a later edit preserves the v1 request archive",
  { timeout: 60_000 },
  async (t) => {
    const f = await fixture(t, "openai-completions", async (requests) => {
      if (requests.length === 1)
        return { name: "bash", arguments: { command: "printf 'TOOL_BEFORE_ASK\\n'" } };
      if (requests.length === 2)
        return {
          name: "askhuman",
          arguments: { questions: [{ question: "IMMEDIATE_EDIT_QUESTION" }] }
        };
      return { text: "IMMEDIATELY_EDITED_ANSWER" };
    });
    assert.equal(
      (await f.call("/run", { prompt: "ORIGINAL_ASK_INPUT", body: "ORIGINAL_ASK_INPUT" })).status,
      202
    );
    const humanStore = new HumanRequestStore(f.dashboard.workspaceRoot);
    let pending = [];
    for (let attempt = 0; attempt < 1500; attempt++) {
      pending = await humanStore.list("edit-task", "pending");
      if (pending.length > 0) break;
      await delay(10);
    }
    assert.equal(pending.length, 1, "askhuman must publish a pending question");
    // The moment the pending question becomes visible (without waiting for task.status === 'waiting'),
    // messages.json and materialized v1 request-retry.json must already be durable on disk.
    const rawMessages = await readFile(
      join(f.dashboard.workspaceRoot, "edit-task", "agents", "main", "context", "messages.json"),
      "utf8"
    );
    assert.match(rawMessages, /TOOL_BEFORE_ASK/);
    await assert.rejects(readFile(mainRequestStatePath(f.dashboard.workspaceRoot, "edit-task")), {
      code: "ENOENT"
    });
    const immediateDetail = await f.settle("waiting");
    assert.ok(immediateDetail.editableMessage, JSON.stringify(immediateDetail));
    const edited = await f.edit(immediateDetail, "IMMEDIATELY_EDITED_INPUT");
    assert.equal(edited.status, 202, JSON.stringify(edited));
    const settled = await f.settle("completed");
    assert.equal(settled.humanRequests[0].status, "cancelled");
    const versions = JSON.parse(
      await readFile(
        join(f.dashboard.workspaceRoot, "edit-task", "sessions", "main", "versions.json"),
        "utf8"
      )
    );
    assert.match(await readFile(versions.archives[0].sessionFile, "utf8"), /TOOL_BEFORE_ASK/);
    const archivedReq = await new MainRequestStore(
      versions.archives[0].retrySnapshotPath,
      "edit-task"
    ).read();
    assert.equal(archivedReq.state, "completed");
    assert.match(archivedReq.body, /TOOL_BEFORE_ASK/);
  }
);

test(
  "a rejected edit preserves its input history and a spawned edit stays accepted across archive failure",
  { timeout: 60_000 },
  async (t) => {
    const editedRequest = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const f = await fixture(
      t,
      "openai-completions",
      async (requests) => {
        if (requests.length === 2) {
          editedRequest.resolve();
          await reply.promise;
        }
        return { text: "finished" };
      },
      { NODE_OPTIONS: "--import=" + new URL("./edit-archive-fault-fixture.mjs", import.meta.url).href }
    );
    try {
      await f.call("/run", { prompt: "OLD", body: "OLD" });
      const old = await f.settle("completed");
      const rejected = await f.edit(old, "rejected");
      assert.equal(rejected.status, 500);
      assert.deepEqual(rejected.payload, { error: "服务内部错误" });
      const restored = await f.detail();
      assert.equal(restored.editableMessage.messageId, old.editableMessage.messageId);

      const edit = await f.edit(restored, "accepted");
      assert.equal(edit.status, 202, JSON.stringify(edit));
      // The edit route looks the Task up before answering (to take it out of the archive); that
      // lookup sees the live edited child, keeps the edit accepted and retries the failed archival.
      const mainDir = join(f.dashboard.workspaceRoot, "edit-task", "sessions", "main");
      const detail = await f.detail();
      assert.equal(detail.task.status, "running");
      assert.equal(detail.task.activeRunId, edit.payload.runId);
      await assert.rejects(readFile(join(mainDir, "edit-transaction.json")), { code: "ENOENT" });
      await editedRequest.promise;
      assert.equal(f.requests.length, 2, "the accepted edit reached the provider");
    } finally {
      reply.resolve();
    }
    await f.settle("completed");
  }
);
