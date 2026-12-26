import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { presentToolCall } from "../web/assets/tool-presentation.js";
import { toolDetailsBody } from "../web/assets/ui/tool-details.js";
import { toolLabel } from "../scripts/browser-handoff/extension/tool-labels.js";

const text = (text, details) => ({ content: [{ type: "text", text }], details });
const json = (data) => text(JSON.stringify(data), data);

function view(name, args, result, options = {}) {
  const call = { name, arguments: args, rawResult: result, completed: true, ...options };
  const summary = presentToolCall(call, { includeDetails: false });
  const presentation = presentToolCall(call);
  assert.equal(summary.hasDetails, presentation.hasDetails);
  assert.deepEqual(summary.detailSections, []);
  const read = (expanded = [], raw = false) => {
    const body = toolDetailsBody(presentation, { state: "inline" }, { raw, expanded: new Set(expanded) });
    return parseHTML(`<main>${body}</main>`).document.querySelector("main");
  };
  return { summary, read };
}

test("table previews keep five rows, show a lone extra row and never duplicate the JSON result", () => {
  const table = (n) =>
    view(
      "mcp__tracker__list_issues",
      { label: "导出" },
      json({
        issues: Array.from({ length: n }, (_, i) => ({
          id: "internal-id",
          number: i + 1,
          title: "<b>issue " + (i + 1) + "</b>",
          open: false
        }))
      })
    );
  const { summary, read } = table(30);
  assert.equal(summary.title, "tracker · list_issues");
  assert.equal(summary.summary, "30 项");
  const body = read();
  assert.equal(body.querySelectorAll("tbody tr").length, 5);
  assert.equal(body.querySelectorAll("th").length, 3);
  assert.equal(body.querySelectorAll("b").length, 0);
  assert.match(body.textContent, /<b>issue 1<\/b>false/);
  assert.doesNotMatch(body.textContent, /issue 6|internal-id|details/);
  assert.equal(read([0]).querySelectorAll("tbody tr").length, 30);
  assert.match(read([], true).textContent, /internal-id/);
  assert.equal(table(6).read().querySelectorAll("tbody tr").length, 6);
  assert.equal(table(6).read().querySelectorAll("button").length, 0);
});

test("legacy records, structured fields and a long article remain usable without details", () => {
  const data = {
    number: 482,
    labels: ["bug", "导出"],
    url: "https://example.org/a",
    unsafe: "javascript:alert(1)"
  };
  const { read } = view("new_tool", { title: "问题" }, text(JSON.stringify(data)));
  assert.equal(read().querySelectorAll("a").length, 1);
  assert.match(read().textContent, /bug、导出/);
  assert.equal(read().textContent.split("482").length, 2);
  const doc = view("other", {}, text("## Title\n\n" + "word ".repeat(2000) + "ending"));
  assert.equal(doc.read().querySelector("h2").textContent, "Title");
  assert.doesNotMatch(doc.read().textContent, /ending/);
  assert.match(doc.read([0]).textContent, /ending/);
  for (const output of [false, 0, "legacy plain text", ["one", "two"], { answer: 42 }, text("invalid {")]) {
    const { summary, read } = view("custom", {}, output);
    assert.equal(summary.hasDetails, true);
    assert.ok(read().textContent.trim());
  }
});

test("numbers, offsets and literal JSON survive file previews and the raw view", () => {
  const body = '{\n  "content": "literal",\n  "foo": 2\n}\n';
  const { summary, read } = view("read", { path: "demo.json", offset: 101 }, text(body));
  assert.equal(summary.title, "读取文件");
  assert.equal(summary.summary, "101–104 行");
  assert.equal(read().querySelector(".tool-line i").textContent, "101");
  assert.equal(
    read().querySelectorAll(".tool-line")[1].querySelector("code").textContent,
    '  "content": "literal",'
  );
  assert.equal(
    JSON.parse(read([], true).querySelector('[data-reading-key="返回结果"]').textContent).content[0].text,
    body
  );
  const list = (length) =>
    view(
      "browse_workspace",
      { mode: "tree" },
      json({ entries: Array.from({ length }, (_, i) => ({ path: "file" + i })) })
    );
  assert.equal(list(7).read().querySelectorAll("li").length, 7);
  assert.equal(list(8).read().querySelectorAll("li").length, 6);
  const sheet = view(
    "read_attachment",
    { id: "up" },
    json({ file: { name: "data.xlsx" }, text: "[工作表 A]\n[行 1] name\tcount\n[行 2] first\t12" })
  );
  assert.equal(sheet.read().querySelector("td").textContent, "first");
  assert.equal(sheet.read().querySelector("th").textContent, "name");
});

test("file changes keep fourteen whole rows and defer the remaining DOM", () => {
  const patch = [
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,1 +1,28 @@",
    "-old",
    ...Array.from({ length: 28 }, (_, i) => "+line " + i)
  ].join("\n");
  const { summary, read } = view("edit", { path: "a.ts" }, text("edited", { patch }));
  assert.equal(summary.summary, "+28 −1");
  assert.equal(read().querySelectorAll(".diff-row").length, 14);
  assert.doesNotMatch(read().innerHTML, /line 12|line 27|edited/);
  assert.equal(read([0]).querySelectorAll(".diff-row").length, 30);
  assert.match(read([0]).textContent, /line 27/);
});

test("job progress and simple failures stay on the row; new tool names are bilingual", () => {
  const running = view(
    "check_job",
    {},
    json({
      jobId: "job",
      command: "npm run dev -- --port 5000",
      state: "running",
      elapsedMs: 192000,
      tail: "ok"
    })
  );
  assert.equal(running.summary.status, "running");
  assert.equal(running.summary.summary, "已运行 3 分 12 秒");
  assert.equal(running.summary.subject, "npm run dev");
  assert.equal(running.read().querySelector(".terminal-line").textContent, "ok");
  const missing = view("read", { path: "missing" }, text("ENOENT: no such file or directory"), {
    isError: true
  });
  assert.equal(missing.summary.failureReason, "文件不存在");
  assert.equal(missing.summary.hasDetails, false);
  assert.match(missing.read([], true).textContent, /ENOENT/);
  for (const name of [
    "ask_main",
    "powershell",
    "computer_wait",
    "browser_open",
    "project_ledger",
    "read",
    "memory",
    "read_image",
    "dispatch_job"
  ]) {
    assert.match(toolLabel(name, "zh-CN"), /\p{Script=Han}/u);
    assert.match(toolLabel(name, "en"), /^[A-Z][^\p{Script=Han}]+$/u);
  }
});

test("grep groups by path, bounds each group, and treats matches as text rather than a pattern or markup", () => {
  const files = ["src/a.ts", "test/b.ts", "C:\\work\\c.ts"];
  const matches = files.flatMap((path) =>
    [1, 2, 3, 4].map((line) => ({ path, line, text: "foo (.*) <img>" }))
  );
  const calls = [
    view("grep", { pattern: "(.*)" }, text(matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n"))),
    view("browse_workspace", { mode: "search", query: "(.*)" }, json({ matches }))
  ];
  for (const { summary, read } of calls) {
    assert.equal(summary.summary, "3 个文件 12 处");
    const preview = read();
    assert.equal(preview.querySelectorAll(".tool-hit").length, 2);
    assert.equal(preview.querySelectorAll("mark").length, 6);
    assert.equal(preview.querySelector("mark").textContent, "(.*)");
    assert.equal(preview.querySelectorAll("img").length, 0);
    assert.doesNotMatch(preview.innerHTML, /c\.ts/);
    assert.match(preview.textContent, /展开其余 6 处/);
    const full = read([0]);
    assert.equal(full.querySelectorAll(".tool-line").length, 12);
    assert.match(full.textContent, /c\.ts/);
  }
  const none = view("grep", { pattern: "none" }, text("No matches found"));
  assert.equal(none.summary.summary, "没有结果");
  assert.equal(none.summary.hasDetails, false);
});

test("web sources link only to web addresses, with four visible and a fifth kept when it is the last", () => {
  const sources = Array.from({ length: 7 }, (_, i) => ({
    url: "https://example.test/" + i,
    title: "report " + i,
    snippet: "short"
  }));
  sources[1].url = "javascript:alert(0)";
  sources[2].url = "https://user@example.test/ignored";
  const { read, summary } = view("search", { query: "reports" }, json({ sources }));
  assert.equal(summary.summary, "7 个来源");
  assert.equal(read().querySelectorAll("li").length, 4);
  assert.equal(read().querySelectorAll("a").length, 2);
  assert.equal(read([0]).querySelectorAll("li").length, 7);
  assert.doesNotMatch(read().textContent, /report 4/);
  assert.equal(
    view("search", {}, json({ sources: sources.slice(0, 5) }))
      .read()
      .querySelectorAll("li").length,
    5
  );
  const page = view(
    "visit",
    { url: "https://example.test" },
    text("first\n\n**second**", { url: sources[0].url, title: "Report" })
  );
  assert.equal(page.summary.subject, "Report");
  assert.equal(page.read().querySelector("strong").textContent, "second");
  assert.equal(page.read().querySelector("a").getAttribute("href"), sources[0].url);
});

test("unfinished and failed collaborators precede completed work without changing the raw order", () => {
  const agents = Array.from({ length: 8 }, (_, i) => ({
    name: "agent " + i,
    status: i === 6 ? "timed_out" : i === 7 ? "running" : "succeeded",
    agentId: "subagent_" + (i + 1)
  }));
  const team = view("get_subagent_status", {}, json({ agents }));
  assert.equal(team.summary.subject, "1 个进行中 · 1 个失败 · 6 个完成");
  const preview = team.read();
  assert.deepEqual(
    [...preview.querySelectorAll("b")].map((b) => b.textContent),
    ["agent 7", "agent 6", "agent 0", "agent 1"]
  );
  assert.equal(team.read([0]).querySelectorAll("li").length, 8);
  assert.equal(
    JSON.parse(team.read([], true).querySelector('[data-reading-key="返回结果"]').textContent).details
      .agents[0].name,
    "agent 0"
  );
  const wait = view(
    "wait_for_subagents",
    {},
    json({ pending: ["one"], calls: [{ callId: "one", name: "Messor", status: "leased", task: "review" }] })
  );
  assert.equal(wait.summary.subject, "Messor 仍在进行");
  assert.equal(wait.summary.status, "waiting");
  assert.doesNotMatch(wait.read().textContent, /callId|pending/);
  const sent = view(
    "send_subagent_message",
    { message: "Check the file" },
    json({ agentId: "subagent_3", callId: "one", status: "queued" })
  );
  assert.equal(sent.summary.subject, "发给 Messor");
  assert.match(sent.read().textContent, /Check the file/);
});

test("project, notes, computer and Queen records keep user content and hide identifiers", () => {
  const lookup = view(
    "project_read",
    { action: "lookup", request: "fix CSV" },
    json({ lookup: { candidates: [{ title: "Export", matched: ["CSV"] }] } })
  );
  assert.equal(lookup.summary.summary, "1 个可能相关");
  assert.match(lookup.read().textContent, /Export/);
  const notes = view(
    "session_notes",
    { action: "append", text: "Title\n\n- use local time" },
    text("Saved session notes.")
  );
  assert.equal(notes.summary.subject, "Title");
  assert.equal(notes.read().querySelector("li").textContent, "use local time");
  const script = view(
    "cua_script",
    { code: "await tab.wait()" },
    json({
      calls: [
        { operation: "open", status: "completed" },
        { operation: "wait", status: "failed" }
      ],
      error: "time ran out",
      errorCode: "wait_timeout"
    }),
    { failed: true }
  );
  assert.equal(script.summary.subject, "2 步，第 2 步没有完成");
  assert.match(script.read().textContent, /time ran out/);
  assert.match(script.read().textContent, /tab\.wait/);
  const jobs = view(
    "read_jobs",
    {},
    text(
      JSON.stringify({
        jobs: [
          { id: "job-123", state: "working", computerName: "Studio", title: "Export" },
          { state: "done", title: "Import" }
        ]
      })
    )
  );
  assert.equal(jobs.summary.subject, "1 个进行中");
  assert.match(jobs.read().textContent, /Studio/);
  assert.doesNotMatch(jobs.read().textContent, /job-123/);
  for (const [name, args, data] of [
    ["finish_task", { summary: "Done" }, { completed: true }],
    ["clear_context", { action: "inspect" }, { context: { used: 124000, capacity: 200000 } }],
    ["grant_capabilities", { projectWrite: false }, { ok: true }],
    ["enable_tools", { groups: ["images"] }, { groups: { images: { enabled: true } } }],
    ["project_development", { action: "request_merge" }, { pending: true }],
    ["computer_act", { action: { type: "key", keys: ["Meta", "s"] } }, { completed: true }]
  ]) {
    const row = view(name, args, json(data));
    assert.equal(row.summary.hasDetails, false, name);
    assert.ok(row.summary.subject);
    assert.ok(row.read([], true).textContent.includes("参数"));
  }
});

test("tool pictures keep captions and an ordinal, never tool-supplied URLs or binary strings", () => {
  const image = { type: "image", mimeType: "image/png", data: "sensitive pixels" };
  const entries = Array.from({ length: 9 }, (_, i) => ({
    path: "/user/secret/slide-" + i + ".png",
    width: 640,
    height: 400
  }));
  const ids = { id: "img-1|<item>", runId: "r2" };
  const gallery = view(
    "read_images",
    { images: entries },
    { content: entries.map(() => image), details: { images: entries } },
    ids
  );
  assert.equal(gallery.summary.subject, "slide-0.png 等 9 张");
  assert.equal(gallery.read().querySelectorAll("img").length, 6);
  assert.equal(gallery.read([0]).querySelectorAll("img").length, 9);
  assert.doesNotMatch(gallery.read().innerHTML, /secret|sensitive pixels|data:image| src=/);
  assert.equal(gallery.read().querySelector("figcaption").textContent, "slide-0.png · 640 × 400");
  assert.equal(
    gallery.read().querySelectorAll("img")[1].dataset.toolImage,
    "runId=r2&callId=img-1%7C%3Citem%3E&index=1"
  );
  const plain = view(
    "read",
    { path: "steps.png" },
    { content: [{ type: "text", text: "Read image file steps.png [image/png]" }, image] },
    ids
  );
  assert.equal(plain.summary.title, "查看图片");
  assert.equal(plain.read().querySelectorAll("img").length, 1);
  assert.doesNotMatch(plain.read().textContent, /Read image file/);
  assert.doesNotMatch(plain.read([], true).textContent, /sensitive pixels/);
  const older = view(
    "read_image",
    { path: "old.png" },
    { content: [{ type: "image", mimeType: "image/png" }] }
  );
  assert.match(older.read().textContent, /无法显示这张图片.*old.png/);
  assert.equal(older.read().querySelector("img"), null);
  const browser = (url) =>
    view(
      "browser_handoff",
      { operation: "screenshot" },
      { content: [image], details: { url, title: "Reports", width: 1280, height: 960 } },
      ids
    ).read();
  const page = browser("https://example.test/reports?q=2");
  assert.equal(page.querySelector("figcaption a").href, "https://example.test/reports?q=2");
  assert.equal(page.querySelector(".tool-link"), null);
  assert.equal(page.querySelector("figcaption").textContent, "example.test/reports · 1280 × 960");
  assert.equal(browser("https://user:pass@example.test/reports").querySelector("a"), null);
  const mixed = view(
    "mcp__chart__export",
    {},
    { content: [image, { type: "text", text: "Chart generated." }] },
    ids
  );
  assert.match(mixed.read().textContent, /Chart generated/);
  assert.equal(mixed.read().querySelectorAll("img").length, 1);
});
