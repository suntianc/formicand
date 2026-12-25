import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { providerText, sessionContextFixture, withoutMainState } from "./fixtures/session-context-pi.mjs";
import { searchHistoryEntries } from "../dist/src/runtime/session-history.js";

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
  assert.equal(await lookup("later.log", entries.slice(0, 4)), undefined);
  assert.equal(await lookup("first.log", [...entries, result("ambiguous", "one", "a")]), undefined);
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
