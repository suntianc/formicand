import assert from "node:assert/strict";
import { test } from "node:test";
import { contextWindowProgress } from "../web/assets/context-window-progress.js";
import { contextWindowPending } from "../web/assets/ui/context-window.js";
import { runPhase } from "../web/assets/run-phase.js";

const T = Date.parse("2026-12-14T10:00:00Z");
const step = (phase, at, payload = {}) => ({
  type: `main.window_${phase}`,
  occurredAt: new Date(T + at).toISOString(),
  payload: { reason: "manual", ...payload }
});
const detail = (runtimeEvents, extra = {}) => ({
  task: { taskId: "t" },
  runtime: { active: false },
  runtimeEvents,
  contextWindows: [{ id: "old", timestamp: T - 60_000 }],
  messages: [],
  ...extra
});
const at = (input, now) => contextWindowProgress({ ...input, now: T + now });

test("a window change shows from its start until the new window is in the session", () => {
  assert.deepEqual(at({ detail: detail([step("started", 0)]) }, 2_000), {
    kind: "compacting",
    startedAt: T
  });
  // Finished is written just before the session records the window.
  assert.equal(
    at({ detail: detail([step("started", 0), step("finished", 4_000)]) }, 5_000)?.kind,
    "compacting"
  );
  const done = detail([step("started", 0), step("finished", 4_000)], {
    contextWindows: [{ id: "new", timestamp: T + 4_002 }]
  });
  assert.equal(at({ detail: done }, 5_000), undefined);
  // A finished change whose window never shows ends anyway, and so does one cut off midway.
  assert.equal(at({ detail: detail([step("started", 0), step("finished", 4_000)]) }, 30_000), undefined);
  assert.equal(at({ detail: detail([step("started", 0)]) }, 400_000), undefined);
  // Automatic changes look the same.
  assert.equal(
    at({ detail: detail([step("started", 0, { reason: "threshold" })]) }, 1_000)?.kind,
    "compacting"
  );
});

test("a change waiting for Main's step marks the working line", () => {
  const queued = detail([step("requested", 0)], { runtime: { active: true } });
  assert.deepEqual(at({ detail: queued }, 1_000), { kind: "queued" });
  const phase = runPhase({
    task: { taskId: "t", status: "running" },
    detail: queued,
    windowChange: at({ detail: queued }, 1_000)
  });
  assert.deepEqual(phase, { kind: "working", agents: 0, windowQueued: true });
  const started = detail([step("requested", 0), step("started", 9_000)], { runtime: { active: true } });
  assert.equal(
    runPhase({
      task: { taskId: "t", status: "running" },
      detail: started,
      windowChange: at({ detail: started }, 10_000)
    })?.kind,
    "compacting"
  );
});

test("the page's own /compact shows at once and gives way to Main's report", () => {
  const request = { taskId: "t", at: T + 1_000 };
  assert.deepEqual(at({ detail: detail([]), request }, 1_100), { kind: "compacting", startedAt: T + 1_000 });
  assert.deepEqual(at({ detail: detail([]), request: { ...request, queued: true } }, 1_100), {
    kind: "queued"
  });
  // Another conversation's request, or one Main never answered, shows nothing.
  assert.equal(at({ detail: detail([]), request: { ...request, taskId: "u" } }, 1_100), undefined);
  assert.equal(at({ detail: detail([]), request }, 70_000), undefined);
  const reported = detail([step("started", 1_200)]);
  assert.deepEqual(at({ detail: reported, request }, 2_000), { kind: "compacting", startedAt: T + 1_200 });
  const refused = detail([step("failed", 1_200, { error: "Already compacted" })]);
  assert.equal(at({ detail: refused, request }, 2_000)?.kind, "failed");
});

test("a failed change stays until the conversation moves on", () => {
  const failed = detail([step("started", 0), step("failed", 3_000, { error: "Request timed out" })]);
  assert.deepEqual(at({ detail: failed }, 60_000), {
    kind: "failed",
    error: "Request timed out",
    at: T + 3_000
  });
  const answered = { ...failed, messages: [{ role: "user", timestamp: T + 9_000 }] };
  assert.equal(at({ detail: answered }, 60_000), undefined);
});

test("the conversation draws the change: a sweeping divider, a failure with retry, a plain refusal", () => {
  const pending = contextWindowPending({ kind: "compacting", startedAt: T });
  assert.match(pending, /is-pending/);
  assert.equal(pending.match(/context-window-line/g).length, 2);
  assert.match(pending, /新的上下文窗口/);
  const failed = contextWindowPending({ kind: "failed", error: "Request timed out after 180000ms" });
  assert.match(failed, /换窗口没有成功：模型请求超时/);
  assert.match(failed, /data-window-retry/);
  const odd = contextWindowPending({ kind: "failed", error: "<b>broken</b>" });
  assert.ok(odd.includes("&lt;b&gt;broken&lt;/b&gt;"), "the reason is text, not markup");
  const refused = contextWindowPending({ kind: "failed", error: "Already compacted" });
  assert.match(refused, /is-skipped/);
  assert.match(refused, /刚换过窗口，还没有新内容/);
  assert.doesNotMatch(refused, /data-window-retry/);
  assert.equal(contextWindowPending(undefined), "");
  assert.equal(contextWindowPending({ kind: "queued" }), "");
});
