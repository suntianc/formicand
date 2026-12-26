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
  assert.equal(summary.summary, "4 行");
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
