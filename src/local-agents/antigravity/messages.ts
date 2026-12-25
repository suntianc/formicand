// agy sometimes reports an API failure as a successful assistant message.
// See Paseo 41b6cfdc turn-error.ts (Apache-2.0, Mohamed Boudra) and
// T3 Code 450315e7 AntigravityProtocol.ts (MIT).
import { isRecord } from "../../kit/is-record.js";
import type { LocalEvents, LocalUsage } from "../events.js";
import { agyError, parseTurnError, transient } from "./errors.js";
import type { Frame } from "./protocol.js";

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
export function turnUsage(frame: Frame): LocalUsage | undefined {
  const ext = isRecord(frame._meta) ? frame._meta.antigravity : undefined;
  const usage = isRecord(ext) && isRecord(ext.turnUsage) ? ext.turnUsage : frame.usage;
  if (!isRecord(usage)) return;
  const input = count(usage.inputTokens),
    output = count(usage.outputTokens);
  if (input === undefined || output === undefined) return;
  return {
    input,
    output,
    cacheRead: count(usage.cachedReadTokens),
    cacheWrite: count(usage.cachedWriteTokens)
  };
}

const retryReasons = {
  busy: "模型繁忙",
  rate: "请求过于频繁",
  network: "网络连接中断",
  timeout: "请求超时",
  service: "服务暂时不可用",
  unknown: ""
};
const retryLine = /\b(?:retrying|retry in|will retry|retry attempt|API error \(attempt \d+)\b/i;
const errorStarts = [
  "⚠",
  "agent executor error:",
  "failed to construct executor:",
  "API error (attempt ",
  "Retrying after ",
  "Retrying in "
];
export class AgyMessages {
  private thought = false;
  private buffered = "";
  private lineStart = true;
  private text = "";
  private readonly retries = new Set<string>();
  private slow?: NodeJS.Timeout;
  private last = "";
  private stderrTail = "";
  usage?: LocalUsage;
  constructor(
    private readonly events: LocalEvents,
    private readonly model: string
  ) {}

  waiting() {
    clearTimeout(this.slow);
    this.slow = setTimeout(() => {
      this.events.delta("thinking_delta", "Antigravity 仍在等待模型响应。\n");
    }, 15_000);
  }
  stop() {
    clearTimeout(this.slow);
  }
  advance() {
    this.stop();
    this.retries.clear();
  }
  retry(line: string) {
    const reason = transient(line) ?? "unknown";
    if (this.retries.has(reason)) return;
    this.retries.add(reason);
    const prefix = retryReasons[reason];
    this.events.delta("thinking_delta", "Antigravity " + (prefix ? prefix + "，" : "") + "正在重试请求。\n");
    console.error("[formicand] Antigravity retry", reason);
  }
  stderr(text: string) {
    const lines = (this.stderrTail + text).split(/\r?\n/);
    this.stderrTail = (lines.pop() ?? "").slice(-4096);
    for (const line of lines) if (retryLine.test(line)) this.retry(line);
  }

  private publish(text: string) {
    if (!text) return;
    if (text.trim()) this.advance();
    if (!this.thought) this.text += text;
    this.events.delta(this.thought ? "thinking_delta" : "text_delta", text);
  }

  // agy can split the warning sign, status and message across many frames.
  // Hold a possible failure through the end of the model step. An example in
  // a code fence or a warning followed by an explanation is ordinary prose.
  chunk(text: string, thought = false) {
    if (thought !== this.thought) {
      this.flush();
      this.lineStart = true;
      this.thought = thought;
    }
    for (const part of text.split(/(?<=\n)/)) {
      if (!part) continue;
      const line = this.buffered + part;
      const start = this.buffered || this.lineStart;
      this.lineStart = part.endsWith("\n");
      if (start && errorStarts.some((prefix) => prefix.startsWith(line) || line.startsWith(prefix))) {
        this.buffered = line;
        // A complete retry notice is progress, not part of the answer.
        if (this.lineStart && /^(?:API error \(attempt \d+|Retrying (?:after|in) )/i.test(line)) this.flush();
      } else {
        this.buffered = "";
        this.publish(line);
      }
    }
  }

  private flush() {
    const line = this.buffered;
    this.buffered = "";
    if (!line) return;
    if (/^(?:API error \(attempt \d+|Retrying (?:after|in) )/i.test(line)) {
      this.retry(line);
      return;
    }
    const error = parseTurnError(this.thought ? line : this.text + line);
    if (error) throw agyError(error, this.model);
    this.publish(line);
  }
  step() {
    this.flush();
    const answered = !!this.text.trim();
    if (answered) this.last = this.text;
    this.text = "";
    this.lineStart = true;
    return answered;
  }
  finish() {
    this.step();
    return this.last;
  }
}
