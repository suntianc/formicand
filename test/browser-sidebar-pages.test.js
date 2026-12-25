import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { preparePages } from "../scripts/browser-handoff/extension/sidebar-pages.js";
import { browserSidebar, sidebarRequest } from "../dist/src/dashboard/browser-sidebar.js";

const page = { title: "长文", url: "https://long.test/", tabId: 1 };

test("long pages keep a bounded prompt and full text for citations, with isolated chunks per conversation", async (t) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "sidebar-pages-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const profile = randomUUID();
  const taskId = "task_" + randomUUID();
  let prompt;
  const ports = {
    locateTask: async () => ({ workspaceRoot, task: { browserSession: { profile } } }),
    modelSettings: { config: () => ({ model: "fixture", contextWindow: 32768 }) },
    launchMainRun: async (input) => {
      prompt = input.prompt;
      return { status: "started" };
    }
  };
  const post = (body) => browserSidebar(ports, sidebarRequest.parse({ profile, taskId, ...body }));
  const pieces = [
    "开头。" + "测".repeat(119998) + "蓝",
    "莓派。" + "甲".repeat(120000),
    "最终结果是朱红色。"
  ];
  const chunks = [];
  for (const text of pieces) chunks.push((await post({ action: "pagePart", text })).chunk);
  const send = {
    action: "send",
    operationId: randomUUID(),
    question: "结论是什么？",
    pages: [{ ...page, chunks }]
  };
  await assert.rejects(post({ ...send, taskId: "task_" + randomUUID() }));
  await assert.rejects(post({ action: "pagePart", text: "x", profile: randomUUID() }));
  await post(send);
  assert.ok(prompt.length < 9000);
  assert.match(prompt, /read_browser_page/);
  const { readBrowserContext, projectBrowserHistory } = await import("../dist/src/runtime/browser-pages.js");
  const { readBrowserPage } = await import("../dist/src/runtime/browser-snapshots.js");
  const snapshot = readBrowserContext(prompt).browserPages[0].snapshot;
  const root = join(workspaceRoot, taskId);
  const id = snapshot.id;
  let start = 1;
  const all = [];
  do {
    const result = await readBrowserPage(root, { id, start });
    all.push(...result.passages);
    start = result.nextStart;
  } while (start);
  assert.equal(all.length, snapshot.count);
  assert.equal(all.map((p) => p.text).join(""), pieces.join(""));
  const matches = await readBrowserPage(root, { id, query: "蓝莓派" });
  assert.match(matches.passages.map((p) => p.text).join(""), /蓝莓派/);
  const middle = all[180];
  const answer = { role: "assistant", content: "引文[[web:" + middle.id + "]]" };
  const history = await projectBrowserHistory([answer], [], [{ role: "user", content: prompt }], root);
  assert.equal(history.messages[0].browserSources[0].quote, middle.text);
  assert.equal(history.messages[0].content, "引文〔1〕");
  await assert.rejects(readBrowserPage(join(workspaceRoot, "other"), { id }));
  await assert.rejects(readBrowserPage(root, { id: "../../bogus" }));
});

test("five tabs retain order, full Unicode text and stable citations in a copied conversation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-five-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const target = join(root, "fork");
  const { browserPrompt, capturedPagesSchema, readBrowserContext, projectBrowserHistory } =
    await import("../dist/src/runtime/browser-pages.js");
  const { saveBrowserPart, readBrowserPage, copyBrowserSnapshot, hasBrowserSnapshots } =
    await import("../dist/src/runtime/browser-snapshots.js");
  const text = "首段答案" + "甲".repeat(128 * 1024 - 5) + "🪐中段答案" + "乙".repeat(550000) + "尾段答案";
  const small = Array.from({ length: 4 }, (_, i) => ({
    ...page,
    tabId: i + 2,
    url: "https://short.test/" + i,
    text: "短页" + i
  }));
  const parts = [];
  const captured = await preparePages([{ ...page, text }, ...small], async (part) => {
    assert.ok(part.isWellFormed() && part.length <= 128 * 1024);
    parts.push(part);
    return saveBrowserPart(source, part);
  });
  assert.equal(parts.join(""), text);
  assert.equal(await hasBrowserSnapshots(source), false);
  const prompt = await browserPrompt(source, capturedPagesSchema.parse(captured), "全篇有哪些答案？", 12000);
  assert.equal(await hasBrowserSnapshots(source), true);
  const pages = readBrowserContext(prompt).browserPages;
  assert.equal(pages.length, 5);
  assert.deepEqual(
    pages.slice(1).map((p) => p.passages[0].text),
    small.map((p) => p.text)
  );
  const { id, count } = pages[0].snapshot;
  assert.ok(count > 1024);
  await copyBrowserSnapshot(source, target, id);
  await rm(source, { recursive: true });
  let start = 1;
  const collected = [];
  do {
    const result = await readBrowserPage(target, { id, start, limit: 40 });
    assert.deepEqual(result.range, { start, end: start + result.passages.length - 1 });
    for (const passage of result.passages) {
      assert.equal(passage.id, id + "-" + (collected.length + 1));
      assert.ok(passage.text.isWellFormed());
      collected.push(passage.text);
    }
    start = result.nextStart;
  } while (start);
  assert.equal(collected.join(""), text);
  let cursor = 1;
  const hits = [];
  do {
    const result = await readBrowserPage(target, { id, start: cursor, query: "答案", limit: 1 });
    hits.push(...result.passages);
    cursor = result.nextStart;
  } while (cursor);
  assert.equal(hits.length, 3);
  assert.match(hits[1].text, /🪐中段答案/);
  const context = [{ role: "user", content: prompt }];
  for (const passage of hits) {
    const answer = {
      role: "assistant",
      content: "见原文[[web:" + passage.id + "]] [[web:" + id + "-9999999]]"
    };
    const { messages } = await projectBrowserHistory([answer], [], context, target);
    assert.equal(messages[0].browserSources.length, 1);
    assert.equal(messages[0].browserSources[0].quote, passage.text);
    assert.equal(messages[0].content, "见原文〔1〕 ");
  }
});

test("low context routes an entire selection to the snapshot and leaves the short page inline", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sidebar-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { browserPrompt, readBrowserContext, capturedPagesSchema } =
    await import("../dist/src/runtime/browser-pages.js");
  const { readBrowserPage } = await import("../dist/src/runtime/browser-snapshots.js");
  const text = "选文".repeat(8000) + "结尾。";
  const chosen = capturedPagesSchema.parse([
    { ...page, selection: true, text },
    { ...page, tabId: 2, text: "短页" }
  ]);
  const context = readBrowserContext(await browserPrompt(root, chosen, "问题", 800));
  assert.equal(context.browserPages[0].selection, true);
  assert.equal(context.browserPages[1].passages[0].text, "短页");
  const { id } = context.browserPages[0].snapshot;
  const result = await readBrowserPage(root, { id, query: "结尾" });
  assert.match(result.passages.at(-1).text, /结尾。$/);
  assert.equal((await readBrowserPage(root, { id, query: "不存在" })).passages.length, 0);
});
