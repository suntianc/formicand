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

test("a job's time runs from when it was taken up, not from its sending, its wait or an earlier end", () => {
  const sent = [at(90, "sent"), at(80, "queued"), at(62, "working")];
  assert.equal(jobDuration(job("working", sent), NOW), "1 小时 2 分钟");
  // Its question and the answer are part of the same stretch.
  const asked = [...sent, at(40, "asking", "颜色？"), at(30, "answered", "红")];
  assert.equal(jobDuration(job("working", asked), NOW), "1 小时 2 分钟");
  assert.equal(jobDuration(job("done", [...asked, at(2, "done")]), NOW), "1 小时");
  // Gone on with after an end, it counts anew.
  const again = [...asked, at(20, "done"), at(9, "message", "还有一处")];
  assert.equal(jobDuration(job("working", again), NOW), "9 分钟");
  assert.equal(jobDuration(job("done", [...again, at(5, "done")]), NOW), "4 分钟");
  // One that never began has none.
  assert.equal(jobDuration(job("undelivered", [at(90, "sent"), at(80, "undelivered")]), NOW), "");
});

test("a job says where it stands, and an offline computer's says no more than that", () => {
  const sent = [at(90, "sent")];
  const working = job("working", [...sent, at(18, "working")]);
  assert.equal(jobStatus(working, { now: NOW }), "进行中 · 18 分钟");
  assert.equal(jobMeta(working, { now: NOW }), "18 分钟");
  assert.equal(jobStatus(working, { away: true, now: NOW }), "电脑不在线");
  assert.equal(jobStatus(job("queued", sent, { position: 2 }), { now: NOW }), "排队第 2");
  assert.equal(jobStatus(job("starting", sent), { now: NOW }), "正在开始");
  // What is over, and what waits for the owner, is so whether or not the computer is there.
  assert.equal(jobStatus(job("failed", sent), { away: true }), "没做完");
  assert.equal(jobStatus(job("asking", sent), { away: true }), "等你处理");
  assert.deepEqual(
    ["asking", "sending", "unknown", "stopped", "gone"].map((state) => jobStage({ state })),
    ["asking", "running", "running", "ended", "ended"]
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
