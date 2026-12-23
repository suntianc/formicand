import { endAgentProcesses } from "./dashboard-fixture.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createDashboardRunService } from "../dist/src/dashboard/run-service.js";
import { createMainCapacityService } from "../dist/src/dashboard/main-capacity-service.js";
import { readJsonFile } from "../dist/src/dashboard/event-stream.js";
import { MainCapacityStore } from "../dist/src/storage/main-capacity-store.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { singleConnectionMainModel } from "./role-model-fixture.mjs";

const TASK_ID = "task";
const RUN_ID = "run-1";
const SLOT_SETTINGS = { resident: 1, continuation: 0 };

/** Wait for an observable condition instead of guessing a fixed delay. */
async function waitFor(check, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(20);
  }
}

/**
 * The capacity sweeper's `slotIdle`: a paused Run with delegated work keeps its
 * place; one with nothing left releases it.
 */
async function capacityFixture(
  t,
  { unfinished, task = { status: "paused" }, settings = SLOT_SETTINGS, persistSettings = async () => {} }
) {
  const root = await mkdtemp(join(tmpdir(), "p46-slot-idle-"));
  const store = new MainCapacityStore(join(root, "main-capacity", "state.json"));
  await store.update((state) => {
    state.slots = [
      {
        requestId: "request-paused",
        projectId: "project-1",
        sessionId: "session-1",
        taskId: TASK_ID,
        runId: RUN_ID,
        kind: "regular",
        host: hostname(),
        startedAt: new Date().toISOString()
      }
    ];
  });
  const service = createMainCapacityService({
    store,
    backendId: "backend-slot-test",
    settings: () => settings,
    persistSettings,
    projects: async () => [],
    sessions: async () => [],
    taskState: async () => ({ ...task, activeRunId: RUN_ID }),
    heartbeat: async () => ({
      pid: process.pid,
      host: hostname(),
      runId: RUN_ID,
      turnActive: false,
      updatedAt: new Date().toISOString()
    }),
    unfinishedWork: async () => unfinished
  });
  t.after(async () => {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  });
  return { service, store };
}

test("a paused slot with unfinished delegated work is kept", async (t) => {
  const f = await capacityFixture(t, { unfinished: true });
  await f.service.recover();
  assert.equal(
    (await f.store.read()).slots.length,
    1,
    "a paused Main waiting on a Subagent still owns its place"
  );
});

test("a paused slot with no delegated work left is released", async (t) => {
  const f = await capacityFixture(t, { unfinished: false });
  await f.service.recover();
  assert.equal((await f.store.read()).slots.length, 0, "the turn ended and nothing is left to run");
});

test("a stopped conversation gives its slot back, one that waits for an answer keeps it", async (t) => {
  for (const [stopped, slots] of [
    [true, 0],
    [false, 1]
  ]) {
    const f = await capacityFixture(t, { unfinished: false, task: { status: "waiting", stopped } });
    await f.service.recover();
    assert.equal((await f.store.read()).slots.length, slots);
  }
});

test("the first numbers set here are not below what already runs", async (t) => {
  const kept = [];
  const f = await capacityFixture(t, {
    unfinished: true,
    settings: null,
    persistSettings: async (next) => kept.push(next)
  });
  await f.store.update((state) => {
    state.slots.push({ ...state.slots[0], requestId: "request-second", taskId: "task-2", runId: "run-2" });
  });
  await assert.rejects(f.service.configure({ resident: 1, continuation: 0 }), /正在运行 2 个/);
  assert.deepEqual(kept, []);
  await f.service.configure({ resident: 2, continuation: 0 });
  assert.deepEqual(kept, [{ resident: 2, continuation: 0 }]);
});

/**
 * A dashboard run service over a fake resident Main whose settled event is
 * released by a signal file, a real capacity ledger, and a fake subagent port
 * so "unfinished work" is an input the test can set.
 */
async function runFixture(t, { unfinished, holdUnfinished = false }) {
  const root = await mkdtemp(join(tmpdir(), "p46-slot-boundary-"));
  const workspaceRoot = join(root, "workspace");
  const store = new LocalWorkspaceStore(workspaceRoot);
  await store.createTask(TASK_ID, { goal: "回合边界与名额。" });
  await mkdir(join(root, "scripts"), { recursive: true });
  const signalPath = join(root, "settle-signal");
  await writeFile(
    join(root, "scripts", "start-pi.mjs"),
    `import { access } from "node:fs/promises";
     await new Promise((done) =>
       process.stdout.write(${JSON.stringify(`${JSON.stringify({ type: "agent_start" })}\n`)}, done)
     );
     for (;;) {
       try { await access(${JSON.stringify(signalPath)}); break; }
       catch { await new Promise((done) => setTimeout(done, 10)); }
     }
     await new Promise((done) =>
       process.stdout.write(${JSON.stringify(`${JSON.stringify({ type: "agent_settled", aborted: false })}\n`)}, done)
     );
     setInterval(() => {}, 1000);`
  );
  const capacityStore = new MainCapacityStore(join(root, "capacity", "state.json"));
  const capacity = createMainCapacityService({
    store: capacityStore,
    backendId: "backend-boundary-test",
    settings: () => SLOT_SETTINGS,
    persistSettings: async () => {},
    projects: async () => [],
    sessions: async () => [],
    taskState: async () => ({ status: (await store.readTask(TASK_ID)).status, activeRunId: RUN_ID }),
    heartbeat: async () => undefined,
    unfinishedWork: async () => unfinished
  });
  const unfinishedCalls = [];
  const releases = [];
  let releaseUnfinished;
  const unfinishedGate = new Promise((done) => {
    releaseUnfinished = done;
  });
  const port = {
    ...capacity,
    releaseIfCurrent: async (taskId, runId, requestId) => {
      releases.push(requestId);
      return capacity.releaseIfCurrent(taskId, runId, requestId);
    }
  };
  const service = createDashboardRunService({
    projectRoot: root,
    dashboardUrl: "http://127.0.0.1:1",
    coordinator: { waitForSubagents: async () => ({ pending: [], callbackPending: [] }) },
    subagents: {
      cancel: async () => {},
      unfinishedWork: async () => {
        unfinishedCalls.push(Date.now());
        if (holdUnfinished) await unfinishedGate;
        return unfinished;
      }
    },
    locateTask: async () => ({
      workspaceRoot,
      store,
      task: await store.readTask(TASK_ID),
      projectId: "project-1",
      projectName: "P",
      projectDirectory: workspaceRoot
    }),
    mainSessions: {
      resolve: async () => ({ sessionId: "session-1", entryKind: "external", kind: "regular" })
    },
    mainCapacity: port,
    resolveMainModel: singleConnectionMainModel(),
    normalizeModel: (value) => (typeof value === "string" ? value : undefined),
    appendRunEvent: async () => {},
    readJsonFile
  });
  t.after(async () => {
    await service.stop();
    await endAgentProcesses(workspaceRoot);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const settle = async () => {
    await writeFile(signalPath, "settled\n");
  };
  const slots = async () => (await capacityStore.read()).slots;
  const pause = async () => {
    await store.transitionTask(TASK_ID, "running", { runId: RUN_ID });
    await store.transitionTask(TASK_ID, "paused", { runId: RUN_ID });
  };
  return {
    service,
    store,
    capacity,
    capacityStore,
    unfinishedCalls,
    releases,
    settle,
    slots,
    pause,
    releaseUnfinished
  };
}

test("a paused turn with unfinished delegated work releases no slot", async (t) => {
  const f = await runFixture(t, { unfinished: true });
  const started = f.service.startMainRun(TASK_ID, "first turn", RUN_ID);
  await started;
  await waitFor(async () => (await f.slots()).length === 1, "the admitted slot");
  await f.pause();
  await f.settle();
  await waitFor(() => f.unfinishedCalls.length > 0, "the boundary to consult delegated work");
  assert.equal((await f.slots()).length, 1, "the paused Main still owns its place");
  assert.deepEqual(f.releases, [], "nothing released the place its Subagent still uses");
});

test("a paused turn with no delegated work left releases its slot", async (t) => {
  const f = await runFixture(t, { unfinished: false });
  await f.service.startMainRun(TASK_ID, "first turn", RUN_ID);
  await waitFor(async () => (await f.slots()).length === 1, "the admitted slot");
  await f.pause();
  await f.settle();
  await waitFor(async () => (await f.slots()).length === 0, "the boundary to release the place");
  assert.equal(f.releases.length, 1, "the release names the claim of that boundary");
});

test("a turn stopped while its start waits for its Task never begins", async (t) => {
  const f = await runFixture(t, { unfinished: false });
  await f.store.transitionTask(TASK_ID, "running", { runId: RUN_ID });
  const demand = (taskId, prompt) => ({
    projectId: "project-1",
    sessionId: taskId,
    taskId,
    runId: RUN_ID,
    kind: "regular",
    prompt,
    resume: !prompt,
    origin: "internal",
    queueWhenFull: true
  });
  const others = [];
  for (const each of Array.from({ length: SLOT_SETTINGS.resident }, (_, index) => `other-${index}`))
    others.push(await f.capacity.admit(demand(each, "其他会话")));
  assert.equal((await f.capacity.admit(demand(TASK_ID, ""))).state, "queued");
  const reached = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const outcome = Promise.withResolvers();
  f.capacity.attachStarter(async ({ requestId, prompt, runId, resume }) => {
    reached.resolve();
    await gate.promise;
    const start = f.service.startMainRun(TASK_ID, prompt, runId, resume, undefined, undefined, {
      source: "human",
      origin: "internal",
      admittedRequestId: requestId
    });
    outcome.resolve(start.catch((error) => error.message));
    await start;
  });
  await f.capacity.release(others[0].requestId);
  await reached.promise;
  assert.equal(await f.capacity.cancelWake(TASK_ID), true);
  gate.resolve();
  assert.match(String(await outcome.promise), /已经停止/);
  await waitFor(
    async () => !(await f.slots()).some(({ taskId }) => taskId === TASK_ID),
    "the slot it was given to be free again"
  );
  assert.deepEqual((await f.capacityStore.read()).queue, []);
});

test("an admission between the boundary and its release keeps the newer claim", async (t) => {
  const f = await runFixture(t, { unfinished: false, holdUnfinished: true });
  await f.service.startMainRun(TASK_ID, "first turn", RUN_ID);
  await waitFor(async () => (await f.slots()).length === 1, "the admitted slot");
  await f.pause();
  const boundaryClaim = (await f.slots())[0].requestId;
  await f.settle();
  await waitFor(() => f.unfinishedCalls.length > 0, "the boundary to reach its release decision");
  // An admission for the same Run lands between the boundary and its release:
  // the ledger now holds a newer claim.
  await f.capacityStore.update((state) => {
    state.slots = state.slots.map((slot) => ({ ...slot, requestId: "request-newer" }));
  });
  f.releaseUnfinished();
  // Wait until the boundary has acted: it either names its claim (the fixed
  // path) or, on a release that is not bound to the boundary, drops the slot.
  await waitFor(
    async () => f.releases.length > 0 || (await f.slots()).length === 0,
    "the boundary to act on its release decision"
  );
  assert.deepEqual(f.releases, [boundaryClaim], "the boundary names the claim it ran under");
  assert.deepEqual(
    (await f.slots()).map((slot) => slot.requestId),
    ["request-newer"],
    "the admission made after the boundary keeps its place"
  );
});

test("a release names the claim it is for and keeps a newer one", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "p46-slot-claim-"));
  const store = new MainCapacityStore(join(root, "state.json"));
  const startedAt = new Date().toISOString();
  const slot = (requestId) => ({
    requestId,
    projectId: "project-1",
    sessionId: "session-1",
    taskId: TASK_ID,
    runId: RUN_ID,
    kind: "regular",
    host: hostname(),
    startedAt
  });
  await store.update((state) => {
    state.slots = [slot("request-old")];
  });
  const service = createMainCapacityService({
    store,
    backendId: "backend-claim-test",
    settings: () => SLOT_SETTINGS,
    persistSettings: async () => {},
    projects: async () => [],
    sessions: async () => [],
    taskState: async () => undefined,
    heartbeat: async () => undefined,
    unfinishedWork: async () => false
  });
  t.after(async () => {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  });
  // A later admission replaces the claim before the late boundary arrives.
  await store.update((state) => {
    state.slots = [slot("request-new")];
  });
  assert.equal(await service.releaseIfCurrent(TASK_ID, RUN_ID, "request-old"), false);
  assert.deepEqual(
    (await store.read()).slots.map((entry) => entry.requestId),
    ["request-new"],
    "the newer claim is kept"
  );
  assert.equal(await service.releaseIfCurrent(TASK_ID, RUN_ID, "request-new"), true);
  assert.deepEqual((await store.read()).slots, [], "the current claim is released");
});

test("what never started goes first when its conversation is given something else", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-capacity-failed-"));
  const store = new MainCapacityStore(join(root, "capacity", "state.json"));
  const service = createMainCapacityService({
    store,
    backendId: "failed-test",
    settings: () => ({ resident: 1, continuation: 0 }),
    projects: async () => [],
    sessions: async () => []
  });
  t.after(async () => {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  });
  const demand = (taskId, prompt) => ({
    projectId: "project-1",
    sessionId: taskId,
    taskId,
    runId: `run-${taskId}`,
    kind: "regular",
    prompt,
    origin: "http",
    queueWhenFull: true
  });
  const started = [];
  let refusal = new Error("模型 API 未配置");
  service.attachStarter(async (entry) => {
    started.push(entry.prompt);
    if (refusal) throw refusal;
  });
  const running = await service.admit(demand("task-a", "first"));
  assert.equal((await service.admit(demand("task-b", "waits"))).state, "queued");
  await service.release(running.requestId);
  const until = async (check) => {
    for (let tries = 0; !(await check()); tries += 1) {
      assert.ok(tries < 200, "timed out");
      await delay(10);
    }
  };
  await until(async () => (await service.waiting("task-b"))?.state === "failed");

  refusal = undefined;
  await assert.rejects(service.admit(demand("task-b", "goes on")), (error) => {
    assert.equal(error.code, "main_capacity_conflict");
    return /上一条内容没能启动：模型 API 未配置.*已经重新启动/.test(error.message);
  });
  await until(async () => !(await service.waiting("task-b")));
  assert.deepEqual(started, ["waits", "waits"]);
  assert.equal(await service.cancelTask("task-b"), false);
});

for (const phase of ["startup", "tick"]) {
  test(`capacity stop drains the in-flight ${phase} before returning`, { timeout: 10_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-capacity-stop-"));
    const store = new MainCapacityStore(join(root, "capacity", "state.json"));
    const read = store.read.bind(store);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let blockRead = phase === "startup";
    const reads = t.mock.method(store, "read", async () => {
      if (blockRead) {
        entered.resolve();
        await release.promise;
      }
      return read();
    });
    const timers = t.mock.method(globalThis, "setInterval");
    const service = createMainCapacityService({
      store,
      backendId: "stop-test",
      tickMs: 5,
      settings: () => SLOT_SETTINGS,
      projects: async () => [],
      sessions: async () => []
    });
    t.after(async () => {
      release.resolve();
      await service.stop();
      await rm(root, { recursive: true, force: true });
    });
    const starting = service.start();
    if (phase === "tick") {
      await starting;
      blockRead = true;
      await delay(30);
    }
    await entered.promise;
    let stopped = false;
    const stopping = service.stop().then(() => {
      stopped = true;
    });
    try {
      await delay(20);
      assert.equal(stopped, false, "stop must wait for the outstanding storage operation");
    } finally {
      release.resolve();
      await starting;
      await stopping;
    }
    assert.equal(timers.mock.callCount(), phase === "startup" ? 0 : 1);
    const settledReads = reads.mock.callCount();
    await delay(25);
    assert.equal(reads.mock.callCount(), settledReads, "the stopped service never polls again");
  });
}
