import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  FIXTURE_SUMMARY,
  providerText,
  sessionContextFixture,
  withoutMainState
} from "./fixtures/session-context-pi.mjs";
import { historyContent } from "../dist/src/kit/session/session-history.js";
import { searchHistoryEntries } from "../dist/src/runtime/session-history.js";
import { registerHistoryTools } from "../dist/src/kit/session/history-tools.js";

test("history links only the matched call to a unique result in the same turn and branch", async () => {
  const call = (id, path) => ({ type: "toolCall", name: "read", id, arguments: { path } });
  const turn = (id, parentId, ...content) => ({
    type: "message",
    id,
    parentId,
    message: { role: "assistant", content }
  });
  const result = (id, parentId, toolCallId) => ({
    type: "message",
    id,
    parentId,
    message: { role: "toolResult", toolName: "read", toolCallId, content: [{ type: "text", text: "data" }] }
  });
  const entries = [
    turn("one", null, { type: "text", text: "look here" }, call("a", "first.log"), call("b", "second.log")),
    result("B", "one", "b"),
    result("A", "B", "a"),
    turn("two", "A", call("a", "later.log")),
    result("later", "two", "a"),
    turn("sibling", null, call("a", "other.log")),
    result("other", "sibling", "a")
  ];
  const lookup = async (query, history = entries) => {
    const [match] = await searchHistoryEntries("", history, { query, role: "assistant", limit: 1 });
    return match.resultId;
  };
  assert.equal(await lookup("first.log"), "A");
  assert.equal(await lookup("second.log"), "B");
  assert.equal(await lookup("look here"), undefined);
  assert.equal(
    await lookup("first.log", [
      turn("one", null, call("a", "first.log"), call("a", "second.log")),
      result("A", "one", "a")
    ]),
    undefined
  );
  const wrong = result("wrong", "one", "a");
  wrong.message.toolName = "write";
  assert.equal(await lookup("first.log", [entries[0], wrong]), undefined);
  assert.equal(await lookup("here\n[read"), undefined);
  assert.equal(await lookup("later.log", entries.slice(0, 4)), undefined);
  assert.equal(await lookup("first.log", [...entries, result("ambiguous", "one", "a")]), undefined);
});

test("call matches survive earlier prose, parallel calls, tool filters and cursor boundaries", async () => {
  const call = (name, id, command) => ({ type: "toolCall", name, id, arguments: { command } });
  const content = [
    { type: "thinking", thinking: "npm test pending" },
    { type: "text", text: "运行 npm test" },
    call("session_notes", "n", "npm test"),
    call("bash", "a", "npm test -- unit"),
    call("bash", "b", "npm test -- integration")
  ];
  const entry = { type: "message", id: "turn", parentId: null, message: { role: "assistant", content } };
  const output = (id, parentId, toolCallId) => ({
    type: "message",
    id,
    parentId,
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      content: [{ type: "text", text: "npm test done" }]
    }
  });
  const entries = [entry, output("B", "turn", "b"), output("A", "B", "a")];
  const tools = {};
  registerHistoryTools({
    registerTool(tool) {
      tools[tool.name] = tool;
    }
  });
  const ctx = {
    sessionManager: { getEntries: () => entries, getSessionFile: () => undefined, getSessionDir: () => "" }
  };
  const search = async (params) =>
    JSON.parse(
      (await tools.search_history.execute("id", { query: "npm test", ...params }, undefined, undefined, ctx))
        .content[0].text
    );
  const args = { role: "assistant", tool: "bash" };
  const [single] = await search({ role: "assistant", query: "npm test pending" });
  assert.equal(single.resultId, undefined);
  assert.deepEqual(await search({ ...args, query: "npm test pending" }), []);
  assert.deepEqual(
    (await search({ tool: "bash" })).map((hit) => hit.id),
    ["A", "B"]
  );
  const [parallel] = await search({ ...args, limit: 1 });
  assert.equal(parallel.resultId, undefined);
  const { text } = historyContent(content);
  assert.deepEqual(
    parallel.calls.map(({ tool, offset, resultId }) => [tool, text.slice(offset, offset + 12), resultId]),
    [
      ["bash", "npm test -- ", "A"],
      ["bash", "npm test -- ", "B"]
    ]
  );
  assert.equal(parallel.offset, text.indexOf("npm test -- unit"));
  const [before] = await search({ ...args, query: "integration", before: "B" });
  assert.equal(before.resultId, "B");
  entries.push(output("other", "turn", "b"));
  const [ambiguous] = await search({ ...args, query: "integration", before: "other" });
  assert.equal(ambiguous.resultId, undefined);
  for (const prefix of content.slice(0, 2)) {
    entry.message.content = [prefix, content[3]];
    const [hit] = await search({ role: "assistant" });
    assert.equal(hit.resultId, "A");
    assert.equal(hit.offset, historyContent(entry.message.content).text.lastIndexOf("npm test"));
  }
});

test(
  "topic notes follow the selected work through restart without leaking into the other topic",
  { timeout: 60_000 },
  async (t) => {
    const notes = (action, fields = {}) => ({ name: "session_notes", arguments: { action, ...fields } });
    let first;
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step === 1) return notes("focus", { topic: "new", text: "Research" });
      if (step === 2) {
        first = JSON.parse(lastToolText(body)).active.id;
        return notes("append", { text: "A-only constraint" });
      }
      if (step === 3) return notes("focus", { topic: "new", text: "Editing" });
      if (step === 4 || step === 7 || step === 9) return notes("read");
      if (step === 5) {
        assert.doesNotMatch(lastToolText(body), /A-only/);
        return notes("rewrite", { text: "B-only constraint" });
      }
      if (step === 6) return { text: "Paused." };
      if (step === 8) {
        assert.match(lastToolText(body), /B-only/);
        assert.doesNotMatch(lastToolText(body), /A-only/);
        return notes("focus", { topic: first });
      }
      assert.match(lastToolText(body), /A-only/);
      assert.doesNotMatch(lastToolText(body), /B-only/);
      return { text: "Resumed research." };
    });
    await fixture.launch("Record notes for two topics.");
    await fixture.launch("Check the current topic, then return to the first.", { resume: true });
    assert.equal(fixture.requests.length, 10);
  }
);

function lastToolText(body) {
  return withoutMainState(
    providerText({ messages: [body.messages.filter((message) => message.role === "tool").at(-1)] })
  );
}

test(
  "a note can lead back to a cleared log by the original call, even beyond page one",
  { timeout: 60000 },
  async (t) => {
    const path = "suite-173.log";
    const note = `Check integration coverage in ${path}`;
    const log = "152 passed, 0 failed\n" + "run detail\n".repeat(1600) + "Integration tests disabled";
    let id;
    const fixture = await sessionContextFixture(
      t,
      (body, step) => {
        if (step === 1) return { name: "read", arguments: { path } };
        if (step === 2) {
          assert.match(lastToolText(body), /Integration tests disabled/);
          return { name: "session_notes", arguments: { action: "append", text: note } };
        }
        if (step <= 6)
          return { name: "read", arguments: { path: "small.txt" }, usage: step === 6 ? 57000 : 1000 };
        if (step === 7) {
          const calls = body.messages.flatMap((m) => m.tool_calls ?? []);
          assert.equal(JSON.parse(calls[0].function.arguments).path, path);
          assert.equal(JSON.parse(calls[1].function.arguments).text, note);
          const output = body.messages.find((m) => m.role === "tool" && m.tool_call_id === calls[0].id);
          id = /^\[Old tool result content cleared; read_history id (\w+)\]$/.exec(
            providerText({ messages: [output] })
          )[1];
          assert.doesNotMatch(providerText(body), /152 passed|Integration tests disabled/);
          return { name: "search_history", arguments: { query: path, role: "assistant" } };
        }
        if (step === 8) {
          const match = JSON.parse(lastToolText(body)).find((hit) => hit.snippet.includes("[read call "));
          assert.equal(match.resultId, id);
          assert.notEqual(match.id, id);
          return { name: "read_history", arguments: { id: match.resultId } };
        }
        if (step === 9) {
          const first = lastToolText(body);
          assert.match(first, /152 passed/);
          assert.doesNotMatch(first, /Integration tests disabled/);
          const end = Number(/Characters 0–(\d+) of/.exec(first)[1]);
          return { name: "read_history", arguments: { id, start: end } };
        }
        assert.match(lastToolText(body), /Integration tests disabled/);
        return { text: "The integration suite was disabled." };
      },
      { compaction: { enabled: true, reserveTokens: 8000, keepRecentTokens: 1 } }
    );
    await writeFile(join(fixture.project, path), log);
    await writeFile(join(fixture.project, "small.txt"), "ok");
    await fixture.launch("Check the test run.");
    assert.equal(fixture.requests.length, 10);
    assert.equal(fixture.summaries.length, 0);
  }
);

test(
  "after a model handoff Pi can find an archived result from the path in its notes",
  { timeout: 60_000 },
  async (t) => {
    const path = "archive-suite.txt";
    const marker = "MISSED_IN_PREVIEW";
    const log = "x".repeat(11000) + marker + "y".repeat(11000);
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step === 1) return { name: "read", arguments: { path } };
      if (step === 2) {
        assert.match(lastToolText(body), /Full output saved to: tool-results\//);
        assert.ok(!lastToolText(body).includes(marker));
        return { name: "session_notes", arguments: { action: "append", text: `Check ${path}` } };
      }
      if (step === 3)
        return { name: "clear_context", arguments: { action: "window", reason: "Check the archive" } };
      if (step === 4) {
        const visible = providerText(body);
        assert.ok(visible.includes(FIXTURE_SUMMARY));
        assert.ok(!visible.includes(marker));
        const query = /Check (archive-suite\.txt)/.exec(visible)[1];
        return { name: "search_history", arguments: { role: "assistant", tool: "read", query } };
      }
      if (step === 5) {
        const matches = JSON.parse(lastToolText(body));
        assert.equal(matches.length, 1);
        assert.ok(matches[0].resultId);
        return { name: "read_history", arguments: { id: matches[0].resultId } };
      }
      assert.ok(lastToolText(body).includes(marker));
      return { text: "Found the missing evidence." };
    });
    await writeFile(join(fixture.project, path), log);
    await fixture.launch("Verify test coverage.");
    assert.equal(fixture.summaries.length, 1);
    assert.equal(fixture.requests.length, 6);
  }
);

test(
  "real Pi reads original archived and edited results and retains notes after a pause and restart",
  { timeout: 60_000 },
  async (t) => {
    const marker = "Source[42].中文";
    const prefix = "x".repeat(11_000);
    const original = prefix + marker + "y".repeat(11_000);
    const edited = "CLEARED_RECEIPT_MARKER";
    let fixture, archivedId, clearedId, archivePath;
    const call = (name, args, usage) => ({ name, arguments: args, usage });
    fixture = await sessionContextFixture(
      t,
      async (body, step) => {
        assert.ok(body.tools.length);
        if (step === 1) return call("session_notes", { action: "rewrite", text: "Obsolete note" });
        if (step === 2)
          return call("session_notes", { action: "rewrite", text: "Keep exact fixture constraints." });
        if (step === 3) return call("session_notes", { action: "append", text: "暂停后保留这行。" });
        if (step === 4) return call("read", { path: "long.txt" });
        if (step === 5)
          archivePath = /Full output saved to: (tool-results\/\S+\.json)/.exec(providerText(body))?.[1];
        // Past half the 30K window, with the oldest results worth clearing in one batch.
        if (step < 12) return call("read", { path: `receipt-${step}.txt` }, step === 11 ? 16000 : 1000);
        if (step === 12) {
          assert.doesNotMatch(providerText(body), /CLEARED_RECEIPT_MARKER/);
          assert.match(providerText(body), /\[Old tool result content cleared; read_history id [0-9a-f]+\]/);
          await fixture.store.updateTask(fixture.taskId, {
            pause: { requestedAt: new Date().toISOString(), requestedBy: "user" }
          });
          return { text: "Paused after saving notes." };
        }
        if (step === 13) return call("session_notes", { action: "read" });
        if (step === 14) {
          assert.match(lastToolText(body), /Keep exact fixture constraints\.\n暂停后保留这行。/);
          assert.doesNotMatch(lastToolText(body), /Obsolete note/);
          return call("search_history", { query: marker.toLowerCase(), role: "toolResult", tool: "read" });
        }
        if (step === 15) {
          const [match] = JSON.parse(lastToolText(body));
          assert.equal(match.offset, prefix.length);
          assert.match(match.snippet, /Source\[42\]\.中文/);
          archivedId = match.id;
          return call("read_history", {
            id: archivedId,
            start: prefix.length,
            end: prefix.length + marker.length
          });
        }
        if (step === 16) {
          assert.equal(lastToolText(body).split("\n").at(-1), marker);
          return call("search_history", { query: edited, role: "toolResult", tool: "read" });
        }
        if (step === 17) {
          const [match] = JSON.parse(lastToolText(body));
          assert.notEqual(match.id, archivedId);
          clearedId = match.id;
          return call("read_history", { id: clearedId, start: 0, end: edited.length });
        }
        if (step === 18) {
          assert.equal(lastToolText(body).split("\n").at(-1), edited);
          return call("search_history", { query: "earlier instruction", role: "user" });
        }
        if (step === 19) {
          const [match] = JSON.parse(lastToolText(body));
          assert.equal(match.role, "user");
          assert.match(match.snippet, /Earlier instruction/);
          assert.ok(archivePath);
          return call("read_history", {
            id: archivePath,
            start: prefix.length,
            end: prefix.length + marker.length
          });
        }
        assert.equal(lastToolText(body).split("\n").at(-1), marker);
        return { text: "Restored notes and read both original receipts." };
      },
      { contextWindow: 30_000 }
    );
    await writeFile(join(fixture.project, "long.txt"), original);
    for (let i = 5; i < 12; i++)
      await writeFile(
        join(fixture.project, `receipt-${i}.txt`),
        (i === 5 ? edited : "") + `chunk-${i} `.repeat(2000)
      );
    await fixture.store.transitionTask(fixture.taskId, "running", { runId: fixture.runId });
    await fixture.launch("Earlier instruction: preserve the original receipts.");
    const paused = await fixture.store.readTask(fixture.taskId);
    assert.equal(paused.status, "paused");
    assert.ok(paused.pause.pausedAt);
    await fixture.store.updateTask(fixture.taskId, { pause: undefined });
    await fixture.store.transitionTask(fixture.taskId, "running", { runId: fixture.runId });
    await fixture.launch("Continue after pause.", { resume: true });
    const entries = await fixture.history();
    assert.ok(entries.some((entry) => entry.type === "context_edit" && entry.targetId === clearedId));
    assert.equal(fixture.requests.length, 20);
  }
);

test("resuming a large edited branch preserves transcript bytes and original images in recovery", async (t) => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const { restoreUnflushedTaskSession } = await import("../scripts/main-session.mjs");
  const image = {
    type: "image",
    data: Buffer.alloc(80 * 1024, 123).toString("base64"),
    mimeType: "image/png"
  };
  let target;
  const fixture = await sessionContextFixture(t, (body, step) => {
    if (step === 1) {
      assert.match(providerText(body), /edited receipt/);
      assert.doesNotMatch(providerText(body), /原始截图/);
      assert.ok(!JSON.stringify(body).includes(image.data));
      return { name: "read_history", arguments: { id: target, image: 1 } };
    }
    return { text: "Recovered." };
  });
  const session = SessionManager.create(fixture.project, fixture.sessions);
  session.appendMessage({ role: "user", content: "Inspect screenshots", timestamp: 1 });
  for (let index = 0; index < 14; index++) {
    const id = "read-" + index;
    session.appendMessage({
      role: "assistant",
      timestamp: 2,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id, name: "read", arguments: { path: id } }],
      api: "openai-completions",
      provider: "fixture",
      model: "fixture",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 }
    });
    const result = session.appendMessage({
      role: "toolResult",
      timestamp: 3,
      toolCallId: id,
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: "原始截图 🐜 " + index }, image]
    });
    target ??= result;
    session.appendContextEdit(result, { content: "edited receipt" });
  }
  const path = session.getSessionFile();
  const before = await readFile(path);
  await fixture.launch("Recover the first image.", { resume: true });
  assert.equal(fixture.requests.length, 2);
  assert.ok((await readFile(path)).subarray(0, before.length).equals(before));
  const branch = SessionManager.open(path).getBranch();
  const read = branch.find((entry) => entry.message?.toolName === "read_history");
  assert.deepEqual(read.message.content, [image]);
  const snapshot = join(fixture.workspace, fixture.taskId, "agents/main/context/messages.json");
  const saved = await readFile(snapshot, "utf8");
  assert.ok(saved === JSON.stringify(branch) + "\n");
  const recovery = join(fixture.root, "recovery");
  await restoreUnflushedTaskSession(recovery, fixture.project, snapshot);
  const [restored] = await SessionManager.listAll(recovery);
  assert.ok(JSON.stringify(SessionManager.open(restored.path).getBranch()) + "\n" === saved);
});
