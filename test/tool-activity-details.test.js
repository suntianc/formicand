import { test } from "node:test";
import assert from "node:assert/strict";
import { activityRecord } from "../dist/agent/brain/activity.js";
import { viewRuntimeEvent } from "../dist/src/runtime/conversation-history.js";
import { createProjectDevelopmentTool } from "../dist/src/runtime/project-development-tool.js";
import { buildLiveActivity } from "../web/assets/activity.js";
import { presentToolCall } from "../web/assets/tool-presentation.js";
import english from "../web/assets/ui/language-en.js";

const text = (text, details) => ({ content: [{ type: "text", text }], details });
const json = (data) => text(JSON.stringify(data), data);
const lines = (size, prefix = "export const value") =>
  Array.from({ length: size }, (_, i) => `${prefix}${i + 1} = ${i + 1};`).join("\n");

function events(toolName, args, result, isError = false) {
  const call = { toolName, toolCallId: "call-1" };
  return [
    { ...call, type: "tool_execution_start", args },
    { ...call, type: "tool_execution_end", result, isError }
  ];
}

function project(records, includeDetails = true) {
  const [turn] = buildLiveActivity(records);
  return presentToolCall(turn.calls[0], { includeDetails });
}

function maestro(...args) {
  const records = events(...args);
  const history = records.map((payload) => viewRuntimeEvent({ type: "runtime_event", payload }));
  return { title: project(history, false), opened: project(records) };
}

function queen(...args) {
  // Round-trip what Queen actually keeps, not a preassembled display record.
  const kept = events(...args).map((event) => activityRecord(event).record);
  const stored = JSON.stringify(kept);
  const history = JSON.parse(stored);
  return { title: project(history, false), opened: project(history), stored };
}

const notes = (opened) => opened.detailSections.filter((s) => s.kind === "note").map((s) => s.text);
const section = (opened, kind) => opened.detailSections.find((s) => s.kind === kind);

test("Pi read counts and copies the selected range, with a separate continuation note and untouched raw result", () => {
  const body = lines(200);
  for (const trailer of [
    "[46 more lines in file. Use offset=210 to continue.]",
    "[Showing lines 10-209 of 255. Use offset=210 to continue.]",
    "[Showing lines 10-209 of 255 (50.0KB limit). Use offset=210 to continue.]"
  ]) {
    const result = text(body + "\n\n" + trailer);
    const { title, opened } = maestro("read", { path: "src/export.ts", offset: 10 }, result);
    assert.equal(title.summary, "10–209 行");
    assert.equal(opened.summary, title.summary);
    assert.deepEqual(section(opened, "code"), { kind: "code", start: 10, path: "src/export.ts", text: body });
    assert.deepEqual(notes(opened), ["后面还有 46 行"]);
    assert.deepEqual(JSON.parse(opened.rawSections.at(-1).text), JSON.parse(JSON.stringify(result)));
  }
  const file = (value, offset, details) =>
    maestro("read", { path: "a", offset }, text(value, details)).opened;
  assert.equal(file(lines(66) + "\n").summary, "66 行");
  assert.equal(file("a\nb", 8).summary, "8–9 行");
  assert.deepEqual(notes(file("a\nb", 8)), []);
  assert.deepEqual(notes(file("a\nb", 1, { truncation: { truncated: true } })), ["后面还有内容"]);
  const unknown = file("a\nb\n\n[Showing lines 10-11. Use offset=12 to continue.]", 10);
  assert.equal(unknown.summary, "10–11 行");
  assert.deepEqual(notes(unknown), ["后面还有内容"]);
  const two = file("a\nb\n\n[1 more lines in file. Use offset=3 to continue.]");
  assert.equal(two.summary, "1–2 行");
  assert.deepEqual(notes(two), ["后面还有 1 行"]);
});

test("Pi trailers must match the final notice, never a line of source, a command or the text being written", () => {
  const sample = "a\n\n[46 more lines in file. Use offset=2 to continue.]";
  for (const source of [
    sample + "\nmore code",
    sample + "\n",
    sample.replace("\n\n", "\n"),
    sample.replace("continue.", "continue!"),
    "a\n\n[Showing lines 1-7 of 53. Use offset=8 to continue.]"
  ]) {
    const { opened } = maestro("read", { path: "a" }, text(source));
    assert.equal(section(opened, "code").text, source.replace(/\n$/, ""));
    assert.deepEqual(notes(opened), []);
  }
  assert.equal(section(maestro("bash", { command: "echo" }, text(sample)).opened, "terminal").text, sample);
  assert.equal(
    section(maestro("write", { path: "a", content: sample }, text("ok")).opened, "code").text,
    sample
  );
});

test("Queen keeps full read and write counts before clipping and old cut-off files do not invent counts", () => {
  const source = lines(1000);
  for (const [name, args, result] of [
    ["read", { path: "file.ts" }, text(source)],
    ["write", { path: "file.ts", content: source }, text("ok")]
  ]) {
    const { title, opened, stored } = queen(name, args, result);
    assert.equal(title.summary, "1000 行");
    assert.equal(opened.summary, title.summary);
    assert.ok(section(opened, "code").text.length < 4100);
    assert.deepEqual(notes(opened), ["内容已截断"]);
    assert.ok(stored.length < 5000);
    const old = project(events(name, { path: "file.ts", content: "a\nb…" }, text("a\nb…")));
    assert.equal(old.summary, "");
    assert.match(section(old, "code").text, /b…/);
  }
  const { opened } = queen(
    "read",
    { path: "a", offset: 12 },
    text(source + "\n\n[4 more lines in file. Use offset=1012 to continue.]")
  );
  assert.equal(opened.summary, "12–1011 行");
  assert.deepEqual(notes(opened), ["内容已截断", "后面还有 4 行"]);
});

test("Queen keeps the actual edit diff, full counts and a bounded copy without unrelated details", () => {
  const diff = "-1 before\n+1 after\n 2 context";
  const result = text("Successfully replaced text", { diff, firstChangedLine: 1, extra: "unused" });
  const args = { path: "foo.ts", edits: [{ oldText: "before", newText: "after" }] };
  const { title, opened, stored } = queen("edit", args, result);
  assert.equal(title.summary, "+1 −1");
  assert.equal(section(opened, "diff")?.text, diff);
  assert.doesNotMatch(stored, /unused/);
  const large = queen("edit", args, text("edited", { diff: lines(1000, "+") }));
  assert.equal(large.title.summary, "+1000 −0");
  assert.deepEqual(notes(large.opened), ["内容已截断"]);
  assert.ok(large.stored.length < 5000);
});

test("Queen preserves the end of long commands including the exit code across content parts", () => {
  for (const name of ["bash", "powershell"]) {
    const result = text(lines(1000, "log"));
    result.content.push({ type: "text", text: "Error: missing export\n\nCommand exited with code 7" });
    const { opened, stored } = queen(name, { command: "npm run build" }, result, true);
    const terminal = section(opened, "terminal");
    assert.equal(terminal.exitCode, 7);
    assert.equal(terminal.tail, true);
    assert.match(terminal.text, /log1000 = 1000;\nError: missing export$/);
    assert.deepEqual(notes(opened), ["内容已截断"]);
    assert.ok(stored.length < 5000);
  }
});

test("Queen retains a list of jobs once, including the last one, without large unused fields or pixels", () => {
  const jobs = Array.from({ length: 30 }, (_, i) => ({
    jobId: "job-" + i,
    title: "任务编号" + (100 + i),
    computerName: "Studio",
    projectName: "Export",
    state: i === 29 ? "working" : "done",
    lastReply: "x".repeat(500),
    preview: { type: "image", data: "PRIVATE_PIXELS" }
  }));
  const { title, opened, stored } = queen("read_jobs", {}, json({ jobs }));
  assert.equal(title.subject, "1 个进行中");
  const rows = section(opened, "rows")?.items;
  assert.equal(rows?.length, 30);
  assert.equal(rows.at(-1).title, "任务编号129");
  assert.equal(rows[0].note, "Studio · Export");
  assert.equal(stored.split("任务编号100").length, 2);
  assert.doesNotMatch(stored, /PRIVATE_PIXELS|xxxx/);
  assert.ok(stored.length < 5000);
  const huge = queen(
    "read_jobs",
    {},
    json({ jobs: jobs.map((job) => ({ ...job, title: "x".repeat(10000) })) })
  );
  assert.ok(huge.stored.length < 5500);
  assert.equal(huge.title.subject, "1 个进行中");
  assert.deepEqual(notes(huge.opened), ["内容已截断"]);
});

test("Queen keeps structured search sources and counts without storing the same article twice", () => {
  const sources = Array.from({ length: 10 }, (_, i) => ({
    title: "Reference " + i,
    url: "https://example.org/" + i,
    snippet: "Snippet " + i,
    extra: "unused"
  }));
  const { title, opened, stored } = queen(
    "search",
    { query: "导出" },
    text("Reference 0\nhttps://example.org/0\nSnippet 0", { sources })
  );
  assert.equal(title.summary, "10 个来源");
  const items = section(opened, "rows")?.items;
  assert.equal(items?.length, 10);
  assert.equal(items[0].url, sources[0].url);
  assert.equal(items[0].description, "Snippet 0");
  assert.equal(stored.split("Reference 0").length, 2);
  assert.doesNotMatch(stored, /unused/);
  const large = queen(
    "search",
    { query: "导出" },
    text("result", { sources: sources.map((s) => ({ ...s, snippet: "y".repeat(10000) })) })
  );
  assert.equal(large.title.summary, "10 个来源");
  assert.ok(large.stored.length < 5500);
  assert.deepEqual(notes(large.opened), ["内容已截断"]);
});

test("ls and find limit notices do not add filenames or inflate projected counts", () => {
  for (const [tool, notice] of [
    ["ls", "500 entries limit reached. Use limit=1000 for more"],
    ["find", "1000 results limit reached"],
    ["find", "1000 results limit reached. Use limit=2000 for more, or refine pattern. 50.0KB limit reached"],
    ["ls", "50.0KB limit reached"]
  ]) {
    for (const size of [2, 100]) {
      const entries = Array.from({ length: size }, (_, i) => "src/file-" + i + ".ts");
      const output = entries.join("\n") + "\n\n[" + notice + "]";
      for (const app of [maestro, queen]) {
        const { title, opened } = app(tool, {}, text(output));
        assert.equal(title.summary, size + " 项");
        assert.equal(opened.summary, title.summary);
        assert.deepEqual(
          section(opened, "rows").items.map((row) => row.title),
          entries
        );
        assert.equal(opened.detailSections.at(-1).text, "列表已截断");
        assert.ok(opened.rawSections.at(-1).text.includes(notice));
      }
    }
  }
  const sample = "a\n[1000 results limit reached]\nb";
  assert.equal(maestro("find", {}, text(sample)).title.summary, "3 项");
});

test("every current development action identifies its operation and subject even after projection", () => {
  const dev = {
    requirementTitle: "导出账单",
    developmentId: "dev-1",
    requirementId: "req-a",
    revision: 3,
    status: "active"
  };
  const review = {
    state: "in_review",
    commit: "a1b2c3d456789012345678901234567890abcdef",
    reviewId: "review-1",
    findings: []
  };
  const samples = {
    direct: ["准备临时工作树", { direct: { title: "账单预览", branch: "draft", reused: false } }, "账单预览"],
    preview_direct: [
      "改动预览",
      { direct: { files: ["src/export.ts"], fileCount: 1, checks: [{ exitCode: 0 }] } },
      "src/export.ts"
    ],
    promote_direct: ["转入正式开发", { development: dev }, "导出账单"],
    create: ["登记开发", { development: dev }, "导出账单"],
    get: ["查看开发记录", { development: dev }, "导出账单"],
    query: ["列出开发记录", { developments: [dev] }, "1 项"],
    update: ["更新开发记录", { development: dev }, "导出账单"],
    pause: ["暂停开发", { development: { ...dev, status: "paused" } }, "导出账单"],
    resume: ["恢复开发", { development: dev }, "导出账单"],
    withdraw: ["撤回开发", { development: { ...dev, status: "withdrawn" } }, "导出账单"],
    freeze_candidate: ["冻结候选提交", { review }, "a1b2c3d"],
    attach_reviewer: ["关联 Reviewer", { review: { ...review, reviewer: { callId: "call-2" } } }, "审查中"],
    complete_review: [
      "完成审查",
      { review: { ...review, state: "failed", verdict: { summary: "还缺异常测试" } } },
      "审查未通过"
    ],
    request_merge: [
      "申请合入",
      { pending: true, note: "The checks are running in the background." },
      "合入检查在后台运行"
    ],
    apply_merge: ["执行合入", { merges: [{ state: "merged", targetBranch: "main" }] }, "已合入"]
  };
  const tool = createProjectDevelopmentTool({ dashboardUrl: "http://127.0.0.1", taskId: "fixture" });
  assert.deepEqual(Object.keys(samples).sort(), [...tool.parameters.properties.action.enum].sort());
  for (const [action, [title, output, conclusion]] of Object.entries(samples)) {
    assert.match(english[title], /^[A-Za-z]/, `Missing English title for ${action}`);
    const logged = maestro("project_development", { action }, json({ ...output, next: "x".repeat(750) }));
    for (const view of Object.values(logged)) {
      assert.equal(view.title, title, action);
      assert.ok(
        [view.subject, view.summary].join(" ").includes(conclusion),
        action + " " + view.subject + " " + view.summary
      );
    }
  }
});

test("review and merge conclusions use returned state, never a requested verdict or a successful tool call", () => {
  const review = { state: "failed", reviewer: { verdict: "passed" }, verdict: { summary: "需补充失败场景" } };
  const result = maestro(
    "project_development",
    { action: "complete_review", verdict: "passed" },
    json({ review })
  );
  assert.match([result.opened.subject, result.opened.summary].join(" "), /审查未通过/);
  assert.ok(JSON.stringify(result.opened.detailSections).includes("需补充失败场景"));
  const merge = maestro(
    "project_development",
    { action: "apply_merge" },
    json({ merges: [{ targetBranch: "main", state: "check_failed", failedChecks: ["lint"] }] })
  );
  assert.match([merge.title.subject, merge.title.summary].join(" "), /main/);
  assert.match([merge.title.subject, merge.title.summary].join(" "), /检查未通过/);
});

test("session note titles skip blank lines and Markdown prefixes without altering the note", () => {
  for (const action of ["append", "rewrite"]) {
    for (const first of ["## 进展", "> - 进展", "1. 进展", "* 进展", "- [x] 进展", "进展"]) {
      const content = " \r\n\n  " + first + "\r\n\r\n" + lines(30);
      const { title, opened } = maestro(
        "session_notes",
        { action, text: content },
        json({ length: content.length })
      );
      assert.equal(title.subject, "进展");
      assert.equal(opened.subject, "进展");
      assert.equal(section(opened, "article").text, lines(30));
      assert.equal(JSON.parse(opened.rawSections[0].text).text, content);
    }
    assert.equal(maestro("session_notes", { action, text: "\n## 进展" }, text("ok")).title.subject, "进展");
    assert.equal(
      maestro("session_notes", { action, text: "#123 issue" }, text("ok")).title.subject,
      "#123 issue"
    );
  }
});

test("Queen keeps useful legacy results and compacts long text-only job JSON before clipping", () => {
  const jobs = Array.from({ length: 30 }, (_, i) => ({
    title: "Receipt " + i,
    state: "done",
    detail: "details".repeat(100)
  }));
  const history = queen("read_jobs", {}, text(JSON.stringify({ jobs })));
  assert.equal(history.title.subject, "30 个任务");
  assert.equal(section(history.opened, "rows").items.at(-1).title, "Receipt 29");
  assert.doesNotMatch(history.stored, /detailsdetails/);
  const fallback = queen(
    "legacy",
    {},
    { message: "old result", thumbnail: { type: "image", mimeType: "image/png", data: "HIDDEN_BYTES" } }
  );
  assert.ok(JSON.stringify(fallback.opened.detailSections).includes("old result"));
  assert.doesNotMatch(fallback.stored, /HIDDEN_BYTES/);
});

test("a clipped directory listing never treats half a path or half a limit notice as a file", () => {
  const items = Array.from({ length: 400 }, (_, i) => "item-" + String(i).padStart(3, "0") + "x");
  const notice = "[500 entries limit reached. Use limit=1000 for more]";
  for (const entries of [items.slice(1), [...items, ...items]]) {
    const body = entries.join("\n") + "\n\n" + notice;
    const { title, opened } = queen("ls", {}, text(body));
    assert.equal(title.summary, entries.length + " 项");
    const files = section(opened, "rows").items;
    assert.deepEqual(
      files.map((file) => file.title),
      entries.slice(0, files.length)
    );
    assert.deepEqual(notes(opened), ["列表已截断"]);
  }
  const empty = maestro("ls", {}, text("(empty directory)"));
  assert.equal(empty.title.summary, "没有结果");
  assert.equal(empty.title.hasDetails, false);
});

test("one-line project results project only the conclusion and preserve real explanations on demand", () => {
  const project = (action, output) =>
    maestro("project_development", { action }, json({ ...output, next: "x".repeat(600) }));
  const dev = { requirementTitle: "导出账单", status: "paused" };
  assert.equal(project("pause", { development: dev }).title.hasDetails, false);
  assert.equal(project("pause", { development: { ...dev, reason: "等待规范确认" } }).title.hasDetails, true);
  const goal = "导出发票".repeat(180);
  const update = maestro(
    "project_development",
    { action: "update", goal },
    json({ development: dev, next: "x".repeat(600) })
  );
  assert.equal(update.title.hasDetails, true);
  assert.equal(section(update.opened, "article").text, goal);
  const merge = { state: "merged", targetBranch: "main" };
  assert.equal(project("apply_merge", { merges: [merge] }).title.hasDetails, false);
  assert.equal(
    project("apply_merge", { merges: [{ ...merge, state: "check_failed", failedChecks: ["lint"] }] }).title
      .hasDetails,
    true
  );
  const review = { state: "in_review", commit: "deadbeef", reviewer: { verdict: "changes_requested" } };
  const linked = project("attach_reviewer", { review });
  assert.equal(linked.title.summary, "Reviewer 要求修改");
  assert.equal(linked.opened.summary, linked.title.summary);
  assert.equal(
    project("apply_merge", { merges: [merge, { ...merge, state: "failed" }] }).title.subject,
    "2 项中已合入 1 项"
  );
});
