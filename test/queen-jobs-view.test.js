import test from "node:test";
import assert from "node:assert/strict";
import { byDay, jobCourse, jobDuration, jobMeta, jobStage, jobStatus } from "../web/assets/ui/queen-jobs.js";
import { createTurns } from "../web/assets/controllers/personal-agent-view.js";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const job = (state, steps, more = {}) => ({
  id: "j",
  computerName: "公司电脑",
  createdAt: steps[0]?.at ?? ago(60),
  updatedAt: steps.at(-1)?.at ?? ago(60),
  state,
  steps,
  ...more
});
const at = (minutes, what, text) => ({ at: ago(minutes), what, text });

test("state replay restores a queued choice before its message is kept, then deduplicates it", () => {
  const turns = createTurns();
  const choice = {
    turnId: "origin",
    block: "abc.0",
    path: "body[0]",
    group: "body[0]",
    caption: "A",
    values: { plan: "A" }
  };
  turns.apply({ type: "message", id: "origin", text: "选择", seq: 1 });
  assert.equal(turns.apply({ type: "state", pendingChoices: [choice] }), true);
  assert.deepEqual(turns.turns.get("origin").choices, [{ ...choice, pending: true }]);
  assert.equal(turns.apply({ type: "state", pendingChoices: [choice] }), false);
  assert.equal(turns.apply({ type: "state", queued: 0 }), true);
  assert.equal(turns.turns.get("origin").choices, undefined);
  turns.sent("chosen", "A", [], choice);
  assert.deepEqual(turns.turns.get("origin").choices, [{ ...choice, pending: true }]);
  turns.apply({
    type: "message",
    id: "chosen",
    text: "A",
    source: { from: "owner", via: "client", choice },
    seq: 2
  });
  assert.deepEqual(turns.turns.get("origin").choices, [choice]);
  assert.equal(turns.apply({ type: "state", pendingChoices: [choice] }), false);
  assert.equal(turns.apply({ type: "state", queued: 0 }), false);
  assert.deepEqual(turns.turns.get("origin").choices, [choice]);
});

test("a job's time runs from when it was last taken up, and one never taken up has none", () => {
  const since = ago(62);
  assert.equal(jobDuration(job("working", [], { since }), NOW), "1 小时 2 分钟");
  assert.equal(jobDuration(job("asking", [], { since }), NOW), "1 小时 2 分钟");
  assert.equal(jobDuration(job("done", [at(2, "done")], { since }), NOW), "1 小时");
  assert.equal(jobDuration(job("undelivered", [at(90, "sent"), at(80, "undelivered")]), NOW), "");
});

test("a job says where it stands, and an offline computer's says no more than that", () => {
  const sent = [at(90, "sent")];
  const working = job("working", [...sent, at(18, "working")], { since: ago(18) });
  assert.equal(jobStatus(working, { now: NOW }), "进行中 · 18 分钟");
  assert.equal(jobMeta(working, { now: NOW }), "18 分钟");
  assert.equal(jobStatus(working, { away: true, now: NOW }), "电脑不在线");
  assert.equal(jobStatus(job("queued", sent, { position: 2 }), { now: NOW }), "排队第 2");
  assert.equal(jobStatus(job("starting", sent), { now: NOW }), "正在开始");
  // What is over, and what waits for the owner, is so whether or not the computer is there.
  assert.equal(jobStatus(job("failed", sent), { away: true }), "没做完");
  assert.equal(jobStatus(job("asking", sent), { away: true }), "等你处理");
  assert.deepEqual(
    ["asking", "sending", "unknown", "stopped", "gone", "unpaired"].map((state) => jobStage({ state })),
    ["asking", "running", "running", "ended", "ended", "ended"]
  );
});

test("a job's course escapes what the computer said, and marks where it stands", () => {
  const markup = jobCourse(
    job("asking", [at(9, "sent"), at(8, "working"), at(7, "asking", "<img src=x>")], {
      computerName: "$& <b>"
    })
  );
  assert.doesNotMatch(markup, /<img|<b>/);
  assert.match(markup, /派给\$&amp; &lt;b&gt;/);
  assert.equal(markup.match(/aria-current="step"/g).length, 1);
  assert.doesNotMatch(jobCourse(job("done", [at(9, "sent"), at(1, "done")])), /aria-current/);
});

test("entries are put under the day they belong to", () => {
  const now = new Date(2026, 11, 22, 12);
  const days = [0, 1, 3, 6, 7, 40].map((days) => new Date(2026, 11, 22 - days, 23, 59));
  assert.deepEqual(
    byDay(days, (date) => date, now).map(({ name, entries }) => [name, entries.length]),
    [
      ["今天", 1],
      ["昨天", 1],
      ["最近 7 天", 2],
      ["更早", 2]
    ]
  );
});

test("a turn knows the jobs it sent, and not one that was refused", () => {
  const turns = createTurns();
  const step = (seq, record) => turns.apply({ type: "activity", id: "t", seq, record });
  const answer = (id, more = {}) => ({
    type: "tool_execution_end",
    toolName: "dispatch_job",
    // Cut short, as a long answer is kept.
    result: { content: [{ type: "text", text: `{"id":"${id}","title":"很长…` }] },
    ...more
  });
  step(1, answer("job-1"));
  step(2, answer("job-2", { isError: true }));
  step(3, answer("job-3", { toolName: "read_jobs" }));
  assert.deepEqual(turns.turns.get("t").jobs, ["job-1"]);
});
