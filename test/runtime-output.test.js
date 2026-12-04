import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { streamRunEvents } from "../dist/src/dashboard/event-stream.js";
import {
  readTaskRuntimeEvents,
  settledRuntimeEvents,
  viewRuntimeEvent
} from "../dist/src/runtime/conversation-history.js";
import { writeHeartbeat } from "../dist/src/runtime/main-heartbeat.js";
import { RuntimeOutputRecorder, runtimeLogEvents } from "../dist/src/runtime/runtime-output.js";

const delta = (text) => ({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text }
});
const ended = { role: "assistant", timestamp: 1, content: [{ type: "text", text: "hi there" }] };
const line = (event) => `${JSON.stringify(event)}\n`;

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), "formicand-runtime-output-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const run = join(root, "task", "runs", "run");
  await fs.mkdir(run, { recursive: true });
  return { root, path: join(run, "runtime-output.log") };
}

const ids = (records) =>
  records.filter((record) => record.type === "runtime_event").map((record) => record.eventId);

test("a page streams large untrimmed logs and keeps full tool detail available to the raw reader", async (t) => {
  const { root, path } = await fixture(t);
  const data = "a".repeat(256 * 1024);
  const result = { content: [{ type: "image", data, mimeType: "image/png" }] };
  const group = [
    { type: "tool_execution_start", toolCallId: "c", args: { path: "demo", body: data } },
    { type: "tool_execution_update", toolCallId: "c", partialResult: result },
    { type: "tool_execution_end", toolCallId: "c", result },
    { type: "message_end", message: { role: "toolResult", toolCallId: "c", timestamp: 1, ...result } },
    { type: "agent_end", messages: [result] }
  ]
    .map(line)
    .join("");
  await fs.writeFile(
    path,
    "incomplete input\r\n" + group.repeat(21) + line({ type: "turn_start" }).trimEnd()
  );
  const raw = await readTaskRuntimeEvents(root, "task");
  const page = await readTaskRuntimeEvents(root, "task", undefined, false, { limit: 12 });
  assert.equal(
    raw.find((row) => row.payload?.type === "tool_execution_end").payload.result.content[0].data,
    data
  );
  assert.ok(JSON.stringify(page).length < 100_000);
  const display = (rows) => settledRuntimeEvents(rows).map(viewRuntimeEvent);
  assert.deepEqual(display(page), display(raw));
});

test("the log leaves out ended deltas but every event keeps its position", async (t) => {
  const { root, path } = await fixture(t);
  const recorder = new RuntimeOutputRecorder(path);
  recorder.write(Buffer.from(line({ type: "message_start", message: { role: "assistant", timestamp: 1 } })));
  // A chunk can end inside a line.
  const split = line(delta("hi "));
  recorder.write(Buffer.from(split.slice(0, 10)));
  recorder.write(Buffer.from(split.slice(10) + line(delta("there")) + "not json\n"));
  recorder.write(Buffer.from(line({ type: "message_end", message: ended })));
  await recorder.finish();

  const text = await fs.readFile(path, "utf8");
  assert.doesNotMatch(text, /text_delta/);
  assert.match(text, /not json/);
  const { events, next } = runtimeLogEvents(text);
  assert.deepEqual(
    events.map(({ index, event }) => [index, event.type]),
    [
      [0, "message_start"],
      [3, "message_end"]
    ]
  );
  assert.equal(next, 4);
  assert.deepEqual(ids(await readTaskRuntimeEvents(root, "task")), ["runtime-run-0", "runtime-run-3"]);
});

test("a reader sees the open message's deltas only after the line before them is written", async (t) => {
  const { root, path } = await fixture(t);
  const recorder = new RuntimeOutputRecorder(path);
  recorder.write(Buffer.from(line({ type: "message_start", message: { role: "assistant", timestamp: 1 } })));
  recorder.write(Buffer.from(line(delta("hi ")) + line(delta("there"))));
  // Before the first write lands, nothing the deltas follow has been read.
  assert.deepEqual(recorder.openDeltas(0), []);
  await delay(20);
  const saved = await readTaskRuntimeEvents(root, "task");
  assert.deepEqual(ids(saved), ["runtime-run-0", "runtime-run-1", "runtime-run-2"]);

  const request = new EventEmitter();
  const response = new EventEmitter();
  const records = [];
  response.writeHead = () => {};
  response.write = (chunk) => {
    const data = String(chunk)
      .split("\n")
      .find((part) => part.startsWith("data: "));
    if (data) records.push(JSON.parse(data.slice(6)));
    return true;
  };
  response.end = () => response.emit("close");
  t.after(() => {
    request.emit("close");
    response.emit("close");
  });
  streamRunEvents(request, response, "task", "run", root, { runtimeAfter: 2 });
  await delay(120);
  assert.deepEqual(ids(records), ["runtime-run-2"]);
  recorder.write(Buffer.from(line(delta("!"))));
  await delay(150);
  recorder.write(Buffer.from(line({ type: "message_end", message: ended })));
  await delay(150);
  // The ended message's deltas are left out of the log, but the stream sent
  // them while the message was written and does not send them again.
  assert.deepEqual(ids(records), ["runtime-run-2", "runtime-run-3", "runtime-run-4"]);
  await recorder.finish();
  assert.deepEqual(ids(await readTaskRuntimeEvents(root, "task")), ["runtime-run-0", "runtime-run-4"]);
});

test("a turn's long agent_end line is recorded and streamed in time for the run's end to show", async (t) => {
  // A resident Main ends every turn with an agent_end that repeats the whole
  // transcript; with screenshots it reached 40 MB, and splitting it by
  // rescanning the held text for every pipe chunk kept the page "working"
  // for half a minute after the reply had finished.
  const { root, path } = await fixture(t);
  const recorder = new RuntimeOutputRecorder(path);
  const transcript = [{ role: "user", content: "x".repeat(32 * 1024 * 1024) }];
  const output = Buffer.from(
    line({ type: "agent_end", messages: transcript }) + line({ type: "agent_settled" })
  );
  let started = performance.now();
  for (let offset = 0; offset < output.length; offset += 64 * 1024)
    recorder.write(output.subarray(offset, offset + 64 * 1024));
  await recorder.finish();
  assert.ok(performance.now() - started < 4000, "recording the line must not grow with its square");
  // The log keeps the event, not the conversation it repeats.
  assert.ok((await fs.stat(path)).size < 1024, "the log must not keep agent_end's messages");

  const request = new EventEmitter();
  const response = new EventEmitter();
  const records = [];
  response.writeHead = () => {};
  response.write = (chunk) => {
    const data = String(chunk)
      .split("\n")
      .find((part) => part.startsWith("data: "));
    if (data) records.push(JSON.parse(data.slice(6)));
    return true;
  };
  response.end = () => response.emit("close");
  t.after(() => {
    request.emit("close");
    response.emit("close");
  });
  started = performance.now();
  streamRunEvents(request, response, "task", "run", root);
  while (!records.some((record) => record.payload?.type === "agent_settled")) {
    assert.ok(performance.now() - started < 2000, "the stream must reach the event after the long line");
    await delay(10);
  }
  assert.equal(records.find((record) => record.payload?.type === "agent_end").payload.messages, undefined);
});

test("the stream says when a turn ends, which is written after every event it carries", async (t) => {
  const { root } = await fixture(t);
  await writeHeartbeat(root, "task", "run", { turnActive: true, turnId: "turn-1" });
  const request = new EventEmitter();
  const response = new EventEmitter();
  const states = [];
  response.writeHead = () => {};
  response.write = (chunk) => {
    const data = String(chunk)
      .split("\n")
      .find((part) => part.startsWith("data: "));
    const record = data && JSON.parse(data.slice(6));
    if (record?.type === "main.turn_state") states.push(record.active);
    return true;
  };
  response.end = () => response.emit("close");
  t.after(() => {
    request.emit("close");
    response.emit("close");
  });
  streamRunEvents(request, response, "task", "run", root);
  const until = async (count) => {
    const started = performance.now();
    while (states.length < count) {
      assert.ok(performance.now() - started < 2000, "the turn state must arrive");
      await delay(10);
    }
  };
  await until(1);
  // The same turn's heartbeat is rewritten while it runs; that is no change.
  await writeHeartbeat(root, "task", "run", { turnActive: true, turnId: "turn-1" });
  await delay(600);
  await writeHeartbeat(root, "task", "run", { turnActive: false, turnId: "turn-1" });
  await until(2);
  assert.deepEqual(states, [true, false]);
});

test("a process that exits mid-message keeps its partial text, and a later process continues the positions", async (t) => {
  const { root, path } = await fixture(t);
  const first = new RuntimeOutputRecorder(path);
  first.write(Buffer.from(line({ type: "message_start", message: { role: "assistant", timestamp: 1 } })));
  first.write(
    Buffer.from(
      line(delta("par")) +
        line({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } }) +
        line(delta("tial"))
    )
  );
  await first.finish();
  const restored = await readTaskRuntimeEvents(root, "task");
  assert.deepEqual(ids(restored), ["runtime-run-0", "runtime-run-1", "runtime-run-2", "runtime-run-3"]);
  assert.deepEqual(restored.map((record) => record.payload.assistantMessageEvent?.delta).filter(Boolean), [
    "par",
    "tial"
  ]);

  const second = new RuntimeOutputRecorder(path);
  second.write(Buffer.from(line({ type: "turn_start" })));
  await second.finish();
  assert.deepEqual(ids(await readTaskRuntimeEvents(root, "task")).at(-1), "runtime-run-4");
});
