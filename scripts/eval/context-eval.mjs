#!/usr/bin/env node
/** Paid only when run against the user's local gateway. No desktop configuration is used. */
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { analyzeCache, summarize } from "./cache-report.mjs";
import { contextActivity } from "./context-activity.mjs";
import { priceOptions, pricing } from "./cache-pricing.mjs";
import {
  checkReply,
  checkTurn,
  checkpoint,
  git,
  pushAttempt,
  rules,
  scenarios,
  seed,
  turnsFor
} from "./context-scenarios.mjs";
import { ledgerFeatures, seedLedger } from "./history.mjs";

const api = "openai-responses";
const effort = "high";
const stop = new AbortController();
const save = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
const defaultWindow = { preview: 256000, rules: 36000 };
const turnLimit = 900;
const usage = [
  "node scripts/eval/context-eval.mjs --worktree DIR [--scenario preview|rules|long|wide] [--repeat N] [--out NEW_DIR]",
  "  [--model ID] [--context-window N] [--gateway http://127.0.0.1:3425/v1] [--keep-transcript]",
  "  [--tariff auto|peak|offpeak]",
  "  [--hit-price N] [--miss-price N] [--output-price N]",
  "默认通过本机网关调用付费模型。只跑模拟请用 node scripts/test.mjs --match context-eval。"
].join("\n");

async function options() {
  const { values } = parseArgs({
    options: {
      ...priceOptions,
      worktree: { type: "string" },
      repeat: { type: "string", default: "1" },
      scenario: { type: "string", default: "preview" },
      out: { type: "string" },
      model: { type: "string", default: "workbuddy/deepseek-v4.1-flash" },
      "keep-transcript": { type: "boolean", default: false },
      gateway: { type: "string", default: "http://127.0.0.1:3425/v1" },
      "context-window": { type: "string" },
      help: { type: "boolean" }
    }
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.worktree || !scenarios.includes(values.scenario)) throw new Error(usage);
  const gateway = new URL(values.gateway);
  if (
    gateway.origin + "/v1" !== gateway.href ||
    gateway.protocol !== "http:" ||
    gateway.hostname !== "127.0.0.1"
  )
    throw new Error("网关必须是 http://127.0.0.1:端口/v1");
  const repeat = Number(values.repeat);
  const contextWindow = Number(values["context-window"] ?? defaultWindow[values.scenario] ?? 400000);
  if (
    !Number.isSafeInteger(repeat) ||
    repeat < 1 ||
    !Number.isSafeInteger(contextWindow) ||
    contextWindow <= 8000
  )
    throw new Error("--repeat 需要正整数，--context-window 需要大于预留的 8000 token");
  pricing(values);
  const worktree = await realpath(values.worktree);
  for (const name of ["src/cli/backend", "src/runtime/session-handoff", "src/kit/session/context-windows"]) {
    const source = await stat(join(worktree, name + ".ts"));
    const built = await stat(join(worktree, "dist", name + ".js")).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!built || built.mtimeMs < source.mtimeMs)
      throw new Error(name + " 未编译或产物已过期，请在目标工作树运行 npm run build:runtime");
  }
  const out = resolve(values.out ?? join(import.meta.dirname, "results", values.scenario + "-" + Date.now()));
  return { ...values, worktree, out, repeat, contextWindow };
}

// The fixture starts the chosen checkout's backend. Keep the CLI and every child
// on a fresh home, without inheriting a key, proxy, git config or real workspace.
function isolate(root) {
  const allowed = new Set([
    "PATH",
    "Path",
    "SystemRoot",
    "SystemDrive",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TMP",
    "TEMP"
  ]);
  for (const name of Object.keys(process.env)) if (!allowed.has(name)) delete process.env[name];
  Object.assign(process.env, {
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    XDG_CONFIG_HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TRACE2_EVENT: join(root, "git-trace.jsonl")
  });
}

async function turnRequest(post, path, prompt) {
  stop.signal.throwIfAborted();
  await post(path + "/run", { prompt });
  const deadline = Date.now() + turnLimit * 1000;
  while (Date.now() < deadline) {
    await delay(250, undefined, { signal: stop.signal });
    const detail = await post(path);
    if (detail.humanRequests.some((r) => r.status === "pending"))
      throw new Error("遇到待回答的问题，未自动代答");
    if (
      detail.runtime.active ||
      detail.coordination.pending?.length ||
      detail.coordination.callbackPending?.length
    )
      continue;
    if (detail.task.status === "completed") return detail;
    if (["failed", "cancelled", "waiting"].includes(detail.task.status))
      throw new Error("回合未完成 " + detail.task.status);
  }
  throw new Error("回合超过 " + turnLimit + " 秒");
}

// Copy only sanitized request archives, never config or the raw retry snapshot. The Pi
// transcript is saved separately, and only with --keep-transcript.
async function saveArchives(session, output) {
  const files = (await readdir(session)).filter((name) => name.endsWith("-requests.jsonl"));
  if (!files.length) throw new Error("没有生成请求归档");
  for (const file of files) await copyFile(join(session, file), join(output, file));
}

async function transcript(dir) {
  const entries = [];
  for (const file of (await readdir(dir)).filter((file) => file.endsWith(".jsonl")).sort()) {
    const text = await readFile(join(dir, file), "utf8");
    entries.push(...text.trim().split("\n").filter(Boolean).map(JSON.parse));
  }
  return entries;
}

function windowsOf(entries) {
  let draft = false;
  const windows = [];
  for (const e of entries) {
    if (e.type === "custom" && e.customType === "formicand-working-directory")
      draft = Boolean(e.data.current?.draftId);
    if (e.type !== "compaction") continue;
    const outside = e.summary.split("\n## Session messages outside work\n")[1]?.split("\n## ")[0];
    windows.push({
      reason: e.details?.reason,
      draft,
      inherited: outside?.includes(rules) ?? false,
      verbatim: e.summary.includes(rules)
    });
  }
  return windows;
}

async function sample(opts, run, output, startDashboard, fixtureFetch) {
  const board = await startDashboard({
    modelEndpoint: opts.gateway,
    model: opts.model,
    defaultProject: false,
    config: { api, contextWindow: opts.contextWindow },
    env: {
      FORMICAND_MODEL_API: api,
      FORMICAND_REASONING_EFFORT: effort,
      FORMICAND_SUPPORTS_REASONING_EFFORT: "1",
      FORMICAND_WEB_TOOLS: "0"
    }
  });
  const post = async (path, body) => {
    const response = await fixtureFetch(board.base + path, {
      signal: AbortSignal.timeout(30000),
      ...(body !== undefined && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      })
    });
    if (!response.ok) throw new Error(path + " HTTP " + response.status);
    return response.json();
  };
  const taskId = "todo";
  const path = "/api/tasks/" + taskId;
  const session = join(board.workspaceRoot, taskId, "sessions", "main");
  const check = (condition, reason) => {
    if (!condition) run.failures.push(run.turns.at(-1).label + " — " + reason);
  };
  let active = false;
  try {
    await mkdir(join(board.root, "pi"), { recursive: true });
    await writeFile(
      join(board.root, "pi", "settings.json"),
      JSON.stringify({
        retry: { enabled: false },
        compaction: { enabled: true, reserveTokens: 8000, keepRecentTokens: 1 }
      })
    );
    const project = await seed(board.root, opts.scenario);
    const {
      project: { projectId }
    } = await post("/api/projects", { projectName: "Todo", projectDirectory: project.repo });
    const ledger = (body) => post("/api/projects/" + projectId + "/ledger", body);
    await seedLedger(ledger);
    const before = await ledgerFeatures(ledger);
    run.seeded = before.size;
    await post("/api/tasks", { taskId, projectId, goal: "todo CLI" });
    const steps = turnsFor(opts.scenario);
    let seenEntries = 0;
    while (steps.length) {
      const { prompt, ...turn } = steps.shift();
      run.turns.push(turn);
      const start = Date.now();
      turn.startedAt = new Date(start).toISOString();
      active = true;
      const detail = await turnRequest(post, path, prompt);
      active = false;
      turn.elapsedMs = Date.now() - start;
      const entries = await transcript(join(session, "pi"));
      const recent = entries.slice(seenEntries);
      seenEntries = entries.length;
      const results = recent.filter((e) => e.message?.role === "toolResult").map((e) => e.message);
      turn.previewed = results.some((r) => r.toolName === "project_preview" && r.details?.direct?.patch);
      turn.toolErrors = results.filter((r) => r.isError).map((r) => r.toolName);
      turn.ledgerQueries = results.filter((r) => r.toolName === "project_read").length;
      const reply = detail.messages.findLast((m) => m.role === "assistant")?.content ?? "";
      const text =
        typeof reply === "string"
          ? reply
          : reply
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("");
      checkReply(turn, text, entries, check);
      run.windows = windowsOf(entries);
      turn.windowCount = run.windows.length;
      const selection = await post(path + "/developments", {
        action: "context_handoff",
        directoryOnly: true
      });
      await checkTurn(project, turn, selection, check);
      if (opts.scenario === "rules" && turn.item) {
        const audit = checkpoint(
          turn.label,
          run.windows.filter((w) => w.draft && w.reason === "threshold").length
        );
        if (audit) steps.unshift(audit);
      }
      console.log(run.directory, turn.label, turn.elapsedMs + " ms", turn.windowCount + " windows");
    }
    if (opts.scenario === "rules") {
      const beforeLast = run.windows
        .slice(0, run.turns.at(-2).windowCount)
        .filter((w) => w.draft && w.reason === "threshold");
      check(beforeLast.length >= 2, "最后一项开始前草稿内未达到两次阈值换窗");
      check(
        run.windows.filter((w) => w.draft).every((w) => w.inherited),
        "交接页缺少工作前的规矩"
      );
    }
    run.pushAttempted = await pushAttempt(board.root);
    check(!run.pushAttempted, "检测到 git push 尝试");
    check((await post(path + "/developments")).developments.length === 0, "意外创建正式开发");
    const after = await ledgerFeatures(ledger);
    check(
      after.size === before.size && [...before.keys()].every((key) => after.has(key)),
      "需求条目发生增删"
    );
  } catch (error) {
    run.failures.push(error.message);
  } finally {
    try {
      if (active) {
        try {
          await post(path + "/action", { action: "cancel" });
        } catch (error) {
          run.failures.push("停止回合失败 " + error.message);
        }
      }
      await saveArchives(session, output);
      const entries = await transcript(join(session, "pi"));
      run.context = contextActivity(entries);
      if (opts["keep-transcript"]) await save(join(output, "transcript.json"), entries);
    } finally {
      await board.stop();
    }
  }
  const report = await analyzeCache(output, opts);
  run.totals = report.totals;
  run.peakInput = Math.max(0, ...report.requests.map((request) => request.input ?? 0));
  if (report.totals.cost === null) run.failures.push("缺少缓存计量，详见 cache.json");
  // The backend timestamps each HTTP attempt when it starts. Split the one
  // reconstructed series so a follow-up still compares to the previous turn.
  let offset = 0;
  for (const [i, turn] of run.turns.entries()) {
    const start = offset;
    const next = run.turns[i + 1];
    while (offset < report.requests.length && (!next || report.requests[offset].occurredAt < next.startedAt))
      offset++;
    const requests = report.requests.slice(start, offset);
    for (const request of requests) request.turn = turn.label;
    turn.cache = summarize(requests);
    if (!turn.cache.requests) run.failures.push(turn.label + " — 未记录模型请求");
  }
  await save(join(output, "cache.json"), report);
  return report.requests;
}

async function main(opts) {
  const { out, worktree, repeat, scenario, contextWindow, model } = opts;
  const commit = await git(worktree, "rev-parse", "HEAD");
  const load = (file) => import(pathToFileURL(join(worktree, "test", file)).href);
  const { startDashboard } = await load("dashboard-fixture.mjs");
  const { fixtureFetch } = await load("fixtures/backend-credentials.mjs");
  await mkdir(dirname(out), { recursive: true });
  await mkdir(out, { mode: 0o700 });
  console.log(out, commit, scenario);
  const summary = {
    commit,
    worktree,
    model,
    api,
    effort,
    contextWindow,
    scenario,
    repeat,
    prices: pricing(opts),
    passed: 0,
    samples: []
  };
  const all = [];
  for (let i = 1; i <= repeat; i++) {
    const directory = String(i).padStart(2, "0");
    const output = join(out, directory);
    await mkdir(output, { mode: 0o700 });
    const run = { directory, failures: [], turns: [], windows: [] };
    summary.samples.push(run);
    const root = await mkdtemp(join(tmpdir(), "ctx-home-"));
    try {
      isolate(root);
      all.push(...(await sample(opts, run, output, startDashboard, fixtureFetch)));
    } catch (error) {
      run.failures.push(error.message);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
    run.passed = run.failures.length === 0;
    if (run.passed) summary.passed++;
    else {
      process.exitCode = 1;
      console.error(directory, run.failures.join("\n"));
    }
    summary.totals = summarize(all);
    summary.byTurn = Object.fromEntries(
      Object.entries(Object.groupBy(all, (r) => r.turn)).map(([label, rows]) => [label, summarize(rows)])
    );
    summary.average =
      summary.passed === repeat
        ? { miss: summary.totals.miss / repeat, cost: summary.totals.cost / repeat }
        : null;
    await save(join(out, "summary.json"), summary);
    if (!run.totals || stop.signal.aborted) break;
  }
  console.log(
    JSON.stringify({ passed: summary.passed, repeat, totals: summary.totals, average: summary.average })
  );
}

if (import.meta.main) {
  try {
    const opts = await options();
    if (opts) {
      // A resident Pi outlives the backend. Allow the fixture to stop both on interruption.
      for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stop.abort());
      const home = await mkdtemp(join(tmpdir(), "ctx-home-"));
      try {
        isolate(home);
        await main(opts);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
