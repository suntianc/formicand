import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SettingsManager, shouldCompact } from "@earendil-works/pi-coding-agent";
import {
  contextBudget,
  planCleanup,
  resultAllowance,
  textTokens
} from "../dist/src/kit/session/context-budget.js";
import { recentGrowth, recentReadProtection } from "../dist/src/kit/session/context-feedback.js";
import { registerToolResultTrim } from "../dist/src/kit/session/context-windows.js";
import { fitHistoryPage, historyPage, sessionHistory } from "../dist/src/kit/session/session-history.js";
import {
  archivedToolResultPath,
  copyToolResultArchives,
  prepareToolResult,
  readArchivedToolResult
} from "../dist/src/kit/session/tool-results.js";
import { fakeEventHandlers } from "./fixtures/fake-pi-events.mjs";
import { contextActivity } from "../scripts/eval/context-activity.mjs";

const defaults = SettingsManager.inMemory().getCompactionSettings();
const off = { ...defaults, enabled: false };

test("notice, pressure and cleanup fit ahead of the actual Pi threshold", () => {
  for (const [window, pressure] of [
    [32768, 13107],
    [64000, 39424],
    [128000, 103424],
    [200000, 164000],
    [272000, 223040],
    [1000000, 820000]
  ]) {
    const budget = contextBudget(window, pressure, defaults);
    assert.equal(budget.pressureAt, pressure);
    assert.equal(budget.pressure, false);
    assert.equal(contextBudget(window, pressure + 1, defaults).pressure, true);
    assert.ok(budget.editAt <= budget.noticeAt && budget.noticeAt < pressure);
    assert.ok(pressure + budget.bufferTokens <= budget.effectiveTokens);
    assert.equal(shouldCompact(budget.effectiveTokens, window, defaults), false);
    assert.equal(shouldCompact(budget.effectiveTokens + 1, window, defaults), true);
    assert.ok(budget.cleanupTarget < pressure);
  }
  assert.equal(contextBudget(1000000, 130000, defaults).editAt, 100000);
  assert.equal(contextBudget(64000, 49000, off).effectiveTokens, 64000);
  assert.equal(contextBudget(64000, 49000, off).pressureAt, 52480);
});

test("a batch aims below pressure but never for less than the minimum", () => {
  const early = contextBudget(200000, 110000, defaults);
  assert.equal(early.minimumSavings, 50000);
  assert.equal(early.targetSavings, early.minimumSavings);
  const urgent = contextBudget(200000, 170000, defaults);
  assert.equal(urgent.minimumSavings, 10000);
  assert.equal(urgent.targetSavings, 170000 - urgent.cleanupTarget);
  assert.ok(urgent.targetSavings > 40000);
  const next = contextBudget(200000, urgent.cleanupTarget + 1, defaults);
  assert.equal(next.pressure, false);
  assert.equal(next.minimumSavings, early.minimumSavings);
});

test("tiny and over-reserved windows have finite, non-negative limits", () => {
  for (const window of [1, 2, 127, 2048, 32768]) {
    for (const reserveTokens of [0, 1, window - 1, window, window + 1, Number.MAX_SAFE_INTEGER]) {
      const b = contextBudget(window, window + 1, { enabled: true, reserveTokens });
      assert.ok(Object.values(b).every((v) => typeof v === "boolean" || (Number.isSafeInteger(v) && v >= 0)));
      assert.equal(b.effectiveTokens, Math.max(0, window - reserveTokens));
      assert.equal(b.remainingTokens, 0);
      assert.ok(b.editAt <= b.noticeAt && b.noticeAt <= b.pressureAt && b.pressureAt <= b.effectiveTokens);
      assert.ok(b.minimumSavings >= 1);
    }
  }
});

function candidate(savings, suffixTokens, flags = {}) {
  return {
    savings,
    suffixTokens,
    marked: false,
    duplicate: false,
    refetchable: false,
    fresh: false,
    unseen: false,
    ...flags
  };
}

test("choose a later equivalent batch for a reported cache hit, without crossing priority tiers", () => {
  const budget = contextBudget(200000, 150000, defaults);
  const oldest = candidate(50000, 140000);
  const latest = candidate(50000, 60000);
  const plan = (candidates, cache) => planCleanup(candidates, budget, cache, null);
  const baseline = plan([oldest, latest], null);
  assert.deepEqual(baseline.selected, [oldest]);
  assert.equal(baseline.estimatedRewrite, null);
  assert.equal(baseline.estimatedSuffix, 90000);
  assert.deepEqual(plan([oldest, latest], 0).selected, [oldest]);
  const hit = plan([oldest, latest], 145000);
  assert.deepEqual(hit.selected, [latest]);
  assert.equal(hit.estimatedSavings, baseline.estimatedSavings);
  assert.equal(hit.estimatedPrefix, 90000);
  assert.equal(hit.estimatedSuffix, 10000);
  assert.equal(hit.estimatedRewrite, 10000);
  const marked = { ...oldest, marked: true };
  const duplicate = { ...oldest, duplicate: true };
  const read = { ...oldest, refetchable: true };
  assert.deepEqual(plan([marked, { ...latest, duplicate: true }], 145000).selected, [marked]);
  assert.deepEqual(plan([duplicate, { ...latest, refetchable: true }], 145000).selected, [duplicate]);
  assert.deepEqual(plan([read, latest], 145000).selected, [read]);
});

test("batch release stops at its target, accepts a worthwhile partial batch and rejects crumbs", () => {
  const budget = contextBudget(200000, 170000, defaults);
  const items = [150000, 120000, 90000, 60000, 30000].map((suffix) => candidate(15000, suffix));
  assert.deepEqual(planCleanup(items, budget, 169000, 1).selected, items.slice(0, 3));
  assert.equal(planCleanup(items.slice(0, 2), budget, null, null).estimatedSavings, 30000);
  assert.equal(planCleanup([candidate(9999, 10000)], budget, null, null), undefined);
  assert.equal(planCleanup([], budget, null, null), undefined);
});

test("defer churn and expensive early edits, but at pressure capacity takes priority", () => {
  const ordinary = contextBudget(1000000, 300000, defaults);
  const items = [candidate(51000, 280000)];
  assert.equal(planCleanup(items, ordinary, 290000, null), undefined);
  assert.equal(planCleanup(items, ordinary, null, 2), undefined);
  assert.deepEqual(planCleanup(items, ordinary, null, 3).selected, items);
  const urgent = contextBudget(1000000, 900000, defaults);
  assert.deepEqual(planCleanup(items, urgent, 890000, 1).selected, items);
});

test("fresh results go only under pressure, and only when older ones cannot free enough", () => {
  const ordinary = contextBudget(200000, 120000, defaults);
  const fresh = [100000, 70000].map((suffix) => candidate(30000, suffix, { refetchable: true, fresh: true }));
  const settled = candidate(50000, 110000);
  assert.equal(planCleanup(fresh, ordinary, null, null), undefined);
  assert.deepEqual(planCleanup([settled, ...fresh], ordinary, null, null).selected, [settled]);
  assert.deepEqual(planCleanup([settled, ...fresh], ordinary, 119000, null).selected, [settled]);
  const urgent = contextBudget(200000, 170000, defaults);
  const enough = candidate(urgent.minimumSavings, 160000);
  assert.deepEqual(planCleanup([enough, ...fresh], urgent, null, null).selected, [enough]);
  const short = candidate(urgent.minimumSavings - 1, 160000);
  assert.deepEqual(planCleanup([short, ...fresh], urgent, null, null).selected, [short, ...fresh]);
});

test("results no request has carried yet go only when the next request cannot fit", () => {
  const unseen = [
    candidate(40000, 90000, { fresh: true, unseen: true }),
    candidate(40000, 50000, { fresh: true, unseen: true })
  ];
  const seen = candidate(15000, 120000, { fresh: true });
  const old = candidate(12000, 150000);
  const plan = (candidates, used) =>
    planCleanup(candidates, contextBudget(200000, used, defaults), null, null)?.selected;
  // 200,000 - 16,384 leaves 183,616 before a handoff, with pressure from 164,000.
  assert.equal(plan(unseen, 183616), undefined);
  assert.deepEqual(plan([seen, ...unseen], 183616), [seen]);
  assert.deepEqual(plan([old, seen, ...unseen], 183616), [old]);
  // Freeing the minimum is not enough if the next request would still not fit.
  assert.deepEqual(plan([old, seen, ...unseen], 183616 + 20000), [old, seen]);
  // Then only as many unseen ones as the gap takes, not a full batch.
  assert.deepEqual(plan([old, seen, ...unseen], 183616 + 30000), [old, seen, unseen[0]]);
  // Older results that close the gap are enough, even below the usual minimum.
  const small = candidate(2500, 150000);
  assert.deepEqual(plan([small, ...unseen], 183616 + 672), [small]);
  assert.equal(plan([small], 183616), undefined);
  // When nothing can make it fit, the handoff gets the unseen results whole.
  assert.deepEqual(plan([old, seen, ...unseen], 183616 + 110000), [old, seen]);
});

test("without a reserve the next request still needs room for its reply", () => {
  const unseen = [90000, 60000, 30000].map((suffix) =>
    candidate(5000, suffix, { fresh: true, unseen: true })
  );
  for (const compaction of [off, { ...defaults, reserveTokens: 0 }]) {
    const plan = (used) => planCleanup(unseen, contextBudget(64000, used, compaction), null, null)?.selected;
    // 64,000 - 8,192 leaves 55,808 for input.
    assert.equal(plan(55808), undefined);
    assert.deepEqual(plan(55809), unseen.slice(0, 1));
    assert.deepEqual(plan(62000), unseen.slice(0, 2));
  }
});

test("offline batch observations omit content and do not cross models or windows", () => {
  const message = {
    role: "assistant",
    model: "sample",
    provider: "local",
    content: [],
    usage: { input: 400, cacheRead: 1500, cacheWrite: 100, output: 10 }
  };
  const decision = {
    type: "custom",
    customType: "formicand-context-budget",
    data: { estimatedSavings: 9000, estimatedPrefix: "private", extra: "private" }
  };
  const report = (next, ...boundary) =>
    contextActivity([{ message }, decision, ...boundary, { message: next }]).batches[0];
  const batch = report(message);
  assert.equal(batch.nextMiss, 500);
  assert.equal(batch.estimatedSavings, 9000);
  assert.doesNotMatch(JSON.stringify(batch), /private|extra/);
  assert.equal(report({ ...message, model: "other" }).nextMiss, null);
  assert.equal(report({ ...message, provider: "other" }).nextMiss, null);
  assert.equal(report({ ...message, usage: undefined }).nextMiss, null);
  for (const type of ["compaction", "model_change"]) assert.equal(report(message, { type }).nextMiss, null);
});

test("admission is bounded by the space before the working buffer, and tightens per result as it fills", () => {
  const budgets = [0, 40000, 70000, 85000, 100000].map((used) => contextBudget(100000, used, off));
  assert.deepEqual(
    budgets.map((b) => b.resultBudget),
    [45904, 25904, 2500, 1250, 0]
  );
  assert.deepEqual(
    budgets.map((b) => b.turnBudget),
    [91808, 51808, 21808, 7500, 0]
  );
  assert.equal(resultAllowance(budgets[1], 0), 25904);
  assert.equal(resultAllowance(budgets[1], 51558), 250);
  assert.equal(resultAllowance(budgets[1], 60000), 0);
  assert.ok(
    contextBudget(64000, 40000, defaults).resultBudget < contextBudget(64000, 40000, off).resultBudget
  );
  const admit = (value, limit) =>
    prepareToolResult({ toolName: "read", content: [{ type: "text", text: value }] }, limit);
  assert.equal(admit("a".repeat(4000), 1000).replacement, undefined);
  assert.ok(admit("a".repeat(4001), 1000).replacement);
  assert.ok(admit("中".repeat(4000), 1000).replacement);
  assert.equal(admit("中".repeat(4000), undefined).replacement, undefined);
  for (const limit of [undefined, 25904]) {
    assert.equal(admit("中".repeat(20000), limit).replacement, undefined);
    assert.ok(admit("a".repeat(20001), limit).replacement, "the character limit holds in an empty window");
  }
  assert.equal(admit("ok", 0).replacement, undefined, "do not replace a receipt with a larger pointer");
  for (const limit of [32, 64, 128, 512]) {
    const { tokens, replacement } = admit("证据🙂".repeat(1000), limit);
    assert.equal(tokens, textTokens(replacement.content[0].text));
    assert.ok(tokens <= limit);
    assert.ok(replacement.content[0].text.isWellFormed());
  }
});

test("trusted control previews keep whole recent receipts within their allowance", () => {
  const calls = Array.from({ length: 50 }, (_, step) => ({
    toolName: "computer_act",
    step,
    dispatchStatus: "sent",
    requestId: "request-" + step,
    params: "private"
  }));
  const receipt = (limit) => {
    const result = prepareToolResult(
      {
        toolName: "cua_script",
        details: { dispatchStatus: "sent", requiresObservation: true, calls },
        content: [{ type: "text", text: "private".repeat(2000) }]
      },
      limit
    );
    assert.ok(result.tokens <= limit);
    const text = result.replacement.content[0].text;
    assert.doesNotMatch(text, /private/);
    assert.match(text, /Full output saved to: tool-results\//);
    return JSON.parse(text.split("Preview:\n")[1].split("\n")[0]);
  };
  const preview = receipt(256);
  assert.equal(preview.dispatchStatus, "sent");
  assert.equal(preview.inputCount, calls.length);
  assert.ok(preview.recentInputs.length < calls.length);
  assert.equal(preview.recentInputs.at(-1).requestId, "request-49");
  assert.deepEqual(receipt(64), { dispatchStatus: "sent", requiresObservation: true });
});

test("parallel images debit the turn, nested calls do not, and model selection resets the allowance", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "budget-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { on, handlers } = fakeEventHandlers();
  registerToolResultTrim({
    on,
    getSettings: () => ({
      compaction: {
        enabled: true,
        reserveTokens: 0,
        modelOverrides: { "local/small": { reserveTokens: 40000 } }
      }
    })
  });
  const ctx = {
    model: { provider: "local", id: "small" },
    getContextUsage: () => ({ tokens: 21000, contextWindow: 64000 }),
    sessionManager: { getSessionFile: () => join(dir, "session.jsonl"), getBranch: () => [] }
  };
  const run = handlers.get("tool_result");
  const output = { toolName: "read", toolCallId: "txt", content: [{ type: "text", text: "x".repeat(1600) }] };
  const screenshot = {
    toolName: "computer_observe",
    toolCallId: "image",
    content: [{ type: "image", mimeType: "image/png", data: "ZmFrZQ==" }]
  };
  assert.equal(await run({ ...screenshot, parentToolCallId: "nested" }, ctx), undefined);
  assert.equal(await run(output, ctx), undefined);
  await handlers.get("turn_start")();
  assert.equal(await run(screenshot, ctx), undefined);
  assert.match((await run(output, ctx)).content[0].text, /Full output saved to:/);
  ctx.model.id = "large";
  await handlers.get("model_select")();
  const larger = { ...output, content: [{ type: "text", text: "x".repeat(12000) }] };
  assert.equal(await run(larger, ctx), undefined);
  ctx.model.id = "small";
  await handlers.get("model_select")();
  assert.match((await run(larger, ctx)).content[0].text, /Full output saved to:/);
  ctx.sessionManager.getSessionFile = () => undefined;
  assert.equal(await run(larger, ctx), undefined);
});

test("many parallel results stay whole while there is room, and a tight step archives only what no longer fits", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "budget-parallel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { on, handlers } = fakeEventHandlers();
  registerToolResultTrim({ on, getSettings: () => ({ compaction: { enabled: true, reserveTokens: 8000 } }) });
  let usage;
  const ctx = {
    model: { provider: "local", id: "sample" },
    getContextUsage: () => usage,
    sessionManager: { getSessionFile: () => join(dir, "session.jsonl"), getBranch: () => [] }
  };
  const step = async (count, chars) => {
    await handlers.get("turn_start")();
    const event = { toolName: "read", content: [{ type: "text", text: "x".repeat(chars) }] };
    const replies = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        handlers.get("tool_result")({ ...event, toolCallId: "read-" + i }, ctx)
      )
    );
    return replies.map((reply) => reply !== undefined);
  };
  usage = { tokens: 95000, contextWindow: 400000 };
  assert.ok(!(await step(36, 19000)).includes(true));
  assert.deepEqual(await step(2, 20001), [true, true]);
  // Half of the 16,000 tokens left before handoff may go to this step, at 2,000 each.
  usage = { tokens: 40000, contextWindow: 64000 };
  assert.deepEqual(await step(5, 8000), [false, false, false, false, true]);
  assert.ok(!(await step(5, 4000)).includes(true));
});

test("recovered UTF-16 ranges always advance by a full code point, even at zero headroom", () => {
  const original = "x".repeat(15999) + "🙂中a";
  const first = historyPage(original);
  assert.equal(first.end, 15999);
  const second = historyPage(original, first.end);
  assert.equal(first.text + second.text, original);
  let restored = first.text;
  while (restored.length < original.length) {
    const page = historyPage(original, restored.length);
    const content = [
      { type: "text", text: "Characters " + page.start + "–" + page.end + " of " + page.length + "." },
      { type: "text", text: page.text }
    ];
    const [header, body] = fitHistoryPage(content, 0);
    assert.ok(body.text.isWellFormed());
    assert.equal(Array.from(body.text).length, 1);
    restored += body.text;
    assert.equal(
      header.text,
      "Characters " + page.start + "–" + restored.length + " of " + original.length + "."
    );
  }
  assert.equal(restored, original);
});

test("structured, error and image receipts survive a dynamic archive and a fork", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "budget-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = { type: "image", mimeType: "image/png", data: "ZmFrZQ==" };
  const original = {
    toolName: "report",
    toolCallId: "call",
    isError: true,
    content: [{ type: "text", text: "Failed" }, image],
    structuredContent: { evidence: "现场记录🙂".repeat(800) }
  };
  const { save, replacement } = prepareToolResult({ ...original, details: { status: "failed" } }, 512);
  await save(dir);
  assert.deepEqual(replacement.content[1], image);
  assert.equal(replacement.details.status, "failed");
  const entry = { id: "tool", type: "message", message: { role: "toolResult", ...original, ...replacement } };
  const path = archivedToolResultPath(entry);
  assert.ok(path);
  const fork = join(dir, "fork");
  await copyToolResultArchives(dir, fork, [entry]);
  assert.deepEqual(await readArchivedToolResult(fork, entry), original);
  const history = sessionHistory();
  assert.equal(history.entryById([entry], path).id, entry.id);
  const text = await history.read(fork, entry, { field: "structured" });
  assert.deepEqual(JSON.parse(text[1].text), original.structuredContent);
  assert.deepEqual(await history.read(fork, entry, { image: 1 }), [image]);
  const mismatched = { ...entry, message: { ...entry.message, toolCallId: "other" } };
  await assert.rejects(readArchivedToolResult(fork, mismatched), /does not match/);
});

const model = { provider: "local", id: "sample" };
const response = (total, hits = 0, writes = 0) => ({
  type: "message",
  message: {
    role: "assistant",
    model: model.id,
    provider: model.provider,
    stopReason: "toolUse",
    usage: { input: total - hits - writes, cacheRead: hits, cacheWrite: writes, output: 500 }
  }
});

test("two-step growth counts cache reads and writes, raises the buffer only and stays branch-local", () => {
  const sequence = [
    response(1000),
    response(7000, 5000),
    response(13000, 10500, 2000),
    response(19000, 16000)
  ];
  const growth = recentGrowth(sequence, model);
  assert.equal(growth, 12000);
  const baseline = contextBudget(128000, 100000, defaults);
  const raised = contextBudget(128000, 100000, defaults, growth);
  assert.equal(raised.bufferTokens, 12000);
  assert.ok(raised.pressure && !baseline.pressure);
  assert.equal(raised.effectiveTokens, baseline.effectiveTokens);
  assert.equal(contextBudget(128000, 100000, defaults, 5).bufferTokens, baseline.bufferTokens);
  assert.equal(
    contextBudget(128000, 100000, defaults, 500000).bufferTokens,
    Math.ceil(baseline.effectiveTokens * 0.2)
  );
  for (const boundary of [
    { type: "compaction" },
    { type: "model_change" },
    { type: "context_edit" },
    response(0),
    { type: "message", message: { ...sequence[0].message, usage: undefined } },
    { type: "message", message: { ...sequence[0].message, stopReason: "error" } }
  ])
    assert.equal(recentGrowth([...sequence, boundary, response(1000)], model), 0);
  assert.equal(recentGrowth(sequence, { ...model, id: "other" }), 0);
  assert.equal(recentGrowth(sequence, { ...model, provider: "other" }), 0);
  const recent = Array.from({ length: 18 }, (_, i) => response(20000 + i));
  assert.equal(recentGrowth([...sequence, ...recent], model), 2);
});

const recovered = (id, target = "original", session) => ({
  type: "message",
  id,
  message: { role: "toolResult", toolName: "read_history", details: { id: target, session } }
});
const waitTurns = (n) => Array.from({ length: n }, () => response(1000));

test("only successful same-source reads extend temporary protection, with a hard expiry", () => {
  const once = [response(1000), recovered("first")];
  const again = [...once, response(1000), recovered("second")];
  const protectedAfter = (branch, n) => recentReadProtection([...branch, ...waitTurns(n)], model);
  assert.deepEqual(protectedAfter(once, 2), new Set(["original", "first"]));
  assert.equal(protectedAfter(once, 3).size, 0);
  assert.deepEqual(protectedAfter(again, 4), new Set(["original", "first", "second"]));
  assert.equal(protectedAfter(again, 5).size, 0);
  const separate = [...once, response(1000), recovered("other", "other-id")];
  assert.equal(protectedAfter(separate, 3).size, 0);
  const foreign = [response(1000), recovered("page", "original", "another-session")];
  assert.deepEqual(protectedAfter(foreign, 0), new Set(["page"]));
  const failure = recovered("failed");
  failure.message.isError = true;
  assert.equal(protectedAfter([response(1000), failure], 0).size, 0);
  const repeated = Array.from({ length: 15 }, (_, i) => [response(1000), recovered("page-" + i)]).flat();
  assert.equal(protectedAfter(repeated, 0).size, 0);
  const fresh = [...once, ...waitTurns(7), response(1000), recovered("fresh")];
  assert.deepEqual(protectedAfter(fresh, 0), new Set(["original", "fresh"]));
  assert.equal(protectedAfter(fresh, 3).size, 0);
  assert.equal(recentReadProtection(again, { ...model, id: "other" }).size, 0);
  const parallel = [...once, recovered("second")];
  assert.deepEqual(protectedAfter(parallel, 4), new Set(["original", "first", "second"]));
  for (const type of ["compaction", "model_change"])
    assert.equal(protectedAfter([...again, { type }], 1).size, 0);
});
