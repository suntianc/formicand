import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import {
  PROJECT_DATA_ENGINES,
  startPostgresProjectDatabase,
  startProjectDataDashboard
} from "./p3-storage-fixture.mjs";
import { startDashboard } from "./dashboard-fixture.mjs";
import { ProjectDataRuntime } from "../dist/src/workspace/project-data-service.js";
import { RemoteProjectDataService } from "../dist/src/workspace/project-data-remote.js";
import { backendPaths, readBackendInstance } from "../dist/src/dashboard/backend-instance.js";
import { createProjectDevelopmentService } from "../dist/src/dashboard/project-development-service.js";
import { ProjectDataUnavailableError } from "../dist/src/domain/project-ledger.js";
import { SqliteDatabase } from "../dist/src/storage/project-data/sqlite-database.js";

/** A requirement stays active; a delivery shows as a reference to the merge commit. */
const delivered = (requirement) => {
  assert.equal(requirement.status, "active");
  return requirement.references.some((reference) => reference.kind === "delivery");
};

const run = promisify(execFile);
const git = (cwd, args) =>
  run("git", ["-C", cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }).then((result) => result.stdout.trim());

let postgres;

before(
  async () => {
    postgres = await startPostgresProjectDatabase();
  },
  { timeout: 180_000 }
);

after(async () => {
  await postgres?.stop();
});

async function makeRepository(directory) {
  await mkdir(directory, { recursive: true });
  await git(directory, ["init", "-b", "main"]);
  await git(directory, ["config", "user.email", "fixture@example.test"]);
  await git(directory, ["config", "user.name", "Fixture"]);
  await git(directory, ["config", "core.autocrlf", "false"]);
  // The document registry every requirement merge checks.
  await writeFile(
    join(directory, "AGENTS.md"),
    "## 文档\n\n| 路径 | 类型 | 领域 |\n| --- | --- | --- |\n| AGENTS.md | instructions | global |\n"
  );
  await writeFile(join(directory, "baseline.txt"), "baseline\n");
  await git(directory, ["add", "."]);
  await git(directory, ["commit", "-m", "baseline"]);
  return directory;
}

async function commitFile(directory, name, content) {
  await writeFile(join(directory, name), content);
  await git(directory, ["add", "."]);
  await git(directory, ["commit", "-m", content]);
  return git(directory, ["rev-parse", "HEAD"]);
}

async function openAuthority(engine, dashboard) {
  const info = await fixtureFetch(`${dashboard.base}/api/project-data`).then((response) => response.json());
  const config =
    engine === "sqlite"
      ? { sqlite: { path: info.target } }
      : { engine, postgres: { connectionString: postgres.connectionString } };
  const authority = new ProjectDataRuntime({
    config,
    configPath: join(dashboard.root, "config.json"),
    dataRoot: dashboard.root,
    env: {}
  });
  return { gateway: await authority.service(), close: () => authority.close() };
}

const client = (dashboard) => async (path, body, method) => {
  const response = await fixtureFetch(`${dashboard.base}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() };
};

const projectPath = (projectId, suffix) => `/api/projects/${encodeURIComponent(projectId)}${suffix}`;

const waitFor = async (check, message, timeout = 20_000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(message);
};

async function servingInstance(root) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const instance = await readBackendInstance(backendPaths(join(root, "home")));
    if (instance.value?.token && instance.value.backendId) return instance.value;
    await delay(25);
  }
  assert.fail("the backend did not publish its local credential");
}

/**
 * A real HTTP partition in front of the authority.
 *
 * It forwards every request unchanged until the execution host tries to record
 * the target update as merged; then it fails like an unreachable service until
 * the test restores it. Only delivery/merge requests are counted, so the
 * shutdown check can tell whether this host's recovery task is still working.
 */
async function startPartitionProxy(target) {
  let failing = false;
  let triggerMergedUpdate = true;
  let mergeRequests = 0;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = request.url ?? "/";
    let payload = {};
    try {
      payload = JSON.parse(body.toString("utf8"));
    } catch {
      /* not JSON */
    }
    if (
      !failing &&
      triggerMergedUpdate &&
      request.method === "POST" &&
      /\/merges$/.test(url) &&
      payload.action === "update" &&
      payload.state === "merged"
    ) {
      triggerMergedUpdate = false;
      failing = true;
    }
    if (/\/(?:merges|deliveries)(?:\/|$)/.test(url)) mergeRequests += 1;
    if (failing) {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ error: "fixture: shared service unreachable", code: "storage_unavailable" })
      );
      return;
    }
    const headers = { ...request.headers };
    delete headers.host;
    delete headers.connection;
    delete headers["content-length"];
    delete headers["transfer-encoding"];
    const upstream = await fixtureFetch(`${target}${url}`, {
      method: request.method,
      headers,
      ...(body.length ? { body } : {})
    });
    const result = Buffer.from(await upstream.arrayBuffer());
    response.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/json"
    });
    response.end(result);
  });
  const port = await listenOnFixtureHttpPort(server);
  return {
    url: `http://127.0.0.1:${port}`,
    setFailing(value) {
      failing = value;
    },
    rearm() {
      triggerMergedUpdate = true;
    },
    mergeRequests: () => mergeRequests,
    close: () => new Promise((done) => server.close(() => done()))
  };
}

function serviceFor({ gateway, backendId, startedAt, root, project }) {
  return createProjectDevelopmentService({
    runtime: { service: async () => gateway },
    backendId,
    startedAt,
    developmentRoot: join(root, "development-workspaces"),
    deliveryRoot: join(root, "delivery-sync"),
    project: async (projectId) =>
      projectId === project.projectId
        ? {
            projectId: project.projectId,
            projectName: project.projectName,
            projectDirectory: project.projectDirectory
          }
        : undefined,
    taskProject: async () => undefined
  });
}

/** The local pending-sync fact for one published merge, or undefined. */
async function outboxEntries(root) {
  let files;
  try {
    files = await readdir(join(root, "delivery-sync"));
  } catch {
    return [];
  }
  const entries = [];
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    const parsed = JSON.parse(await readFile(join(root, "delivery-sync", file), "utf8"));
    entries.push(...(parsed.entries ?? []));
  }
  return entries;
}

for (const engine of PROJECT_DATA_ENGINES) {
  test(
    `${engine}: a real merge records delivery in the ledger and pending release on the board`,
    { timeout: 240_000 },
    async (t) => {
      const dashboard = await startProjectDataDashboard(t, engine, { postgres });
      const repository = await makeRepository(join(dashboard.root, "repository"));
      const created = await dashboard.request("/api/projects", {
        projectName: "交付项目",
        projectDirectory: repository
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const project = created.body.project;
      const instance = await readBackendInstance(backendPaths(join(dashboard.root, "home")));
      assert.ok(instance.value?.token && instance.value.backendId);
      const authority = await openAuthority(engine, dashboard);
      deferCleanup(t, () => authority.close());
      const request = client(dashboard);
      const service = serviceFor({
        gateway: authority.gateway,
        backendId: instance.value.backendId,
        startedAt: "started-main",
        root: dashboard.root,
        project
      });
      const configured = await service.setMergeConfig(project.projectId, {
        repository,
        targetBranch: "main"
      });
      assert.equal(configured.executionBackendId, instance.value.backendId);

      // One demand comes from the shared board and is claimed by a Main; the
      // other is recorded internally and must never create a board item.
      const published = await request(projectPath(project.projectId, "/board"), {
        action: "publish",
        requestId: "publish-delivery-board",
        title: "看板交付需求",
        content: "来自外部渠道，需要关联实际合入。",
        source: { kind: "external", reference: "客户渠道" }
      });
      assert.equal(published.status, 201, JSON.stringify(published.body));
      const boardId = published.body.entry.boardId;
      const boardRequirementId = published.body.entry.requirementId;
      const session = await request(projectPath(project.projectId, "/main-sessions"), {
        action: "create",
        title: "看板交付会话",
        requirementId: boardRequirementId
      });
      assert.equal(session.status, 201, JSON.stringify(session.body));
      const boardTaskId = session.body.session.taskId;
      const claimed = await request(projectPath(project.projectId, "/board"), {
        action: "claim",
        boardId,
        expectedRevision: published.body.entry.revision,
        requestId: "claim-delivery-board",
        handler: {
          backendId: instance.value.backendId,
          projectId: project.projectId,
          taskId: boardTaskId
        }
      });
      assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
      assert.equal(claimed.body.entry.state, "claimed");
      const internal = await request(projectPath(project.projectId, "/ledger"), {
        action: "create",
        title: "内部交付需求",
        summary: "内部直接提出，只写台账。"
      });
      assert.equal(internal.status, 201, JSON.stringify(internal.body));
      const internalRequirementId = internal.body.requirement.requirementId;

      const develop = async (requirementId, title) =>
        service.create(project.projectId, {
          requirementId,
          goal: title,
          completionCriteria: ["observable result"],
          route: "quick"
        });
      const boardDevelopment = await develop(boardRequirementId, "看板交付");
      const internalDevelopment = await develop(internalRequirementId, "内部交付");
      assert.equal(boardDevelopment.workspace.state, "ready");
      assert.equal(internalDevelopment.workspace.state, "ready");

      // Before the real merge nothing is delivered: the ledger is open, the
      // board keeps its claim and no delivery row exists.
      assert.equal((await service.deliveries(project.projectId)).length, 0);
      const openLedger = await request(
        projectPath(project.projectId, `/ledger/${encodeURIComponent(boardRequirementId)}`)
      );
      assert.equal(delivered(openLedger.body.requirement), false);
      assert.ok(
        !(openLedger.body.requirement.references ?? []).some((reference) => reference.kind === "delivery")
      );

      const merge = async (development, file) => {
        await commitFile(development.workspace.directory, file, `${file}\n`);
        await service.setReviewPlan(project.projectId, {
          developmentId: development.developmentId,
          channel: "self",
          basis: "单文件改动，Main 自查",
          checks: [{ name: "自检", command: `test -f ${file}`, exitCode: 0, output: "" }]
        });
        return service.requestMerge(project.projectId, {
          developmentId: development.developmentId,
          ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
          checks: [{ name: "组合检查", command: `test -f ${file}` }]
        });
      };

      // The board demand merges for real and becomes pending release with its
      // original owner and the actual merge commit.
      const boardMerge = await merge(boardDevelopment, "board.txt");
      assert.equal(boardMerge.state, "merged", JSON.stringify(boardMerge));
      assert.ok(boardMerge.receipt);
      const boardEntry = await request(
        projectPath(project.projectId, `/board/${encodeURIComponent(boardId)}`)
      );
      assert.equal(boardEntry.body.entry.state, "pending_release", JSON.stringify(boardEntry.body));
      assert.deepEqual(boardEntry.body.entry.assignment, claimed.body.entry.assignment);
      assert.equal(boardEntry.body.entry.delivery.mergeId, boardMerge.mergeId);
      assert.equal(boardEntry.body.entry.delivery.mergedCommit, boardMerge.mergeCommit);
      assert.ok(
        boardEntry.body.events.some((event) => event.kind === "delivered"),
        "the delivery transition is kept in the board history"
      );
      const boardLedger = await request(
        projectPath(project.projectId, `/ledger/${encodeURIComponent(boardRequirementId)}`)
      );
      assert.equal(delivered(boardLedger.body.requirement), true);
      assert.ok(
        boardLedger.body.requirement.references.some(
          (reference) => reference.kind === "delivery" && reference.value === boardMerge.mergeCommit
        ),
        "the ledger links the actual merge commit"
      );
      assert.match(boardLedger.body.requirement.revisions.at(-1).note, new RegExp(boardMerge.mergeId));
      const boardDelivery = (await service.deliveries(project.projectId)).find(
        (entry) => entry.developmentId === boardDevelopment.developmentId
      );
      assert.equal(boardDelivery.state, "synced", JSON.stringify(boardDelivery));
      assert.equal(boardDelivery.mergedCommit, boardMerge.mergeCommit);
      assert.equal(boardDelivery.boardId, boardId);
      assert.ok(boardDelivery.syncedAt);
      // A receipt that only resembles a merged operation is refused: the
      // shared merged row, not a caller's claim, is the delivery authority.
      await assert.rejects(
        authority.gateway.syncDelivery(project.projectId, {
          ...boardMerge.receipt,
          mergedCommit: "0".repeat(40)
        }),
        (error) => error.code === "delivery_not_merged"
      );

      // A delivered board need is not released, paused or cancelled: ownership
      // stays with the handling Main and publishing is a later phase.
      const released = await request(projectPath(project.projectId, "/board"), {
        action: "release",
        boardId,
        expectedRevision: boardEntry.body.entry.revision,
        requestId: "release-delivered"
      });
      assert.equal(released.status, 409, JSON.stringify(released.body));
      assert.equal(released.body.code, "board_state_conflict");
      const stillDelivered = await request(
        projectPath(project.projectId, `/board/${encodeURIComponent(boardId)}`)
      );
      assert.equal(stillDelivered.body.entry.state, "pending_release");
      assert.deepEqual(stillDelivered.body.entry.assignment, claimed.body.entry.assignment);

      // The merge closed this development and its card, so the same feature
      // takes its next piece of work as a new card and a new development.
      assert.equal((await service.get(project.projectId, boardDevelopment.developmentId)).status, "merged");
      const nextCard = await request(projectPath(project.projectId, "/board"), {
        action: "publish",
        requestId: "publish-delivery-board-next",
        requirementId: boardRequirementId,
        title: "看板交付需求的下一次工作",
        content: "同一功能的下一次工作。",
        source: { kind: "external", reference: "客户渠道" }
      });
      assert.equal(nextCard.status, 201, JSON.stringify(nextCard.body));
      assert.equal(nextCard.body.entry.requirementId, boardRequirementId);
      assert.equal(nextCard.body.entry.title, "看板交付需求的下一次工作");
      const secondOpen = await request(projectPath(project.projectId, "/board"), {
        action: "publish",
        requestId: "publish-delivery-board-again",
        requirementId: boardRequirementId,
        title: "同时再来一张",
        content: "一个功能同一时间只有一张卡在进行。",
        source: { kind: "external" }
      });
      assert.equal(secondOpen.status, 409, JSON.stringify(secondOpen.body));
      assert.equal(secondOpen.body.code, "board_requirement_open");
      const nextDevelopment = await develop(boardRequirementId, "看板交付第二次");
      assert.equal(nextDevelopment.status, "active");
      assert.notEqual(nextDevelopment.developmentId, boardDevelopment.developmentId);

      // The internal demand writes its delivery to the ledger only.
      const internalMerge = await merge(internalDevelopment, "internal.txt");
      assert.equal(internalMerge.state, "merged", JSON.stringify(internalMerge));
      const internalLedger = await request(
        projectPath(project.projectId, `/ledger/${encodeURIComponent(internalRequirementId)}`)
      );
      assert.equal(delivered(internalLedger.body.requirement), true);
      assert.ok(
        internalLedger.body.requirement.references.some(
          (reference) => reference.kind === "delivery" && reference.value === internalMerge.mergeCommit
        )
      );
      const allBoard = await request(projectPath(project.projectId, "/board"));
      assert.ok(
        !allBoard.body.entries.some((entry) => entry.requirementId === internalRequirementId),
        "an internal need creates no board item"
      );
      assert.equal(
        await readFile(join(repository, "board.txt"), "utf8"),
        "board.txt\n",
        "the delivered candidate is on the real target"
      );

      // Restart and a retried request keep the same receipt, delivery rows and
      // target history: no second development, merge or delivery.
      await dashboard.restart();
      const targetCommits = await git(repository, ["rev-list", "--count", "main"]);
      const retried = await service.requestMerge(project.projectId, {
        developmentId: boardDevelopment.developmentId
      });
      assert.equal(retried.mergeId, boardMerge.mergeId);
      assert.equal(retried.mergeCommit, boardMerge.mergeCommit);
      assert.equal(await git(repository, ["rev-list", "--count", "main"]), targetCommits);
      const afterRestart = await service.deliveries(project.projectId);
      assert.equal(afterRestart.length, 2);
      assert.ok(afterRestart.every((entry) => entry.state === "synced"));

      // The new table and board columns are part of the backup/restore contract.
      const backupPath = join(dashboard.root, "delivery-backup.json");
      const backup = await authority.gateway.backupTo(backupPath);
      assert.equal(backup.counts.project_data_deliveries, 2);
      assert.equal(backup.counts.project_data_board_entries, 2);
      const snapshot = JSON.parse(await readFile(backupPath, "utf8"));
      assert.equal(snapshot.version, 9);
      assert.equal(
        snapshot.tables.project_data_board_entries.find((entry) => entry.board_id === boardId)
          .delivery_commit,
        boardMerge.mergeCommit
      );
      const restored = await authority.gateway.restoreFrom(backupPath);
      assert.equal(restored.counts.project_data_deliveries, 2);
      assert.equal((await authority.gateway.queryDeliveries(project.projectId)).length, 2);
      const restoredBoard = await authority.gateway.boardEntry(project.projectId, boardId);
      assert.equal(restoredBoard.state, "pending_release");
      assert.equal(restoredBoard.delivery.mergedCommit, boardMerge.mergeCommit);
    }
  );

  test(
    `${engine}: a published merge survives an unreachable shared service and syncs after recovery`,
    { timeout: 240_000 },
    async (t) => {
      const dashboard = await startProjectDataDashboard(t, engine, { postgres });
      const repository = await makeRepository(join(dashboard.root, "repository"));
      const created = await dashboard.request("/api/projects", {
        projectName: "中断项目",
        projectDirectory: repository
      });
      const project = created.body.project;
      const instance = await readBackendInstance(backendPaths(join(dashboard.root, "home")));
      const request = client(dashboard);
      const authority = await openAuthority(engine, dashboard);
      deferCleanup(t, () => authority.close());
      const remote = await RemoteProjectDataService.open({
        url: dashboard.base,
        token: instance.value.token,
        backendId: "backend_delivery",
        source: "p4-delivery-records-test"
      });
      deferCleanup(t, () => remote.close());

      // A real network partition at the client boundary: while down, every
      // business call behaves as an unreachable shared service.
      let down = false;
      let tripOnMergedUpdate = true;
      let syncFailures = 0;
      const unavailable = () => new ProjectDataUnavailableError("fixture: shared service unreachable");
      const flaky = new Proxy(remote, {
        get(target, property) {
          const value = Reflect.get(target, property);
          if (typeof value !== "function") return value;
          if (property === "updateMerge")
            return async (...args) => {
              if (down) throw unavailable();
              const patch = args[2] ?? {};
              if (patch.state === "merged" && tripOnMergedUpdate) {
                tripOnMergedUpdate = false;
                down = true;
                throw unavailable();
              }
              return value.apply(target, args);
            };
          if (property === "syncDelivery")
            return async (...args) => {
              if (down) throw unavailable();
              if (syncFailures > 0) {
                syncFailures -= 1;
                throw new ProjectDataUnavailableError("fixture: ledger write failed");
              }
              return value.apply(target, args);
            };
          return (...args) => (down ? Promise.reject(unavailable()) : value.apply(target, args));
        }
      });
      const execution = serviceFor({
        gateway: flaky,
        backendId: "backend_delivery",
        startedAt: "started-execution",
        root: join(dashboard.root, "execution"),
        project
      });
      const configured = await execution.setMergeConfig(project.projectId, {
        repository,
        targetBranch: "main",
        executionBackendId: "backend_delivery"
      });
      assert.equal(configured.executionBackendId, "backend_delivery");

      const requirement = await request(projectPath(project.projectId, "/ledger"), {
        action: "create",
        title: "中断后补齐",
        summary: "合入真实发生，共享记录稍后补齐。"
      });
      const development = await execution.create(project.projectId, {
        requirementId: requirement.body.requirement.requirementId,
        goal: "中断后补齐",
        completionCriteria: ["合入后自动补齐交付"],
        route: "quick"
      });
      await commitFile(development.workspace.directory, "resilient.txt", "resilient\n");
      await execution.setReviewPlan(project.projectId, {
        developmentId: development.developmentId,
        channel: "self",
        basis: "Main 自查",
        checks: [{ name: "自检", command: "test -f resilient.txt", exitCode: 0, output: "" }]
      });

      const baseline = await git(repository, ["rev-parse", "HEAD"]);
      const requested = await execution.requestMerge(project.projectId, {
        developmentId: development.developmentId,
        ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
        checks: [{ name: "组合检查", command: "test -f resilient.txt" }]
      });
      // The merge record cannot be written, but the real Git update and the
      // local pending-sync fact survive; the Run is not blocked or repeated.
      assert.equal(requested.state, "applying", JSON.stringify(requested));
      assert.ok(requested.mergeCommit);
      assert.equal(await git(repository, ["rev-parse", "main"]), requested.mergeCommit);
      assert.equal(
        (await authority.gateway.queryDeliveries(project.projectId)).length,
        0,
        "no shared delivery is pretended while the service is unreachable"
      );
      const pending = await outboxEntries(join(dashboard.root, "execution"));
      assert.equal(pending.length, 1);
      assert.equal(pending[0].mergeId, requested.mergeId);
      assert.equal(pending[0].mergedCommit, requested.mergeCommit);
      assert.equal(
        delivered(await authority.gateway.getRequirement(project.projectId, development.requirementId)),
        false
      );

      // The service comes back; the next apply completes the same merge from
      // the local fact and the real branch, then writes the delivery once.
      down = false;
      const recovered = await execution.applyMerges(project.projectId);
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].state, "merged", JSON.stringify(recovered[0]));
      assert.equal(recovered[0].mergeId, requested.mergeId);
      assert.equal(recovered[0].mergeCommit, requested.mergeCommit);
      assert.equal(
        await git(repository, ["rev-list", "--count", `--first-parent`, `${baseline}..main`]),
        "1"
      );
      const deliveries = await authority.gateway.queryDeliveries(project.projectId);
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0].state, "synced");
      assert.equal(deliveries[0].mergedCommit, requested.mergeCommit);
      assert.equal(
        delivered(await authority.gateway.getRequirement(project.projectId, development.requirementId)),
        true
      );
      assert.deepEqual(await outboxEntries(join(dashboard.root, "execution")), []);

      // A restarted process with a new identity finds nothing new to write.
      const restarted = serviceFor({
        gateway: flaky,
        backendId: "backend_delivery",
        startedAt: "started-restarted",
        root: join(dashboard.root, "execution"),
        project
      });
      await restarted.applyMerges(project.projectId);
      assert.equal((await authority.gateway.queryDeliveries(project.projectId)).length, 1);
      assert.equal(
        await git(repository, ["rev-list", "--count", `--first-parent`, `${baseline}..main`]),
        "1"
      );

      // A delivery write that fails after the merged record is visible as a
      // pending local sync with its error, then retried to the same receipt.
      const secondRequirement = await request(projectPath(project.projectId, "/ledger"), {
        action: "create",
        title: "同步失败可见",
        summary: "合入已记录，台账写入失败后重试。"
      });
      const second = await restarted.create(project.projectId, {
        requirementId: secondRequirement.body.requirement.requirementId,
        goal: "同步失败可见",
        completionCriteria: ["同步失败可重试"],
        route: "quick"
      });
      await commitFile(second.workspace.directory, "retry.txt", "retry\n");
      await restarted.setReviewPlan(project.projectId, {
        developmentId: second.developmentId,
        channel: "self",
        basis: "Main 自查",
        checks: [{ name: "自检", command: "test -f retry.txt", exitCode: 0, output: "" }]
      });
      syncFailures = 10;
      const secondMerge = await restarted.requestMerge(project.projectId, {
        developmentId: second.developmentId,
        ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
        checks: [{ name: "组合检查", command: "test -f retry.txt" }]
      });
      assert.equal(secondMerge.state, "merged", JSON.stringify(secondMerge));
      const pendingView = await restarted.deliveryView(project.projectId, {
        developmentId: second.developmentId
      });
      assert.equal(pendingView.stage, "merged");
      assert.equal(pendingView.delivery, undefined, "the shared delivery row was not created yet");
      assert.equal(pendingView.pendingSync.mergeId, secondMerge.mergeId);
      assert.match(pendingView.pendingSync.error, /ledger write failed/);
      syncFailures = 0;
      const retried = await restarted.retryDevelopmentDelivery(project.projectId, second.developmentId);
      assert.equal(retried.state, "synced");
      assert.equal(retried.mergedCommit, secondMerge.mergeCommit);
      assert.equal(
        delivered(await authority.gateway.getRequirement(project.projectId, second.requirementId)),
        true
      );
      assert.deepEqual(await outboxEntries(join(dashboard.root, "execution")), []);
      assert.equal((await authority.gateway.queryDeliveries(project.projectId)).length, 2);
    }
  );
}

test(
  "a delivery receipt must match the whole merged operation and keeps its merge time",
  { timeout: 180_000 },
  async (t) => {
    const dashboard = await startProjectDataDashboard(t, "sqlite", { postgres });
    const repository = await makeRepository(join(dashboard.root, "repository"));
    const created = await dashboard.request("/api/projects", {
      projectName: "回执一致性项目",
      projectDirectory: repository
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const project = created.body.project;
    const instance = await readBackendInstance(backendPaths(join(dashboard.root, "home")));
    const authority = await openAuthority("sqlite", dashboard);
    deferCleanup(t, () => authority.close());
    const request = client(dashboard);
    const info = (await request("/api/project-data", undefined, "GET")).body;

    // The merge record is written but the delivery write fails, so a merged
    // row with no delivery is the fixture for every forged receipt below.
    const failing = new Proxy(authority.gateway, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== "function") return value;
        if (property === "syncDelivery")
          return async () => {
            throw new ProjectDataUnavailableError("fixture: delivery write failed");
          };
        return (...args) => value.apply(target, args);
      }
    });
    // This service is its own execution host, not the dashboard that serves the
    // same data root: with the dashboard's backend id its healthy 2 s delivery
    // recovery would replay this fixture's failed write before the forgery
    // assertions read the pending row.
    const service = serviceFor({
      gateway: failing,
      backendId: "backend_receipt_fixture",
      startedAt: "started-receipt",
      root: dashboard.root,
      project
    });
    await service.setMergeConfig(project.projectId, { repository, targetBranch: "main" });

    const published = await request(projectPath(project.projectId, "/board"), {
      action: "publish",
      requestId: "publish-receipt-board",
      title: "回执一致性看板需求",
      content: "关联合入回执和合入时间。",
      source: { kind: "external", reference: "回执渠道" }
    });
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const boardId = published.body.entry.boardId;
    const boardRequirementId = published.body.entry.requirementId;
    const claimed = await request(projectPath(project.projectId, "/board"), {
      action: "claim",
      boardId,
      expectedRevision: published.body.entry.revision,
      requestId: "claim-receipt-board"
    });
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
    const internal = await request(projectPath(project.projectId, "/ledger"), {
      action: "create",
      title: "回执一致性内部需求",
      summary: "只写台账。"
    });
    const internalRequirementId = internal.body.requirement.requirementId;

    const develop = (requirementId, title) =>
      service.create(project.projectId, {
        requirementId,
        goal: title,
        completionCriteria: ["observable result"],
        route: "quick"
      });
    const boardDevelopment = await develop(boardRequirementId, "回执一致性看板");
    const internalDevelopment = await develop(internalRequirementId, "回执一致性内部");
    const merge = async (development, file) => {
      await commitFile(development.workspace.directory, file, `${file}\n`);
      await service.setReviewPlan(project.projectId, {
        developmentId: development.developmentId,
        channel: "self",
        basis: "Main 自查",
        checks: [{ name: "自检", command: `test -f ${file}`, exitCode: 0, output: "" }]
      });
      return service.requestMerge(project.projectId, {
        developmentId: development.developmentId,
        ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
        checks: [{ name: "组合检查", command: `test -f ${file}` }]
      });
    };
    const boardMerge = await merge(boardDevelopment, "receipt.txt");
    const internalMerge = await merge(internalDevelopment, "internal-receipt.txt");
    assert.equal(boardMerge.state, "merged", JSON.stringify(boardMerge));
    assert.equal(internalMerge.state, "merged", JSON.stringify(internalMerge));
    assert.notEqual(
      boardMerge.executionBackendId,
      instance.value.backendId,
      "the receipt fixture owns its merges so the dashboard's delivery recovery cannot replay them"
    );
    assert.equal((await authority.gateway.queryDeliveries(project.projectId)).length, 0);
    assert.equal(
      delivered(await authority.gateway.getRequirement(project.projectId, boardRequirementId)),
      false
    );

    // Each field that identifies the accepted version is authoritative; a
    // caller value that differs is refused before any row or record changes.
    const forgedReceipts = [
      ["candidateCommit", { ...boardMerge.receipt, candidateCommit: "0".repeat(40) }],
      ["mergedAt", { ...internalMerge.receipt, mergedAt: "2000-01-01T00:00:00.000Z" }]
    ];
    for (const [field, receipt] of forgedReceipts) {
      await assert.rejects(authority.gateway.syncDelivery(project.projectId, receipt), (error) => {
        assert.equal(error.code, "delivery_not_merged", field);
        return true;
      });
    }
    assert.equal((await authority.gateway.queryDeliveries(project.projectId)).length, 0);
    assert.equal(
      delivered(await authority.gateway.getRequirement(project.projectId, boardRequirementId)),
      false
    );
    assert.equal(
      delivered(await authority.gateway.getRequirement(project.projectId, internalRequirementId)),
      false
    );
    assert.equal(
      (await authority.gateway.boardEntry(project.projectId, boardId)).state,
      "claimed",
      "a forged receipt does not move the board"
    );

    // A pending row that no longer matches the merged operation is refused on
    // retry; it must not reach the ledger or the board.
    const timestamp = new Date().toISOString();
    const forged = await SqliteDatabase.open(info.target);
    await forged.execute(
      `INSERT INTO project_data_deliveries
         (project_id, delivery_id, development_id, requirement_id, merge_id, candidate_commit,
          merged_commit, target_branch, merged_at, state, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      [
        project.projectId,
        "delivery_forged_receipt",
        boardDevelopment.developmentId,
        boardRequirementId,
        boardMerge.mergeId,
        "0".repeat(40),
        boardMerge.mergeCommit,
        "main",
        boardMerge.receipt.mergedAt,
        timestamp,
        timestamp
      ]
    );
    await forged.close();
    const pending = (await authority.gateway.queryDeliveries(project.projectId)).find(
      (entry) => entry.mergeId === boardMerge.mergeId
    );
    assert.equal(pending.state, "pending");
    await assert.rejects(
      authority.gateway.retryDelivery(project.projectId, pending.deliveryId),
      (error) => error.code === "delivery_not_merged"
    );
    assert.equal(
      delivered(await authority.gateway.getRequirement(project.projectId, boardRequirementId)),
      false
    );
    assert.equal((await authority.gateway.boardEntry(project.projectId, boardId)).state, "claimed");
    const cleanup = await SqliteDatabase.open(info.target);
    await cleanup.execute("DELETE FROM project_data_deliveries WHERE project_id = ? AND delivery_id = ?", [
      project.projectId,
      pending.deliveryId
    ]);
    await cleanup.close();

    // The accepted receipt syncs the real candidate and the authority's own
    // merge time; a later sync keeps the same delivery and revision.
    await delay(20);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const snapshot = await authority.gateway.tidyLedger(project.projectId);
    const boardDelivery = await authority.gateway.syncDelivery(project.projectId, boardMerge.receipt);
    assert.equal(boardDelivery.state, "synced");
    assert.equal(boardDelivery.candidateCommit, boardMerge.candidate.commit);
    assert.equal(boardDelivery.mergedCommit, boardMerge.mergeCommit);
    assert.equal(boardDelivery.mergedAt, boardMerge.receipt.mergedAt);
    const internalDelivery = await authority.gateway.syncDelivery(project.projectId, internalMerge.receipt);
    assert.equal(internalDelivery.candidateCommit, internalMerge.candidate.commit);
    assert.equal(internalDelivery.mergedAt, internalMerge.receipt.mergedAt);
    await authority.gateway.finishLedgerTidy(
      project.projectId,
      { unchanged: "快照中还没有交付" },
      snapshot.readAt
    );
    const observer = await SqliteDatabase.open(info.target);
    deferCleanup(t, () => observer.close());
    const remote = await RemoteProjectDataService.open({
      url: dashboard.base,
      token: instance.value.token,
      backendId: instance.value.backendId,
      source: "observe-delivery-count"
    });
    deferCleanup(t, () => remote.close());
    const beforeNext = await observer.query("PRAGMA data_version");
    const nextResponse = await fixtureFetch(
      `${dashboard.base}/api/projects/${project.projectId}/developments`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-formicand-read-only": "1" },
        body: JSON.stringify({ action: "next", developmentId: boardDevelopment.developmentId })
      }
    );
    assert.equal(nextResponse.status, 200, await nextResponse.text());
    assert.deepEqual(
      await observer.query("PRAGMA data_version"),
      beforeNext,
      "observing the next step wrote to the ledger"
    );
    // A read on a second backend can count while another connection holds SQLite's writer lock.
    await observer.execute("BEGIN IMMEDIATE");
    try {
      assert.equal(await remote.mergedSinceTidy(project.projectId), 2);
    } finally {
      await observer.execute("ROLLBACK");
    }
    const next = await authority.gateway.tidyLedger(project.projectId);
    assert.equal(next.merged, 2);
    assert.equal(next.changes.length, 2);
    await authority.gateway.finishLedgerTidy(project.projectId, { unchanged: "已核对两笔交付" }, next.readAt);
    assert.equal((await authority.gateway.tidyLedger(project.projectId)).merged, 0);
    t.mock.timers.reset();
    const boardEntry = await authority.gateway.boardEntry(project.projectId, boardId);
    assert.equal(boardEntry.state, "pending_release");
    assert.equal(boardEntry.delivery.mergedAt, boardMerge.receipt.mergedAt);
    assert.notEqual(boardEntry.updatedAt, boardEntry.delivery.mergedAt, "sync time is not merge time");
    const revision = (await authority.gateway.getRequirement(project.projectId, boardRequirementId)).revision;
    const repeated = await authority.gateway.syncDelivery(project.projectId, boardMerge.receipt);
    assert.equal(repeated.deliveryId, boardDelivery.deliveryId);
    assert.equal(
      (await authority.gateway.getRequirement(project.projectId, boardRequirementId)).revision,
      revision,
      "a repeated receipt does not append another delivery revision"
    );
  }
);

test("a failed merge record keeps its published receipt when Git cannot verify the target", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-delivery-git-"));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const repository = await makeRepository(join(root, "repo"));
  await git(repository, ["config", "gc.auto", "0"]);
  const project = {
    projectId: "project_git_replay",
    projectName: "Git replay",
    projectDirectory: repository
  };
  const runtime = new ProjectDataRuntime({
    config: { sqlite: { path: join(root, "authority.sqlite") } },
    configPath: join(root, "config.json"),
    dataRoot: root,
    env: {}
  });
  deferCleanup(t, () => runtime.close());
  const gateway = await runtime.service();
  const partitioned = Object.create(gateway);
  partitioned.updateMerge = (projectId, mergeId, patch) => {
    if (patch.state === "merged") throw new ProjectDataUnavailableError("fixture: lost merge response");
    return gateway.updateMerge(projectId, mergeId, patch);
  };
  const backendId = "backend_git_replay";
  const author = serviceFor({ gateway: partitioned, backendId, startedAt: "before-restart", root, project });
  const { projectId } = project;
  await author.setMergeConfig(projectId, { repository, targetBranch: "main" });
  const requirement = await gateway.createRequirement(projectId, {
    title: "Git replay",
    summary: "Recover the recorded release."
  });
  const development = await author.create(projectId, {
    requirementId: requirement.requirementId,
    goal: "Publish a fixture change",
    completionCriteria: ["the fixture file exists"],
    route: "quick"
  });
  await commitFile(development.workspace.directory, "replay.txt", "fixture");
  const check = { name: "file exists", command: "test -f replay.txt" };
  await author.setReviewPlan(projectId, {
    developmentId: development.developmentId,
    channel: "self",
    basis: "fixture review",
    checks: [{ ...check, exitCode: 0, output: "" }]
  });
  const published = await author.requestMerge(projectId, {
    developmentId: development.developmentId,
    ledger: { summaryUnchanged: "fixture", history: "fixture", descriptionUnchanged: true },
    checks: [check]
  });
  assert.equal(published.state, "applying", JSON.stringify(published));
  assert.equal(await git(repository, ["rev-parse", "HEAD"]), published.mergeCommit);
  const pending = await outboxEntries(root);
  assert.equal(pending.length, 1);

  await gateway.updateMerge(projectId, published.mergeId, {
    expectedRevision: published.revision,
    state: "failed"
  });
  const reader = serviceFor({ gateway, backendId, startedAt: "after-restart", root, project });
  const assertPending = async () => {
    const [merge] = await reader.queryMerges(projectId, development.developmentId);
    assert.equal(merge.state, "failed");
    assert.deepEqual(await outboxEntries(root), pending);
  };
  const unavailable = join(root, "temporarily-unavailable");
  await rename(repository, unavailable);
  try {
    await assertPending();
  } finally {
    await rename(unavailable, repository);
  }

  // The target still resolves after advancing, but ancestry cannot run
  // until the previously published commit's object is readable again.
  await commitFile(repository, "later.txt", "another change");
  const object = join(
    repository,
    ".git",
    "objects",
    published.mergeCommit.slice(0, 2),
    published.mergeCommit.slice(2)
  );
  await rename(object, unavailable);
  try {
    await assertPending();
  } finally {
    await rename(unavailable, object);
  }

  const [recovered] = await reader.queryMerges(projectId, development.developmentId);
  assert.equal(recovered.state, "merged");
  assert.equal(recovered.mergeCommit, published.mergeCommit);
  const deliveries = await gateway.queryDeliveries(projectId, development.developmentId);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].state, "synced");
  assert.deepEqual(await outboxEntries(root), []);
});

test(
  "the execution host completes a pending delivery after the shared service returns without a read",
  { timeout: 180_000 },
  async (t) => {
    const authority = await startDashboard({ defaultProject: false });
    deferCleanup(t, () => authority.stop());
    const request = client(authority);
    const repository = await makeRepository(join(authority.root, "repository"));
    const created = await request("/api/projects", {
      projectName: "自动补齐项目",
      projectDirectory: repository
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const project = created.body.project;
    const authorityInstance = await servingInstance(authority.root);
    const info = (await request("/api/project-data", undefined, "GET")).body;
    const runtime = new ProjectDataRuntime({
      config: { sqlite: { path: info.target } },
      configPath: join(authority.root, "config.json"),
      dataRoot: authority.root,
      env: {}
    });
    deferCleanup(t, () => runtime.close());
    const gateway = await runtime.service();
    const proxy = await startPartitionProxy(authority.base);
    const execution = await startDashboard({
      defaultProject: false,
      config: {
        projectData: { authority: { url: proxy.url, token: authorityInstance.token } }
      },
      env: { FORMICAND_DELIVERY_SYNC_TICK_MS: "50" }
    });
    let stopped = false;
    deferCleanup(t, async () => {
      if (!stopped) await execution.stop();
      await proxy.close();
    });
    const executionInstance = await servingInstance(execution.root);
    const remote = await RemoteProjectDataService.open({
      url: proxy.url,
      token: authorityInstance.token,
      backendId: executionInstance.backendId,
      source: "p4-delivery-recovery-test"
    });
    deferCleanup(t, () => remote.close());
    const service = createProjectDevelopmentService({
      runtime: { service: async () => remote },
      backendId: executionInstance.backendId,
      startedAt: "started-recovery",
      developmentRoot: join(execution.root, "development-workspaces"),
      deliveryRoot: join(execution.root, "delivery-sync"),
      project: async (projectId) =>
        projectId === project.projectId
          ? {
              projectId: project.projectId,
              projectName: project.projectName,
              projectDirectory: repository
            }
          : undefined,
      taskProject: async () => undefined
    });
    await service.setMergeConfig(project.projectId, {
      repository,
      targetBranch: "main",
      executionBackendId: executionInstance.backendId
    });
    const requirement = await request(projectPath(project.projectId, "/ledger"), {
      action: "create",
      title: "自动补齐需求",
      summary: "共享服务恢复后无需读取即可补齐。"
    });
    const development = await service.create(project.projectId, {
      requirementId: requirement.body.requirement.requirementId,
      goal: "自动补齐需求",
      completionCriteria: ["共享服务恢复后自动补齐"],
      route: "quick"
    });
    await commitFile(development.workspace.directory, "auto.txt", "auto\n");
    await service.setReviewPlan(project.projectId, {
      developmentId: development.developmentId,
      channel: "self",
      basis: "Main 自查",
      checks: [{ name: "自检", command: "test -f auto.txt", exitCode: 0, output: "" }]
    });
    const baseline = await git(repository, ["rev-parse", "HEAD"]);
    const requested = await service.requestMerge(project.projectId, {
      developmentId: development.developmentId,
      ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
      checks: [{ name: "组合检查", command: "test -f auto.txt" }]
    });
    assert.equal(requested.state, "applying", JSON.stringify(requested));
    await waitFor(async () => {
      const row = (await gateway.queryMerges(project.projectId))[0];
      return row?.state === "applying" && (await outboxEntries(execution.root)).length === 1;
    }, "the published merge and its local pending fact were not observed");
    // While the service is unreachable, the host must not pretend to complete.
    await delay(300);
    assert.equal(
      (await gateway.queryMerges(project.projectId))[0].state,
      "applying",
      "an unreachable service cannot complete the record"
    );
    assert.equal((await gateway.queryDeliveries(project.projectId)).length, 0);

    // Restore the service; only the production execution host's own retry task
    // runs now. The test reads the authority directly and never calls the
    // execution host, apply, retry or a UI.
    proxy.setFailing(false);
    await waitFor(
      async () => {
        const row = (await gateway.queryMerges(project.projectId))[0];
        const deliveries = await gateway.queryDeliveries(project.projectId);
        return (
          row?.state === "merged" &&
          deliveries.some((delivery) => delivery.mergeId === row.mergeId && delivery.state === "synced")
        );
      },
      "the execution host did not complete the delivery after the service returned",
      20_000
    );
    const merged = (await gateway.queryMerges(project.projectId))[0];
    assert.equal(merged.state, "merged");
    assert.equal(merged.mergeCommit, requested.mergeCommit);
    assert.equal(await git(repository, ["rev-list", "--count", "--first-parent", `${baseline}..main`]), "1");
    assert.equal(delivered(await gateway.getRequirement(project.projectId, development.requirementId)), true);
    assert.deepEqual(await outboxEntries(execution.root), []);

    // Stopping the production execution host ends its retry task; no later
    // merge/delivery requests are issued by it. A tick already in flight when
    // stop is called is drained by stop itself, so the count is sampled after
    // it resolves: the contract is that nothing is issued once the host stopped.
    await execution.stop();
    stopped = true;
    const afterStop = proxy.mergeRequests();
    await delay(400);
    assert.equal(proxy.mergeRequests(), afterStop, "the stopped execution host kept retrying");

    // A new execution service instance can also start while the shared service
    // is still unreachable: its startup retry pass keeps the local fact pending
    // and its next tick completes it after recovery without a read or apply.
    proxy.rearm();
    const secondRequirement = await request(projectPath(project.projectId, "/ledger"), {
      action: "create",
      title: "重启后自动补齐",
      summary: "启动时仍不可达，恢复后自动完成。"
    });
    const secondDevelopment = await service.create(project.projectId, {
      requirementId: secondRequirement.body.requirement.requirementId,
      goal: "重启后自动补齐",
      completionCriteria: ["重启后自动补齐"],
      route: "quick"
    });
    await commitFile(secondDevelopment.workspace.directory, "restart.txt", "restart\n");
    await service.setReviewPlan(project.projectId, {
      developmentId: secondDevelopment.developmentId,
      channel: "self",
      basis: "Main 自查",
      checks: [{ name: "自检", command: "test -f restart.txt", exitCode: 0, output: "" }]
    });
    const secondRequested = await service.requestMerge(project.projectId, {
      developmentId: secondDevelopment.developmentId,
      ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
      checks: [{ name: "组合检查", command: "test -f restart.txt" }]
    });
    assert.equal(secondRequested.state, "applying", JSON.stringify(secondRequested));
    await waitFor(async () => {
      const row = (await gateway.queryMerges(project.projectId)).find(
        (entry) => entry.mergeId === secondRequested.mergeId
      );
      return row?.state === "applying" && (await outboxEntries(execution.root)).length === 1;
    }, "the second published merge and its local pending fact were not observed");
    const restarted = createProjectDevelopmentService({
      runtime: { service: async () => remote },
      backendId: executionInstance.backendId,
      startedAt: "started-restart",
      developmentRoot: join(execution.root, "development-workspaces"),
      deliveryRoot: join(execution.root, "delivery-sync"),
      project: async (projectId) =>
        projectId === project.projectId
          ? {
              projectId: project.projectId,
              projectName: project.projectName,
              projectDirectory: repository
            }
          : undefined,
      taskProject: async () => undefined
    });
    restarted.startDeliveryRecovery(50);
    deferCleanup(t, () => restarted.stopDeliveryRecovery());
    await delay(300);
    assert.equal(
      (await gateway.queryMerges(project.projectId)).find(
        (entry) => entry.mergeId === secondRequested.mergeId
      ).state,
      "applying",
      "a startup pass during the outage cannot complete the record"
    );
    assert.equal(
      (await gateway.queryDeliveries(project.projectId)).filter(
        (delivery) => delivery.mergeId === secondRequested.mergeId
      ).length,
      0
    );
    proxy.setFailing(false);
    await waitFor(
      async () => {
        const row = (await gateway.queryMerges(project.projectId)).find(
          (entry) => entry.mergeId === secondRequested.mergeId
        );
        const deliveries = await gateway.queryDeliveries(project.projectId);
        return (
          row?.state === "merged" &&
          deliveries.some((delivery) => delivery.mergeId === row.mergeId && delivery.state === "synced")
        );
      },
      "the restarted service did not complete the delivery after the service returned",
      20_000
    );
    assert.equal(await git(repository, ["rev-list", "--count", "--first-parent", `${baseline}..main`]), "2");
    assert.equal(
      delivered(await gateway.getRequirement(project.projectId, secondDevelopment.requirementId)),
      true
    );
    assert.deepEqual(await outboxEntries(execution.root), []);
    await restarted.stopDeliveryRecovery();
  }
);
