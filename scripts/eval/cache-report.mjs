#!/usr/bin/env node
/** Offline report for Formicand's incrementally encoded request archives. */
import { readdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readModelRequestArchive } from "../../dist/src/storage/model-request-recorder.js";
import { counts, period, priceOptions, pricing, summarize } from "./cache-pricing.mjs";

export { summarize };

async function archives(source) {
  if ((await stat(source)).isFile()) return [source];
  // Never traverse the project, the Pi session transcript or a raw retry snapshot.
  for (const dir of [source, join(source, "main"), join(source, "sessions", "main")]) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const files = entries
      .filter((e) => e.isFile() && /(?:^|-)requests\.jsonl$/.test(e.name))
      .map((e) => join(dir, e.name));
    if (files.length) return files.sort();
  }
  throw new Error("未找到 *-requests.jsonl 请求归档");
}

async function records(file) {
  try {
    return await readModelRequestArchive(file);
  } catch (error) {
    // JSON.parse includes a slice of the recording in its SyntaxError.
    const reason = error instanceof SyntaxError ? "JSON 记录不完整或格式错误" : error.message;
    throw new Error(basename(file) + " — " + reason, { cause: error });
  }
}

// Compare the content the provider received, including tool order and schemas.
// For strings @ is a Unicode code point offset. Don't print any content.
function difference(a, b, path) {
  if (a === b) return null;
  if (a === undefined) return path + " (+)";
  if (b === undefined) return path + " (-)";
  if (typeof a === "string" && typeof b === "string") {
    let position = 0;
    const other = b[Symbol.iterator]();
    for (const char of a) {
      if (char !== other.next().value) break;
      position++;
    }
    return path + "@" + position;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const change = difference(a[i], b[i], path + "[" + i + "]");
      if (change) return change;
    }
    return null;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const left = Object.keys(a),
      right = Object.keys(b);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      if (left[i] !== right[i]) return path + ".{key " + i + "}";
      const key = left[i];
      const change = difference(a[key], b[key], path + "." + key);
      if (change) return change;
    }
    return null;
  }
  return path;
}

function snapshot(payload) {
  const body = payload.request;
  const field = ["input", "messages", "contents"].find((name) => Array.isArray(body[name]));
  const items = field ? body[field] : [];
  const { model, instructions, system, systemInstruction, tools, ...params } = body;
  if (field) delete params[field];
  const prompts = items.filter((item) => item.role === "system" || item.role === "developer");
  return {
    model,
    field,
    items,
    params,
    tools: tools ?? payload.tools,
    prompts,
    system: { instructions, system, systemInstruction },
    fallback:
      !prompts.length && instructions === undefined && system === undefined && systemInstruction === undefined
        ? payload.systemPrompt
        : undefined
  };
}

function compare(previous, current) {
  if (!previous)
    return {
      firstChange: null,
      systemChanged: null,
      toolsChanged: null,
      sharedItems: null,
      preserved: null,
      historyChange: null,
      historyRole: null
    };
  const system =
    Object.keys(current.system)
      .map((key) => difference(previous.system[key], current.system[key], key))
      .find(Boolean) ?? difference(previous.fallback, current.fallback, "systemPrompt");
  const tools = difference(previous.tools, current.tools, "tools");
  const systemChanged = Boolean(system || difference(previous.prompts, current.prompts, "prompts"));
  const field = current.field;
  let sharedItems = 0;
  let history = previous.field === field ? null : "history";
  if (field && !history) {
    const max = Math.max(previous.items.length, current.items.length);
    while (sharedItems < max) {
      history = difference(
        previous.items[sharedItems],
        current.items[sharedItems],
        field + "[" + sharedItems + "]"
      );
      if (history) break;
      sharedItems++;
    }
  }
  const changed = current.items[sharedItems] ?? previous.items[sharedItems];
  const historyRole = changed?.role ?? changed?.type ?? null;
  const systemItem =
    systemChanged && (historyRole === "developer" || historyRole === "system") ? history : null;
  const prefix = difference(previous.model, current.model, "model") ?? system ?? systemItem ?? tools;
  const preserved = Boolean(
    field && !prefix && !systemChanged && previous.field === field && sharedItems === previous.items.length
  );
  return {
    systemChanged,
    toolsChanged: Boolean(tools),
    historyChange: history,
    historyRole,
    sharedItems,
    preserved,
    firstChange: prefix ?? history ?? difference(previous.params, current.params, "options") ?? "="
  };
}

export async function analyzeCache(source, options = {}) {
  const prices = pricing(options);
  const calls = new Map();
  for (const file of await archives(source)) {
    for (const row of await records(file)) {
      if (!["model_request", "model_response_http", "model_response"].includes(row.type)) continue;
      const id = row.requestId;
      if (typeof id !== "string" || !id) throw new Error(basename(file) + " 缺少 requestId");
      if (row.type === "model_request") {
        if (calls.has(id)) throw new Error(basename(file) + " 存在重复请求编号");
        if (!row.payload?.request || !Number.isFinite(Date.parse(row.occurredAt)))
          throw new Error(basename(file) + " 缺少请求正文或时间");
        calls.set(id, { row });
        continue;
      }
      const call = calls.get(id);
      if (!call) throw new Error(basename(file) + " 回执缺少对应请求");
      if (row.type === "model_response_http") call.status = row.payload.status;
      else call.message = row.payload.message;
    }
  }
  if (!calls.size) throw new Error("归档中没有模型请求");
  const previous = new Map();
  const warnings = new Set();
  const requests = [...calls.values()]
    .sort((a, b) => Date.parse(a.row.occurredAt) - Date.parse(b.row.occurredAt))
    .map(({ row, status, message }, i) => {
      const { taskId, agentId, runId, occurredAt, payload, requestId } = row;
      const stream = JSON.stringify([taskId, agentId]);
      const time = Date.parse(occurredAt);
      if (prices.tariff === "auto" && new Date(time + 28800000).getUTCFullYear() !== 2026)
        warnings.add("仅内置 2026 年中国节假日，其他年份按北京时间周一至周五估算。");
      const tariff = period(prices, time);
      const current = snapshot(payload);
      const changes = compare(previous.get(stream), current);
      previous.set(stream, current);
      return {
        index: i + 1,
        taskId,
        agentId,
        runId,
        requestId,
        occurredAt,
        model: current.model ?? payload.model?.id,
        status: status ?? null,
        stopReason: message?.stopReason ?? null,
        tariff,
        ...counts(message?.usage, prices[tariff]),
        ...changes
      };
    });
  const totals = summarize(requests);
  if (totals.priced < requests.length)
    warnings.add("部分请求缺少用量或缓存回执。未知项和受影响的合计显示为 —，已知小计仅含可计价请求。");
  return { prices, requests, totals, warnings: [...warnings] };
}

const show = (value) => (value === null ? "—" : value);
const flag = (value) => (value === null ? "—" : value ? "变" : "同");
const money = (cost) => (cost === null ? "—" : cost.toFixed(8));
export function printReport({ prices, requests, totals, warnings }) {
  console.log("计价基准", prices.model, prices.asOf, prices.source);
  if (prices.tariff === "auto") console.log("北京时间，2026 年放假安排", prices.holidays);
  console.log(prices.unit, "命中 / 未命中 / 输出", "计价", prices.tariff);
  for (const key of ["offpeak", "peak"]) {
    const { hit, miss, output } = prices[key];
    console.log(key, hit, miss, output);
  }
  if (Object.keys(prices.overrides).length) console.log("手动单价", JSON.stringify(prices.overrides));
  console.log(
    "#\t请求编号\tHTTP\t输入\t命中\t未命中\t输出\t元\t档位\t系统\t工具\t相同项\t完整前缀\t首处差异（下标和 @ 字符偏移从 0 开始）\t消息差异"
  );
  for (const r of requests)
    console.log(
      [
        r.index,
        r.requestId.slice(0, 8),
        r.status,
        r.input,
        r.hit,
        r.miss,
        r.output,
        money(r.cost),
        r.tariff,
        flag(r.systemChanged),
        flag(r.toolsChanged),
        r.sharedItems,
        r.preserved === null ? null : r.preserved ? "是" : "否",
        r.firstChange,
        r.historyChange !== r.firstChange ? r.historyChange : null
      ]
        .map(show)
        .join("\t")
    );
  console.log(
    [
      "合计",
      totals.requests,
      "",
      totals.input,
      totals.hit,
      totals.miss,
      totals.output,
      money(totals.cost),
      "",
      totals.systemChanges,
      totals.toolChanges,
      "",
      totals.preservedPrefixes + "/" + totals.comparisons
    ]
      .map(show)
      .join("\t")
  );
  console.log(
    "输入命中率",
    totals.hitRate === null ? "—" : (100 * totals.hitRate).toFixed(2) + "%",
    "可计价",
    totals.priced + "/" + totals.requests,
    "已知小计",
    money(totals.knownCost),
    "元"
  );
  for (const warning of warnings) console.log(warning);
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { ...priceOptions, json: { type: "boolean" }, help: { type: "boolean" } }
    });
    if (values.help || positionals.length !== 1) {
      console.log(
        "node scripts/eval/cache-report.mjs DIR_OR_FILE [--json] [--tariff auto|peak|offpeak] [--hit-price N] [--miss-price N] [--output-price N]"
      );
      if (!values.help) process.exitCode = 1;
    } else {
      const report = await analyzeCache(resolve(positionals[0]), values);
      if (values.json) console.log(JSON.stringify(report, null, 2));
      else printReport(report);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
