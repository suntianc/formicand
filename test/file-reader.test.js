import assert from "node:assert/strict";
import { test } from "node:test";
import { projectFilePage } from "../dist/src/workspace/project-file-index.js";
import { createPreviewRequests } from "../web/assets/controllers/preview-requests.js";
import { parseTable, previewTable, renderTable } from "../web/assets/controllers/preview-table.js";

test("project file pages stay inside one folder, search all folders and sort file numbers naturally", () => {
  const files = Array.from({ length: 43 }, (_, index) => `notes/test-${43 - index}.md`);
  files.push(
    "note/other.md",
    "notes/sub/Plan.csv",
    "main.js",
    "notes/unreadable\\name",
    "notes/.git/HEAD",
    "../omitted",
    "notes/.formicand/private"
  );
  const page = projectFilePage(files, "notes", "", 0);
  assert.equal(page.total, 44);
  assert.deepEqual(page.rows[0], { path: "notes/sub", count: 1 });
  assert.equal(page.rows[1].path, "notes/test-1.md");
  assert.equal(page.rows.at(-1).path, "notes/test-29.md");
  const end = projectFilePage(files, "notes", "", page.pageSize);
  assert.equal(end.rows[0].path, "notes/test-30.md");
  assert.equal(end.rows.length, 14);
  assert.deepEqual(projectFilePage(files, "notes", "", 44).rows, []);
  assert.deepEqual(projectFilePage(files, "notes", "", 600).rows, []);
  assert.equal(projectFilePage(files, "note", "SUB/plan", 0).rows[0].path, "notes/sub/Plan.csv");
});

test("CSV and TSV preserve empty fields, escaped quotes, quoted line breaks and literal formulas", () => {
  const { rows } = parseTable('\uFEFFa,b,c\r\n"one,\r\ntwo","""three""",\r\n,=A1,""\r\n', ",");
  assert.deepEqual(rows, [
    ["a", "b", "c"],
    ["one,\r\ntwo", '"three"', ""],
    ["", "=A1", ""]
  ]);
  assert.deepEqual(parseTable("one,\ttwo\t\n\t\t", "\t").rows, [
    ["one,", "two", ""],
    ["", "", ""]
  ]);
  assert.deepEqual(parseTable("", ",").rows, []);
  for (const malformed of ['"unclosed', '"closed"tail', 'a"b'])
    assert.equal(parseTable(malformed, ",").invalid, true);
});

test("table preview escapes markup, draws the first rows at once and caps the number of visible cells", () => {
  const table = previewTable({ content: "a,b\n" + "<img>,&\n".repeat(101) }, "CSV");
  const html = renderTable(table);
  assert.doesNotMatch(html, /<img>/);
  assert.match(html, /&lt;img&gt;/);
  assert.match(html, /&amp;/);
  // One scroll, no pages: the header, the first 100 rows, and a chunk drawn when it nears the view.
  assert.doesNotMatch(html, /data-line-page|上一页/);
  assert.equal(html.match(/<tr>/g).length, 1 + 100 + 1);
  assert.match(html, /<tbody data-chunk="100" data-pending style="--rows:1">/);
  const wide = parseTable("a,b\n" + ",".repeat(128), ",");
  assert.equal(wide.limited, true);
  assert.deepEqual(wide.rows, [["a", "b"]]);
  const dense = previewTable({ content: ("\t".repeat(127) + "\n").repeat(4000) }, "TSV");
  assert.equal(dense.limited, true);
  assert.ok(dense.rows.length * dense.columns <= 150000);
  assert.ok(dense.pageSize * dense.columns <= 3000);
});

test("late file results cannot replace a newer preview and a long PDF does not retain all its pages", async () => {
  const reads = [];
  let paints = 0;
  const requests = createPreviewRequests({
    api(url, { signal }) {
      const pending = Promise.withResolvers();
      reads.push({ url, signal, ...pending });
      return pending.promise;
    },
    render() {
      paints++;
    }
  });
  const cache = new Map();
  const file = (name) => ({ cache, key: name, urls: { previewUrl: "/" + name }, cached: cache.get(name) });
  requests.preview(file("first"));
  requests.preview(file("second"));
  assert.equal(reads[0].signal.aborted, true);
  reads[0].resolve({ previewKind: "text", content: "old" });
  reads[1].resolve({ previewKind: "pdf", version: "content-hash" });
  await Promise.all(reads.map((read) => read.promise));
  assert.equal(paints, 1);
  assert.equal(cache.has("first"), false);
  const pdf = file("second");
  for (let page = 1; page <= 20; page++) {
    requests.page(pdf, page);
    requests.preview(pdf);
    requests.page(pdf, page);
    assert.equal(reads.length, page + 2);
    const read = reads.at(-1);
    assert.equal(read.signal.aborted, false);
    read.resolve({ image: "page " + page, pages: 20 });
    await read.promise;
  }
  assert.equal(requests.page(pdf, 20).image, "page 20");
  assert.equal(requests.page(pdf, 1).status, "loading");
  requests.cancel();
  assert.equal(reads.at(-1).signal.aborted, true);
  assert.equal(paints, 21);
});
