import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readConversationWindow } from "../dist/src/dashboard/task-conversation-history.js";
import { conversationWindows } from "../dist/src/kit/session/context-handoff.js";
import { conversationMessages } from "../dist/src/runtime/conversation-view.js";
import {
  messagesWithRuntimeHistory,
  readTaskRuntimeEvents,
  viewConversationMessage
} from "../dist/src/runtime/conversation-history.js";

test("snapshot details and older pages agree with whole-file replay across chunk boundaries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "conversation-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = join(root, "task", "agents/main/context");
  const run = join(root, "task", "runs/run");
  await mkdir(context, { recursive: true });
  await mkdir(run, { recursive: true });
  const path = join(context, "messages.json");
  const read = (window) => readConversationWindow(root, "task", { version: 1 }, undefined, false, [], window);
  const user = { role: "user", content: "第一轮", timestamp: 1 };
  await writeFile(
    join(run, "runtime-output.log"),
    JSON.stringify({ type: "message_end", message: user }) + "\n"
  );
  const fallback = await read();
  // Split an escaped quote between two 64 KiB chunks of a compact snapshot.
  const prefix = '[{"role":"assistant","timestamp":2,"content":"';
  const text = "a".repeat(65535 - prefix.length) + '"},🙂';
  await writeFile(path, JSON.stringify([{ role: "assistant", timestamp: 2, content: text }]));
  assert.equal((await read()).messages.at(-1).content, text);
  const entries = [
    { type: "message", id: "first", message: user },
    {
      type: "message",
      message: { role: "toolResult", content: [{ type: "image", data: "A".repeat(1100000) }] }
    },
    {
      type: "message",
      id: "answer",
      message: {
        role: "assistant",
        timestamp: 2,
        content: [{ type: "text", text: '你🙂"}, {[]\\'.repeat(10000) }]
      }
    },
    {
      type: "compaction",
      id: "window",
      timestamp: new Date(3).toISOString(),
      details: { kind: "formicand-context-window", reason: "manual" }
    },
    {
      type: "custom_message",
      customType: "formicand-user-message",
      id: "second",
      timestamp: new Date(4).toISOString(),
      details: { message: "第二轮", delivery: "followUp" }
    },
    { role: "assistant", timestamp: 5, content: "回复" }
  ];
  await writeFile(path, JSON.stringify(entries, null, 2) + "\n");
  const saved = JSON.parse(await readFile(path, "utf8"));
  const events = await readTaskRuntimeEvents(root, "task");
  const expected = messagesWithRuntimeHistory(conversationMessages(saved), events).map(
    viewConversationMessage
  );
  const full = await read();
  assert.deepEqual(full.messages, expected);
  assert.deepEqual(full.contextWindows, conversationWindows(saved));
  const recent = await read({ limit: 1 });
  assert.deepEqual(recent.messages, expected.slice(-2));
  assert.deepEqual(recent.contextWindows, []);
  assert.equal(recent.historyPage.hasMore, true);
  const older = await read({ ...recent.historyPage, previousLimit: 1, limit: 2 });
  assert.equal(older.historyPage.mode, "prepend");
  assert.deepEqual([...older.messages, ...recent.messages], expected);
  assert.deepEqual(older.contextWindows, full.contextWindows);
  for (const invalid of [
    "[]",
    "{}",
    '[{"role":"user"}] []',
    '[{"role":"user"},]',
    '[{"role":"user"}',
    '[{"role":"user"}] trailing',
    '[{"role":"user"}, {]'
  ]) {
    for (const padding of ["", " ".repeat(65536)]) {
      await writeFile(path, padding + invalid);
      assert.deepEqual(await read(), fallback);
    }
  }
});
