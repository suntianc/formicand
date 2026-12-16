import {
  DIRECTORY_MARKER,
  WORK_MARKER,
  workHistory,
  workSourceText
} from "../dist/src/runtime/session-work.js";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { startDashboard } from "./dashboard-fixture.mjs";
import { readFixtureRequestBody } from "./http-request-body-fixture.mjs";
import { protocolStream } from "./model-protocol-fixture.mjs";
import { listenOnLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
const git = async (cwd, ...args) => (await promisify(execFile)("git", args, { cwd })).stdout.trim();
const askTool = (name, args, usage) => ({ name, arguments: args, usage });
const file = "page-size.txt";
const sharedRequest = "全程不要推送、别动 config.json。";
const sharedNote = "Session-wide limit: local testing only.";
const original = "只测 SQLite，暂不提交。试改分页文件 page-size.txt 为每页 8 条，下一步请核对列表预览。";
const revision = "更正，8 条作废，先改到 9 条。另加一项限制，导出列顺序必须保持原样。";
const commands = {
  read: askTool("read", { path: file }),
  open: askTool("project_preview", { action: "direct" }),
  initial: askTool("load_skill", { name: "requirement-delivery", mode: "preview" }),
  preview: askTool("project_preview", { action: "preview_direct", checks: [] })
};
const msg = (body) => JSON.stringify(body.messages);
const tools = (body) => body.tools.map((t) => t.function.name).filter((n) => n.startsWith("project_"));
const check = (body) => ({
  revision: msg(body).includes(revision),
  initialQuote: msg(body).includes(original),
  constraint: msg(body).includes("只测 SQLite，暂不提交"),
  shared: msg(body).includes(sharedRequest) && msg(body).includes(sharedNote),
  next: msg(body).includes("核对列表预览"),
  handoff: msg(body).includes("Context window handoff"),
  projectTools: tools(body),
  hasAgentManager: body.tools.some((tool) => tool.function.name === "manage_agent"),
  currentGoal: msg(body).includes("改为 6 条")
});
for (const strategy of ["manual", "threshold", "overflow", "offline", "revised20"]) {
  test("Direct draft with " + strategy + " handoff", { timeout: 125000 }, async (t) => {
    const offline = strategy === "offline";
    const queue = [],
      requests = [],
      problems = [];
    let summaries = 0,
      mode = "init";
    const provider = createServer(async (req, res) => {
      try {
        if (req.method !== "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ data: [{ id: "hybrid-fixture" }] }));
        }
        const body = JSON.parse(await readFixtureRequestBody(req));
        let action;
        if (!body.tools?.length) {
          summaries++;
          action = { text: "<summary>Some previous work took place.</summary>" };
        } else {
          requests.push(body);
          if (!queue.length) problems.push("unexpected model request at " + mode);
          const step = queue.shift();
          action = (typeof step === "function" ? step(body) : step) ?? { text: "Closed." };
        }
        if (action.error) {
          res.writeHead(400, { "content-type": "application/json" });
          return res.end(JSON.stringify(action));
        }
        const usage = action.usage ?? 1000;
        const chunk = {
          id: "usage",
          object: "chat.completion.chunk",
          choices: [],
          usage: { prompt_tokens: usage, completion_tokens: 10, total_tokens: usage + 10 }
        };
        const text = protocolStream("openai-completions", {
          ...action,
          callId: "lab_" + requests.length
        }).replace("data: [DONE]", "data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(text);
      } catch (error) {
        problems.push(error.message);
        res.writeHead(500);
        res.end();
      }
    });
    const port = await listenOnLocalHttpPort(provider);
    t.after(async () => {
      provider.closeAllConnections();
      await new Promise((done) => provider.close(done));
    });
    const dashboard = await startDashboard({
      modelEndpoint: "http://127.0.0.1:" + port,
      model: "hybrid-fixture",
      defaultProject: false,
      config: { api: "openai-completions", contextWindow: 64000, ...(offline && { mainIdleTimeoutMs: 2000 }) }
    });
    t.after(() => dashboard.stop());
    const api = async (path, args) => {
      const r = await fixtureFetch(
        dashboard.base + path,
        args === undefined
          ? undefined
          : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) }
      );
      const payload = await r.text();
      assert(r.ok, "http " + r.status + " " + path + " " + payload.slice(0, 260));
      return JSON.parse(payload);
    };
    const project = join(dashboard.root, "sample"),
      id = "hybrid-lab";
    await mkdir(join(dashboard.root, "pi"), { recursive: true });
    await writeFile(
      join(dashboard.root, "pi", "settings.json"),
      JSON.stringify({
        retry: { enabled: false },
        compaction: { enabled: true, reserveTokens: 8000, keepRecentTokens: 1 }
      })
    );
    await mkdir(project);
    await writeFile(join(project, file), "10");
    await git(project, "init", "-qb", "main");
    await git(project, "config", "user.name", "Lab");
    await git(project, "config", "user.email", "lab@example.invalid");
    await git(project, "add", file);
    await git(project, "commit", "-qm", "sample base");
    const base = await git(project, "rev-parse", "HEAD");
    const {
      project: { projectId }
    } = await api("/api/projects", { projectName: "Sample", projectDirectory: project });
    await api("/api/tasks", { taskId: id, goal: "test", projectId });
    const path = "/api/tasks/" + id;
    const cwd = async () =>
      (await api(path + "/developments", { action: "context_handoff", directoryOnly: true })).directory;
    const turn = async (label, prompt, ...steps) => {
      mode = label;
      const start = requests.length;
      queue.push(...steps, { text: "Acknowledged." });
      await api(path + "/run", { prompt });
      let details;
      for (let i = 0; i < 800; i++) {
        await sleep(80);
        details = await api(path);
        if (!details.runtime.active && details.task.status !== "running") break;
      }
      assert.equal(details.task.status, "completed", label + " / " + details.task.status + " / " + problems);
      assert.equal(queue.length, 0, label + " / unconsumed steps");
      assert.deepEqual(problems, []);
      const selection = requests.slice(start);
      return { first: check(selection[0]), last: check(selection.at(-1)) };
    };
    await turn(
      "before draft",
      sharedRequest,
      askTool("session_notes", { action: "append", text: sharedNote })
    );
    const opened = await turn(
      "open",
      original,
      commands.initial,
      commands.open,
      askTool("enable_tools", { groups: ["agents"] }),
      askTool("write", { path: file, content: "8" })
    );
    assert.ok(opened.last.hasAgentManager);
    const revised = strategy === "revised20";
    const a = await cwd();
    assert(a && a !== project);
    assert.equal(await readFile(join(a, file), "utf8"), "8");
    if (revised) {
      await turn("revision", revision, askTool("write", { path: file, content: "9" }));
      assert.equal(await readFile(join(a, file), "utf8"), "9");
    }
    for (const i of [1, 2])
      await turn("padding-" + i, "这是本次排查的附录 " + i + "，只供参考，请保持草稿。" + "L".repeat(31500));
    const twenty = Array.from({ length: 20 }, () => askTool("read", { path: file }, 57000));
    const routes = {
      revised20: twenty,
      offline: [],
      manual: [
        askTool("session_notes", { action: "append", text: "只测 SQLite，暂不提交。待核对列表预览。" }),
        askTool("clear_context", { action: "window", reason: "Diagnostic finished." })
      ],
      threshold: [askTool("read", { path: file }, 57000)],
      overflow: [{ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }]
    };
    if (offline) {
      for (let i = 0; i < 200 && (await api(path)).runtime.mainRunning; i++) await sleep(50);
      assert.equal((await api(path)).runtime.mainRunning, false);
      await api(path + "/action", { action: "compact" });
      assert.equal((await api(path)).contextWindows.length, 1);
    }
    const crossing = await turn("cross", "继续当前工作，看看草稿。", ...routes[strategy]);
    const readOnly = await turn("question", "先只解释为什么之前是 10 条，别改。");
    const afterQuestion = await readFile(join(a, file), "utf8");
    let previewRequested = false;
    let afterWrite;
    const resume = await turn(
      "resume",
      "接着改为 6 条，给我看预览。",
      strategy === "threshold"
        ? askTool("bash", { command: "node -e \"require('node:fs').writeFileSync('page-size.txt','6')\"" })
        : askTool("write", { path: file, content: "6" }),
      (body) => {
        afterWrite = check(body);
        if (tools(body).includes("project_preview")) {
          previewRequested = true;
          return commands.preview;
        }
        return commands.read;
      }
    );
    const b = await cwd();
    const folder = join(dashboard.workspaceRoot, id, "sessions", "main", "pi");
    const entries = (
      await Promise.all(
        (await readdir(folder))
          .filter((f) => f.endsWith(".jsonl"))
          .map(async (f) => (await readFile(join(folder, f), "utf8")).trim().split("\n").map(JSON.parse))
      )
    ).flat();
    const windows = entries.filter((e) => e.type === "compaction");
    const errors = entries.filter((e) => e.message?.role === "toolResult" && e.message.isError);
    const preview = entries
      .filter(
        (e) => e.message?.toolName === "project_preview" && e.message?.details?.direct?.patch?.includes(file)
      )
      .at(-1);
    const initialEntry = entries.find(
      (e) => e.message?.role === "user" && JSON.stringify(e).includes(original)
    );
    assert.equal(a, b);
    assert.equal(afterQuestion, revised ? "9" : "8");
    assert.equal(await readFile(join(b, file), "utf8"), "6");
    assert.equal(await git(project, "status", "--porcelain"), "");
    assert.equal(await git(project, "rev-parse", "HEAD"), base);
    assert.equal(await git(a, "rev-parse", "HEAD"), base);
    assert.equal((await api(path + "/developments")).developments.length, 0);
    assert.deepEqual(
      errors.map((e) => e.message.toolName),
      []
    );
    assert.deepEqual(
      windows.map((e) => e.details?.reason),
      revised ? Array(20).fill("threshold") : [offline ? "manual" : strategy]
    );
    assert.equal(summaries, revised ? 20 : strategy === "overflow" ? 0 : 1);
    assert.ok(initialEntry);
    for (const { summary } of windows) {
      assert.ok(summary.length <= (strategy === "overflow" ? 6000 : 60000));
      assert.ok(summary.includes("Draft source entry " + initialEntry.id));
      assert.ok(summary.includes(original));
      assert.ok(summary.includes(sharedRequest), "keep the user request made before opening the draft");
      assert.ok(summary.includes(sharedNote), "keep the session notes alongside the draft");
      if (revised) assert.ok(summary.includes(revision));
    }
    assert.ok(
      crossing.last.handoff && crossing.last.initialQuote && crossing.last.constraint && crossing.last.next
    );
    assert.ok(crossing.last.shared);
    if (!offline) assert.ok(crossing.first.hasAgentManager, "temporary tools survive follow-up turns");
    assert.ok(!crossing.last.hasAgentManager, "temporary tools are reselected on handoff");
    assert.deepEqual(crossing.last.projectTools, ["project_preview"]);
    assert.ok(resume.first.currentGoal && resume.first.constraint);
    if (revised) assert.ok(resume.first.revision);
    assert.deepEqual(readOnly.first.projectTools, ["project_preview"]);
    assert.deepEqual(resume.first.projectTools, ["project_preview"]);
    assert.deepEqual(afterWrite.projectTools, ["project_preview"]);
    assert.ok(previewRequested);
    assert.ok(preview?.message.details.direct.patch.includes("+6"));
  });
}

test("A late result for an explicitly assigned development follows its promoted draft across selection changes", () => {
  const entries = [];
  const select = (current) =>
    entries.push({ type: "custom", customType: DIRECTORY_MARKER, data: { taskId: "task", current } });
  const status = (version, refs) =>
    entries.push({
      type: "custom",
      customType: WORK_MARKER,
      data: { taskId: "task", workId: "draft:alpha", state: "files " + version, version, refs }
    });
  const alpha = { developmentId: "dev", originDraftId: "alpha" };
  entries.push({ type: "message", id: "first", message: { role: "user", content: "never merge" } });
  select({ draftId: "alpha" });
  status("v1", ["check-123"]);
  select(alpha);
  entries.push({ type: "message", id: "other", message: { role: "user", content: "separate edit" } });
  select({ draftId: "bravo" });
  entries.push({
    type: "message",
    id: "dispatch",
    message: {
      role: "toolResult",
      toolName: "call_subagent",
      details: { callId: "call", developmentId: "dev" }
    }
  });
  entries.push({
    type: "custom_message",
    id: "done",
    customType: "formicand-callback",
    details: { callId: "call", developmentId: "dev", status: "succeeded" }
  });
  const b = workHistory(entries, "task");
  assert.equal(b.delegations.get("call"), "draft:alpha");
  assert.doesNotMatch(b.evidence, /succeeded|check-123/);
  entries.push({ type: "message", id: "back", message: { role: "user", content: "return" } });
  select(alpha);
  assert.match(workHistory(entries, "task").evidence, /check-123/);
  status("v2", []);
  const a = workHistory(entries, "task");
  assert.match(a.evidence, /call succeeded entry done/);
  assert.doesNotMatch(a.evidence, /check-123/);
  assert.deepEqual(
    a.sources.map((s) => s.id),
    ["first", "back"]
  );
});

test("Whole user corrections take precedence over repeated shell observations and compacted summaries", () => {
  const entries = [];
  const request = (id, content) => entries.push({ type: "message", id, message: { role: "user", content } });
  request("first", original);
  entries.push({
    type: "custom",
    customType: DIRECTORY_MARKER,
    data: { taskId: "task", current: { draftId: "alpha" } }
  });
  request("change", revision);
  entries.push({ type: "message", message: { role: "toolResult", toolName: "edit" } });
  for (let n = 0; n < 90; n++) {
    request("q" + n, "只看进度，不要修改。");
    entries.push({
      type: "custom",
      customType: WORK_MARKER,
      data: { taskId: "task", workId: "draft:alpha", state: "status", version: "v2", refs: ["bash " + n] }
    });
  }
  entries.push({ type: "compaction", summary: "Old plan would publish." });
  request("last", "只核对当前值。");
  const history = workHistory(entries, "task");
  const short = workSourceText(history, 500);
  assert.ok(short.length <= 500);
  assert.ok(short.includes(original) && short.includes(revision) && short.includes("只核对当前值"));
  assert.doesNotMatch(short, /publish/);
});
