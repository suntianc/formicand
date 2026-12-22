import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { killFixtureMain } from "./fixtures/main-processes.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { createConnection } from "node:net";
import { hostname, tmpdir } from "node:os";
import { test } from "node:test";
import { handoffFrame, handoffPipe } from "../dist/src/kit/browser/windows-browser-handoff.js";
import { setTimeout as delay } from "node:timers/promises";
import { startDashboard } from "./dashboard-fixture.mjs";
import { oweNotice } from "../dist/src/runtime/owed-notices.js";
import { readFixtureRequestBody } from "./http-request-body-fixture.mjs";

/**
 * Main as a resident process.
 *
 * One real Main Pi process serves a whole Run: a finished turn leaves it
 * running, later messages reach its Inbox, and only closing the session, the
 * idle timeout or a model request that cannot continue ends it. These tests
 * run the real Dashboard, the real launcher and real Pi processes against a
 * local provider; nothing here is an in-process stand-in.
 */

const IDLE_ENV = "FORMICAND_MAIN_IDLE_TIMEOUT_MS";

function stream(response, delta, finishReason = null) {
  response.write(
    `data: ${JSON.stringify({
      id: "resident-fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: "resident-fixture",
      choices: [{ index: 0, delta, finish_reason: finishReason }]
    })}\n\n`
  );
}

function complete(response, text) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  stream(response, { role: "assistant", content: text });
  stream(response, {}, "stop");
  response.end("data: [DONE]\n\n");
}

function reasoningStop(response) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  stream(response, { role: "assistant", reasoning_content: "I will check the fixture." });
  stream(response, {}, "stop");
  response.end("data: [DONE]\n\n");
}

/** Answer with a tool call so one turn spans more than one model request. */
function toolCall(response, name, args, id = "resident-call") {
  response.writeHead(200, { "content-type": "text/event-stream" });
  stream(response, { role: "assistant" });
  stream(response, {
    tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
  });
  stream(response, {}, "tool_calls");
  response.end("data: [DONE]\n\n");
}

async function waitFor(check, label, timeout = 30_000) {
  const until = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= until) throw new Error(`timed out waiting for ${label}`);
    await delay(25);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** A real Dashboard, a recorded local provider and the HTTP helpers. */
async function fixture(t, { handle, idleTimeoutMs, env = {} } = {}) {
  const requests = [];
  const provider = createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ data: [{ id: "resident-fixture" }] }));
    }
    const body = JSON.parse(await readFixtureRequestBody(request));
    requests.push(body);
    await handle({ body, response, requests });
  });
  const modelPort = await listenOnFixtureHttpPort(provider);
  const dashboard = await startDashboard({
    modelEndpoint: `http://127.0.0.1:${modelPort}`,
    model: "resident-fixture",
    env: { ...env, ...(idleTimeoutMs === undefined ? {} : { [IDLE_ENV]: String(idleTimeoutMs) }) }
  });
  t.after(async () => {
    await dashboard.stop();
    provider.closeAllConnections();
    await new Promise((done) => provider.close(done));
  });
  const api = async (path, body) => {
    const startedAt = Date.now();
    let response;
    try {
      response = await fixtureFetch(`${dashboard.base}${path}`, {
        ...(body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body)
            }),
        signal: AbortSignal.timeout(10_000)
      });
    } catch (error) {
      const cause = error?.cause;
      assert.fail(
        `${path} failed after ${Date.now() - startedAt}ms; backend ${
          dashboard.child.exitCode ?? "alive"
        }; cause ${cause?.code ?? cause?.message ?? "none"}`
      );
    }
    const payload = await response.json();
    assert.ok(response.ok, `${response.status} ${JSON.stringify(payload)}`);
    return payload;
  };
  const detail = (taskId) => api(`/api/tasks/${taskId}`);
  const createTask = (taskId, goal) => api("/api/tasks", { taskId, goal });
  /** Wait until no turn is running; the process stays. */
  const settleTurn = async (taskId) => {
    await waitFor(async () => !(await detail(taskId)).runtime.active, `${taskId} turn to settle`, 60_000);
    return detail(taskId);
  };
  /** The process record of the newest Main this Task started. */
  const mainRecord = async (taskId) => {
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
  };
  const inbox = (taskId, runId) =>
    join(dashboard.workspaceRoot, taskId, "runs", runId, "agents", "main", "inbox-store.json");
  const readInbox = async (taskId, runId) =>
    readFile(inbox(taskId, runId), "utf8")
      .then((text) => JSON.parse(text))
      .catch(() => []);
  const enqueue = async (taskId, runId, message) => {
    const path = inbox(taskId, runId);
    await mkdir(join(path, ".."), { recursive: true });
    const messages = await readInbox(taskId, runId);
    messages.push({
      recipientAgentId: "main",
      kind: "callback",
      eventId: `event-${message.messageId}`,
      priority: 50,
      state: "ready",
      createdAt: new Date().toISOString(),
      ...message
    });
    await writeFile(path, JSON.stringify(messages, null, 2));
  };
  return {
    dashboard,
    provider,
    requests,
    api,
    detail,
    createTask,
    settleTurn,
    mainRecord,
    readInbox,
    enqueue
  };
}

test(
  "steering during startup reaches the first model request after the initial prompt",
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture(t, { handle: ({ response }) => complete(response, "both received") });
    const id = "startup-order";
    const inputs = ["FIRST_STARTUP_INPUT", "SECOND_STARTUP_INPUT"];
    await f.createTask(id, "Check startup input order");
    await f.api(`/api/tasks/${id}/run`, { prompt: inputs[0] });
    await f.api(`/api/tasks/${id}/interject`, { message: inputs[1], delivery: "steer" });
    const settled = await f.settleTurn(id);
    const order = (messages) =>
      messages
        .filter((message) => message.role === "user")
        .flatMap((message) => inputs.filter((input) => JSON.stringify(message.content).includes(input)));
    assert.equal(f.requests.length, 1);
    assert.deepEqual(order(f.requests[0].messages), inputs);
    assert.deepEqual(order(settled.messages), inputs);
  }
);

test(
  "AC1: a finished turn leaves the same Main running and the next message uses that process",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, {
      handle: ({ response, requests }) => complete(response, `answer ${requests.length}`)
    });
    await f.createTask("resident-turn", "First resident turn");
    const first = await f.api("/api/tasks/resident-turn/run", { prompt: "FIRST_RESIDENT_INPUT" });
    const settled = await f.settleTurn("resident-turn");
    assert.equal(settled.task.status, "completed");
    assert.equal(settled.runtime.active, false, "the turn is over");
    const record = await f.mainRecord("resident-turn");
    assert.equal(alive(record.pid), true, "the Main process is still running after its turn");
    assert.equal(settled.runtime.mainRunning, true, "the backend reports the resident Main");
    assert.equal(f.requests.length, 1);

    const second = await f.api("/api/tasks/resident-turn/run", { prompt: "SECOND_RESIDENT_INPUT" });
    assert.equal(second.runId, first.runId, "the message joins the Run this process already owns");
    const after = await f.settleTurn("resident-turn");
    assert.equal(after.task.status, "completed");
    const current = await f.mainRecord("resident-turn");
    assert.equal(current.pid, record.pid, "no new process was started for the second message");
    assert.equal(f.requests.length, 2);
    // One Pi session: the second request carries the first exchange.
    const secondBody = JSON.stringify(f.requests[1].messages);
    assert.match(secondBody, /FIRST_RESIDENT_INPUT/);
    assert.match(secondBody, /SECOND_RESIDENT_INPUT/);
    assert.equal(
      f.dashboard.workspaceRoot
        ? (await f.readInbox("resident-turn", first.runId)).filter(
            (message) => message.payload?.type === "human.message"
          ).length
        : 0,
      2,
      "both user turns were delivered through the durable Inbox"
    );
  }
);

test(
  "a request that Pi retries after a transient failure leaves the same Main running after the turn",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, {
      handle: ({ response, requests }) => {
        if (requests.length > 1) return complete(response, `answer ${requests.length}`);
        response.writeHead(503, { "content-type": "application/json", "retry-after": "0" });
        response.end(JSON.stringify({ error: { message: "fixture-service-temporarily-unavailable" } }));
      }
    });
    await f.createTask("resident-retry", "Retry then stay");
    const first = await f.api("/api/tasks/resident-retry/run", { prompt: "RETRY_FIRST_INPUT" });
    const settled = await f.settleTurn("resident-retry");
    assert.equal(settled.task.status, "completed");
    assert.equal(f.requests.length, 2, "the failed attempt was retried once");
    const record = await f.mainRecord("resident-retry");
    // An exit requested by the failed attempt would land right after the retried turn settles.
    await delay(1_500);
    assert.equal(alive(record.pid), true, "the retried turn does not end the resident Main");
    assert.equal((await runEvents(f, "resident-retry", first.runId, "main.run_stopped")).length, 0);

    const second = await f.api("/api/tasks/resident-retry/run", { prompt: "RETRY_SECOND_INPUT" });
    assert.equal(second.runId, first.runId, "the next message joins the same Run");
    await f.settleTurn("resident-retry");
    assert.equal((await f.mainRecord("resident-retry")).pid, record.pid);
  }
);

/** The notice the backend writes when merge checks Main started have finished. */
function mergeNotice(messageId) {
  return {
    messageId,
    kind: "external_event",
    priority: 10,
    followsTask: true,
    payload: { type: "development.merge_finished", developmentId: "dev-notice", state: "MERGED_NOTICE" }
  };
}

const sawNotice = (requests) =>
  requests.some((body) => JSON.stringify(body.messages).includes("MERGED_NOTICE"));

/** Wait until the resident Main has exited and the backend has settled its exit. */
async function idleExit(f, taskId, pid) {
  return waitFor(async () => {
    const value = await f.detail(taskId);
    if (value.runtime.mainRunning || alive(pid)) return;
    const current = await f.mainRecord(taskId);
    if (current.pid === pid && current.settledAt) return value;
  }, `idle Main ${pid} to exit and settle`);
}

test(
  "a turn that ends while merge checks still owe their result leaves the Task waiting for it",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, {
      handle: ({ response, requests }) => complete(response, `reply ${requests.length}`)
    });
    const id = "owed-notice";
    await f.createTask(id, "Merge and wait");
    // What the backend records before the merge tool returns pending. This
    // process stands in for the backend that owes the result.
    const delivered = await oweNotice(f.dashboard.workspaceRoot, id, "merge-owed", "合入 dev-notice");
    const first = await f.api(`/api/tasks/${id}/run`, { prompt: "OWED_FIRST_INPUT" });
    const waiting = await f.settleTurn(id);
    assert.equal(waiting.task.status, "waiting", "the merge result is still outstanding");
    const [boundary] = await runEvents(f, id, first.runId, "main.run_waiting");
    assert.equal(boundary.payload.reason, "pending_notices");
    const record = await f.mainRecord(id);

    // The backend's order: retire the record, then write the notice.
    await delivered();
    await f.enqueue(id, first.runId, mergeNotice("merge-finished-owed"));
    await waitFor(() => sawNotice(f.requests), "Main to read the merge result");
    const completed = await waitFor(async () => {
      const value = await f.detail(id);
      return !value.runtime.active && value.task.status === "completed" ? value : undefined;
    }, "the Task to complete after the notice");
    assert.equal(completed.task.activeRunId, first.runId);
    assert.equal((await f.mainRecord(id)).pid, record.pid, "the waiting Main read it");
  }
);

test(
  "an owed result from a backend that has exited does not hold the Task open",
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture(t, { handle: ({ response }) => complete(response, "done") });
    const id = "owed-dead-owner";
    await f.createTask(id, "Nothing owed");
    const owed = join(f.dashboard.workspaceRoot, id, "agents", "main", "owed-notices");
    await mkdir(owed, { recursive: true });
    // A pid that cannot belong to a running process.
    await writeFile(
      join(owed, "merge-gone.json"),
      JSON.stringify({
        subject: "合入",
        owedAt: new Date().toISOString(),
        owner: { pid: 2 ** 30, startedAt: "x" }
      })
    );
    await f.api(`/api/tasks/${id}/run`, { prompt: "DEAD_OWNER_INPUT" });
    assert.equal((await f.settleTurn(id)).task.status, "completed");
    assert.deepEqual(await readdir(owed), [], "the stale record is retired");
  }
);

/**
 * A model that starts one background job, then answers. The job prints a word
 * its command does not spell out, so only its report can show it to the model.
 */
function jobModel(runsForMs) {
  const command = `"${process.execPath}" -e "setTimeout(() => console.log('JOB' + '_DONE'), ${runsForMs})"`;
  const steps = [
    ["enable_tools", { groups: ["jobs"] }],
    ["start_job", { command }]
  ];
  let step = 0;
  return ({ body, response }) => {
    if (JSON.stringify(body.messages).includes("JOB_DONE")) return complete(response, "JOB_REPORTED");
    if (step < steps.length) {
      const [name, args] = steps[step];
      step += 1;
      return toolCall(response, name, args, `job-call-${step}`);
    }
    return complete(response, "JOB_STARTED");
  };
}

const sawJobReport = (requests) =>
  requests.some((body) => JSON.stringify(body.messages).includes("JOB_DONE"));

async function jobReport(f, taskId, runId) {
  return (await f.readInbox(taskId, runId)).find((message) => message.messageId === "job-finished-job-1");
}

test(
  "a job that ends while the resident Main is idle wakes it to report",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, { handle: jobModel(3_000) });
    const id = "job-ends-idle";
    await f.createTask(id, "Run a job");
    const run = await f.api(`/api/tasks/${id}/run`, { prompt: "JOB_FIRST_INPUT" });
    const waiting = await f.settleTurn(id);
    assert.equal(waiting.task.status, "waiting", "a running job is outstanding work");
    assert.equal(waiting.jobs[0].state, "running");
    // Check what Maestro was actually told, including the tool group response.
    const loaded = f.requests[1];
    for (const name of ["start_job", "check_job", "kill_job"])
      assert.ok(
        loaded.tools.some((tool) => tool.function.name === name),
        name
      );
    assert.doesNotMatch(JSON.stringify(loaded), /longRunning/);
    const record = await f.mainRecord(id);

    // Nothing but the job's end happens from here on.
    await waitFor(() => sawJobReport(f.requests), "Main to be told the job ended", 60_000);
    const completed = await waitFor(async () => {
      const value = await f.detail(id);
      return !value.runtime.active && value.task.status === "completed" ? value : undefined;
    }, "the Task to complete after the report");
    assert.equal(completed.task.activeRunId, run.runId);
    assert.equal((await f.mainRecord(id)).pid, record.pid, "the idle Main itself was woken");
    const report = await jobReport(f, id, run.runId);
    assert.equal(report.payload.exitCode, 0, "the Main that started the job reports how it ended");
    assert.equal(report.state, "consumed");
  }
);

test(
  "a Main that takes over a Run is told when a job the previous Main started ends",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, { handle: jobModel(10_000) });
    const id = "job-taken-over";
    await f.createTask(id, "Run a job");
    const run = await f.api(`/api/tasks/${id}/run`, { prompt: "JOB_FIRST_INPUT" });
    await f.settleTurn(id);
    const first = await f.mainRecord(id);
    await killFixtureMain(first);
    await idleExit(f, id, first.pid);

    // The job outlives the Main that started it. The next message starts
    // another Main on the same Run, which has no exit handler for it.
    const next = await f.api(`/api/tasks/${id}/run`, { prompt: "JOB_SECOND_INPUT" });
    assert.equal(next.runId, run.runId);
    const waiting = await f.settleTurn(id);
    assert.equal(waiting.jobs[0].state, "running", "the job is still running");
    assert.ok(f.requests.at(-1).tools.some((tool) => tool.function.name === "check_job"));
    const second = await f.mainRecord(id);
    assert.notEqual(second.pid, first.pid);

    await waitFor(() => sawJobReport(f.requests), "the new Main to be told the job ended", 60_000);
    assert.equal((await f.mainRecord(id)).pid, second.pid, "the Main watching the job read its report");
    const report = await jobReport(f, id, run.runId);
    assert.ok(report.payload.note, "with its parent gone the job has no exit status, and says so");
  }
);

test(
  "a result that lands after the Task finished and its Main exited brings Main back on the same Run",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, {
      idleTimeoutMs: 1_200,
      handle: ({ response, requests }) => complete(response, `reply ${requests.length}`),
      env: { FORMICAND_DISABLE_MAIN_GUARDIAN: "0", FORMICAND_MAIN_GUARDIAN_INTERVAL_MS: "1000" }
    });
    const id = "late-notice";
    await f.createTask(id, "Finish, then hear back");
    const first = await f.api(`/api/tasks/${id}/run`, { prompt: "LATE_FIRST_INPUT" });
    assert.equal((await f.settleTurn(id)).task.status, "completed");
    const record = await f.mainRecord(id);
    await idleExit(f, id, record.pid);

    await f.enqueue(id, first.runId, mergeNotice("merge-finished-late"));
    await waitFor(() => sawNotice(f.requests), "a new Main to read the late result", 60_000);
    const settled = await waitFor(async () => {
      const value = await f.detail(id);
      return !value.runtime.active && value.task.status === "completed" ? value : undefined;
    }, "the reopened Task to complete again");
    assert.equal(settled.task.activeRunId, first.runId, "the Run that started the merge reads its result");
    assert.notEqual((await f.mainRecord(id)).pid, record.pid);
    const notice = (await f.readInbox(id, first.runId)).find((m) => m.messageId === "merge-finished-late");
    assert.equal(notice.state, "consumed");
  }
);

test(
  "a new message on a finished Task carries its unread results into the new Run",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, {
      idleTimeoutMs: 1_200,
      handle: ({ response, requests }) => complete(response, `reply ${requests.length}`)
    });
    const id = "carried-notice";
    await f.createTask(id, "Finish, then ask");
    const first = await f.api(`/api/tasks/${id}/run`, { prompt: "CARRIED_FIRST_INPUT" });
    await f.settleTurn(id);
    await idleExit(f, id, (await f.mainRecord(id)).pid);
    // The guardian is off here: only the next message can read it.
    await f.enqueue(id, first.runId, mergeNotice("merge-finished-carried"));
    await f.enqueue(id, first.runId, {
      ...mergeNotice("merge-finished-legacy"),
      followsTask: undefined,
      payload: { type: "development.merge_finished", state: "LEGACY_NOTICE" }
    });

    const second = await f.api(`/api/tasks/${id}/run`, { prompt: "CARRIED_SECOND_INPUT" });
    assert.notEqual(second.runId, first.runId, "a finished Task opens a new Run");
    await waitFor(() => sawNotice(f.requests), "the new Run's Main to read the carried result", 60_000);
    const old = await f.readInbox(id, first.runId);
    assert.equal(old.find((m) => m.messageId === "merge-finished-carried").state, "consumed");
    assert.equal(
      old.find((m) => m.messageId === "merge-finished-legacy").state,
      "ready",
      "only marked notices move"
    );
    const moved = (await f.readInbox(id, second.runId)).find((m) => m.messageId === "merge-finished-carried");
    assert.ok(moved, "the notice is in the Inbox the new Main reads");
    assert.ok(!f.requests.some((body) => JSON.stringify(body.messages).includes("LEGACY_NOTICE")));
  }
);

test(
  "a reasoning-only stop continues the current step once, without replaying tools",
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture(t, {
      handle: ({ response, requests }) => {
        if (requests.length === 1) return toolCall(response, "get_task_status", {});
        if (requests.length === 2) return reasoningStop(response);
        return complete(response, "RECOVERY_COMPLETE");
      }
    });
    const taskId = "reasoning-stop-recovers";
    await f.createTask(taskId, "Read the task status");
    await f.api(`/api/tasks/${taskId}/run`, { prompt: "Read the status and reply" });
    const settled = await f.settleTurn(taskId);
    assert.equal(settled.task.status, "completed");
    assert.equal(f.requests.length, 3);
    const results = f.requests[2].messages.filter((message) => message.role === "tool");
    assert.equal(results.length, 1);
    assert.equal(JSON.parse(results[0].content).task.taskId, taskId);
    assert.equal(settled.messages.filter((message) => message.role === "user").length, 1);
    assert.equal(
      settled.runtimeEvents.filter(
        (record) =>
          record.payload?.type === "tool_execution_start" && record.payload.toolName === "get_task_status"
      ).length,
      1
    );
  }
);

test(
  "a repeated reasoning-only stop settles and a new user turn gets its own recovery",
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture(t, {
      handle: ({ response, requests }) =>
        requests.length === 4 ? complete(response, "NEW_TURN_COMPLETE") : reasoningStop(response)
    });
    const taskId = "reasoning-stop-waits";
    await f.createTask(taskId, "Test an incomplete response");
    const { runId } = await f.api(`/api/tasks/${taskId}/run`, { prompt: "First question" });
    assert.equal((await f.settleTurn(taskId)).task.status, "waiting");
    assert.equal(f.requests.length, 2);
    assert.equal(
      (await runEvents(f, taskId, runId, "main.run_waiting")).at(-1)?.payload.reason,
      "incomplete_response"
    );
    await f.api(`/api/tasks/${taskId}/run`, { prompt: "Next question" });
    assert.equal((await f.settleTurn(taskId)).task.status, "completed");
    assert.equal(f.requests.length, 4);
  }
);

test(
  "a settled turn records its terminal Run event while the process stays alive",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, {
      handle: ({ response, requests }) => complete(response, `answer ${requests.length}`)
    });
    await f.createTask("resident-run-event", "Terminal Run event");
    const first = await f.api("/api/tasks/resident-run-event/run", { prompt: "FIRST_RUN_EVENT_INPUT" });
    await f.settleTurn("resident-run-event");
    // The conversation reads a settled exchange's final answer from this log,
    // so a turn that ends while its process lives must close the Run's interval
    // here — the exit that used to write it never happens for a resident Main.
    const completed = await runEvents(f, "resident-run-event", first.runId, "main.run_completed");
    assert.equal(completed.length, 1, JSON.stringify(completed));
    assert.equal(alive((await f.mainRecord("resident-run-event")).pid), true, "the Main process still runs");

    await f.api("/api/tasks/resident-run-event/run", { prompt: "SECOND_RUN_EVENT_INPUT" });
    await f.settleTurn("resident-run-event");
    assert.equal(
      (await runEvents(f, "resident-run-event", first.runId, "main.run_completed")).length,
      2,
      "every settled turn closes its own interval"
    );
    assert.equal(
      (await runEvents(f, "resident-run-event", first.runId, "main.run_stopped")).length,
      0,
      "the Run is not settled as exited while its Main still runs"
    );
  }
);

test(
  "AC2: a long turn completes before idle exit, and the next message continues the same session",
  { timeout: 180_000 },
  async (t) => {
    const responseGate = Promise.withResolvers();
    const f = await fixture(t, {
      idleTimeoutMs: 1_200,
      handle: async ({ response, requests }) => {
        if (requests.length === 1) await responseGate.promise;
        complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-idle", "Idle resident");
    const first = await f.api("/api/tasks/resident-idle/run", { prompt: "IDLE_FIRST_INPUT" });
    let record;
    try {
      await waitFor(() => f.requests.length === 1, "the running model request");
      await delay(2_500); // Two idle windows pass while the first reply is still in flight.
      assert.equal((await f.detail("resident-idle")).task.status, "running");
      record = await f.mainRecord("resident-idle");
      assert.equal(alive(record.pid), true, "the long turn still owns a live Main");
    } finally {
      responseGate.resolve();
    }
    const settled = await f.settleTurn("resident-idle");
    assert.equal(settled.task.status, "completed");

    // No turn, no subagent: the resident process exits and keeps its state.
    // The backend reports it gone only once the exit is projected, so wait for
    // that observation rather than for the pid alone.
    const waitForIdleExit = (pid) =>
      waitFor(async () => {
        const value = await f.detail("resident-idle");
        if (value.runtime.mainRunning || alive(pid)) return;
        const current = await f.mainRecord("resident-idle");
        if (current.pid === pid && current.settledAt) return value;
      }, `idle Main ${pid} to exit and settle`);
    const idle = await waitForIdleExit(record.pid);
    assert.equal(idle.runtime.active, false);
    assert.equal(idle.task.status, "completed", "the Task keeps the state its last turn recorded");
    assert.equal(idle.task.activeRunId, first.runId);
    const completed = await runEvents(f, "resident-idle", first.runId, "main.run_completed");
    assert.equal(completed.length, 1, JSON.stringify({ completed, modelRequests: f.requests.length }));
    const stopped = await runEvents(f, "resident-idle", first.runId, "main.run_stopped");
    assert.equal(stopped.length, 1, JSON.stringify(stopped));
    assert.equal(stopped[0].payload.reason, "idle");
    assert.ok(Date.parse(completed[0].occurredAt) <= Date.parse(stopped[0].occurredAt));
    assert.ok(
      (await readdir(join(f.dashboard.workspaceRoot, "resident-idle", "sessions", "main", "pi"))).length > 0,
      "the Pi session file is kept"
    );

    // A later message starts Main again in the same session.
    await f.api("/api/tasks/resident-idle/run", { prompt: "IDLE_SECOND_INPUT" });
    await f.settleTurn("resident-idle");
    const restarted = await f.mainRecord("resident-idle");
    assert.notEqual(restarted.pid, record.pid, "a new process serves the new message");
    assert.equal(f.requests.length, 2);
    const continued = JSON.stringify(f.requests[1].messages);
    assert.match(continued, /IDLE_FIRST_INPUT/, "the session continued");
    assert.match(continued, /IDLE_SECOND_INPUT/);
    await waitForIdleExit(restarted.pid);
  }
);

test(
  "a resumed conversation advertises its selected tools in the first request of the next run",
  { timeout: 120_000 },
  async (t) => {
    const groups = process.platform === "win32" ? ["computer", "delivery"] : ["delivery"];
    const f = await fixture(t, {
      idleTimeoutMs: 1_200,
      handle: ({ response, requests }) =>
        requests.length === 1
          ? toolCall(response, "enable_tools", { groups })
          : complete(response, "fixture reply")
    });
    const taskId = "resume-selected-tools";
    await f.createTask(taskId, "Resume with the same tools");
    const first = await f.api(`/api/tasks/${taskId}/run`, { prompt: "SELECT_GROUPS_ONCE" });
    await f.settleTurn(taskId);
    await waitFor(async () => !(await f.detail(taskId)).runtime.mainRunning, "first Main to exit");
    const second = await f.api(`/api/tasks/${taskId}/run`, { prompt: "Continue" });
    assert.notEqual(second.runId, first.runId);
    await f.settleTurn(taskId);
    assert.equal(f.requests.length, 3);
    const names = (request) => request.tools.map((tool) => tool.function.name);
    const expected = ["publish_artifact", ...(process.platform === "win32" ? ["browser_handoff"] : [])];
    for (const name of expected) {
      assert.ok(!names(f.requests[0]).includes(name), name);
      assert.ok(names(f.requests[1]).includes(name), name);
      assert.ok(names(f.requests[2]).includes(name), `missing on resume: ${name}`);
    }
    assert.match(JSON.stringify(f.requests[2].messages), /SELECT_GROUPS_ONCE/);
  }
);

test(
  "a conversation reconnects on its next browser use after the browser disconnects",
  { skip: process.platform !== "win32", timeout: 120_000 },
  async (t) => {
    const local = await mkdtemp(join(tmpdir(), "formicand-main-disconnect-"));
    t.after(() => rm(local, { recursive: true, force: true, maxRetries: 5 }));
    const f = await fixture(t, {
      env: { LOCALAPPDATA: local },
      handle: ({ body, response, requests }) => {
        if (requests.length === 1) return toolCall(response, "enable_tools", { groups: ["computer"] });
        if (requests.length === 2)
          return toolCall(response, "browser_handoff", { operation: "wait_for_handoff", timeoutMs: 15000 });
        if (requests.length === 3) return complete(response, "BROWSER_READY");
        if (requests.length === 4) {
          return body.tools.some((tool) => tool.function.name === "browser_handoff")
            ? toolCall(response, "browser_handoff", { operation: "list" })
            : reasoningStop(response);
        }
        if (requests.length === 5) return toolCall(response, "browser_handoff", { operation: "list" });
        const result = body.messages.findLast((m) => m.role === "tool");
        return complete(
          response,
          result?.content.includes('"status":"ready"') ? "BROWSER_RECONNECTED" : "UNEXPECTED_STATUS"
        );
      }
    });
    const taskId = "browser-disconnect";
    const route = "/api/tasks/" + taskId;
    await f.createTask(taskId, "Browser disconnect fixture");
    const first = await f.api(route + "/run", { prompt: "Use the browser" });
    const directory = join(local, "Formicand", "BrowserHandoff", "sessions");
    async function connectBrowser(previous) {
      const registration = await waitFor(
        async () => {
          const files = await readdir(directory).catch((error) => {
            if (error.code === "ENOENT") return [];
            throw error;
          });
          return files.find((file) => file.endsWith(".json") && file !== previous);
        },
        "new receiver registration",
        7000
      );
      const socket = createConnection(handoffPipe(registration.slice(0, -5)));
      t.after(() => socket.destroy());
      socket.resume();
      const { key } = JSON.parse(await readFile(join(directory, registration), "utf8"));
      socket.write(handoffFrame({ key }));
      socket.write(handoffFrame({ type: "client", version: "0.4.0", browserName: "Chrome" }));
      socket.write(handoffFrame({ type: "browser" }));
      socket.write(
        handoffFrame({
          type: "tab",
          pageId: "6ab0b650-190b-4bd6-bf5f-627133ff012a",
          title: "Fixture",
          origin: "https://example.test"
        })
      );
      return { registration, socket };
    }
    const { registration, socket } = await connectBrowser();
    await writeFile(join(directory, "..", "native-host.json"), "{}");
    assert.equal((await f.settleTurn(taskId)).task.status, "completed");
    socket.destroy();
    const next = await f.api(route + "/run", { prompt: "Continue" });
    assert.equal(next.runId, first.runId);
    const { registration: reconnected } = await connectBrowser(registration);
    const settled = await f.settleTurn(taskId);
    assert.equal(settled.task.status, "completed");
    assert.equal(f.requests.length, 6);
    assert.deepEqual(await readdir(directory), [reconnected]);
    assert.equal(
      settled.messages.some(
        (m) => m.role === "assistant" && JSON.stringify(m).includes("BROWSER_RECONNECTED")
      ),
      true,
      "the model used the reconnected browser and replied"
    );
  }
);

test("AC2: a pending delegated call keeps the idle Main alive", { timeout: 180_000 }, async (t) => {
  const f = await fixture(t, {
    idleTimeoutMs: 1_200,
    handle: ({ response }) => complete(response, "waiting on delegated work")
  });
  await f.createTask("resident-pending", "Pending delegation");
  const run = await f.api("/api/tasks/resident-pending/run", { prompt: "WATCH_PENDING_CALL" });
  await f.settleTurn("resident-pending");
  const record = await f.mainRecord("resident-pending");

  const { DurableScheduler } = await import("../dist/src/runtime/scheduler.js");
  const scheduler = new DurableScheduler(
    join(f.dashboard.workspaceRoot, "resident-pending", "runs", run.runId, "queue.json")
  );
  await scheduler.enqueue({
    stepId: "pending-call",
    taskId: "resident-pending",
    runId: run.runId,
    agentId: "subagent_1",
    importance: "normal",
    payload: {
      task: "hold this delegation",
      projectDirectory: f.dashboard.workspaceRoot,
      // The backend starts any runnable item; this one waits on a prerequisite
      // that never exists so it stays outstanding for the idle-timeout check.
      dependsOn: ["pending-prerequisite"]
    },
    maxAttempts: 1
  });
  // Longer than two idle windows: the process must not leave while work is
  // still delegated to it.
  await delay(3_500);
  assert.equal(alive(record.pid), true, "a pending delegated call keeps Main resident");

  await scheduler.cancel("pending-call");
  await waitFor(() => !alive(record.pid), "the now-idle Main to exit", 30_000);
});

test(
  "AC2: a turn that ends with delegated work outstanding settles as waiting until the callback wakes it",
  { timeout: 180_000 },
  async (t) => {
    let runId;
    const started = new Promise((done) => {
      runId = done;
    });
    let scheduler;
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (requests.length === 1) {
          // The delegation is accepted inside the turn, so it is still
          // outstanding when Main gives its answer.
          const id = await started;
          const { DurableScheduler } = await import("../dist/src/runtime/scheduler.js");
          scheduler = new DurableScheduler(
            join(f.dashboard.workspaceRoot, "resident-async", "runs", id, "queue.json")
          );
          await scheduler.enqueue({
            stepId: "async-call",
            taskId: "resident-async",
            runId: id,
            agentId: "subagent_1",
            importance: "normal",
            payload: {
              task: "work on while Main waits",
              projectDirectory: f.dashboard.workspaceRoot,
              dependsOn: ["async-prerequisite"]
            },
            maxAttempts: 1
          });
          return complete(response, "dispatched, waiting for the result");
        }
        return complete(response, "read the delegated result");
      }
    });
    await f.createTask("resident-async", "Async delegation");
    const run = await f.api("/api/tasks/resident-async/run", { prompt: "ASYNC_INPUT" });
    runId(run.runId);

    // Main is waiting, not working, while its delegated call runs.
    const waiting = await waitFor(
      async () => {
        const value = await f.detail("resident-async");
        return !value.runtime.active && value.task.status === "waiting" ? value : undefined;
      },
      "the turn to settle as waiting",
      60_000
    );
    assert.equal(waiting.runtime.active, false);
    assert.equal(f.requests.length, 1);
    const record = await f.mainRecord("resident-async");

    await scheduler.cancel("async-call");
    await f.enqueue("resident-async", run.runId, {
      messageId: "async-callback",
      callId: "async-call",
      payload: { type: "callback", callId: "async-call", status: "succeeded", response: "ASYNC_RESULT" }
    });
    await waitFor(
      async () => {
        const value = await f.detail("resident-async");
        return value.task.status === "completed" && !value.runtime.active ? value : undefined;
      },
      "the callback turn to complete",
      60_000
    );
    assert.equal(f.requests.length, 2);
    assert.match(JSON.stringify(f.requests[1].messages), /ASYNC_RESULT/);
    assert.equal((await f.mainRecord("resident-async")).pid, record.pid, "the same process woke");
  }
);

test(
  "AC3: pause stops new turns, keeps the process, and queued work waits for the resume",
  { timeout: 180_000 },
  async (t) => {
    let releaseStep;
    const held = new Promise((done) => {
      releaseStep = done;
    });
    let secondStep = false;
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (requests.length === 1) return toolCall(response, "bash", { command: "printf PAUSE_STEP" });
        if (requests.length === 2) {
          secondStep = true;
          await held;
          return complete(response, "paused at the step boundary");
        }
        return complete(response, "resumed with the queued callback");
      }
    });
    await f.createTask("resident-pause", "Pause resident");
    const run = await f.api("/api/tasks/resident-pause/run", { prompt: "PAUSE_FIRST_INPUT" });
    await waitFor(() => secondStep, "the second model request", 60_000);
    const record = await f.mainRecord("resident-pause");
    await f.api("/api/tasks/resident-pause/action", { action: "pause" });
    releaseStep();
    const paused = await waitFor(
      async () => {
        const value = await f.detail("resident-pause");
        return value.task.status === "paused" ? value : undefined;
      },
      "the pause to be recorded",
      60_000
    );
    assert.equal(paused.runtime.active, false);
    assert.equal(alive(record.pid), true, "pause does not end the process");

    // Work that arrives during the pause stays durable in the Inbox.
    await f.enqueue("resident-pause", run.runId, {
      messageId: "pause-callback",
      callId: "pause-call",
      payload: {
        type: "callback",
        callId: "pause-call",
        status: "succeeded",
        response: "PAUSE_CALLBACK_BODY"
      }
    });
    await delay(1_000);
    const queued = (await f.readInbox("resident-pause", run.runId)).find(
      (message) => message.messageId === "pause-callback"
    );
    assert.equal(queued.state, "ready", "a paused Main leaves arriving work queued");

    await f.api("/api/tasks/resident-pause/run", { resume: true });
    const resumed = await waitFor(
      async () => {
        const value = await f.detail("resident-pause");
        const delivered = (await f.readInbox("resident-pause", run.runId)).find(
          (message) => message.messageId === "pause-callback"
        );
        return !value.runtime.active && delivered?.state === "consumed" ? value : undefined;
      },
      "the queued callback after resume",
      60_000
    );
    assert.equal(resumed.task.status, "completed");
    assert.equal((await f.mainRecord("resident-pause")).pid, record.pid, "resume used the same process");
    assert.match(JSON.stringify(f.requests.at(-1).messages), /PAUSE_CALLBACK_BODY/);
  }
);

test(
  "AC3: stop ends the turn and cancels delegated work without ending the session, and the cancellation wakes no one",
  { timeout: 180_000 },
  async (t) => {
    let heldStarted = false;
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (requests.length === 1) {
          heldStarted = true;
          // Never answered: the turn stays in flight until it is interrupted.
          response.writeHead(200, { "content-type": "text/event-stream" });
          stream(response, { role: "assistant", content: "PARTIAL_BEFORE_INTERRUPT" });
          return;
        }
        return complete(response, "after the interrupted turn");
      }
    });
    await f.createTask("resident-interrupt", "Interrupt resident");
    const run = await f.api("/api/tasks/resident-interrupt/run", { prompt: "INTERRUPT_FIRST_INPUT" });
    await waitFor(() => heldStarted, "the in-flight model request", 60_000);
    const record = await f.mainRecord("resident-interrupt");
    const { DurableScheduler } = await import("../dist/src/runtime/scheduler.js");
    const scheduler = new DurableScheduler(
      join(f.dashboard.workspaceRoot, "resident-interrupt", "runs", run.runId, "queue.json")
    );
    await scheduler.enqueue({
      stepId: "kept-delegation",
      taskId: "resident-interrupt",
      runId: run.runId,
      agentId: "subagent_2",
      importance: "normal",
      payload: {
        task: "keep running",
        projectDirectory: f.dashboard.workspaceRoot,
        // Outstanding but not runnable: only the stop settles it.
        dependsOn: ["kept-prerequisite"]
      },
      maxAttempts: 1
    });
    const stop = await f.api("/api/tasks/resident-interrupt/action", { action: "stop" });
    assert.equal(stop.subagents, 1);
    const stopped = await waitFor(
      async () => {
        const value = await f.detail("resident-interrupt");
        return !value.runtime.active ? value : undefined;
      },
      "the stopped turn to end",
      60_000
    );
    assert.notEqual(stopped.task.status, "cancelled", "a stop does not end the session");
    assert.equal(alive(record.pid), true, "the process stays for the next message");
    await waitFor(
      async () =>
        (await scheduler.list()).find((item) => item.stepId === "kept-delegation").status === "cancelled",
      "the stop to cancel the delegated work",
      30_000
    );
    const events = await readFile(
      join(f.dashboard.workspaceRoot, "resident-interrupt", "runs", run.runId, "run_events.jsonl"),
      "utf8"
    );
    assert.match(events, /"type":"main\.run_stopped"/);
    // The cancelled work's callback is a record of the stop, not a new turn.
    await new Promise((done) => setTimeout(done, 3_000));
    assert.equal(f.requests.length, 1, "the cancellation does not wake Main");
    await f.api("/api/tasks/resident-interrupt/run", { prompt: "AFTER_STOP_INPUT" });
    await f.settleTurn("resident-interrupt");
    assert.equal(f.requests.length, 2);
    assert.match(JSON.stringify(f.requests[1].messages), /AFTER_STOP_INPUT/);
    assert.match(
      JSON.stringify(f.requests[1].messages),
      /cancelled/,
      "Main reads the cancellation with the next turn"
    );
  }
);

test("a resident computer tool follows its backend to a new port", { timeout: 90_000 }, async (t) => {
  // Without a desktop host, Windows gives the computer group only browser_handoff,
  // so there the group's window status, read from the backend, shows the new port is reached.
  const windows = process.platform === "win32";
  const f = await fixture(t, {
    env: { FORMICAND_SUPPORTS_IMAGES: "1" },
    handle: async ({ response, requests }) => {
      if (requests.length === 1) return toolCall(response, "enable_tools", { groups: ["computer"] });
      if (requests.length === 3)
        return windows
          ? toolCall(response, "enable_tools", { groups: ["computer"] })
          : toolCall(response, "computer_status", {});
      complete(response, "done");
    }
  });
  const taskId = "resident-computer-port";
  await f.createTask(taskId, "Computer bridge restart");
  await f.api(`/api/tasks/${taskId}/run`, { prompt: "Load the computer group." });
  await f.settleTurn(taskId);
  const pid = (await f.mainRecord(taskId)).pid;
  const oldBase = f.dashboard.base;
  await f.dashboard.restart({ newPort: true });
  assert.notEqual(f.dashboard.base, oldBase);
  await f.api(`/api/tasks/${taskId}/run`, { prompt: "Check window access." });
  await f.settleTurn(taskId);
  assert.equal((await f.mainRecord(taskId)).pid, pid);
  assert.equal(f.requests.length, 4);
  const last = f.requests[3].messages.findLast((message) => message.role === "tool");
  assert.doesNotMatch(JSON.stringify(last?.content), /transport_failed/);
  assert.match(JSON.stringify(last?.content), windows ? /请连接执行主机的 Formicand 桌面版/ : /nextStep/);
});

test(
  "AC3: a backend restart adopts the running Main, and closing the session ends it",
  { timeout: 180_000 },
  async (t) => {
    let holdNext = false;
    let release;
    const held = new Promise((done) => {
      release = done;
    });
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (holdNext) {
          holdNext = false;
          await held;
          return complete(response, "released");
        }
        return complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-restart", "Restart resident");
    await f.api("/api/tasks/resident-restart/run", { prompt: "RESTART_FIRST_INPUT" });
    await f.settleTurn("resident-restart");
    const record = await f.mainRecord("resident-restart");

    // The backend restarts; the resident Main is not a child of it, so the new
    // backend finds it from the durable process record and keeps serving it.
    await f.dashboard.restart();
    const adopted = await f.detail("resident-restart");
    assert.equal(adopted.runtime.mainRunning, true, "the new backend reports the adopted Main");
    assert.equal(alive(record.pid), true);
    await f.api("/api/tasks/resident-restart/run", { prompt: "RESTART_SECOND_INPUT" });
    await f.settleTurn("resident-restart");
    assert.equal(
      (await f.mainRecord("resident-restart")).pid,
      record.pid,
      "the message reached the same process"
    );
    assert.equal(f.requests.length, 2);
    assert.match(JSON.stringify(f.requests[1].messages), /RESTART_FIRST_INPUT/);

    // Closing the session is the manual exit: it ends the process and the
    // work it still owes, and does not wait for the turn to finish.
    holdNext = true;
    await f.api("/api/tasks/resident-restart/run", { prompt: "RESTART_THIRD_INPUT" });
    await waitFor(() => f.requests.length === 3, "the third model request", 60_000);
    const active = await f.detail("resident-restart");
    assert.equal(active.task.status, "running");
    const { DurableScheduler } = await import("../dist/src/runtime/scheduler.js");
    const runs = await readdir(join(f.dashboard.workspaceRoot, "resident-restart", "runs"));
    const runId = runs.sort().at(-1);
    const scheduler = new DurableScheduler(
      join(f.dashboard.workspaceRoot, "resident-restart", "runs", runId, "queue.json")
    );
    await scheduler.enqueue({
      stepId: "close-delegation",
      taskId: "resident-restart",
      runId,
      agentId: "subagent_3",
      importance: "normal",
      payload: {
        task: "open until the session closes",
        projectDirectory: f.dashboard.workspaceRoot,
        dependsOn: ["close-window-prerequisite"]
      },
      maxAttempts: 1
    });
    await f.api("/api/tasks/resident-restart/action", { action: "cancel" });
    const closed = await waitFor(
      async () => {
        const value = await f.detail("resident-restart");
        return value.task.status === "cancelled" ? value : undefined;
      },
      "the session to close",
      60_000
    );
    assert.equal(closed.runtime.mainRunning, false);
    await waitFor(() => !alive(record.pid), "the closed Main to exit", 30_000);
    assert.equal(
      (await scheduler.list()).find((item) => item.stepId === "close-delegation").status,
      "cancelled",
      "closing the session stops the work it still owes"
    );
    release();
  }
);

/** Every Run event of one type, read from the durable log. */
async function runEvents(f, taskId, runId, type) {
  const text = await readFile(
    join(f.dashboard.workspaceRoot, taskId, "runs", runId, "run_events.jsonl"),
    "utf8"
  ).catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    })
    .filter((event) => event?.type === type);
}

test(
  "a backend restart adopts the running Main, and its turn state still comes from the durable record",
  { timeout: 180_000 },
  async (t) => {
    let heldStarted = false;
    let release;
    const held = new Promise((done) => {
      release = done;
    });
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (requests.length === 1) {
          heldStarted = true;
          await held;
          return complete(response, "released after the interrupt");
        }
        return complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-adopted-turn", "Adopted turn state");
    await f.api("/api/tasks/resident-adopted-turn/run", { prompt: "ADOPTED_FIRST_INPUT" });
    await waitFor(() => heldStarted, "the in-flight model request", 60_000);
    const record = await f.mainRecord("resident-adopted-turn");

    // The restart leaves the turn running in the same process, and the new
    // backend takes that process over before any message names it.
    await f.dashboard.restart();
    assert.equal(alive(record.pid), true);
    assert.equal((await f.detail("resident-adopted-turn")).runtime.mainRunning, true);

    // An insertion reaches the adopted process too: the target comes from the
    // process record, not from a process this backend spawned.
    const injected = await f.api("/api/tasks/resident-adopted-turn/interject", {
      message: "ADOPTED_INTERJECT",
      delivery: "steer"
    });
    assert.equal(injected.delivered, true);

    // Stopping must find the in-flight turn even though this backend never
    // saw its stdout: the process's heartbeat is the durable turn record.
    const stopped = await f.api("/api/tasks/resident-adopted-turn/action", { action: "stop" });
    assert.equal(stopped.stopped, true);
    const idle = await waitFor(
      async () => {
        const value = await f.detail("resident-adopted-turn");
        return value.runtime.active === false ? value : undefined;
      },
      "the adopted turn to settle",
      60_000
    );
    assert.equal(alive(record.pid), true, "the process stays after the stop");
    assert.notEqual(idle.task.status, "cancelled");
    // With the turn over, the adopted process must read as idle rather than
    // staying "active" for the life of the process.
    await f.api("/api/tasks/resident-adopted-turn/action", { action: "stop" }).then(
      () => assert.fail("an idle adopted Main has no turn to stop"),
      (error) => assert.match(error.message, /409|没有正在运行的回合/)
    );
    release();
  }
);

test(
  "an insertion delivered after the turn ended opens a turn and is answered",
  { timeout: 180_000 },
  async (t) => {
    const { InboxStore } = await import("../dist/src/runtime/scheduler.js");
    const f = await fixture(t, {
      handle: ({ response, requests }) => complete(response, `answer ${requests.length}`)
    });
    await f.createTask("resident-late-insertion", "Late insertion");
    const first = await f.api("/api/tasks/resident-late-insertion/run", { prompt: "LATE_FIRST_INPUT" });
    const settled = await f.settleTurn("resident-late-insertion");
    assert.equal(settled.task.status, "completed");
    // A person typed this while the first turn was running; its delivery lands
    // after that turn has ended. It must be answered, not appended silently.
    const inbox = new InboxStore(
      join(
        f.dashboard.workspaceRoot,
        "resident-late-insertion",
        "runs",
        first.runId,
        "agents",
        "main",
        "inbox-store.json"
      )
    );
    await inbox.enqueue({
      messageId: "late-insertion",
      recipientAgentId: "main",
      kind: "human_command",
      eventId: "late-insertion-event",
      priority: 120,
      state: "ready",
      payload: { type: "human.message", message: "LATE_INSERTION_INPUT", delivery: "steer" },
      createdAt: new Date().toISOString()
    });
    const answered = await waitFor(
      async () => {
        const value = await f.detail("resident-late-insertion");
        return value.runtime.active === false && f.requests.length === 2 ? value : undefined;
      },
      "the late insertion to open a turn and be answered",
      60_000
    );
    assert.match(JSON.stringify(f.requests[1].messages), /LATE_INSERTION_INPUT/);
    assert.equal(
      (await inbox.list("main")).find((message) => message.messageId === "late-insertion").state,
      "consumed"
    );
    assert.equal(answered.task.status, "completed");
  }
);

test(
  "a Main that dies mid-turn after a restart settles as failed, not as an idle stop",
  { timeout: 180_000 },
  async (t) => {
    let heldStarted = false;
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (requests.length === 1) {
          heldStarted = true;
          response.writeHead(200, { "content-type": "text/event-stream" });
          stream(response, { role: "assistant", content: "PARTIAL_BEFORE_CRASH" });
          // Never finishes: the process is killed with the request open.
          return;
        }
        return complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-crash", "Crash mid-turn");
    await f.api("/api/tasks/resident-crash/run", { prompt: "CRASH_FIRST_INPUT" });
    await waitFor(() => heldStarted, "the in-flight model request", 60_000);
    const record = await f.mainRecord("resident-crash");
    const runId = (await f.detail("resident-crash")).task.activeRunId;

    await f.dashboard.restart();
    assert.equal(alive(record.pid), true);
    await killFixtureMain(record);

    const failed = await waitFor(
      async () => {
        const value = await f.detail("resident-crash");
        return value.task.status === "failed" ? value : undefined;
      },
      "the mid-turn death to settle as failed",
      60_000
    );
    assert.equal(failed.runtime.active, false);
    assert.equal(failed.runtime.mainRunning, false);
    assert.equal((await runEvents(f, "resident-crash", runId, "main.run_failed")).length, 1);
    assert.equal(
      (await runEvents(f, "resident-crash", runId, "main.run_stopped")).length,
      0,
      "a crash is not reported as an idle stop"
    );
    // The failed request remains replayable: that is the recovery surface.
    assert.ok(failed.retryRequest, "the failed request is offered for an exact retry");
  }
);

test(
  "after a restart, a pause reaches the adopted Main and is recorded at its step boundary",
  { timeout: 180_000 },
  async (t) => {
    let release;
    const held = new Promise((done) => {
      release = done;
    });
    let secondStep = false;
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (requests.length === 1) return toolCall(response, "bash", { command: "printf ADOPTED_PAUSE" });
        secondStep = true;
        await held;
        return complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-pause-adopted", "Adopted pause");
    await f.api("/api/tasks/resident-pause-adopted/run", { prompt: "ADOPTED_PAUSE_INPUT" });
    await waitFor(() => secondStep, "the in-flight second request", 60_000);
    const record = await f.mainRecord("resident-pause-adopted");

    await f.dashboard.restart();
    // No new message names the process: the pause itself must reach it.
    const pauseRequested = await f.api("/api/tasks/resident-pause-adopted/action", { action: "pause" });
    assert.equal(pauseRequested.status, "running", "the pause request is recorded first");
    release();
    const paused = await waitFor(
      async () => {
        const value = await f.detail("resident-pause-adopted");
        return value.task.status === "paused" ? value : undefined;
      },
      "the adopted turn to pause",
      60_000
    );
    assert.equal(paused.runtime.active, false);
    assert.equal(paused.task.pause.pausedAt !== undefined, true);
    assert.equal(alive(record.pid), true, "pause keeps the adopted process");
  }
);

test(
  "after a restart, closing the session ends the adopted Main and its pending delegation",
  { timeout: 180_000 },
  async (t) => {
    let heldStarted = false;
    let release;
    const held = new Promise((done) => {
      release = done;
    });
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (!heldStarted) {
          heldStarted = true;
          await held;
          return complete(response, "released by the close");
        }
        return complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-close-adopted", "Adopted close");
    const run = await f.api("/api/tasks/resident-close-adopted/run", { prompt: "ADOPTED_CLOSE_INPUT" });
    await waitFor(() => heldStarted, "the in-flight request", 60_000);
    const record = await f.mainRecord("resident-close-adopted");
    const { DurableScheduler } = await import("../dist/src/runtime/scheduler.js");
    const scheduler = new DurableScheduler(
      join(f.dashboard.workspaceRoot, "resident-close-adopted", "runs", run.runId, "queue.json")
    );
    await scheduler.enqueue({
      stepId: "adopted-close-delegation",
      taskId: "resident-close-adopted",
      runId: run.runId,
      agentId: "subagent_4",
      importance: "normal",
      payload: {
        task: "open until the session closes",
        projectDirectory: f.dashboard.workspaceRoot,
        dependsOn: ["adopted-close-prerequisite"]
      },
      maxAttempts: 1
    });

    await f.dashboard.restart();
    await f.api("/api/tasks/resident-close-adopted/action", { action: "cancel" });
    const closed = await waitFor(
      async () => {
        const value = await f.detail("resident-close-adopted");
        return value.task.status === "cancelled" ? value : undefined;
      },
      "the adopted session to close",
      60_000
    );
    assert.equal(closed.runtime.mainRunning, false);
    await waitFor(() => !alive(record.pid), "the adopted Main to exit", 30_000);
    assert.equal(
      (await scheduler.list()).find((item) => item.stepId === "adopted-close-delegation").status,
      "cancelled"
    );
    release();
  }
);

test(
  "a finished session archives at once, closing the Main it left resident and keeping its outcome",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, { handle: async ({ response }) => complete(response, "finished answer") });
    await f.createTask("resident-archivable", "Archivable session");
    await f.api("/api/tasks/resident-archivable/run", { prompt: "ARCHIVABLE_INPUT" });
    await waitFor(
      async () => (await f.detail("resident-archivable")).task.status === "completed",
      "the round to finish",
      60_000
    );
    const record = await f.mainRecord("resident-archivable");
    assert.equal(alive(record.pid), true, "the finished round leaves its Main resident");
    const archived = await fixtureFetch(`${f.dashboard.base}/api/tasks/resident-archivable`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: true })
    });
    assert.equal(archived.status, 200);
    // The archive answers before the Main has finished closing; the close
    // settles behind it and must not take the archive flag back.
    assert.equal((await archived.json()).archived, true);
    await waitFor(() => !alive(record.pid), "the idle Main to exit", 30_000);
    const detail = await f.detail("resident-archivable");
    assert.equal(detail.task.archived, true);
    assert.equal(detail.task.status, "completed");

    // Writing in the archived conversation takes it out of the archive.
    await f.api("/api/tasks/resident-archivable/run", { prompt: "BACK_FROM_ARCHIVE" });
    assert.equal((await f.detail("resident-archivable")).task.archived, false);
    await f.settleTurn("resident-archivable");
  }
);

test(
  "a session whose idle Main exited archives, while one with a Subagent at work does not",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, {
      idleTimeoutMs: 1_200,
      handle: ({ response }) => complete(response, "done for now")
    });
    await f.createTask("resident-idle-archive", "Idle exit then archive");
    const run = await f.api("/api/tasks/resident-idle-archive/run", { prompt: "IDLE_ARCHIVE_INPUT" });
    await f.settleTurn("resident-idle-archive");
    const record = await f.mainRecord("resident-idle-archive");
    await waitFor(() => !alive(record.pid), "the idle Main to exit", 30_000);

    const { DurableScheduler } = await import("../dist/src/runtime/scheduler.js");
    const scheduler = new DurableScheduler(
      join(f.dashboard.workspaceRoot, "resident-idle-archive", "runs", run.runId, "queue.json")
    );
    await scheduler.enqueue({
      stepId: "still-working",
      taskId: "resident-idle-archive",
      runId: run.runId,
      agentId: "subagent_1",
      importance: "normal",
      payload: {
        task: "outstanding work",
        projectDirectory: f.dashboard.workspaceRoot,
        dependsOn: ["never-arrives"]
      },
      maxAttempts: 1
    });
    const archive = () =>
      fixtureFetch(`${f.dashboard.base}/api/tasks/resident-idle-archive`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true })
      });
    assert.equal((await archive()).status, 400, "a Subagent at work keeps the round open");
    await scheduler.cancel("still-working");
    assert.equal((await archive()).status, 200);
    assert.equal((await f.detail("resident-idle-archive")).task.archived, true);
  }
);

test(
  "a session whose Main was adopted after a restart is not deletable or archivable",
  { timeout: 180_000 },
  async (t) => {
    let heldStarted = false;
    let release;
    const held = new Promise((done) => {
      release = done;
    });
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (!heldStarted) {
          heldStarted = true;
          await held;
          return complete(response, "released");
        }
        return complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-undeletable", "Undeletable session");
    await f.api("/api/tasks/resident-undeletable/run", { prompt: "UNDELETABLE_INPUT" });
    await waitFor(() => heldStarted, "the in-flight request", 60_000);
    const record = await f.mainRecord("resident-undeletable");

    await f.dashboard.restart();
    // The adopted Main still owns the session, so deleting or archiving it is
    // the same destructive act it is while this backend spawned the process.
    const removed = await fixtureFetch(`${f.dashboard.base}/api/tasks/resident-undeletable`, {
      method: "DELETE"
    });
    assert.equal(removed.status, 400);
    const archived = await fixtureFetch(`${f.dashboard.base}/api/tasks/resident-undeletable`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: true })
    });
    assert.equal(archived.status, 400);
    assert.equal(alive(record.pid), true, "the adopted Main is untouched");

    await f.api("/api/tasks/resident-undeletable/action", { action: "cancel" });
    await waitFor(() => !alive(record.pid), "the closed Main to exit", 30_000);
    release();
  }
);

/** Hold a process record's settlement lock so no observer can finish it yet. */
async function holdSettlementLock(recordPath) {
  const lockPath = `${recordPath}.settle.lock`;
  await mkdir(lockPath, { recursive: true });
  await writeFile(
    join(lockPath, "owner.json"),
    JSON.stringify({
      token: `held-${process.pid}`,
      pid: process.pid,
      host: hostname(),
      acquiredAt: new Date().toISOString()
    })
  );
  return () => rm(lockPath, { recursive: true, force: true }).catch(() => {});
}

/** A process record for a Main that already died, to keep the sweep busy. */
async function writeDeadMainRecord(workspaceRoot, taskId, runId) {
  const { agentProcessRecordPath } = await import("../dist/src/runtime/agent-process.js");
  const recordPath = agentProcessRecordPath(workspaceRoot, taskId, runId, "main", "main");
  await mkdir(join(recordPath, ".."), { recursive: true });
  await writeFile(
    recordPath,
    JSON.stringify({
      version: 1,
      taskId,
      runId,
      callId: runId,
      agentId: "main",
      role: "main",
      pid: 2 ** 31 - 1,
      host: hostname(),
      startedAt: "gone",
      token: "dead",
      launchedAt: new Date().toISOString(),
      workingDirectory: workspaceRoot,
      sessionDirectory: join(workspaceRoot, taskId, "sessions", "main", "pi"),
      resultPath: join(recordPath, "..", "process-result.json"),
      stdoutPath: join(recordPath, "..", "agent-output.log"),
      stderrPath: join(recordPath, "..", "agent-stderr.log")
    })
  );
  return recordPath;
}

test("closing is not ordered behind the startup adoption sweep", { timeout: 180_000 }, async (t) => {
  let heldStarted = false;
  let release;
  const held = new Promise((done) => {
    release = done;
  });
  const f = await fixture(t, {
    handle: async ({ response, requests }) => {
      if (!heldStarted) {
        heldStarted = true;
        await held;
        return complete(response, "released");
      }
      return complete(response, `answer ${requests.length}`);
    }
  });
  await f.createTask("z-close-window", "Close before adoption");
  const run = await f.api("/api/tasks/z-close-window/run", { prompt: "CLOSE_WINDOW_INPUT" });
  await waitFor(() => heldStarted, "the in-flight request", 60_000);
  const record = await f.mainRecord("z-close-window");
  const { DurableScheduler } = await import("../dist/src/runtime/scheduler.js");
  const scheduler = new DurableScheduler(
    join(f.dashboard.workspaceRoot, "z-close-window", "runs", run.runId, "queue.json")
  );
  await scheduler.enqueue({
    stepId: "close-window-delegation",
    taskId: "z-close-window",
    runId: run.runId,
    agentId: "subagent_5",
    importance: "normal",
    payload: {
      task: "open until the session closes",
      projectDirectory: f.dashboard.workspaceRoot,
      // The backend now starts any runnable item, so this one waits on a
      // prerequisite that never exists: it stays queued until the close.
      dependsOn: ["close-window-prerequisite"]
    },
    maxAttempts: 1
  });

  // A newer task with a dead Main whose settlement is locked keeps the
  // startup sweep on it, so the target cannot be taken over by the sweep.
  const { LocalWorkspaceStore } = await import("../dist/src/workspace/workspace-store.js");
  const store = new LocalWorkspaceStore(f.dashboard.workspaceRoot);
  await store.createTask("a-blocker", { goal: "blocker" });
  await store.createRun("a-blocker", "main-blocker");
  await store.updateTask("a-blocker", { activeRunId: "main-blocker" });
  const blockerRecord = await writeDeadMainRecord(f.dashboard.workspaceRoot, "a-blocker", "main-blocker");
  const releaseBlocker = await holdSettlementLock(blockerRecord);
  t.after(releaseBlocker);
  // The sweep takes the most recently updated Task first.
  await store.updateTask("a-blocker", { goal: "blocker is newest" });

  await f.dashboard.restart();
  // No wait for a sweep: closing is the first management call.
  await f.api("/api/tasks/z-close-window/action", { action: "cancel" });
  const closed = await waitFor(
    async () => {
      const value = await f.detail("z-close-window");
      return value.task.status === "cancelled" ? value : undefined;
    },
    "the session to close",
    60_000
  );
  assert.equal(closed.runtime.mainRunning, false);
  await waitFor(() => !alive(record.pid), "the closed Main to exit", 30_000);
  assert.equal(
    (await scheduler.list()).find((item) => item.stepId === "close-window-delegation").status,
    "cancelled"
  );
  await releaseBlocker();
  release();
});

test(
  "an interrupt a dead Main never consumed does not abort the next Main's turn",
  { timeout: 180_000 },
  async (t) => {
    let heldStarted = false;
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (!heldStarted) {
          heldStarted = true;
          response.writeHead(200, { "content-type": "text/event-stream" });
          stream(response, { role: "assistant", content: "PARTIAL" });
          return;
        }
        return complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-stale-interrupt", "Stale interrupt");
    const run = await f.api("/api/tasks/resident-stale-interrupt/run", { prompt: "STALE_INTERRUPT_INPUT" });
    await waitFor(() => heldStarted, "the in-flight request", 60_000);
    const record = await f.mainRecord("resident-stale-interrupt");
    const { agentProcessRecordPath } = await import("../dist/src/runtime/agent-process.js");
    const { InboxStore } = await import("../dist/src/runtime/scheduler.js");
    const { withFileLock } = await import("../dist/src/storage/file-lock.js");
    const recordPath = agentProcessRecordPath(
      f.dashboard.workspaceRoot,
      "resident-stale-interrupt",
      run.runId,
      "main",
      "main"
    );
    const inbox = new InboxStore(join(dirname(recordPath), "inbox-store.json"));
    // Queue the command after the old process is dead and before its exit can be projected.
    await withFileLock(`${recordPath}.settle`, async () => {
      await killFixtureMain(record);
      await waitFor(() => !alive(record.pid), "the interrupted Main to exit");
      const pending = await inbox.enqueue({
        messageId: "stale-interrupt",
        recipientAgentId: "main",
        kind: "human_command",
        eventId: "stale-interrupt-event",
        priority: 200,
        state: "ready",
        payload: { type: "main.interrupt" },
        createdAt: new Date().toISOString()
      });
      assert.equal(pending.state, "ready");
    });

    await waitFor(
      async () => (await f.mainRecord("resident-stale-interrupt"))?.settledAt,
      "the dead Main's exit projection to finish",
      60_000
    );
    assert.equal((await f.detail("resident-stale-interrupt")).task.status, "failed");
    const settled = (await inbox.list("main")).find((message) => message.messageId === "stale-interrupt");
    assert.equal(settled.state, "consumed", "the dead turn's interrupt is discarded");
    const next = await f.api("/api/tasks/resident-stale-interrupt/run", {
      runId: run.runId,
      prompt: "AFTER_STALE_INTERRUPT"
    });
    assert.equal(next.runId, run.runId, "the replacement uses the same Inbox");
    await waitFor(
      () => f.requests.some((body) => JSON.stringify(body.messages).includes("AFTER_STALE_INTERRUPT")),
      "the replacement's model request",
      60_000
    );
    assert.equal((await f.settleTurn("resident-stale-interrupt")).task.status, "completed");
    assert.notEqual((await f.mainRecord("resident-stale-interrupt")).pid, record.pid);
  }
);

test(
  "a recovered Main from the supervisor path is the one the next message reaches",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, {
      handle: ({ response, requests }) => complete(response, `answer ${requests.length}`)
    });
    await f.createTask("resident-supervisor", "Supervisor recovery");
    const run = await f.api("/api/tasks/resident-supervisor/run", { prompt: "SUPERVISOR_FIRST_INPUT" });
    await f.settleTurn("resident-supervisor");
    const original = await f.mainRecord("resident-supervisor");

    // A Main that goes away with work still pending is what the recovery
    // supervisor starts again.
    await killFixtureMain(original);
    await waitFor(() => !alive(original.pid), "the original Main to exit", 30_000);
    const { spawnMainProcess } = await import("./fixtures/recover-main.mjs");
    const recovered = await spawnMainProcess({
      taskId: "resident-supervisor",
      runId: run.runId,
      harnessRoot: resolve("."),
      workspaceRoot: f.dashboard.workspaceRoot,
      env: f.dashboard.env
    });
    assert.ok(recovered?.pid, "the supervisor records the process it started");
    assert.notEqual(recovered.pid, original.pid);

    // The next message must reach that process, not start a second Main.
    await f.api("/api/tasks/resident-supervisor/run", { prompt: "SUPERVISOR_SECOND_INPUT" });
    await f.settleTurn("resident-supervisor");
    assert.equal(
      (await f.mainRecord("resident-supervisor")).pid,
      recovered.pid,
      "the message reached the supervisor's Main"
    );
    assert.equal(alive(recovered.pid), true);
    await killFixtureMain(recovered);
  }
);

test(
  "a dead Main record settles once, however many later runs look at it",
  { timeout: 180_000 },
  async (t) => {
    let heldStarted = false;
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (requests.length === 1) {
          heldStarted = true;
          response.writeHead(200, { "content-type": "text/event-stream" });
          stream(response, { role: "assistant", content: "PARTIAL_BEFORE_DEAD_RECORD" });
          return;
        }
        return complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-dead-record", "Dead record");
    const run = await f.api("/api/tasks/resident-dead-record/run", { prompt: "DEAD_RECORD_INPUT" });
    await waitFor(() => heldStarted, "the in-flight model request", 60_000);
    const record = await f.mainRecord("resident-dead-record");
    await killFixtureMain(record);
    await waitFor(
      async () => (await f.detail("resident-dead-record")).task.status === "failed",
      "the death to settle",
      60_000
    );
    const settled = await waitFor(async () => {
      const current = await f.mainRecord("resident-dead-record");
      return current?.runId === run.runId && current.settledAt ? current : undefined;
    }, "the exit to be recorded after projection");
    if (process.platform === "win32") {
      assert.equal(settled.exitSignal, null);
      assert.ok(Number.isInteger(settled.exitCode) && settled.exitCode !== 0);
    } else assert.equal(settled.exitSignal, "SIGKILL");

    // Later launches consult the same record; none may project the exit again.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const rejected = await fixtureFetch(`${f.dashboard.base}/api/tasks/resident-dead-record/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "x".repeat(520 * 1024) })
      });
      assert.equal(rejected.status, 400);
    }
    assert.equal((await runEvents(f, "resident-dead-record", run.runId, "main.run_failed")).length, 1);
  }
);

test(
  "a message that arrives while paused stays queued and the API reports the paused status",
  { timeout: 180_000 },
  async (t) => {
    let release;
    const held = new Promise((done) => {
      release = done;
    });
    let secondStep = false;
    const f = await fixture(t, {
      handle: async ({ response, requests }) => {
        if (requests.length === 1) return toolCall(response, "bash", { command: "printf PAUSED_MESSAGE" });
        secondStep = true;
        await held;
        return complete(response, `answer ${requests.length}`);
      }
    });
    await f.createTask("resident-paused-message", "Paused message");
    const run = await f.api("/api/tasks/resident-paused-message/run", { prompt: "PAUSED_FIRST_INPUT" });
    await waitFor(() => secondStep, "the second model request", 60_000);
    await f.api("/api/tasks/resident-paused-message/action", { action: "pause" });
    release();
    await waitFor(
      async () => (await f.detail("resident-paused-message")).task.status === "paused",
      "the pause to be recorded",
      60_000
    );
    const queued = await f.api("/api/tasks/resident-paused-message/run", { prompt: "PAUSED_LATE_INPUT" });
    assert.equal(queued.status, "paused", "the reply matches the Task, not a turn that did not start");
    const detail = await f.detail("resident-paused-message");
    assert.equal(detail.task.status, "paused");
    const messages = await f.readInbox("resident-paused-message", run.runId);
    const late = messages.find((message) => message.payload?.message === "PAUSED_LATE_INPUT");
    assert.ok(late, "the message is durable in the Inbox");
    assert.equal(late.state, "ready", "a paused Main leaves it queued");
  }
);

test(
  "a resident Main keeps search declared across a reloaded settings change, and a turn in flight holds it",
  { timeout: 180_000 },
  async (t) => {
    let release;
    const held = new Promise((done) => {
      release = done;
    });
    let requestSeen;
    const firstRequest = new Promise((done) => {
      requestSeen = done;
    });
    const f = await fixture(t, {
      handle: async ({ body, response, requests }) => {
        if (requests.length === 1) {
          requestSeen();
          await held;
          return complete(response, "first turn done");
        }
        // With search off, the third turn still calls it and reads the refusal.
        // Its input is followed by the settings update, so look past the last message.
        const text = JSON.stringify(body.messages ?? []);
        if (
          text.includes("WEB_THIRD_INPUT") &&
          !text.includes("WEB_FOURTH_INPUT") &&
          body.messages.at(-1).role !== "tool"
        )
          return toolCall(response, "search", { query: "resident search off" });
        return complete(response, `answer ${requests.length}`);
      }
    });
    /** The names one recorded model request declares, Main's own table included. */
    const declared = (body) => (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name);
    const latestUpdate = () =>
      f.requests
        .at(-1)
        .messages.map((message) => JSON.stringify(message.content))
        .findLast((text) => text.includes("<settings_update>"));
    const saveSearch = async (input) => {
      const response = await fixtureFetch(`${f.dashboard.base}/api/web-search-settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input)
      });
      const value = await response.json();
      assert.ok(response.ok, `${response.status} ${JSON.stringify(value)}`);
      return value;
    };

    await f.createTask("resident-web-config", "Search configuration between turns");
    await f.api("/api/tasks/resident-web-config/run", { prompt: "WEB_FIRST_INPUT" });
    await firstRequest;
    assert.equal(declared(f.requests[0]).includes("search"), true);
    // A turn that is producing an answer still holds the provider; the resident
    // idle time between turns is not a running task.
    const refused = await fixtureFetch(`${f.dashboard.base}/api/web-search-settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "off" })
    });
    assert.equal(refused.status, 400, "a turn in flight holds the search settings");
    assert.match((await refused.json()).error, /停止运行/);
    release();
    await f.settleTurn("resident-web-config");
    const record = await f.mainRecord("resident-web-config");

    // Between turns the process rests: the same user may switch search off.
    // The conversation keeps the tools its prompt was given...
    assert.equal((await saveSearch({ provider: "off" })).enabled, false);
    await f.api("/api/tasks/resident-web-config/run", { prompt: "WEB_SECOND_INPUT" });
    await f.settleTurn("resident-web-config");
    assert.equal((await f.mainRecord("resident-web-config")).pid, record.pid, "the same resident served it");
    assert.equal(declared(f.requests.at(-1)).includes("search"), true, "a running conversation keeps search");

    // ...until a reload, which applies the change at the next turn in the same process.
    // The tools stay declared, so the cached prefix survives; they refuse while search is off.
    const tools = declared(f.requests.at(-1));
    assert.ok(tools.includes("tool_search"), "tool_search is declared with no MCP server");
    await f.api("/api/tasks/resident-web-config/action", { action: "reload" });
    await f.api("/api/tasks/resident-web-config/run", { prompt: "WEB_THIRD_INPUT" });
    await f.settleTurn("resident-web-config");
    assert.equal((await f.mainRecord("resident-web-config")).pid, record.pid, "still the first process");
    const refusal = f.requests.at(-1).messages.findLast((message) => message.role === "tool");
    assert.match(JSON.stringify(refusal.content), /Built-in web search is off.*MCP/);
    assert.deepEqual(declared(f.requests.at(-1)), tools, "search off keeps the tool list");
    assert.match(latestUpdate(), /Built-in web search is off.*even though listed/);

    // Switching it back on follows the same rule.
    assert.equal((await saveSearch({ provider: "exa" })).enabled, true);
    await f.api("/api/tasks/resident-web-config/action", { action: "reload" });
    await f.api("/api/tasks/resident-web-config/run", { prompt: "WEB_FOURTH_INPUT" });
    await f.settleTurn("resident-web-config");
    assert.equal((await f.mainRecord("resident-web-config")).pid, record.pid, "still the first process");
    assert.deepEqual(declared(f.requests.at(-1)), tools, "search on keeps the tool list");
    assert.match(latestUpdate(), /Built-in web search is on/);
  }
);

test(
  "a resident Main reads the project's AGENTS.md again on a reload, and only when it changed",
  { timeout: 180_000 },
  async (t) => {
    const f = await fixture(t, {
      handle: async ({ response, requests }) => complete(response, `answer ${requests.length}`)
    });
    /** The system prompt one recorded request sends. */
    const system = (body) =>
      body.messages
        .filter((message) => ["system", "developer"].includes(message.role))
        .map((message) =>
          typeof message.content === "string" ? message.content : JSON.stringify(message.content)
        )
        .join("\n");
    await f.createTask("resident-agents-md", "Project instructions between turns");
    const directory = (await f.detail("resident-agents-md")).task.projectDirectory;
    assert.ok(directory, "the task has a project directory");
    const instructions = join(directory, "AGENTS.md");
    await writeFile(instructions, "RULE_ONE: answer in short sentences.\n");
    const turn = async (prompt) => {
      await f.api("/api/tasks/resident-agents-md/run", { prompt });
      await f.settleTurn("resident-agents-md");
      return system(f.requests.at(-1));
    };

    const first = await turn("AGENTS_FIRST_INPUT");
    assert.match(first, /RULE_ONE/);
    assert.match(first, /<project_instructions path="[^"]*AGENTS\.md">/);
    const record = await f.mainRecord("resident-agents-md");

    // Unchanged files leave the prompt as it was, so its cached prefix survives a reload.
    await f.api("/api/tasks/resident-agents-md/action", { action: "reload" });
    assert.equal(await turn("AGENTS_SECOND_INPUT"), first);

    // An edit waits for a reload...
    await writeFile(instructions, "RULE_TWO: answer with a list.\n");
    assert.equal(await turn("AGENTS_THIRD_INPUT"), first);

    // ...which carries the new text in the same process, in place of the old.
    await f.api("/api/tasks/resident-agents-md/action", { action: "reload" });
    const reloaded = await turn("AGENTS_FOURTH_INPUT");
    assert.equal((await f.mainRecord("resident-agents-md")).pid, record.pid, "the same resident served it");
    assert.match(reloaded, /RULE_TWO/);
    assert.doesNotMatch(reloaded, /RULE_ONE/);
    assert.equal(
      reloaded,
      first.replace("RULE_ONE: answer in short sentences.", "RULE_TWO: answer with a list."),
      "only the project instructions changed"
    );
    // The next turn keeps it without another reload.
    assert.equal(await turn("AGENTS_FIFTH_INPUT"), reloaded);
  }
);
