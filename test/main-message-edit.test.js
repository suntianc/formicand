import {
  beginMessageEditTransaction,
  finishMessageEditTransaction,
  readyMessageEditTransaction,
  recoverMessageEditTransaction,
  rollbackMessageEditTransaction
} from "../dist/src/runtime/main-message-edit-transaction.js";
import {
  MainRequestStore,
  mainRequestPath,
  mainRequestStatePath
} from "../dist/src/storage/main-request-store.js";
import { mainRequestEnvironment } from "../dist/src/runtime/main-request-retry.js";
import { installedPiVersion } from "./pi-version-fixture.mjs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { readProcessIdentity } from "../dist/src/runtime/process-identity.js";
import { createWorkspaceDirectory } from "../dist/src/dashboard/workspace-directory.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { ProjectCatalog } from "../dist/src/workspace/project-catalog.js";
import { singleConnectionMainModel } from "./role-model-fixture.mjs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  latestEditableMessage,
  latestEditableTarget,
  prepareMessageEdit,
  readMessageVersions,
  readArchivedMessageVersion,
  messageVersionSummaries,
  alignMessageVersionSession,
  saveAcceptedMainMessage,
  versionRuntimeEvents
} from "../dist/src/runtime/main-message-edit.js";
import { mainInputPath, saveMainInput } from "../dist/src/runtime/main-continuation.js";
import { queuedUserTurn } from "../dist/src/runtime/queued-user-turn.js";
import { referencesBlock } from "../dist/src/runtime/composer-references.js";
import { mainContextPaths, persistMainContext } from "../dist/src/runtime/main-context.js";
import { HumanRequestStore } from "../dist/src/runtime/human.js";
import { createDashboardRunService } from "../dist/src/dashboard/run-service.js";
import { readJsonFile } from "../dist/src/dashboard/event-stream.js";

const textMessage = (role, text, timestamp) => ({
  role,
  content: [{ type: "text", text }],
  timestamp,
  ...(role === "assistant"
    ? {
        api: "openai-completions",
        provider: "fixture",
        model: "fixture",
        stopReason: "stop",
        usage: {
          input: 1,
          output: 1,
          totalTokens: 2,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 }
        }
      }
    : {})
});
async function fixture(t, first = false) {
  const root = await mkdtemp(join(tmpdir(), "formicand-edit-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalWorkspaceStore(root);
  await store.createTask("task", { goal: "old input" });
  const projectDirectory = join(root, "project");
  await mkdir(projectDirectory);
  const catalog = new ProjectCatalog(root);
  const project = await catalog.create({ projectName: "Fixture", projectDirectory });
  await store.updateTask("task", {
    projectId: project.projectId,
    projectDirectory
  });
  const session = SessionManager.create(root, join(root, "task", "sessions", "main", "pi"));
  const time = Date.now() - 100;
  if (first) session.appendCustomEntry("fixture-settings-before-first-user", { fixture: true });
  if (!first) {
    session.appendMessage(textMessage("user", "prefix question", time - 2));
    session.appendMessage(textMessage("assistant", "prefix response", time - 1));
  }
  const messageId = randomUUID();
  const prompt = "old input\nsecond line";
  session.appendMessage(
    textMessage("user", queuedUserTurn({ taskId: "task", runId: "old-run", messageId, text: prompt }), time)
  );
  session.appendMessage(textMessage("assistant", "old response", time + 1));
  await saveMainInput(mainInputPath(root, "task", "old-run"), {
    version: 1,
    prompt,
    body: prompt,
    messageId,
    source: "composer",
    submittedAt: time
  });
  await persistMainContext(mainContextPaths(root, "task"), session.getBranch());
  const directory = join(root, "task", "runs", "old-run");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "runtime-output.log"),
    [
      {
        type: "message_start",
        message: textMessage(
          "user",
          queuedUserTurn({ taskId: "task", runId: "old-run", messageId, text: prompt }),
          time
        )
      },
      { type: "message_end", message: textMessage("assistant", "old response", time + 1) }
    ]
      .map((event) => JSON.stringify(event))
      .join("\n")
  );
  const latest = await latestEditableMessage(root, "task", "old-run");
  assert.equal(latest.target.messageId, messageId);
  assert.equal(latest.target.body, prompt);
  return {
    root,
    session,
    time,
    latest,
    request: {
      ...Object.fromEntries(
        ["messageId", "versionId", "runId", "scopeToken"].map((key) => [key, latest.target[key]])
      ),
      editId: randomUUID()
    }
  };
}
test("detail polls reuse the verified branch match and notice new inputs and session writes", async (t) => {
  const f = await fixture(t);
  const open = t.mock.method(SessionManager, "open");
  const target = () => latestEditableTarget(f.root, "task", "old-run");
  assert.deepEqual(await target(), f.latest.target);
  assert.deepEqual(await target(), f.latest.target);
  assert.equal(open.mock.callCount(), 0);

  const next = {
    version: 1,
    source: "composer",
    runId: "old-run",
    messageId: randomUUID(),
    prompt: "next message",
    submittedAt: f.time + 10
  };
  await saveAcceptedMainMessage(f.root, "task", next);
  assert.equal(await target(), undefined);
  assert.equal(await target(), undefined);
  assert.equal(open.mock.callCount(), 0);
  f.session.appendMessage(
    textMessage(
      "user",
      queuedUserTurn({
        taskId: "task",
        runId: next.runId,
        messageId: next.messageId,
        text: next.prompt
      }),
      next.submittedAt
    )
  );
  assert.equal((await target()).messageId, next.messageId);
  assert.equal(open.mock.callCount(), 0);
  await assert.rejects(prepareMessageEdit(f.root, "task", f.request, "replacement", "new-run"), /会话版本/);
  assert.equal(open.mock.callCount(), 1);
});

test("a cold detail lookup loads no Pi modules and scans an unchanged file once", async (t) => {
  const f = await fixture(t);
  const result = await childProcess(`
    import fs from "node:fs/promises";
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    let scans = 0;
    const open = fs.open;
    fs.open = (file, ...args) => {
      if (file === ${JSON.stringify(f.session.getSessionFile())}) scans++;
      return open(file, ...args);
    };
    syncBuiltinESMExports();
    const loaded = [];
    registerHooks({ load(url, context, next) {
      if (url.includes("/@earendil-works/pi-")) loaded.push(url);
      return next(url, context);
    }});
    const { latestEditableTarget } = await import("./dist/src/runtime/main-message-edit.js");
    const read = () => latestEditableTarget(${JSON.stringify(f.root)}, "task", "old-run");
    console.log(JSON.stringify({ first: await read(), second: await read(), scans, loaded }));
  `);
  assert.deepEqual(JSON.parse(result), {
    first: f.latest.target,
    second: f.latest.target,
    scans: 1,
    loaded: []
  });
});

test("detail lookup agrees with SessionManager on the active branch, input identity and broken lines", async (t) => {
  const f = await fixture(t);
  const path = f.session.getSessionFile();
  const header = f.session.getHeader();
  const queued = { ...f.latest.entry, id: "queued", parentId: null };
  const custom = {
    type: "custom_message",
    customType: "formicand-user-message",
    id: "inbox",
    parentId: null,
    timestamp: queued.timestamp,
    details: { message: f.latest.original, _formicandInbox: { messageId: f.request.messageId } }
  };
  const leaf = { type: "custom", id: "leaf", parentId: "queued" };
  const check = async (lines, id) => {
    const content = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n");
    await writeFile(path, content);
    const actual = await latestEditableTarget(f.root, "task", "old-run");
    // Pi may repair or migrate the file on open, so always run the detail lookup first.
    const sdk = await latestEditableMessage(f.root, "task", "old-run");
    assert.equal(sdk?.entry.id, id);
    assert.deepEqual(actual, sdk?.target);
  };
  await check([header, queued, { ...leaf, parentId: null }], undefined);
  await check([header, queued, { type: "message", id: "broken" }, leaf], "queued");
  await check([header, queued, { ...leaf, type: "message" }], "queued");
  await check([header, { ...queued, message: textMessage("user", f.latest.original, f.time) }], undefined);
  await check([header, queued, { ...custom, details: { message: f.latest.original } }, leaf], "queued");
  await check(
    [header, { ...custom, details: { ...custom.details, _formicandInbox: { messageId: "other" } } }],
    undefined
  );
  await check([header, custom], "inbox");
  await check([header, { ...queued, timestamp: new Date(f.time - 1001).toISOString() }], undefined);
  await check([header, { ...queued, timestamp: new Date(f.time - 1000).toISOString() }], "queued");
  await check(
    ["invalid", header, "{bad", "", queued, "null", '{"type":"message","id":"unfinished'],
    "queued"
  );
  await check([header, queued, { ...leaf, data: "跨块".repeat(500000) }], "queued");
  await check(
    [
      { ...header, version: 2 },
      queued,
      {
        ...leaf,
        type: "message",
        message: { role: "hookMessage", content: "legacy" }
      }
    ],
    "queued"
  );

  await writeFile(path, "invalid\n" + JSON.stringify(queued));
  await assert.rejects(latestEditableTarget(f.root, "task", "old-run"), /not a valid pi session/);
  await assert.rejects(latestEditableMessage(f.root, "task", "old-run"), /not a valid pi session/);
  await check([], undefined);
  await rm(path);
  assert.deepEqual(SessionManager.open(path).getBranch(), []);
  assert.equal(await latestEditableTarget(f.root, "task", "old-run"), undefined);
  assert.equal(await latestEditableMessage(f.root, "task", "old-run"), undefined);
});

test("unnumbered repeats pick the first eligible ancestor and leave the session file alone", async (t) => {
  const f = await fixture(t);
  const path = f.session.getSessionFile();
  await saveMainInput(mainInputPath(f.root, "task", "old-run"), {
    version: 1,
    prompt: f.latest.original,
    submittedAt: f.time,
    source: "composer"
  });
  const user = {
    type: "message",
    message: textMessage("user", f.latest.original, f.time),
    timestamp: f.latest.entry.timestamp
  };
  const content = [
    f.session.getHeader(),
    { ...user, id: "first", parentId: null },
    { ...user, id: "second", parentId: "first" }
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  await writeFile(path, content);
  const actual = await latestEditableTarget(f.root, "task", "old-run");
  assert.equal(await readFile(path, "utf8"), content);
  assert.equal(actual.messageId, "first");
  assert.deepEqual(actual, (await latestEditableMessage(f.root, "task", "old-run")).target);
});

test("SDK branch retains full prefix, archives old records and resumes only the new version", async (t) => {
  const f = await fixture(t);
  const originalFile = f.session.getSessionFile();
  const originalBytes = await readFile(originalFile, "utf8");
  const branch = await prepareMessageEdit(f.root, "task", f.request, "new input", "new-run");
  const session = SessionManager.open(branch.sessionFile);
  assert.deepEqual(
    session.buildSessionContext().messages.map((message) => message.content[0].text),
    ["prefix question", "prefix response"]
  );
  assert.equal(await readFile(originalFile, "utf8"), originalBytes);
  const versions = await readMessageVersions(f.root, "task");
  assert.equal(
    (await readArchivedMessageVersion(f.root, "task", versions.archives[0].versionId)).messages.at(-1)
      .content[0].text,
    "old response"
  );
  assert.deepEqual(versionRuntimeEvents(f.latest.allEvents, versions), []);
  const duplicate = await prepareMessageEdit(f.root, "task", f.request, "new input", "other-run");
  assert.equal(duplicate.repeatedRunId, "new-run");
  await assert.rejects(
    prepareMessageEdit(f.root, "task", f.request, "different input", "other-run"),
    /其他输入/
  );
});
test("project-folder changes retain the selected version and full prefix, even before assistant output", async (t) => {
  for (const first of [false, true]) {
    const f = await fixture(t, first);
    await prepareMessageEdit(f.root, "task", f.request, "new input", "new-run");
    const versions = await readMessageVersions(f.root, "task");
    const oldBytes = await readFile(versions.sessionFile, "utf8");
    const oldContext = SessionManager.open(versions.sessionFile).buildSessionContext();
    const nextProject = join(f.root, "next-project");
    await mkdir(nextProject);
    const aligned = await alignMessageVersionSession(f.root, "task", nextProject, versions);
    assert.notEqual(aligned.sessionFile, versions.sessionFile);
    assert.equal(aligned.versionId, versions.versionId);
    assert.deepEqual(SessionManager.open(aligned.sessionFile).buildSessionContext(), oldContext);
    assert.equal(await readFile(versions.sessionFile, "utf8"), oldBytes);
    assert.equal((await readMessageVersions(f.root, "task")).sessionFile, aligned.sessionFile);
    assert.equal(
      (await alignMessageVersionSession(f.root, "task", nextProject, aligned)).sessionFile,
      aligned.sessionFile
    );
  }
});

test("multiple edits keep histories associated with their current message", async (t) => {
  const f = await fixture(t);
  const messageId = randomUUID();
  const prepared = await prepareMessageEdit(f.root, "task", f.request, "new input", "new-run", messageId);
  const versions = await readMessageVersions(f.root, "task");
  const history = await readArchivedMessageVersion(f.root, "task", versions.archives[0].versionId);
  assert.equal(versions.archives[0].messages, undefined);
  assert.equal(messageVersionSummaries(versions)[0].currentMessageId, messageId);
  assert.equal(messageVersionSummaries(versions)[0].runtimeEvents, undefined);
  const session = SessionManager.open(prepared.sessionFile);
  const time = Date.now();
  session.appendMessage(
    textMessage(
      "user",
      queuedUserTurn({ taskId: "task", runId: "new-run", messageId, text: "new input" }),
      time
    )
  );
  session.appendMessage(textMessage("assistant", "new response", time + 1));
  await saveMainInput(mainInputPath(f.root, "task", "new-run"), {
    version: 1,
    prompt: "new input",
    body: "new input",
    submittedAt: time,
    messageId,
    source: "composer"
  });
  await finishMessageEditTransaction(f.root, "task");
  const latest = await latestEditableMessage(f.root, "task", "new-run");
  const replacementId = randomUUID();
  await prepareMessageEdit(
    f.root,
    "task",
    { ...latest.target, editId: randomUUID() },
    "second edit",
    "second-run",
    replacementId
  );
  const updated = await readMessageVersions(f.root, "task");
  assert.equal(updated.archives.length, 2);
  assert.ok(
    updated.archives.every(
      (value) => value.currentMessageId === replacementId && !value.messages && value.historyFile
    )
  );
  assert.equal(updated.archives[0].groupId, updated.archives[1].groupId);
  assert.deepEqual(await readArchivedMessageVersion(f.root, "task", updated.archives[0].versionId), history);
});

test("editing the first turn creates an empty model prefix and preserves old session", async (t) => {
  const f = await fixture(t, true);
  const originalFile = f.session.getSessionFile();
  const branch = await prepareMessageEdit(f.root, "task", f.request, "replacement", "new-run");
  assert.deepEqual(SessionManager.open(branch.sessionFile).buildSessionContext().messages, []);
  assert.match(await readFile(originalFile, "utf8"), /old response/);
});
test("editing the first turn with / or @ references strips the manifest from goalForTask", async (t) => {
  const f = await fixture(t, true);
  const manifest = referencesBlock("/tmp/project", [
    { kind: "skill", name: "pg-migration", path: "/tmp/SKILL.md" }
  ]);
  const branch = await prepareMessageEdit(
    f.root,
    "task",
    f.request,
    `${manifest}/pg-migration 检查迁移`,
    "new-run"
  );
  assert.equal(branch.goalForTask, "/pg-migration 检查迁移");
  const contextState = JSON.parse(await readFile(mainContextPaths(f.root, "task").state, "utf8"));
  assert.equal(contextState.runtimeGoal, "/pg-migration 检查迁移");
});
test("stale message or version cannot branch, and internal/human inputs are not editable", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    prepareMessageEdit(f.root, "task", { ...f.request, messageId: "assistant-id" }, "replacement", "new-run"),
    /消息或会话版本/
  );
  assert.equal(await readMessageVersions(f.root, "task"), undefined);
  const answered = "answer to internal question";
  f.session.appendMessage(textMessage("user", answered, f.time + 3));
  await saveMainInput(mainInputPath(f.root, "task", "human-run"), {
    version: 1,
    prompt: answered,
    source: "human",
    submittedAt: f.time + 3
  });
  const latest = await latestEditableMessage(f.root, "task", "human-run");
  assert.equal(latest.target.messageId, f.request.messageId);
  assert.equal(latest.target.runId, "human-run");
});

test("accepted composer identity survives a human resume overwriting the Run input slot", async (t) => {
  const f = await fixture(t);
  const input = JSON.parse(await readFile(mainInputPath(f.root, "task", "old-run"), "utf8"));
  await saveAcceptedMainMessage(f.root, "task", input);
  f.session.appendMessage(textMessage("user", "internal human answer", f.time + 3));
  await saveMainInput(mainInputPath(f.root, "task", "old-run"), {
    version: 1,
    prompt: "internal human answer",
    source: "human",
    submittedAt: f.time + 3
  });
  const latest = await latestEditableMessage(f.root, "task", "old-run");
  assert.equal(latest.target.messageId, f.request.messageId);
  assert.equal(latest.target.body, "old input\nsecond line");
});

test("scope changes reject stale editing without altering the original session", async (t) => {
  const f = await fixture(t);
  const changed = join(f.root, "changed-project");
  await mkdir(changed);
  const store = new LocalWorkspaceStore(f.root);
  const projectId = (await store.readTask("task")).projectId;
  const catalog = new ProjectCatalog(f.root);
  await catalog.update(projectId, { projectDirectory: changed }, (_previous, _next, commit) => commit());
  await assert.rejects(prepareMessageEdit(f.root, "task", f.request, "replacement", "new-run"), /会话版本/);
  assert.equal(await readMessageVersions(f.root, "task"), undefined);
});

test("a pre-spawn rollback anchors the source session and restores its private retry record", async (t) => {
  const f = await fixture(t);
  const path = join(f.root, "task", "sessions", "main", "request-retry.json");
  await writeFile(path, "private original retry bytes");
  const edit = await prepareMessageEdit(f.root, "task", f.request, "replacement", "new-run");
  await rm(path);
  await edit.rollback();
  const versions = await readMessageVersions(f.root, "task");
  assert.equal(versions.sessionFile, f.session.getSessionFile());
  assert.equal(versions.archives.length, 0);
  assert.equal(await readFile(path, "utf8"), "private original retry bytes");
  const latest = await latestEditableMessage(f.root, "task", "old-run");
  assert.equal(latest.target.messageId, f.request.messageId);
});

test("editing retires only unresolved questions from the replaced tail and rollback restores them", async (t) => {
  const f = await fixture(t);
  const human = new HumanRequestStore(f.root);
  const create = (question, runId = "old-run") => human.create({ taskId: "task", runId, question });
  const pending = await create("pending tail");
  const answered = await create("answered tail");
  await human.submitAnswer("task", answered.requestId, "accepted decision");
  const cancelled = await create("cancelled tail");
  await human.cancel("task", cancelled.requestId);
  const unrelated = await create("another run", "other-run");
  const prefix = await create("prefix question");
  await writeFile(
    join(f.root, "task", "human", "requests", `${prefix.requestId}.json`),
    JSON.stringify({ ...prefix, createdAt: new Date(f.time - 10).toISOString() })
  );
  const edit = await prepareMessageEdit(f.root, "task", f.request, "replacement", "new-run");
  for (const request of [pending]) {
    assert.equal((await human.read("task", request.requestId)).status, "cancelled");
    await human.restoreSuperseded("task", request.requestId, "another-edit-run");
    assert.equal((await human.read("task", request.requestId)).status, "cancelled");
    await assert.rejects(human.submitAnswer("task", request.requestId, "late decision"), /cancelled/);
  }
  assert.equal((await human.read("task", prefix.requestId)).status, "pending");
  assert.equal((await human.read("task", unrelated.requestId)).status, "pending");
  assert.equal((await human.read("task", answered.requestId)).answer, "accepted decision");
  assert.equal((await human.read("task", cancelled.requestId)).status, "cancelled");
  if (process.platform !== "win32") {
    // The question rename is visible even if its directory sync fails. Replaying must retry the sync.
    await childProcess(`
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import assert from "node:assert/strict";
      const open = fs.open;
      const root = ${JSON.stringify(f.root)};
      fs.open = (p, ...args) => {
        if (p === ${JSON.stringify(join(f.root, "task", "human", "requests"))})
          throw Object.assign(new Error("fixture question directory"), { code: "EIO" });
        return open(p, ...args);
      };
      syncBuiltinESMExports();
      const { rollbackMessageEditTransaction } = await import(${JSON.stringify(new URL("../dist/src/runtime/main-message-edit-transaction.js", import.meta.url).href)});
      for (let attempt = 0; attempt < 2; attempt++)
        await assert.rejects(rollbackMessageEditTransaction(root, "task"), { code: "EIO" });
      await fs.access(${JSON.stringify(join(f.root, "task", "sessions", "main", "edit-transaction.json"))});
    `);
  }
  await edit.rollback();
  assert.equal((await human.read("task", pending.requestId)).status, "pending");
  assert.equal((await human.read("task", cancelled.requestId)).status, "cancelled");
  assert.equal(
    (await human.submitAnswer("task", pending.requestId, "restored decision")).request.answer,
    "restored decision"
  );
});

for (const reason of ["persistence failure", "unrelated pending question"]) {
  test(`rejected edit startup restores old questions after ${reason}`, async (t) => {
    const f = await fixture(t);
    const store = new LocalWorkspaceStore(f.root);
    await store.updateTask("task", { activeRunId: "old-run" });
    await store.transitionTask("task", "running", { runId: "old-run" });
    await store.transitionTask("task", "waiting", { runId: "old-run" });
    const human = new HumanRequestStore(f.root);
    const pending = await human.create({ taskId: "task", runId: "old-run", question: "Old tail" });
    if (reason === "unrelated pending question")
      await human.create({ taskId: "task", runId: "another-run", question: "Unrelated decision" });
    const service = createDashboardRunService({
      projectRoot: f.root,
      tabStorePath: join(f.root, "tabs.json"),
      dashboardUrl: "http://127.0.0.1:1",
      coordinator: {},
      locateTask: async () => ({ workspaceRoot: f.root, store, task: await store.readTask("task") }),
      resolveMainModel: singleConnectionMainModel(),
      normalizeModel: () => "fixture",
      appendRunEvent: async () => {
        throw new Error("isolated persistence failure");
      },
      readJsonFile
    });
    t.after(() => service.stop());
    await assert.rejects(
      service.editMainMessage("task", f.request, "replacement", []),
      reason === "persistence failure" ? /isolated persistence failure/ : /请先回答/
    );
    assert.equal(service.activeRuns.size, 0);
    assert.equal((await store.readTask("task")).activeRunId, "old-run");
    assert.equal((await store.readTask("task")).status, "waiting");
    assert.equal((await human.read("task", pending.requestId)).status, "pending");
    assert.equal(
      (await latestEditableMessage(f.root, "task", "old-run")).target.messageId,
      f.request.messageId
    );
    assert.equal((await readMessageVersions(f.root, "task")).archives.length, 0);
  });
}

test("rejected pre-spawn edit remains rejected after rollback and reopening real stores", async (t) => {
  const f = await fixture(t);
  const old = JSON.parse(await readFile(mainInputPath(f.root, "task", "old-run"), "utf8"));
  await saveAcceptedMainMessage(f.root, "task", { ...old, taskId: "task", runId: "old-run" });
  const prepared = await prepareMessageEdit(f.root, "task", f.request, "replacement", "new-run");
  const next = {
    ...old,
    prompt: "replacement",
    body: "replacement",
    taskId: "task",
    runId: "new-run",
    messageId: randomUUID(),
    submittedAt: old.submittedAt + 10
  };
  await saveMainInput(mainInputPath(f.root, "task", "new-run"), next);
  await saveAcceptedMainMessage(f.root, "task", next);
  await writeFile(
    join(f.root, "task", "runs", "new-run", "run_events.jsonl"),
    JSON.stringify({
      type: "main.run_waiting",
      taskId: "task",
      runId: "new-run",
      payload: { reason: "desktop_shutdown_before_spawn" }
    }) + "\n"
  );
  await prepared.rollback();
  const latest = await latestEditableMessage(f.root, "task", "old-run");
  assert.equal(latest?.target.messageId, f.request.messageId);
  assert.equal(latest?.target.body, old.body);
  assert.equal(
    JSON.parse(await readFile(mainInputPath(f.root, "task", "new-run"), "utf8")).messageId,
    next.messageId
  );
  assert.equal(
    JSON.parse(
      await readFile(
        join(f.root, "task", "sessions", "main", "user-inputs", `${next.messageId}.json`),
        "utf8"
      )
    ).accepted,
    false
  );
});

async function childProcess(code, killAtReady = false) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "",
    errors = "";
  child.stderr.on("data", (bytes) => {
    errors += bytes;
  });
  child.stdout.on("data", (bytes) => {
    output += bytes;
    if (killAtReady && output.includes("READY_TO_KILL")) child.kill("SIGKILL");
  });
  await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => {
      if (killAtReady ? signal === "SIGKILL" : status === 0) resolve();
      else reject(new Error(`child failed ${status}/${signal}: ${errors}`));
    });
  });
  return output;
}
for (const stage of ["prepared", "input", "task", "launch_ready"]) {
  test(`SIGKILL at edit transaction ${stage} recovers consistently in a fresh runtime`, async (t) => {
    const f = await fixture(t);
    const store = new LocalWorkspaceStore(f.root);
    await store.updateTask("task", { activeRunId: "old-run", model: "old-model", goal: "old-goal" });
    await store.transitionTask("task", "running", { runId: "old-run" });
    await store.transitionTask("task", "failed", { runId: "old-run" });
    const old = JSON.parse(await readFile(mainInputPath(f.root, "task", "old-run"), "utf8"));
    await saveAcceptedMainMessage(f.root, "task", { ...old, taskId: "task", runId: "old-run" });
    const retry = join(f.root, "task", "sessions", "main", "request-retry.json");
    await writeFile(retry, "OLD_EXACT_RETRY_BYTES");
    const context = mainContextPaths(f.root, "task");
    const beforeContext = await readFile(context.state, "utf8");
    const original = await readFile(f.session.getSessionFile(), "utf8");
    const human = new HumanRequestStore(f.root);
    const pending = await human.create({
      taskId: "task",
      runId: "old-run",
      question: "Pending old question"
    });
    const moduleUrl = (path) => JSON.stringify(pathToFileURL(resolve(path)).href);
    const common = `
      import { prepareMessageEdit, saveAcceptedMainMessage } from ${moduleUrl("dist/src/runtime/main-message-edit.js")};
      import { readyMessageEditTransaction, recoverMessageEditTransaction } from ${moduleUrl("dist/src/runtime/main-message-edit-transaction.js")};
      import { saveMainInput, mainInputPath } from ${moduleUrl("dist/src/runtime/main-continuation.js")};
      import { LocalWorkspaceStore } from ${moduleUrl("dist/src/workspace/workspace-store.js")};
      import { createWorkspaceDirectory } from ${moduleUrl("dist/src/dashboard/workspace-directory.js")};
      import { rm } from "node:fs/promises";
      const root = ${JSON.stringify(f.root)};
    `;
    const input = {
      ...old,
      prompt: "edited body",
      body: "edited body",
      taskId: "task",
      runId: "new-run",
      messageId: randomUUID(),
      submittedAt: Date.now()
    };
    await childProcess(
      common +
        `
      await prepareMessageEdit(root, "task", ${JSON.stringify(f.request)}, "edited body", "new-run");
      if (${JSON.stringify(stage)} !== "prepared") {
        const input = ${JSON.stringify(input)};
        await saveMainInput(mainInputPath(root, "task", "new-run"), input);
        await saveAcceptedMainMessage(root, "task", input);
      }
      if (["task", "launch_ready"].includes(${JSON.stringify(stage)})) {
        const store = new LocalWorkspaceStore(root);
        await rm(${JSON.stringify(retry)}, { force: true });
        await store.transitionTask("task", "running", { runId: "new-run" });
        await store.updateTask("task", { activeRunId: "new-run", goal: "edited goal", model: "new-model" });
        await store.createRun("task", "new-run");
      }
      if (${JSON.stringify(stage)} === "launch_ready") await readyMessageEditTransaction(root, "task");
      console.log("READY_TO_KILL");
      setInterval(() => {}, 1000);
    `,
      true
    );
    await childProcess(
      common +
        'const directory = createWorkspaceDirectory(root, root + "/global/workspaces.json", () => undefined); await directory.locateTask("task");'
    );
    const restored = await store.readTask("task");
    assert.equal(await readFile(f.session.getSessionFile(), "utf8"), original);
    if (stage === "launch_ready") {
      assert.equal((await human.read("task", pending.requestId)).status, "cancelled");
      assert.equal(restored.activeRunId, "new-run");
      assert.equal(restored.status, "waiting");
      assert.equal(restored.model, "new-model");
      assert.equal((await readMessageVersions(f.root, "task")).edits[0].editId, f.request.editId);
      assert.equal(
        JSON.parse(
          await readFile(
            join(f.root, "task", "sessions", "main", "user-inputs", `${input.messageId}.json`),
            "utf8"
          )
        ).accepted,
        true
      );
      await assert.rejects(readFile(retry), { code: "ENOENT" });
    } else {
      assert.equal((await human.read("task", pending.requestId)).status, "pending");
      assert.equal(restored.activeRunId, "old-run");
      assert.equal(restored.status, "failed");
      assert.equal(restored.goal, "old-goal");
      assert.equal(restored.model, "old-model");
      assert.equal(await readFile(retry, "utf8"), "OLD_EXACT_RETRY_BYTES");
      assert.equal(await readFile(context.state, "utf8"), beforeContext);
      assert.equal(
        (await latestEditableMessage(f.root, "task", "old-run")).target.messageId,
        f.request.messageId
      );
    }
    await childProcess(common + 'await recoverMessageEditTransaction(root, "task");');
    assert.deepEqual(await store.readTask("task"), restored);
  });
}

test("editing archives a merged v1 request snapshot that independently passes validation and rollback restores both base and sidecar", async (t) => {
  const f = await fixture(t);
  const project = join(f.root, "project");
  await mkdir(project, { recursive: true });
  const env = await mainRequestEnvironment(f.root, "task", project);
  const reqStore = new MainRequestStore(mainRequestPath(f.root, "task"), "task");
  await reqStore.begin({
    runId: "old-run",
    requestId: "req-before-edit",
    model: {
      id: "gpt-test",
      name: "gpt-test",
      api: "openai-completions",
      provider: "local",
      baseUrl: "http://127.0.0.1:41234/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096
    },
    context: { systemPrompt: "sys", messages: [{ role: "user", content: "old", timestamp: f.time }] },
    environment: { projectDirectory: env.projectDirectory },
    executionScope: env.executionScope,
    endpoint: "http://127.0.0.1:41234/v1/chat/completions",
    piVersion: installedPiVersion,
    body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: "old" }] })
  });
  await reqStore.settle("req-before-edit", "completed");
  const baseBefore = await readFile(reqStore.filePath, "utf8");
  const sidecarBefore = await readFile(reqStore.statePath, "utf8");

  const edit = await prepareMessageEdit(f.root, "task", f.request, "replacement", "new-run");
  const versions = await readMessageVersions(f.root, "task");
  const archivePath = versions.archives[0].retrySnapshotPath;
  const archived = await new MainRequestStore(archivePath, "task").read();
  assert.equal(archived.requestId, "req-before-edit");
  assert.equal(archived.state, "completed");

  await reqStore.clear();
  await edit.rollback();
  assert.equal(await readFile(reqStore.filePath, "utf8"), baseBefore);
  assert.equal(await readFile(reqStore.statePath, "utf8"), sidecarBefore);
  assert.equal((await reqStore.read()).state, "completed");
});

test("5-path edit transactions recover by phase (prepared & launch_ready) before downgrade without active transaction leftover", async (t) => {
  for (const phase of ["prepared", "launch_ready"]) {
    await t.test(phase, async (t) => {
      const f = await fixture(t);
      const store = new LocalWorkspaceStore(f.root);
      await store.updateTask("task", { activeRunId: "old-run", model: "old-model", goal: "old-goal" });
      await store.transitionTask("task", "running", { runId: "old-run" });
      await store.transitionTask("task", "failed", { runId: "old-run" });
      const old = JSON.parse(await readFile(mainInputPath(f.root, "task", "old-run"), "utf8"));
      await saveAcceptedMainMessage(f.root, "task", { ...old, taskId: "task", runId: "old-run" });
      const reqPath = mainRequestPath(f.root, "task");
      const statePath = mainRequestStatePath(f.root, "task");
      await writeFile(reqPath, "V1_BASE_ONLY");
      await assert.rejects(readFile(statePath), { code: "ENOENT" });
      await prepareMessageEdit(f.root, "task", f.request, "edited", "new-run");
      const txPath = join(f.root, "task", "sessions", "main", "edit-transaction.json");
      const tx = JSON.parse(await readFile(txPath, "utf8"));
      assert.equal(tx.before.length, 5);
      assert.equal(tx.before[4].path, statePath);
      assert.equal(tx.before[4].bytes, null);
      if (phase === "launch_ready") {
        const input = {
          ...old,
          prompt: "edited",
          body: "edited",
          taskId: "task",
          runId: "new-run",
          messageId: randomUUID(),
          submittedAt: Date.now()
        };
        await saveMainInput(mainInputPath(f.root, "task", "new-run"), input);
        await saveAcceptedMainMessage(f.root, "task", input);
        await store.transitionTask("task", "running", { runId: "new-run" });
        await store.updateTask("task", { activeRunId: "new-run" });
        await readyMessageEditTransaction(f.root, "task");
      }
      // Recover in a fresh process (outside this process's live transaction set).
      const modUrl = JSON.stringify(
        pathToFileURL(resolve("dist/src/runtime/main-message-edit-transaction.js")).href
      );
      await childProcess(
        `import { recoverMessageEditTransaction } from ${modUrl}; const recovered = await recoverMessageEditTransaction(${JSON.stringify(f.root)}, "task"); if (!recovered) throw new Error("expected recovery");`
      );
      await assert.rejects(readFile(txPath), { code: "ENOENT" });
      await assert.rejects(readFile(statePath), { code: "ENOENT" });
      const archivedTx = JSON.parse(
        await readFile(join(f.root, "task", "sessions", "main", "edit-transaction-new-run.json"), "utf8")
      );
      assert.equal(archivedTx.phase, phase);
      const after = await store.readTask("task");
      if (phase === "prepared") {
        assert.equal(after.activeRunId, "old-run");
        assert.equal(after.status, "failed");
        assert.equal(await readFile(reqPath, "utf8"), "V1_BASE_ONLY");
      } else {
        assert.equal(after.activeRunId, "new-run");
        assert.equal(after.status, "waiting");
      }
    });
  }
});

test(
  "concurrent settle() interleaving with edit transaction begin/rollback never deadlocks or tears the pair",
  { timeout: 10_000 },
  async (t) => {
    const f = await fixture(t);
    const project = join(f.root, "project");
    await mkdir(project, { recursive: true });
    const env = await mainRequestEnvironment(f.root, "task", project);
    const reqStore = new MainRequestStore(mainRequestPath(f.root, "task"), "task");
    const baseInput = {
      runId: "old-run",
      model: {
        id: "gpt-test",
        name: "gpt-test",
        api: "openai-completions",
        provider: "local",
        baseUrl: "http://127.0.0.1:41234/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096
      },
      context: { systemPrompt: "sys", messages: [{ role: "user", content: "old", timestamp: f.time }] },
      environment: { projectDirectory: env.projectDirectory },
      executionScope: env.executionScope,
      endpoint: "http://127.0.0.1:41234/v1/chat/completions",
      piVersion: installedPiVersion,
      body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: "old" }] })
    };
    for (let round = 0; round < 5; round++) {
      const reqId = `req-interleave-${round}`;
      await reqStore.begin({ ...baseInput, requestId: reqId });
      await Promise.all([
        reqStore.settle(reqId, "completed"),
        beginMessageEditTransaction(
          f.root,
          "task",
          `edit-run-${round}`,
          {
            version: 1,
            taskId: "task",
            versionId: "v0",
            sessionFile: f.session.getSessionFile(),
            excludedRuns: [],
            prefixEvents: [],
            archives: [],
            edits: []
          },
          { editId: randomUUID(), prompt: "p" }
        )
      ]);
      const tx = JSON.parse(
        await readFile(join(f.root, "task", "sessions", "main", "edit-transaction.json"), "utf8")
      );
      const baseEntry = tx.before[3];
      const sidecarEntry = tx.before[4];
      assert.ok(baseEntry.bytes !== null);
      if (sidecarEntry.bytes !== null) {
        assert.equal(JSON.parse(sidecarEntry.bytes).snapshotChecksum, JSON.parse(baseEntry.bytes).checksum);
      }
      await Promise.all([reqStore.settle(reqId, "failed"), rollbackMessageEditTransaction(f.root, "task")]);
      // After both settle and rollback finish, store.read() must stay valid and never throw corruption.
      const finalSnapshot = await reqStore.read();
      assert.equal(finalSnapshot.requestId, reqId);
      assert.ok(["pending", "completed", "failed"].includes(finalSnapshot.state));
    }
  }
);

test("edit transaction rollback failure releases live lock for same-process recovery and subsequent edit, and finish retry completes deferred archive dir sync", async (t) => {
  if (process.platform === "win32") return;
  const f = await fixture(t);
  const reqPath = mainRequestPath(f.root, "task");
  await writeFile(reqPath, "BEFORE_ROLLBACK_BYTES");
  const modUrl = JSON.stringify(
    pathToFileURL(resolve("dist/src/runtime/main-message-edit-transaction.js")).href
  );
  const txPath = join(f.root, "task", "sessions", "main", "edit-transaction.json");
  const sessionsDir = join(f.root, "task", "sessions", "main");
  const baseline = {
    version: 1,
    taskId: "task",
    versionId: "v0",
    sessionFile: f.session.getSessionFile(),
    excludedRuns: [],
    prefixEvents: [],
    archives: [],
    edits: []
  };
  const output = await childProcess(`
    import fsPromises from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const sessionsDir = ${JSON.stringify(sessionsDir)};
    const txPath = ${JSON.stringify(txPath)};
    const reqPath = ${JSON.stringify(reqPath)};
    const root = ${JSON.stringify(f.root)};
    const baseline = ${JSON.stringify(baseline)};
    let failSync = false;
    let failAfterRename = false;
    const origRename = fsPromises.rename;
    fsPromises.rename = async function (src, dst) {
      await origRename(src, dst);
      if (failAfterRename && src === txPath) failSync = true;
    };
    let dirSyncSuccessCount = 0;
    const origOpen = fsPromises.open;
    fsPromises.open = async function (p, flags, ...rest) {
      const handle = await origOpen.call(this, p, flags, ...rest);
      if (String(p) === sessionsDir && flags === "r") {
        const origSync = handle.sync.bind(handle);
        handle.sync = async () => {
          if (failSync) {
            const err = new Error("EIO: simulated dir sync failure");
            err.code = "EIO";
            throw err;
          }
          const result = await origSync();
          dirSyncSuccessCount += 1;
          return result;
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    const {
      beginMessageEditTransaction,
      finishMessageEditTransaction,
      recoverMessageEditTransaction,
      rollbackMessageEditTransaction
    } = await import(${modUrl});

    // Scenario A: Same-process begin -> rollback fails with dir sync EIO -> fault cleared ->
    // recoverMessageEditTransaction() returns true in the SAME process and a fresh edit succeeds.
    await beginMessageEditTransaction(root, "task", "rollback-sync-run", baseline, { editId: "e1", prompt: "p1" });
    await fsPromises.writeFile(reqPath, "MUTATED_BYTES");
    failSync = true;
    let rollbackError = null;
    try {
      await rollbackMessageEditTransaction(root, "task");
    } catch (err) {
      rollbackError = err.code ?? err.message;
    }
    const txStillActiveAfterRollbackFail = await fsPromises.readFile(txPath, "utf8").then(() => true, () => false);
    failSync = false;
    const recoveredSameProcess = await recoverMessageEditTransaction(root, "task");
    const txAfterSameProcessRecover = await fsPromises.readFile(txPath, "utf8").then(() => true, () => false);
    const reqAfterRecover = await fsPromises.readFile(reqPath, "utf8");

    // Scenario B: Start a new edit in the same process -> finishMessageEditTransaction() renames journal
    // then fails in syncDirectory() -> clear fault -> retry finish() MUST execute directory sync.
    await beginMessageEditTransaction(root, "task", "finish-sync-run", baseline, { editId: "e2", prompt: "p2" });
    failAfterRename = true;
    let finishError = null;
    try {
      await finishMessageEditTransaction(root, "task");
    } catch (err) {
      finishError = err.code ?? err.message;
    }
    failSync = false;
    const syncsBeforeRetryFinish = dirSyncSuccessCount;
    await finishMessageEditTransaction(root, "task");
    const syncsDuringRetryFinish = dirSyncSuccessCount - syncsBeforeRetryFinish;

    // Also verify recoverMessageEditTransaction() drains pendingArchiveSync if finish() failed after rename.
    await beginMessageEditTransaction(root, "task", "recover-sync-run", baseline, { editId: "e3", prompt: "p3" });
    failAfterRename = true;
    let finishError2 = null;
    try {
      await finishMessageEditTransaction(root, "task");
    } catch (err) {
      finishError2 = err.code ?? err.message;
    }
    console.log(JSON.stringify({
      rollbackError,
      txStillActiveAfterRollbackFail,
      recoveredSameProcess,
      txAfterSameProcessRecover,
      reqAfterRecover,
      finishError,
      syncsDuringRetryFinish,
      finishError2
    }));
  `);
  const res = JSON.parse(output.trim());
  assert.equal(res.rollbackError, "EIO");
  assert.equal(res.txStillActiveAfterRollbackFail, true);
  assert.equal(
    res.recoveredSameProcess,
    true,
    "recoverMessageEditTransaction() must recover in the same process after rollback failure"
  );
  assert.equal(res.txAfterSameProcessRecover, false);
  assert.equal(res.reqAfterRecover, "BEFORE_ROLLBACK_BYTES");
  assert.equal(res.finishError, "EIO");
  assert.ok(
    res.syncsDuringRetryFinish >= 1,
    `retrying finish() after post-rename sync failure must run dir sync, got ${res.syncsDuringRetryFinish}`
  );
  assert.equal(res.finishError2, "EIO");
  // The writer exited after rename. A fresh backend must complete the barrier before clearing its marker.
  await assert.rejects(readFile(txPath), { code: "ENOENT" });
  assert.equal(await readFile(txPath + ".archive-pending", "utf8"), "recover-sync-run");
  await childProcess(`
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import assert from "node:assert/strict";
    const open = fs.open;
    let dirSyncs = 0;
    fs.open = async (path, flags, ...args) => {
      const handle = await open(path, flags, ...args);
      if (path === ${JSON.stringify(sessionsDir)} && flags === "r") {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); dirSyncs++; };
      }
      return handle;
    };
    syncBuiltinESMExports();
    const { recoverMessageEditTransaction } = await import(${modUrl});
    await recoverMessageEditTransaction(${JSON.stringify(f.root)}, "task");
    assert.ok(dirSyncs > 0);
  `);
  await assert.rejects(readFile(txPath + ".archive-pending"), { code: "ENOENT" });
});

test("launch_ready recovery archives journal without forcing waiting while the edited Run process is still alive", async (t) => {
  if (process.platform === "win32") return;
  const f = await fixture(t);
  const store = new LocalWorkspaceStore(f.root);
  await store.updateTask("task", { activeRunId: "old-run", model: "old-model", goal: "old-goal" });
  await store.transitionTask("task", "running", { runId: "old-run" });
  await store.transitionTask("task", "failed", { runId: "old-run" });
  const old = JSON.parse(await readFile(mainInputPath(f.root, "task", "old-run"), "utf8"));
  await saveAcceptedMainMessage(f.root, "task", { ...old, taskId: "task", runId: "old-run" });

  await prepareMessageEdit(f.root, "task", f.request, "edited body", "live-edit-run");
  const input = {
    ...old,
    prompt: "edited body",
    body: "edited body",
    taskId: "task",
    runId: "live-edit-run",
    messageId: randomUUID(),
    submittedAt: Date.now()
  };
  await saveMainInput(mainInputPath(f.root, "task", "live-edit-run"), input);
  await saveAcceptedMainMessage(f.root, "task", input);
  await store.transitionTask("task", "running", { runId: "live-edit-run" });
  await store.updateTask("task", { activeRunId: "live-edit-run" });
  await store.createRun("task", "live-edit-run");
  await readyMessageEditTransaction(f.root, "task");

  // Spawn a real live process owned by live-edit-run and record its verified OS identity in process.json.
  const keeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => {
    if (keeper.exitCode === null && keeper.signalCode === null) keeper.kill("SIGKILL");
  });
  const identity = await readProcessIdentity(keeper.pid);
  assert.ok(identity, "live process identity must be readable");
  const procDir = join(f.root, "task", "runs", "live-edit-run", "agents", "main");
  await mkdir(procDir, { recursive: true });
  await writeFile(
    join(procDir, "process.json"),
    JSON.stringify({
      version: 1,
      taskId: "task",
      runId: "live-edit-run",
      callId: "live-edit-run",
      agentId: "main",
      role: "main",
      pid: identity.pid,
      host: hostname(),
      startedAt: identity.startedAt,
      token: randomUUID(),
      launchedAt: new Date().toISOString()
    })
  );

  // Simulate archive rename hitting EIO in the same process, then task listing / recovery running while process is still alive.
  const txPath = join(f.root, "task", "sessions", "main", "edit-transaction.json");
  const modUrl = JSON.stringify(
    pathToFileURL(resolve("dist/src/runtime/main-message-edit-transaction.js")).href
  );
  const wsDirUrl = JSON.stringify(pathToFileURL(resolve("dist/src/dashboard/workspace-directory.js")).href);
  const out = await childProcess(`
    import fsPromises from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const txPath = ${JSON.stringify(txPath)};
    const root = ${JSON.stringify(f.root)};
    let failArchiveRename = true;
    const origRename = fsPromises.rename;
    fsPromises.rename = async function (src, dst, ...rest) {
      if (failArchiveRename && String(src) === txPath) {
        const err = new Error("EIO: archive rename failed");
        err.code = "EIO";
        throw err;
      }
      return origRename.call(this, src, dst, ...rest);
    };
    syncBuiltinESMExports();
    const { finishMessageEditTransaction } = await import(${modUrl});
    const { createWorkspaceDirectory } = await import(${wsDirUrl});
    let archiveErr = null;
    try {
      await finishMessageEditTransaction(root, "task");
    } catch (err) {
      archiveErr = err.code ?? err.message;
    }
    failArchiveRename = false;
    const directory = createWorkspaceDirectory(root, root + "/global/workspaces.json", () => undefined);
    const located = await directory.locateTask("task");
    const txLeft = await fsPromises.readFile(txPath, "utf8").then(() => true, () => false);
    console.log(JSON.stringify({ archiveErr, status: located.task.status, activeRunId: located.task.activeRunId, txLeft }));
  `);
  const res = JSON.parse(out.trim());
  assert.equal(res.archiveErr, "EIO");
  assert.equal(res.txLeft, false, "subsequent read must retry and complete journal archival");
  assert.equal(res.activeRunId, "live-edit-run");
  assert.equal(
    res.status,
    "running",
    "a live edited Run must NOT be transitioned to waiting by task list recovery"
  );
  const eventsText = await readFile(join(f.root, "task", "task_events.jsonl"), "utf8");
  assert.doesNotMatch(eventsText, /message_edit_launch_recovered/);

  // A restarted backend with no OS start time and no first heartbeat must keep the journal.
  const archivedPath = join(f.root, "task", "sessions", "main", "edit-transaction-live-edit-run.json");
  const recordPath = join(procDir, "process.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  await writeFile(recordPath, JSON.stringify({ ...record, startedAt: "" }));
  await writeFile(txPath, await readFile(archivedPath));
  await childProcess(`
    const { recoverMessageEditTransaction } = await import(${modUrl});
    await recoverMessageEditTransaction(${JSON.stringify(f.root)}, "task");
  `);
  assert.equal(JSON.parse(await readFile(txPath)).phase, "launch_ready");
  assert.equal((await store.readTask("task")).status, "running");
  const locate = () =>
    childProcess(`
    const { createWorkspaceDirectory } = await import(${wsDirUrl});
    const root = ${JSON.stringify(f.root)};
    const directory = createWorkspaceDirectory(root, root + "/global/workspaces.json", () => undefined);
    console.log((await directory.locateTask("task")).task.status);
  `);
  await writeFile(recordPath, JSON.stringify({ ...record, runId: "different-run" }));
  await assert.rejects(locate(), /编辑运行的进程记录无法核对/);
  assert.equal(JSON.parse(await readFile(txPath)).phase, "launch_ready");

  const foreignHost = hostname() + "-other";
  await writeFile(
    recordPath,
    JSON.stringify({ ...record, host: foreignHost, launchedAt: new Date(0).toISOString() })
  );
  assert.equal((await locate()).trim(), "running");
  assert.equal(JSON.parse(await readFile(txPath)).phase, "launch_ready");
  const beatDir = join(f.root, "task", "agents", "main");
  await mkdir(beatDir, { recursive: true });
  await writeFile(
    join(beatDir, "heartbeat.json"),
    JSON.stringify({
      runId: record.runId,
      pid: record.pid,
      host: foreignHost,
      updatedAt: new Date(0).toISOString()
    })
  );
  assert.equal((await locate()).trim(), "waiting");

  await writeFile(txPath, await readFile(archivedPath));
  await store.transitionTask("task", "running", { runId: record.runId });
  await writeFile(recordPath, JSON.stringify({ ...record, startedAt: "" }));
  keeper.kill("SIGKILL");
  await new Promise((done) => keeper.once("exit", done));
  const deadOut = await childProcess(`
    const { recoverMessageEditTransaction } = await import(${modUrl});
    console.log(JSON.stringify({ recovered: await recoverMessageEditTransaction(${JSON.stringify(f.root)}, "task") }));
  `);
  assert.equal(JSON.parse(deadOut.trim()).recovered, true);
  assert.equal((await store.readTask("task")).status, "waiting");
});

test("rollback interrupted after restoring the Task record from launch_ready persists rolling_back so same-process and restart recovery restore original task", async (t) => {
  if (process.platform === "win32") return;
  for (const mode of ["same-process", "restart"]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t);
      const store = new LocalWorkspaceStore(f.root);
      await store.updateTask("task", { activeRunId: "old-run", model: "old-model", goal: "old-goal" });
      await store.transitionTask("task", "running", { runId: "old-run" });
      await store.transitionTask("task", "failed", { runId: "old-run" });
      const old = JSON.parse(await readFile(mainInputPath(f.root, "task", "old-run"), "utf8"));
      await saveAcceptedMainMessage(f.root, "task", { ...old, taskId: "task", runId: "old-run" });
      const reqPath = mainRequestPath(f.root, "task");
      await writeFile(reqPath, "ORIGINAL_OLD_RUN_RETRY");

      await prepareMessageEdit(f.root, "task", f.request, "edited body", "aborted-launch-run");
      const input = {
        ...old,
        prompt: "edited body",
        body: "edited body",
        taskId: "task",
        runId: "aborted-launch-run",
        messageId: randomUUID(),
        submittedAt: Date.now()
      };
      await saveMainInput(mainInputPath(f.root, "task", "aborted-launch-run"), input);
      await saveAcceptedMainMessage(f.root, "task", input);
      await store.transitionTask("task", "running", { runId: "aborted-launch-run" });
      await store.updateTask("task", { activeRunId: "aborted-launch-run", goal: "edited goal" });
      await store.createRun("task", "aborted-launch-run");
      await readyMessageEditTransaction(f.root, "task");

      const txPath = join(f.root, "task", "sessions", "main", "edit-transaction.json");
      const sessionsDir = join(f.root, "task", "sessions", "main");
      const versionsPath = join(sessionsDir, "versions.json");
      const indexUrl = JSON.stringify(pathToFileURL(resolve("dist/src/storage/local-index.js")).href);
      const modUrl = JSON.stringify(
        pathToFileURL(resolve("dist/src/runtime/main-message-edit-transaction.js")).href
      );
      const wsDirUrl = JSON.stringify(
        pathToFileURL(resolve("dist/src/dashboard/workspace-directory.js")).href
      );

      // Interrupt rollback right after the Task record is restored to old-run and the first file is written back.
      const phase1Out = await childProcess(`
        import fsPromises from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        const sessionsDir = ${JSON.stringify(sessionsDir)};
        const versionsPath = ${JSON.stringify(versionsPath)};
        const { readStoredTask } = await import(${indexUrl});
        const storedTask = async () => JSON.parse(await readStoredTask(${JSON.stringify(f.root)}, "task"));
        const txPath = ${JSON.stringify(txPath)};
        const root = ${JSON.stringify(f.root)};
        let taskRestored = false;
        let injectedOnce = false;
        let failSync = true;
        const origRename = fsPromises.rename;
        const origOpen = fsPromises.open;
        fsPromises.rename = async function (src, dst, ...rest) {
          const out = await origRename.call(this, src, dst, ...rest);
          if (!injectedOnce && String(dst) === versionsPath) {
            injectedOnce = true;
            taskRestored = true;
            failSync = true;
          }
          return out;
        };
        fsPromises.open = async function (p, flags, ...rest) {
          const handle = await origOpen.call(this, p, flags, ...rest);
          if (String(p) === sessionsDir && flags === "r") {
            const origSync = handle.sync.bind(handle);
            handle.sync = async () => {
              if (failSync) {
                const err = new Error("EIO: interrupted mid-rollback after the Task record restore");
                err.code = "EIO";
                throw err;
              }
              return origSync();
            };
          }
          return handle;
        };
        syncBuiltinESMExports();
        const { rollbackMessageEditTransaction } = await import(${modUrl});
        const { createWorkspaceDirectory } = await import(${wsDirUrl});
        // Rename makes rolling_back visible, but the first directory sync fails.
        const rollback = () => rollbackMessageEditTransaction(root, "task");
        const { default: assert } = await import("node:assert/strict");
        await assert.rejects(rollback(), { code: "EIO" });
        await assert.rejects(rollback(), { code: "EIO" });
        assert.equal(taskRestored, false);
        assert.equal((await storedTask()).activeRunId, "aborted-launch-run");
        failSync = false;
        let rollbackErr = null;
        try {
          await rollbackMessageEditTransaction(root, "task");
        } catch (err) {
          rollbackErr = err.code ?? err.message;
        }
        const txAfterInterrupt = JSON.parse(await fsPromises.readFile(txPath, "utf8"));
        const taskAfterInterrupt = await storedTask();
        let sameProcessLocated = null;
        if (${JSON.stringify(mode)} === "same-process") {
          failSync = false;
          const directory = createWorkspaceDirectory(root, root + "/global/workspaces.json", () => undefined);
          sameProcessLocated = (await directory.locateTask("task")).task;
        }
        console.log(JSON.stringify({
          taskRestored,
          rollbackErr,
          txPhase: txAfterInterrupt.phase,
          activeRunAfterInterrupt: taskAfterInterrupt.activeRunId,
          sameProcessLocated
        }));
      `);
      const p1 = JSON.parse(phase1Out.trim());
      assert.equal(p1.taskRestored, true);
      assert.equal(p1.rollbackErr, "EIO");
      assert.equal(p1.txPhase, "rolling_back");
      assert.equal(p1.activeRunAfterInterrupt, "old-run");

      if (mode === "restart") {
        const restartOut = await childProcess(`
          const { createWorkspaceDirectory } = await import(${wsDirUrl});
          const root = ${JSON.stringify(f.root)};
          const directory = createWorkspaceDirectory(root, root + "/global/workspaces.json", () => undefined);
          console.log(JSON.stringify((await directory.locateTask("task")).task));
        `);
        const located = JSON.parse(restartOut.trim());
        assert.equal(located.activeRunId, "old-run");
        assert.equal(located.status, "failed");
      } else {
        assert.equal(p1.sameProcessLocated.activeRunId, "old-run");
        assert.equal(p1.sameProcessLocated.status, "failed");
      }

      await assert.rejects(readFile(txPath), { code: "ENOENT" });
      assert.equal(await readFile(reqPath, "utf8"), "ORIGINAL_OLD_RUN_RETRY");
      assert.equal(
        (await latestEditableMessage(f.root, "task", "old-run")).target.messageId,
        f.request.messageId
      );
    });
  }
});
