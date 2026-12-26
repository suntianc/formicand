// Item mapping adapted from Paseo 41b6cfdc codex/tool-call-mapper.ts and
// codex-app-server-agent.ts (Apache-2.0, Copyright (c) 2025-present Mohamed
// Boudra). Formicand records one edit per path and only public reasoning summaries.
import { isRecord } from "../../kit/is-record.js";
import type { LocalEvents, LocalUsage } from "../events.js";

type Frame = Record<string, unknown>;
const text = (v: unknown) => (typeof v === "string" ? v : "");
const records = (v: unknown): Frame[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

function lineCounts(kind: unknown, diff: string) {
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  // Add/delete carry raw file contents. Updates carry a unified diff.
  if (kind === "add") return { additions: lines.length, deletions: 0 };
  if (kind === "delete") return { additions: 0, deletions: lines.length };
  let additions = 0,
    deletions = 0,
    hunk = false;
  for (const line of lines) {
    if (line.startsWith("@@")) hunk = true;
    if (!hunk && (line.startsWith("+++ ") || line.startsWith("--- "))) continue;
    if (line.startsWith("+")) additions++;
    if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

function commandTool(item: Frame) {
  const actions = records(item.commandActions);
  if (actions.length === 1) {
    const action = actions[0];
    const path = text(action.path);
    if (action.type === "read") return { name: "read", args: { path } };
    if (action.type === "listFiles") return { name: "ls", args: { path } };
    if (action.type === "search") return { name: "grep", args: { path, pattern: text(action.query) } };
  }
  return { name: "bash", args: { command: text(item.command), cwd: text(item.cwd) } };
}

function mcpOutput(item: Frame) {
  if (isRecord(item.error)) return text(item.error.message);
  if (!isRecord(item.result)) return "";
  return (
    records(item.result.content)
      .map((block) => text(block.text))
      .join("\n") ||
    (item.result.structuredContent != null ? JSON.stringify(item.result.structuredContent) : "")
  );
}

export class CodexMessages {
  private readonly running = new Map<string, Frame>();
  private readonly ended = new Set<string>();
  private readonly partial = new Map<string, string>();
  private readonly outputs = new Map<string, string>();
  private readonly usageSamples = new Set<number>();
  private usage?: LocalUsage;
  private answer = "";
  private compacted = false;
  private plan = "";
  hasCommands = false;

  constructor(
    private readonly events: LocalEvents,
    private readonly aliases: ReadonlyMap<string, string>
  ) {}

  item(id: unknown) {
    if (typeof id === "string") return this.running.get(id);
  }

  private tokens(value: unknown) {
    if (!isRecord(value) || !isRecord(value.last) || !isRecord(value.total)) return;
    // The total includes previous turns and, on resume, prior attempts. A
    // repeated cumulative sample is not another generation.
    const total = count(value.total.totalTokens);
    if (total === undefined || this.usageSamples.has(total)) return;
    const input = count(value.last.inputTokens),
      output = count(value.last.outputTokens);
    if (input === undefined || output === undefined) return;
    this.usageSamples.add(total);
    const cached = count(value.last.cachedInputTokens);
    const written = count(value.last.cacheWriteInputTokens);
    const usage = (this.usage ??= { input: 0, output: 0 });
    usage.input += Math.max(0, input - (cached ?? 0) - (written ?? 0));
    usage.output += output;
    if (cached !== undefined) usage.cacheRead = (usage.cacheRead ?? 0) + cached;
    if (written !== undefined) usage.cacheWrite = (usage.cacheWrite ?? 0) + written;
  }

  private compact() {
    if (!this.compacted) this.events.delta("thinking_delta", "Codex 已压缩上下文，继续处理任务。\n");
    this.compacted = true;
  }

  private files(id: string, item: Frame, done: boolean) {
    for (const change of records(item.changes)) {
      if (!isRecord(change.kind) || !text(change.path)) continue;
      const path = text(change.path),
        key = id + ":" + path;
      const move = text(change.kind.move_path);
      const failed = done && item.status !== "completed";
      const stats = failed ? { additions: 0, deletions: 0 } : lineCounts(change.kind.type, text(change.diff));
      const details = { path, ...(move ? { destination: move } : {}), ...stats };
      this.events.toolStart(key, change.kind.type === "add" ? "write" : "edit", details);
      const label = path + (move ? " → " + move : "") + " +" + stats.additions + " -" + stats.deletions;
      if (done) this.events.toolEnd(key, failed ? path + " (not applied)" : label, failed, details);
      else this.events.toolUpdate(key, label);
    }
  }

  private process(item: Frame, done: boolean) {
    const id = text(item.id);
    if (!id || this.ended.has(id)) return;
    item = { ...this.running.get(id), ...item };
    if (!done) this.running.set(id, item);
    const streamed = this.partial.get(id) ?? "";
    const output = this.outputs.get(id) ?? "";
    switch (item.type) {
      case "agentMessage":
        if (done) {
          const answer = text(item.text) || streamed;
          if (answer.startsWith(streamed)) this.events.delta("text_delta", answer.slice(streamed.length));
          if (item.phase !== "commentary" && answer.trim()) this.answer = answer;
        }
        break;
      case "plan":
      case "reasoning":
        if (done && !streamed) {
          const summary = Array.isArray(item.summary) ? item.summary.map(text).join("\n") : text(item.text);
          if (summary) this.events.delta("thinking_delta", summary + "\n");
        }
        break;
      case "contextCompaction":
        if (done) this.compact();
        break;
      case "commandExecution": {
        this.hasCommands = true;
        const { name, args } = commandTool(item);
        this.events.toolStart(id, name, args);
        if (done)
          this.events.toolEnd(
            id,
            text(item.aggregatedOutput) || output,
            item.status !== "completed" || (typeof item.exitCode === "number" && item.exitCode !== 0),
            { exitCode: item.exitCode }
          );
        break;
      }
      case "mcpToolCall": {
        const server = text(item.server);
        const assigned = this.aliases.get(server);
        const name =
          assigned === "formicand"
            ? text(item.tool)
            : "mcp__" + (assigned ?? server) + "__" + text(item.tool);
        this.events.toolStart(id, name, item.arguments);
        if (done)
          this.events.toolEnd(
            id,
            mcpOutput(item) || output,
            item.status !== "completed" ||
              !!item.error ||
              (isRecord(item.result) && item.result.isError === true)
          );
        break;
      }
      case "fileChange":
        this.files(id, item, done);
        break;
      case "webSearch":
        this.events.toolStart(id, "search", { query: text(item.query) });
        if (done) this.events.toolEnd(id, text(item.query), false);
        break;
    }
    if (done) {
      this.running.delete(id);
      this.ended.add(id);
      this.partial.delete(id);
      this.outputs.delete(id);
    }
  }

  observe(method: string, p: Frame) {
    const id = text(p.itemId);
    if (id && this.ended.has(id)) return;
    switch (method) {
      case "thread/tokenUsage/updated":
        this.tokens(p.tokenUsage);
        break;
      case "thread/compacted":
        this.compact();
        break;
      case "turn/plan/updated": {
        const plan = [
          text(p.explanation),
          ...records(p.plan).map((row) => "[" + text(row.status) + "] " + text(row.step))
        ]
          .filter(Boolean)
          .join("\n");
        if (plan && plan !== this.plan) this.events.delta("thinking_delta", plan + "\n");
        this.plan = plan;
        break;
      }
      case "item/started":
      case "item/completed":
        if (isRecord(p.item)) this.process(p.item, method === "item/completed");
        break;
      case "item/agentMessage/delta":
      case "item/reasoning/summaryTextDelta":
      case "item/plan/delta": {
        const delta = text(p.delta);
        this.partial.set(id, (this.partial.get(id) ?? "") + delta);
        this.events.delta(method === "item/agentMessage/delta" ? "text_delta" : "thinking_delta", delta);
        break;
      }
      case "item/fileChange/patchUpdated":
        this.process({ id, type: "fileChange", changes: p.changes }, false);
        break;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
      case "item/mcpToolCall/progress": {
        const output = ((this.outputs.get(id) ?? "") + (text(p.delta) || text(p.message))).slice(-32000);
        this.outputs.set(id, output);
        const item = this.item(id);
        if (item?.type === "fileChange") {
          for (const change of records(item.changes))
            this.events.toolUpdate(id + ":" + text(change.path), output);
        } else this.events.toolUpdate(id, output);
        break;
      }
      case "turn/completed":
        if (isRecord(p.turn))
          for (const item of records(p.turn.items))
            if (item.status !== "inProgress") this.process(item, true);
        break;
    }
  }

  finish(turnId: string, model: string, status: unknown) {
    this.events.message(
      turnId,
      model,
      this.answer,
      status === "completed" ? "stop" : status === "interrupted" ? "aborted" : "error",
      this.usage
    );
    return this.answer;
  }
}
