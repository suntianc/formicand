import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createMainCapacityService } from "../dist/src/dashboard/main-capacity-service.js";
import { createNodeJobs } from "../dist/src/dashboard/node-jobs.js";
import { UnknownTaskError } from "../dist/src/dashboard/workspace-directory.js";
import { lastEndingReply } from "../dist/src/runtime/main-message-edit.js";
import { ProjectDataUnavailableError } from "../dist/src/domain/project-ledger.js";
import { MainCapacityStore } from "../dist/src/storage/main-capacity-store.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

// What Queen's jobs do when a start, a stop and the end of another job cross.
// The slots, the records and the conversations are real; a Run only ends when a test ends it.

/** One computer without a backend around it. `launching` holds a start up at the moment Main would come up. */
async function desk(t, settings = { resident: 1, continuation: 1 }) {
  const root = await mkdtemp(join(tmpdir(), "fnjs-"));
  const store = new LocalWorkspaceStore(root);
  const path = join(root, "node-jobs.json");
  const at = { launching: () => {}, stopping: () => {}, openWork: () => false, listed: true };
  const stopped = [];
  const locateTask = async (taskId) => {
    const task = (await store.listTasks()).find((each) => each.taskId === taskId);
    if (!task) throw new UnknownTaskError(taskId);
    return { task, store, workspaceRoot: root, projectId: "p" };
  };
  const services = [];
  /** The backend, again after each restart. */
  function open() {
    const mainCapacity = createMainCapacityService({
      store: new MainCapacityStore(join(root, "main-capacity", "state.json")),
      backendId: "desk",
      settings: () => settings,
      persistSettings: async () => {},
      projects: async () => [],
      sessions: async () => [],
      heartbeat: async () => undefined,
      taskState: async (taskId) => (await locateTask(taskId)).task,
      unfinishedWork: async () => false,
      retryBaseMs: 50,
      tickMs: 50
    });
    const jobs = createNodeJobs({
      path,
      mainCapacity,
      locateTask,
      events: { task: async () => {} },
      taskListItem: async ({ task }) => task,
      listProjects: async () => (at.listed ? [{ projectId: "p" }] : []),
      mainProcessRunning: () => false,
      mainTurnActive: async (taskId) => (await locateTask(taskId)).task.status === "running",
      closeIdleMain: async () => true,
      openWork: async (taskId) => at.openWork(taskId),
      computer: { finishTask: () => {} },
      createProjectTask: (taskId, _projectId, metadata) => store.createTask(taskId, metadata),
      forkConversation: async (from, { taskId, goal, title, dispatchedBy }) => {
        await store.createTask(taskId, { goal, title, dispatchedBy });
        await said(taskId, `copied from ${from}`);
      },
      launchMainRun: async ({ taskId, runId, admittedRequestId }) => {
        await at.launching(taskId);
        await store.updateTask(taskId, { activeRunId: runId });
        await store.transitionTask(taskId, "running", { runId });
        await mainCapacity.markStarted(admittedRequestId);
        return { taskId, runId, status: "running" };
      },
      stopTask: async (taskId) => {
        stopped.push(taskId);
        await at.stopping(taskId);
        await store.transitionTask(taskId, "waiting", { reason: "stopped" });
        await release(taskId);
      }
    });
    mainCapacity.attachStarter(async (entry) => {
      assert.ok(await jobs.take(entry));
    });
    services.push(mainCapacity);
    return { mainCapacity, jobs };
  }
  let backend = open();
  t.after(async () => {
    await Promise.all(services.map((service) => service.stop()));
    await rm(root, { recursive: true, force: true });
  });
  const release = async (taskId) => {
    const slot = (await state()).slots.find((each) => each.taskId === taskId);
    if (slot) await backend.mainCapacity.release(slot.requestId);
  };
  const state = () => new MainCapacityStore(join(root, "main-capacity", "state.json")).read();
  async function said(taskId, text) {
    const session = SessionManager.create(root, join(root, taskId, "sessions", "main", "pi"));
    const now = Date.now();
    session.appendMessage({ role: "user", content: [{ type: "text", text: "do it" }], timestamp: now });
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      timestamp: now
    });
  }
  return {
    at,
    root,
    store,
    stopped,
    state,
    release,
    get jobs() {
      return backend.jobs;
    },
    get mainCapacity() {
      return backend.mainCapacity;
    },
    board: async () => JSON.parse(await readFile(path, "utf8")),
    send: (id) => backend.jobs.start({ id, projectId: "p", title: `活 ${id}`, message: `做 ${id}` }),
    /** The Run in a conversation says this and is over; its slot is given up. */
    async finish(taskId, text = "做完了") {
      await said(taskId, text);
      await store.transitionTask(taskId, "completed", { completion: { signal: "completed" } });
      await release(taskId);
    },
    /** The backend goes away in the middle of starting a job in this conversation; `written` when the board has it. */
    async interrupted(id, taskId, written = false) {
      await backend.mainCapacity.stop();
      await new MainCapacityStore(join(root, "main-capacity", "state.json")).update((saved) => {
        saved.queue.push({
          requestId: `queen-${id}`,
          projectId: "p",
          taskId,
          sessionId: taskId,
          runId: `main-${id}`,
          kind: "regular",
          host: "elsewhere",
          resume: false,
          prompt: `做 ${id}`,
          submission: { body: `做 ${id}` },
          origin: "http",
          enqueuedAt: new Date().toISOString(),
          state: "starting"
        });
      });
      const board = JSON.parse(await readFile(path, "utf8"));
      board.jobs[id] = { projectId: "p", title: `活 ${id}`, at: new Date().toISOString() };
      if (written) {
        const resident = board.residents.find((each) => each.taskId === taskId);
        board.jobs[resident.jobId].ended = {
          messageId: await lastEndingReply(root, taskId),
          at: "",
          goal: ""
        };
        board.jobs[id].taskId = taskId;
        resident.jobId = id;
      }
      await writeFile(path, JSON.stringify(board));
    },
    async restart() {
      await backend.mainCapacity.stop();
      backend = open();
      await backend.mainCapacity.recover();
    }
  };
}
const until = async (check) => {
  for (let tries = 0; tries < 400; tries += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out: ${check}`);
};

test("stopping a job that is just starting stops it, however long the start takes", async (t) => {
  const f = await desk(t);
  const up = Promise.withResolvers();
  const launching = Promise.withResolvers();
  f.at.launching = () => {
    launching.resolve();
    return up.promise;
  };
  const first = f.send("number-a");
  await launching.promise;
  const stop = f.jobs.stop("number-a");
  up.resolve();
  await first;
  assert.equal((await stop).state, "stopped");
  assert.deepEqual(f.stopped, ["queen-number-a"]);
  assert.deepEqual((await f.state()).slots, []);
});

test("a job called off in line does not start when its turn comes", async (t) => {
  const f = await desk(t);
  await f.send("number-a");
  assert.equal((await f.send("number-b")).state, "queued");
  assert.equal((await f.jobs.stop("number-b")).state, "stopped");
  assert.equal((await f.send("number-b")).state, "stopped");
  await f.finish("queen-number-a");
  assert.equal((await f.send("number-c")).state, "working");
  assert.equal((await f.jobs.read("number-b")).state, "stopped");
  assert.deepEqual((await f.state()).queue, []);
});

test("stopping a job that is over leaves the one that came after it in the same conversation", async (t) => {
  const f = await desk(t);
  await f.send("number-a");
  assert.equal((await f.send("number-b")).state, "queued");
  const up = Promise.withResolvers();
  const launching = Promise.withResolvers();
  f.at.launching = () => {
    launching.resolve();
    return up.promise;
  };
  await f.finish("queen-number-a");
  // The next job is on its way into the conversation as the first is stopped.
  await launching.promise;
  const stop = f.jobs.stop("number-a");
  up.resolve();
  assert.equal((await stop).state, "done");
  assert.deepEqual(f.stopped, []);
  assert.equal((await f.jobs.read("number-b")).state, "working");
  assert.equal((await f.board()).jobs["number-b"].taskId, "queen-number-a");
});

test("a job waits for project data that is away, and its resident stays", async (t) => {
  const f = await desk(t);
  await f.send("number-a");
  await f.finish("queen-number-a");
  let away = 2;
  f.at.openWork = () => {
    if (away-- > 0) throw new ProjectDataUnavailableError("项目数据暂时连不上");
    return false;
  };
  await f.send("number-b");
  await until(async () => {
    await f.mainCapacity.recover();
    return (await f.jobs.read("number-b")).state === "working";
  });
  const { jobs, residents } = await f.board();
  assert.equal(jobs["number-b"].taskId, "queen-number-a");
  assert.deepEqual(residents, [{ projectId: "p", taskId: "queen-number-a", jobId: "number-b" }]);
});

test("a resident that cannot be read is passed over, not given up", async (t) => {
  const f = await desk(t);
  await f.send("number-a");
  await f.finish("queen-number-a");
  f.at.openWork = () => {
    throw new Error("damaged");
  };
  assert.equal((await f.send("number-b")).state, "working");
  assert.equal((await f.board()).jobs["number-b"].taskId, "queen-number-b");
  await f.finish("queen-number-b");
  f.at.openWork = () => false;
  await f.send("number-c");
  assert.equal((await f.board()).jobs["number-c"].taskId, "queen-number-a");
});

test("a start cut short after its conversation was chosen goes there again", async (t) => {
  const f = await desk(t);
  await f.send("number-a");
  await f.finish("queen-number-a", "甲做完了");
  await f.store.updateTask("queen-number-a", { title: "活 number-a" });
  // The backend went away between naming the conversation and writing the job down there.
  const { state } = f;
  await f.interrupted("number-b", "queen-number-a");
  await f.restart();
  // Until it is there, the one before is still what it was.
  assert.equal((await f.jobs.read("number-a")).state, "done");
  await until(async () => {
    await f.mainCapacity.recover();
    return (await f.jobs.read("number-b")).state === "working";
  });
  const { jobs, residents } = await f.board();
  assert.equal(jobs["number-b"].taskId, "queen-number-a");
  assert.equal(residents.length, 1);
  assert.equal((await state()).slots[0].taskId, "queen-number-a");
  assert.equal((await f.store.readTask("queen-number-a")).title, "活 number-b");
  assert.equal((await f.jobs.read("number-a")).reply, "甲做完了");
});

test("a job in line for a project that goes away is stopped, or gone with it", async (t) => {
  const f = await desk(t);
  await f.send("number-a");
  await f.send("number-b");
  await f.jobs.leaveProject("p", { deleted: false });
  assert.equal((await f.jobs.read("number-b")).state, "stopped");
  assert.equal((await f.jobs.read("number-a")).state, "working");
  assert.deepEqual((await f.state()).queue, []);
  await f.jobs.leaveProject("p", { deleted: true });
  assert.deepEqual(await f.jobs.list(["number-a", "number-b"]), []);
  assert.deepEqual(await f.board(), { version: 1, jobs: {}, residents: [] });
});

test("several jobs are stopped at the same time", async (t) => {
  const f = await desk(t, { resident: 3, continuation: 1 });
  const ids = ["number-a", "number-b", "number-c"];
  for (const id of ids) await f.send(id);
  assert.equal((await f.send("number-d")).state, "queued");
  const all = Promise.withResolvers();
  f.at.stopping = () => {
    if (f.stopped.length === ids.length) all.resolve();
    return all.promise;
  };
  const stopped = await Promise.all([...ids, "number-d"].map((id) => f.jobs.stop(id)));
  assert.deepEqual(
    stopped.map((job) => job.state),
    ["stopped", "stopped", "stopped", "stopped"]
  );
  const { slots, queue } = await f.state();
  assert.deepEqual([slots, queue], [[], []]);
});

test("a job called off while it waits to go on after a restart never counts as done", async (t) => {
  const f = await desk(t);
  await f.send("number-a");
  await f.finish("queen-number-a", "甲做完了");
  await f.interrupted("number-b", "queen-number-a", true);
  // Nothing starts it again yet: the project data is away.
  f.at.listed = false;
  await f.restart();
  assert.equal((await f.jobs.stop("number-b")).state, "stopped");
  assert.deepEqual((await f.state()).queue, []);
  f.at.listed = true;
  await f.send("number-c");
  assert.equal((await f.board()).jobs["number-c"].taskId, "queen-number-a");
  assert.equal((await f.jobs.read("number-b")).state, "stopped");
  assert.equal((await f.jobs.read("number-a")).reply, "甲做完了");
});

test("a project put away as a job for it starts leaves nothing in line", async (t) => {
  const f = await desk(t);
  await f.send("number-a");
  await f.finish("queen-number-a");
  await f.interrupted("number-b", "queen-number-a", true);
  f.at.listed = false;
  const { jobs } = f;
  await f.restart();
  assert.ok(jobs !== f.jobs);
  await f.jobs.leaveProject("p", { deleted: false });
  assert.equal((await f.jobs.read("number-b")).state, "stopped");
  assert.equal((await f.jobs.read("number-a")).state, "done");
  // One whose start is refused at that very moment.
  const refused = f.send("number-c").catch((error) => error);
  await f.jobs.leaveProject("p", { deleted: true });
  assert.match((await refused).message, /没有这个项目|没有这件活/);
  await until(async () => (await f.state()).queue.length === 0);
  assert.deepEqual((await f.state()).slots, []);
});

test("a long line of new jobs leaves room for what goes on, and failed ones take none", async (t) => {
  const f = await desk(t);
  for (let index = 0; index <= 20; index += 1) await f.send(`number-${index}`);
  await assert.rejects(f.send("number-over"), /排队已满/);
  const follow = (taskId) =>
    f.mainCapacity.admit({
      projectId: "p",
      sessionId: taskId,
      taskId,
      runId: `run-${taskId}`,
      kind: "continuation",
      resume: true,
      prompt: "",
      origin: "http",
      queueWhenFull: true
    });
  assert.equal((await follow("x")).state, "running");
  assert.equal((await follow("y")).position, 1);
  await new MainCapacityStore(join(f.root, "main-capacity", "state.json")).update(({ queue }) => {
    queue.find((entry) => entry.kind === "regular").state = "failed";
  });
  assert.equal((await f.send("number-over")).state, "queued");
});
