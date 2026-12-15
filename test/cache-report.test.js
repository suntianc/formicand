import assert from "node:assert/strict";
import { test } from "node:test";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRequestRecorder } from "../dist/src/storage/model-request-recorder.js";
import { analyzeCache, summarize } from "../scripts/eval/cache-report.mjs";

const cli = (...args) => promisify(execFile)(process.execPath, ["scripts/eval/cache-report.mjs", ...args]);

async function archive(t) {
  const task = await mkdtemp(join(tmpdir(), "cache-report-"));
  t.after(() => rm(task, { recursive: true, force: true }));
  const dir = join(task, "sessions", "main");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "run-requests.jsonl");
  const writer = new ModelRequestRecorder(file, { taskId: "sample", runId: "run", agentId: "main" });
  return { task, dir, file, record: writer.record.bind(writer) };
}

const payload = (text, system = "rules", name = "read") => ({
  systemPrompt: system,
  tools: [{ name }],
  request: {
    model: "example",
    instructions: system,
    input: [
      { role: "user", content: "private-first" },
      { role: "user", content: text }
    ],
    tools: [{ type: "function", name }]
  }
});
const response = (input, cacheRead, output, cacheWrite = 0) => ({
  message: {
    usage: { input, cacheRead, output, cacheWrite, tokenUsageReported: true, cacheReadReported: true }
  }
});

test("the CLI rebuilds compact archives, distinguishes a changed tail from appending, and prices the full input", async (t) => {
  const { record, task, dir, file } = await archive(t);
  const a = payload("中😀abc");
  const b = payload("中😀axc");
  const c = payload("中😀axc");
  c.request.input.push({ role: "assistant", content: "private-reply" });
  for (const [id, body] of [
    ["A", a],
    ["B", b],
    ["C", c],
    ["D", payload("中😀axc", "new", "edit")]
  ]) {
    await record("model_request", id, body);
    await record("model_response_http", id, { status: 200 });
    await record("model_response", id, response(100, id === "A" ? 0 : 900, 20, 10));
  }
  assert.match(await readFile(file, "utf8"), /"requestBase"/);
  const { stdout } = await cli(
    task,
    "--json",
    "--hit-price",
    "1",
    "--miss-price",
    "2",
    "--output-price",
    "5"
  );
  assert.doesNotMatch(stdout, /private-/);
  const { requests, totals } = JSON.parse(stdout);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].hit, 0);
  assert.equal(requests[0].firstChange, null);
  assert.equal(requests[1].firstChange, "input[1].content@3");
  assert.equal(requests[1].sharedItems, 1);
  assert.equal(requests[1].systemChanged, false);
  assert.equal(requests[1].toolsChanged, false);
  assert.equal(requests[2].firstChange, "input[2] (+)");
  assert.equal(requests[2].preserved, true);
  assert.equal(requests[3].firstChange, "instructions@0");
  assert.equal(requests[3].toolsChanged, true);
  assert.equal(requests[3].systemChanged, true);
  assert.equal(totals.input, 3140);
  assert.equal(totals.hit, 2700);
  assert.equal(totals.miss, 440);
  assert.equal(totals.output, 80);
  assert.equal(totals.cost, 0.00398);
  assert.equal(totals.hitRate, 2700 / 3140);
  assert.equal(totals.systemChanges, 1);
  assert.equal(totals.toolChanges, 1);
  for (const source of [file, dir, join(task, "sessions")]) {
    const report = await analyzeCache(source, { tariff: "peak" });
    assert.equal(report.totals.cost, 0.001628);
  }
  const human = (await cli(dir)).stdout;
  assert.match(human, /api-docs\.deepseek\.com/);
  assert.match(human, /input\[1\]\.content@3/);
  assert.doesNotMatch(human, /private-/);
});

test("compares to the last request, even when the delta reuses an older request and tools changed", async (t) => {
  const { record, file } = await archive(t);
  const a = payload("unchanged");
  const b = payload("rewritten", "rules", "edit");
  const c = payload("unchanged");
  c.request.input.push({ role: "assistant", content: "extra" });
  for (const [id, body] of [
    ["1", a],
    ["2", b],
    ["3", c]
  ]) {
    await record("model_request", id, body);
    await record("model_response", id, response(1, 0, 1));
  }
  const rows = (await readFile(file, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(rows[4].payload.requestBase.sequence, 1);
  const { requests } = await analyzeCache(file);
  assert.equal(requests[2].firstChange, "tools[0].name@0");
  assert.equal(requests[2].historyChange, "input[1].content@0");
  assert.equal(requests[2].historyRole, "user");
  assert.equal(requests[2].preserved, false);
});

test("retries pair by request ID, unreported cache and absent usage stay unknown", async (t) => {
  const { record, file } = await archive(t);
  await record("model_request", "attempt1", payload("try"));
  await record("model_response_http", "attempt1", { status: 429 });
  await record("model_request", "attempt2", payload("try"));
  await record("model_request", "other", payload("other"));
  await record("model_response", "other", {
    message: { usage: { input: 70, output: 3, cacheRead: 0, cacheReadReported: false } }
  });
  await record("model_response", "attempt2", response(10, 90, 4));
  await record("model_request", "aborted", payload("stop"));
  await record("model_response", "aborted", {
    message: { stopReason: "aborted", usage: { input: 0, output: 0, cacheRead: 0 } }
  });
  const { requests, totals } = await analyzeCache(file);
  assert.equal(requests[0].status, 429);
  assert.equal(requests[0].input, null);
  assert.equal(requests[1].input, 100);
  assert.equal(requests[1].firstChange, "=");
  assert.equal(requests[2].input, 70);
  assert.equal(requests[2].miss, null);
  assert.equal(requests[2].cost, null);
  assert.equal(requests[3].input, null);
  assert.equal(totals.cost, null);
  assert.equal(totals.hitRate, null);
  assert.equal(totals.priced, 1);
  assert.equal(totals.knownCost, requests[1].cost);
  assert.equal(summarize(requests.slice(1, 3)).input, 170);
});

test("Beijing time, weekend, holiday and boundary minutes select the tariff for each request", async (t) => {
  const { dir, file } = await archive(t);
  const moments = [
    "2026-12-15T00:59",
    "2026-12-15T01:00",
    "2026-12-15T04:00",
    "2026-12-15T06:00",
    "2026-12-15T10:00",
    "2026-12-19T02:00",
    "2026-10-01T02:00"
  ];
  for (const [i, start] of moments.entries()) {
    const fields = { taskId: "t", agentId: "main", requestId: "r" + i, occurredAt: start + ":00.000Z" };
    const rows = [
      {
        ...fields,
        type: "model_request",
        payload: { request: { messages: [{ role: "system", content: i === 1 ? "b" : "a" }] } }
      },
      {
        ...fields,
        type: "model_response",
        payload: { message: { usage: { input: 1000, cacheRead: 100, output: 50 } } }
      }
    ];
    await writeFile(join(dir, 10 - i + "-requests.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
  }
  const { requests, totals } = await analyzeCache(dir);
  assert.deepEqual(
    requests.map((r) => r.tariff),
    ["offpeak", "offpeak", "peak", "offpeak", "peak", "offpeak", "offpeak"]
  );
  assert.equal(requests[2].systemChanged, true);
  assert.equal(totals.cost, 0.010818);
  assert.equal((await analyzeCache(dir, { tariff: "offpeak" })).totals.cost, 0.008414);
  await writeFile(file, "not valid JSON private-data");
  await assert.rejects(
    cli(dir),
    (e) => /run-requests\.jsonl/.test(e.stderr) && !e.stderr.includes("private-data")
  );
});

test("empty inputs, invalid prices and a broken delta chain fail visibly", async (t) => {
  const { dir, record, file } = await archive(t);
  await assert.rejects(cli(dir), /归档/);
  await assert.rejects(cli(dir, "--hit-price=-1"), /hit-price/);
  await record("model_request", "one", payload("first"));
  await record("model_request", "two", payload("second"));
  await writeFile(file, (await readFile(file, "utf8")).trim().split("\n")[1]);
  await assert.rejects(cli(file), /missing request/);
});
