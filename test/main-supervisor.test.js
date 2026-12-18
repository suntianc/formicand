import assert from "node:assert/strict";
import { test } from "node:test";
import { hostname } from "node:os";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { InboxStore } from "../dist/src/runtime/scheduler.js";
import { HumanRequestStore } from "../dist/src/runtime/human.js";
import { MainSupervisor, resetMainSupervisorBackoff } from "../dist/src/runtime/main-supervisor.js";
import {
  mainIsAlive,
  readHeartbeat,
  writeHeartbeat,
  HEARTBEAT_STALE_MS
} from "../dist/src/runtime/main-heartbeat.js";
import { now } from "../dist/src/domain/types.js";

const RUN = "run-1";

async function workspace(t, { status = "running" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "formicand-supervisor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskId = "opt-task";
  const store = new LocalWorkspaceStore(root);
  await store.createTask(taskId, { goal: "iterate" });
  await store.createRun(taskId, RUN);
  await store.updateTask(taskId, { activeRunId: RUN });
  if (status !== "created") await store.transitionTask(taskId, status, { runId: RUN });
  return { root, taskId, store };
}

function inboxFor(root, taskId) {
  return new InboxStore(join(root, taskId, "runs", RUN, "agents", "main", "inbox-store.json"));
}

async function queueCallback(root, taskId, messageId = "callback-1") {
  await inboxFor(root, taskId).enqueue({
    messageId,
    recipientAgentId: "main",
    kind: "callback",
    callId: "call-1",
    eventId: "event-1",
    priority: 1,
    state: "ready",
    payload: { status: "succeeded", response: "round finished" },
    createdAt: now()
  });
}

/** A supervisor that records launches instead of starting real processes. */
function supervisorFor(root, extra = {}) {
  const launches = [];
  const supervisor = new MainSupervisor({
    workspaceRoot: root,
    launch: (input) => {
      launches.push(input);
    },
    ...extra
  });
  return { supervisor, launches };
}

test("a task with a pending callback and no live Main is resumed", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);
  const { supervisor, launches } = supervisorFor(root);

  const result = await supervisor.runCycle();
  assert.equal(result.resumed, 1);
  assert.deepEqual(launches, [{ taskId, runId: RUN }]);

  // The decision is recorded, so a restart is visible after the fact.
  const events = await readFile(join(root, taskId, "runs", RUN, "run_events.jsonl"), "utf8");
  assert.match(events, /main\.supervisor_resume/);
});

test("a task whose Main is alive is left alone", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);
  // This process stands in for a running Main: a fresh heartbeat with a live pid.
  await writeHeartbeat(root, taskId, RUN);

  const { supervisor, launches } = supervisorFor(root);
  const result = await supervisor.runCycle();
  assert.equal(result.resumed, 0);
  assert.equal(result.decisions[0].reason, "main_alive");
  assert.deepEqual(launches, [], "starting a second Main would put two agents on one project");
});

test("a stale heartbeat does not protect a Main that is gone", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);
  await writeHeartbeat(root, taskId, RUN);
  const { supervisor, launches } = supervisorFor(root, {
    nowMs: () => Date.now() + HEARTBEAT_STALE_MS * 2
  });
  await supervisor.runCycle();
  assert.equal(launches.length, 1, "a crashed Main stops refreshing; that is what absence looks like");
});

test("a task parked on a human question stays parked", async (t) => {
  const { root, taskId } = await workspace(t, { status: "waiting" });
  await queueCallback(root, taskId);
  await new HumanRequestStore(root).create({ taskId, runId: RUN, question: "Which paths are the scorer?" });

  const { supervisor, launches } = supervisorFor(root);
  const result = await supervisor.runCycle();
  assert.equal(result.decisions[0].reason, "awaiting_human");
  assert.deepEqual(launches, [], "resuming past a question would answer it on the user's behalf");
});

test("the guardian leaves a queued decision alone during and after a pause", async (t) => {
  const { root, taskId, store } = await workspace(t);
  const human = new HumanRequestStore(root);
  const question = await human.create({ taskId, runId: RUN, question: "确认格式", delivery: "inbox" });
  await store.updateTask(taskId, { pause: { requestedAt: now(), requestedBy: "user" } });
  await human.submitAnswer(taskId, question.requestId, "JSON");
  const { supervisor, launches } = supervisorFor(root);
  assert.equal((await supervisor.runCycle()).decisions[0].reason, "paused");
  await store.transitionTask(taskId, "paused", { runId: RUN });
  assert.equal((await supervisor.runCycle()).decisions[0].reason, "paused");
  assert.deepEqual(launches, []);
  assert.equal((await inboxFor(root, taskId).list("main"))[0].state, "ready");
});

test("a task with nothing addressed to it is not resumed", async (t) => {
  const { root, taskId } = await workspace(t);
  const { supervisor, launches } = supervisorFor(root);
  const result = await supervisor.runCycle();
  assert.equal(result.decisions[0].reason, "no_pending_work");
  assert.deepEqual(launches, []);
});

/** A job record as start_job leaves it, for a process this test chooses. */
async function recordJob(root, taskId, pid) {
  const directory = join(root, taskId, "runs", RUN, "agents", "main", "jobs");
  await mkdir(directory, { recursive: true });
  const logPath = join(directory, "job-1.log");
  await writeFile(logPath, "epoch 3 of 3\n");
  await writeFile(
    join(directory, "job-1.json"),
    JSON.stringify({ jobId: "job-1", command: "train", cwd: root, logPath, pid, startedAt: now() })
  );
}

test("a job that ended while no Main ran is reported and brings Main back", async (t) => {
  const { root, taskId } = await workspace(t, { status: "waiting" });
  // A pid no running process can have: the job and the Main that started it are gone.
  await recordJob(root, taskId, 2 ** 30);
  const { supervisor, launches } = supervisorFor(root);

  assert.equal((await supervisor.runCycle()).resumed, 1);
  assert.deepEqual(launches, [{ taskId, runId: RUN }]);
  const [report] = await inboxFor(root, taskId).list("main");
  assert.equal(report.messageId, "job-finished-job-1");
  assert.equal(report.payload.type, "job.finished");
  assert.match(report.payload.tail, /epoch 3 of 3/);
  assert.ok(report.payload.note, "with its parent gone the job has no exit status, and says so");

  // The next look finds the report already queued and adds none.
  await supervisor.runCycle();
  assert.equal((await inboxFor(root, taskId).list("main")).length, 1);
});

test("a job's end is left to its live Main, and a running job is not news", async (t) => {
  const { root, taskId } = await workspace(t, { status: "waiting" });
  await recordJob(root, taskId, 2 ** 30);
  await writeHeartbeat(root, taskId, RUN);
  const { supervisor, launches } = supervisorFor(root);
  assert.equal((await supervisor.runCycle()).decisions[0].reason, "no_pending_work");
  assert.deepEqual(
    await inboxFor(root, taskId).list("main"),
    [],
    "the live Main is the one that can report the exit code"
  );

  // This process stands in for a job that is still running.
  await recordJob(root, taskId, process.pid);
  const idle = supervisorFor(root, { nowMs: () => Date.now() + HEARTBEAT_STALE_MS * 2 });
  assert.equal((await idle.supervisor.runCycle()).decisions[0].reason, "no_pending_work");
  assert.deepEqual(await inboxFor(root, taskId).list("main"), []);
  assert.deepEqual([...launches, ...idle.launches], []);
});

test("an already consumed callback is not work", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);
  const inbox = inboxFor(root, taskId);
  await inbox.lease("main");
  await inbox.consume("callback-1");

  const { supervisor, launches } = supervisorFor(root);
  assert.equal((await supervisor.runCycle()).decisions[0].reason, "no_pending_work");
  assert.deepEqual(launches, []);
});

test("a leased-but-unconsumed callback still counts as work", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);
  // A Main that died mid-delivery leaves the message leased. It was never
  // consumed, so it still needs a Main.
  await inboxFor(root, taskId).lease("main");
  const { supervisor, launches } = supervisorFor(root);
  assert.equal((await supervisor.runCycle()).resumed, 1);
  assert.equal(launches.length, 1);
});

test("a finished task is not reopened by the supervisor", async (t) => {
  for (const status of ["completed", "cancelled", "failed"]) {
    await test(`status ${status}`, async (t2) => {
      const { root, taskId } = await workspace(t2, { status: "running" });
      await queueCallback(root, taskId);
      await new LocalWorkspaceStore(root).transitionTask(taskId, status, { runId: RUN });
      const { supervisor, launches } = supervisorFor(root);
      assert.equal((await supervisor.runCycle()).decisions[0].reason, "task_closed");
      assert.deepEqual(launches, [], "only the user reopens a finished task");
    });
  }
});

test("the outcome of handed-off work brings Main back to a finished task", async (t) => {
  const { root, taskId } = await workspace(t, { status: "running" });
  await new LocalWorkspaceStore(root).transitionTask(taskId, "completed", { runId: RUN });
  const notice = (messageId, extra = {}) =>
    inboxFor(root, taskId).enqueue({
      messageId,
      recipientAgentId: "main",
      kind: "external_event",
      eventId: `event-${messageId}`,
      priority: 10,
      state: "ready",
      payload: { type: "development.merge_finished", developmentId: "dev-1" },
      createdAt: now(),
      ...extra
    });
  // Written before notices followed their Task: it stays where it is, so an
  // upgrade does not start a Main for every old Task that holds one.
  await notice("merge-old");
  const { supervisor, launches } = supervisorFor(root);
  assert.equal((await supervisor.runCycle()).decisions[0].reason, "task_closed");
  assert.deepEqual(launches, []);

  await notice("merge-new", { followsTask: true });
  const resumed = await supervisor.runCycle();
  assert.equal(resumed.decisions[0].action, "resumed");
  assert.deepEqual(launches, [{ taskId, runId: RUN }], "the same Run reads the notice");

  // Once read, it reopens nothing.
  const inbox = inboxFor(root, taskId);
  await inbox.leaseMessage("main", "merge-new");
  await inbox.consume("merge-new");
  await resetMainSupervisorBackoff(root, taskId);
  assert.equal((await supervisor.runCycle()).decisions[0].reason, "task_closed");
  assert.equal(launches.length, 1);
});

test("two supervisors racing the same task start exactly one Main", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);

  const launches = [];
  // Each supervisor writes a heartbeat as a real launch would, so the loser of
  // the lock re-checks liveness and finds the winner's Main.
  const make = () =>
    new MainSupervisor({
      workspaceRoot: root,
      launch: async (input) => {
        launches.push(input);
        await writeHeartbeat(root, input.taskId, input.runId);
      }
    });
  const [a, b] = await Promise.all([make().runCycle(), make().runCycle()]);
  assert.equal(launches.length, 1, "the task lock must make the launch decision exclusive");
  assert.equal(a.resumed + b.resumed, 1);
});

test("a launch failure is reported rather than crashing the cycle", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);
  const supervisor = new MainSupervisor({
    workspaceRoot: root,
    launch: () => {
      throw new Error("spawn refused");
    }
  });
  const result = await supervisor.runCycle();
  assert.equal(result.resumed, 0);
  assert.equal(result.decisions[0].reason, "launch_failed");
  assert.match(result.decisions[0].error, /spawn refused/);
});

test("one broken task does not stop the others from being inspected", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);
  // A directory that is not a task at all.
  await writeFile(join(root, "stray.txt"), "not a task");
  const { supervisor, launches } = supervisorFor(root);
  const result = await supervisor.runCycle();
  assert.equal(launches.length, 1);
  assert.ok(result.inspected >= 1);
});

test("heartbeat liveness distinguishes fresh, stale, dead and remote", async (t) => {
  const { root, taskId } = await workspace(t);
  assert.equal(mainIsAlive(await readHeartbeat(root, taskId)), false, "no heartbeat means no Main");

  await writeHeartbeat(root, taskId, RUN);
  const beat = await readHeartbeat(root, taskId);
  assert.equal(beat.pid, process.pid);
  assert.equal(mainIsAlive(beat), true);
  assert.equal(
    mainIsAlive(beat, Date.now() + HEARTBEAT_STALE_MS * 2),
    false,
    "an unrefreshed heartbeat expires"
  );

  // A pid that cannot be running: absence is detected before the window elapses.
  assert.equal(mainIsAlive({ ...beat, pid: 2 ** 31 - 1 }), false);
  // A fresh heartbeat from another host is trusted on its timestamp, since its
  // pid means nothing here.
  assert.equal(mainIsAlive({ ...beat, pid: 2 ** 31 - 1, host: `${hostname()}-other` }), true);
  assert.equal(mainIsAlive({ ...beat, updatedAt: "not a date" }), false);
});

test("a reader of the previous heartbeat does not prevent publication of the current turn", async (t) => {
  const { root, taskId } = await workspace(t);
  await writeHeartbeat(root, taskId, RUN, { turnId: "previous", turnActive: false });
  const reader = await open(join(root, taskId, "agents", "main", "heartbeat.json"), "r");
  try {
    await writeHeartbeat(root, taskId, RUN, { turnId: "current", turnActive: true });
    assert.equal(JSON.parse(await reader.readFile("utf8")).turnId, "previous");
    const current = await readHeartbeat(root, taskId);
    assert.equal(current.turnId, "current");
    assert.equal(current.turnActive, true);
  } finally {
    await reader.close();
  }
});

test("a completed Main resets the backoff while its previous state is being read", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);
  const { supervisor } = supervisorFor(root);
  assert.equal((await supervisor.runCycle()).resumed, 1);
  const path = join(root, taskId, "agents", "main", "relaunch.json");
  const reader = await open(path, "r");
  try {
    await resetMainSupervisorBackoff(root, taskId);
    assert.equal(JSON.parse(await reader.readFile("utf8")).attempts, 1);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { attempts: 0, lastAttemptAt: "" });
  } finally {
    await reader.close();
  }
});

test("a Main that keeps dying is relaunched with growing backoff", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);

  const launches = [];
  let clock = Date.now();
  // The launcher writes no heartbeat, which is what a Main crashing on startup
  // looks like: relaunching every cycle would spend real money on a loop that
  // cannot make progress.
  const supervisor = new MainSupervisor({
    workspaceRoot: root,
    launch: (input) => {
      launches.push(input);
    },
    nowMs: () => clock
  });

  const first = await supervisor.runCycle();
  assert.equal(first.resumed, 1, "the first attempt is immediate");

  const immediate = await supervisor.runCycle();
  assert.equal(immediate.decisions[0].reason, "backoff");
  assert.ok(immediate.decisions[0].retryInMs > 0);
  assert.equal(launches.length, 1);

  clock += 61_000;
  const reader = await open(join(root, taskId, "agents", "main", "relaunch.json"), "r");
  try {
    const result = await supervisor.runCycle();
    assert.equal(result.resumed, 1, JSON.stringify(result.decisions));
    assert.equal(JSON.parse(await reader.readFile("utf8")).attempts, 1);
  } finally {
    await reader.close();
  }
  assert.equal(launches.length, 2);

  // The wait grows, so a persistent failure becomes cheap instead of constant.
  clock += 61_000;
  assert.equal(
    (await supervisor.runCycle()).decisions[0].reason,
    "backoff",
    "the second wait is longer than the first"
  );
  clock += 5 * 60_000;
  assert.equal((await supervisor.runCycle()).resumed, 1);
  assert.equal(launches.length, 3);
});

test("backoff resets once a Main proves it can start", async (t) => {
  const { root, taskId } = await workspace(t);
  await queueCallback(root, taskId);

  const launches = [];
  let clock = Date.now();
  const supervisor = new MainSupervisor({
    workspaceRoot: root,
    launch: (input) => {
      launches.push(input);
    },
    nowMs: () => clock
  });
  await supervisor.runCycle();
  assert.equal((await supervisor.runCycle()).decisions[0].reason, "backoff");

  // A live heartbeat means a Main got far enough to run, so the next failure
  // is a new problem rather than a continuation of a crash loop.
  await writeHeartbeat(root, taskId, RUN);
  assert.equal((await supervisor.runCycle()).decisions[0].reason, "main_alive");

  const { rm: removeFile } = await import("node:fs/promises");
  await removeFile(join(root, taskId, "agents", "main", "heartbeat.json"));
  assert.equal(
    (await supervisor.runCycle()).resumed,
    1,
    "a fresh crash starts from an immediate attempt again"
  );
  assert.equal(launches.length, 2);
});
