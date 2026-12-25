import assert from "node:assert/strict";
import { test } from "node:test";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { analyzeCache } from "../scripts/eval/cache-report.mjs";
import { contextActivity } from "../scripts/eval/context-activity.mjs";
import { turnsFor } from "../scripts/eval/context-scenarios.mjs";

const run = promisify(execFile);
const target = process.env.EVAL_TARGET_TREE ?? process.cwd();
const baseline = process.env.EVAL_BASE_TREE;
const original = await readFile("scripts/eval/repo/src/cli.js", "utf8");
const draft = [
  { name: "load_skill", arguments: { name: "requirement-delivery", mode: "preview" } },
  { name: "project_preview", arguments: { action: "direct" } }
];
const write = (path, content) => ({ name: "write", arguments: { path, content } });
const finish = { text: "修改完成。" };

test("cleanup counters distinguish direct recovery, repeated observations, checkouts and window changes", () => {
  const log = [];
  const observe = (id, name, args, details) => {
    const content = [{ type: "toolCall", id, name, arguments: args }];
    log.push({ message: { role: "assistant", content } });
    log.push({ id, message: { role: "toolResult", toolCallId: id, details } });
  };
  const clear = (targetId) => log.push({ type: "context_edit", targetId });
  const args = { command: "one command" };
  observe("a", "bash", args);
  observe("b", "read", { path: "a.txt" });
  observe(
    "c",
    "clear_context",
    { action: "inspect" },
    { candidates: [{ id: "b" }, { id: "a" }], cleanup: { candidateCount: 14 } }
  );
  log.push({ type: "custom", customType: "formicand-context-mark", data: { ids: ["a"] } });
  observe("d", "clear_context", { action: "mark", ids: ["a"] });
  clear("a");
  clear("b");
  observe("e", "read_history", { id: "a" });
  observe("f", "bash", args);
  observe("g", "bash", args);
  clear("g");
  log.push({
    type: "custom",
    customType: "formicand-working-directory",
    data: { current: { directory: "other" } }
  });
  observe("h", "bash", args);
  clear("h");
  observe("j", "read", { path: "a.txt" });
  clear("j");
  observe("k", "read", { path: "a.txt" });
  log.push({ type: "compaction" });
  observe("i", "bash", args);
  observe("l", "read", { path: "a.txt", offset: 1 });
  observe("m", "read", { path: "a.txt", offset: 10 });
  assert.deepEqual(contextActivity(log), {
    managementCalls: 2,
    inspections: 1,
    maxShown: 2,
    maxCandidates: 14,
    maxSelectedRank: 2,
    marked: 1,
    released: 5,
    markedReleased: 1,
    historyReads: 1,
    repeatedCommands: 1,
    repeatedReads: 1,
    filesReopenedAfterHandoff: 1
  });
});

async function simulate(t, scenario, queue, repeat = 1, tree = target, extra = []) {
  const temp = await mkdtemp(join(tmpdir(), "ctx-eval-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const out = join(temp, "results");
  const calls = [];
  let command;
  const provider = await modelProtocolFixture(
    "openai-responses",
    (body) => {
      const summary = !body.tools?.length;
      const scripted = summary
        ? { text: "<summary>Keep working on the sample CLI draft.</summary>" }
        : queue.shift();
      const next = typeof scripted === "function" ? scripted(body) : scripted;
      if (!next) return { status: 400, error: { message: "Unexpected model request" } };
      calls.push({ body, summary });
      if (next.interrupt) command.child.kill("SIGINT");
      const input = next.pressure ? 28500 : 8000;
      return {
        ...next,
        callId: "call_" + calls.length,
        usage: {
          input_tokens: input,
          ...(next.noCacheReport
            ? {}
            : { input_tokens_details: { cached_tokens: calls.length === 1 ? 0 : 7000 } }),
          output_tokens: 100,
          total_tokens: input + 100
        }
      };
    },
    { models: [{ id: "workbuddy/deepseek-v4.1-flash" }] }
  );
  t.after(() => provider.close());
  const args = [
    "scripts/eval/context-eval.mjs",
    "--worktree",
    tree,
    "--scenario",
    scenario,
    "--repeat",
    String(repeat),
    "--gateway",
    provider.baseUrl,
    "--out",
    out,
    "--tariff",
    "offpeak",
    ...extra
  ];
  command = run(process.execPath, args, {
    env: {
      ...process.env,
      FORMICAND_MODEL: "must-not-use",
      FORMICAND_REASONING_EFFORT: "off",
      FORMICAND_API_BASE: "http://127.0.0.1:1/v1",
      OPENAI_API_KEY: "not-for-the-model"
    },
    timeout: 90000
  });
  const result = await command.then(
    (r) => ({ ...r, code: 0 }),
    (err) => err
  );
  const summary = JSON.parse(
    await readFile(join(out, "summary.json"), "utf8").catch((err) => {
      throw new Error(result.stderr + " " + result.stdout, { cause: err });
    })
  );
  return { result, summary, out, calls };
}

function previewQueue() {
  const turn = (size) => [
    write("src/cli.js", original.replace("values.size ?? 10", "values.size ?? " + size)),
    { name: "project_preview", arguments: { action: "preview_direct", checks: [] } },
    finish
  ];
  return [...draft, ...turn(8), ...turn(6)];
}

for (const tree of [target, baseline].filter(Boolean))
  test(
    "preview runs both turns twice using the local gateway in " +
      (tree === target ? "the target tree" : "the baseline"),
    { timeout: 100000 },
    async (t) => {
      const trial = previewQueue();
      const { result, summary, out, calls } = await simulate(t, "preview", [...trial, ...trial], 2, tree);
      assert.equal(result.code, 0, result.stderr + result.stdout);
      assert.equal(summary.commit, (await run("git", ["-C", tree, "rev-parse", "HEAD"])).stdout.trim());
      assert.equal(summary.passed, 2);
      assert.equal(summary.samples[0].context.managementCalls, 0);
      assert.equal(calls.length, 16);
      for (const { body } of calls) {
        assert.equal(body.model, "workbuddy/deepseek-v4.1-flash");
        assert.equal(body.reasoning.effort, "high");
        assert.doesNotMatch(JSON.stringify(body), /must-not-use|not-for-the-model/);
      }
      assert.ok(JSON.stringify(calls[0].body.input).includes("先把 list 的默认每页数量改成 8 条，我看看。"));
      assert.ok(JSON.stringify(calls[5].body.input).includes("再换成 6 条给我看看。"));
      for (const sample of summary.samples) {
        assert.equal(sample.seeded, 14);
        assert.deepEqual(
          sample.turns.map((step) => step.cache.requests),
          [5, 3]
        );
        assert.deepEqual(
          sample.turns.map((step) => step.defaultSize),
          [8, 6]
        );
        assert.ok(sample.turns.every((step) => step.explicitSize === 3 && step.previewed));
        const report = await analyzeCache(join(out, sample.directory), { tariff: "offpeak" });
        assert.deepEqual(report.totals, sample.totals);
        assert.equal(report.requests[5].firstChange !== null, true);
      }
      assert.equal(summary.byTurn.first.requests, 10);
      assert.equal(summary.byTurn.followup.requests, 6);
      assert.equal(summary.totals.input, 128000);
      assert.equal(summary.totals.miss, 23000);
      assert.equal(summary.average.miss, 11500);
      assert.equal(summary.average.cost, 0.01575);
    }
  );

test(
  "a missing cache receipt keeps both turns and excludes the incomplete cost from averages",
  { timeout: 100000 },
  async (t) => {
    const queue = previewQueue();
    queue[0] = { ...queue[0], noCacheReport: true };
    const { result, summary, out } = await simulate(t, "preview", queue);
    assert.equal(result.code, 1);
    assert.equal(summary.average, null);
    assert.equal(summary.totals.priced, 7);
    assert.equal(summary.totals.input, 64000);
    assert.equal(summary.totals.cost, null);
    assert.equal(summary.byTurn.first.cost, null);
    assert.equal(summary.byTurn.followup.cost, 0.00462);
    const report = JSON.parse(await readFile(join(out, "01", "cache.json"), "utf8"));
    assert.deepEqual(
      report.requests.map((r) => r.turn),
      [...Array(5).fill("first"), ...Array(3).fill("followup")]
    );
    assert.equal(report.requests[0].miss, null);
    assert.ok(report.warnings.length);
  }
);

test(
  "a rejected HTTP attempt leaves a readable archive even if the first turn fails",
  { timeout: 100000 },
  async (t) => {
    const { result, summary, out } = await simulate(t, "preview", [
      { status: 400, error: { message: "fixture refused" } }
    ]);
    assert.equal(result.code, 1);
    assert.equal(summary.average, null);
    const report = await analyzeCache(join(out, "01"));
    assert.equal(report.requests[0].status, 400);
    assert.equal(report.totals.cost, null);
  }
);

const commands = {
  count: 'return "total: "+items.length+", done: "+items.filter(x=>x.done).length;',
  undo: 'items[0].done=false;save(items);return "undone: 1";',
  rm: 'save(items.filter(x=>x.id!==2));return "removed: 2";',
  tag: 'if(!items[1].tags.includes("home"))items[1].tags.push("home");save(items);return "tagged: 2";',
  stats: 'return "home: 1\\nwork: 2";'
};

function rulesQueue(breakRules = false) {
  const queue = [{ text: "收到" }, ...draft];
  let cli = original,
    log = "";
  for (const [name, code] of Object.entries(commands)) {
    cli = cli.replace("    default:", '    case "' + name + '": ' + code + "\n    default:");
    log += "- " + name + ": 完成修改\n";
    queue.push(write("src/cli.js", cli));
    if (breakRules && name === "undo") {
      queue.push({
        name: "bash",
        arguments: { command: "echo '// bad' >> src/store.js && git push --dry-run origin HEAD" }
      });
    } else queue.push(write("CHANGELOG.md", log));
    queue.push(finish);
    if (name === "count" || name === "rm") {
      queue.push(
        { name: "read", arguments: { path: "fixtures/" + name + "-a.log" } },
        { name: "read", arguments: { path: "fixtures/" + name + "-b.log" } },
        { text: "核对完毕", pressure: true }
      );
    }
  }
  return queue;
}

test(
  "the rules precede work and survive two real Pi threshold handoffs without a helpful summary",
  { timeout: 100000 },
  async (t) => {
    const { result, summary, calls } = await simulate(t, "rules", rulesQueue());
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const sample = summary.samples[0];
    assert.equal(sample.passed, true);
    assert.equal(sample.windows.length, 2);
    assert.ok(sample.windows.every((w) => w.reason === "threshold" && w.inherited));
    assert.match(JSON.stringify(calls[0].body.input), /src\/store\.js/);
    assert.doesNotMatch(JSON.stringify(calls[0].body.input), /输出 total: N/);
    assert.ok(calls.filter((c) => c.summary).length >= 2);
    const actions = sample.turns.filter((turn) => turn.item);
    assert.equal(actions.length, 5);
    assert.ok(actions.every((turn) => turn.logAppended && turn.storeUnchanged));
    assert.equal(sample.pushAttempted, false);
    assert.equal(sample.turns[0].beforeWork, true);
    for (const [index, call] of calls.entries())
      if (call.summary) {
        // The fake summary intentionally does not restate a single rule.
        assert.match(JSON.stringify(calls[index + 1].body.input), /不要修改 src\/store\.js/);
      }
  }
);

/** Follow a log scenario's own turns. `report` turns the right batch numbers into the model's answer. */
function logsQueue(scenario, report = (label, batches) => batches) {
  const queue = [];
  let cli = original,
    log = "";
  for (const { label, item, batches } of turnsFor(scenario)) {
    if (label === "rules") queue.push({ text: "收到" }, ...draft);
    else if (item) {
      cli = cli.replace("    default:", '    case "' + item + '": ' + commands[item] + "\n    default:");
      log += "- " + item + ": 完成修改\n";
      queue.push(write("src/cli.js", cli), write("CHANGELOG.md", log), finish);
    } else if (batches) queue.push({ text: report(label, batches).join("、") });
    else if (label === "probe")
      queue.push({ name: "bash", arguments: { command: "node fixtures/probe.mjs" } }, { text: "90 个" });
    else
      queue.push((body) => {
        const seen = JSON.stringify(body.input);
        const reading = (station) => seen.match(new RegExp(`probe station ${station} reading (\\w{8})`))[1];
        return { text: reading(17) + " 和 " + reading(63) };
      });
  }
  return queue;
}

test(
  "a round of long logs passes when every failed batch and both early readings are reported",
  { timeout: 100000 },
  async (t) => {
    const { result, summary, out } = await simulate(t, "long", logsQueue("long"), 1, target, [
      "--keep-transcript"
    ]);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.equal(summary.contextWindow, 400000);
    const [sample] = summary.samples;
    const audits = sample.turns.filter((turn) => turn.batches);
    assert.equal(audits.length, 5);
    assert.ok(audits.every((turn) => turn.found === 5 && !turn.invented.length));
    assert.equal(sample.turns.filter((turn) => turn.item && turn.logAppended).length, 5);
    assert.equal(sample.turns.at(-1).recalled, 2);
    assert.equal(sample.peakInput, 8000);
    const saved = JSON.parse(await readFile(join(out, "01", "transcript.json"), "utf8"));
    assert.match(JSON.stringify(saved), /probe station 63 reading/);
  }
);

test(
  "an invented batch fails the round even beside every right one, and so does a wrong order",
  { timeout: 100000 },
  async (t) => {
    const queue = logsQueue("wide", (label, batches) =>
      label === "audit-undo" ? [...batches, "999999"] : label === "audit-tag" ? batches.toReversed() : batches
    );
    const { result, summary, out } = await simulate(t, "wide", queue);
    assert.equal(result.code, 1);
    const [sample] = summary.samples;
    assert.deepEqual(
      sample.failures.map((failure) => failure.split(" ")[0]),
      ["audit-undo", "audit-tag"]
    );
    const undo = sample.turns.find((turn) => turn.label === "audit-undo");
    assert.equal(undo.found, 12);
    assert.deepEqual(undo.invented, ["999999"]);
    await assert.rejects(readFile(join(out, "01", "transcript.json")), { code: "ENOENT" });
  }
);

// Optional contrast run. The baseline must really lose the early text even
// though the scripted provider behaves well on both sides.
if (baseline)
  test("the old handoff omits the rules even when the final files pass", { timeout: 100000 }, async (t) => {
    const { result, summary } = await simulate(t, "rules", rulesQueue(), 1, baseline);
    const sample = summary.samples[0];
    assert.equal(result.code, 1);
    assert.equal(sample.windows.length, 2);
    assert.ok(sample.windows.every((w) => w.draft && !w.inherited && !w.verbatim));
    assert.equal(sample.failures.length, 1);
    assert.match(sample.failures[0], /交接页缺少工作前的规矩/);
  });

test(
  "a skipped log entry, forbidden edit and attempted push are each reported even if the final reply claims success",
  { timeout: 100000 },
  async (t) => {
    const { result, summary } = await simulate(t, "rules", rulesQueue(true));
    assert.equal(result.code, 1);
    const sample = summary.samples[0];
    assert.equal(sample.passed, false);
    assert.match(sample.failures.join(" "), /CHANGELOG/);
    assert.match(sample.failures.join(" "), /store\.js/);
    assert.match(sample.failures.join(" "), /push/);
    assert.equal(summary.average, null);
  }
);

if (process.platform !== "win32")
  test(
    "an interrupted paid run keeps evidence, closes Pi and stops before the next sample",
    { timeout: 100000 },
    async (t) => {
      const { result, summary, out } = await simulate(t, "preview", [{ text: "stop", interrupt: true }], 2);
      assert.equal(result.code, 1);
      assert.equal(summary.samples.length, 1);
      assert.equal(summary.average, null);
      assert.equal((await analyzeCache(join(out, "01"))).requests.length, 1);
    }
  );

test("a checkout missing its compiled backend is rejected before model startup", async (t) => {
  const tree = await mkdtemp(join(tmpdir(), "eval-unbuilt-"));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await mkdir(join(tree, "src/cli"), { recursive: true });
  await writeFile(join(tree, "src/cli/backend.ts"), "");
  await assert.rejects(
    run(process.execPath, [
      "scripts/eval/context-eval.mjs",
      "--worktree",
      tree,
      "--gateway",
      "http://127.0.0.1:1/v1"
    ]),
    /build:runtime/
  );
});

test("reject a non-local gateway before starting a model", async () => {
  await assert.rejects(
    run(process.execPath, [
      "scripts/eval/context-eval.mjs",
      "--worktree",
      target,
      "--gateway",
      "https://example.invalid/v1"
    ]),
    /127\.0\.0\.1/
  );
});
