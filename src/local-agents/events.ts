import { sanitizeRecording } from "../kit/redact.js";
import { summarizeToolArgs } from "../runtime/tool-event-summary.js";

type Delta = "text_delta" | "thinking_delta";
type Tool = { toolCallId: string; toolName: string };
export interface LocalUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
}
const result = (text: string) => ({ content: [{ type: "text", text: text.slice(0, 32_000) }] });

/** Raw Pi JSON events. Batch partials only, preserving the order of completed messages and tools. */
export class LocalEvents {
  private timer?: NodeJS.Timeout;
  private text = "";
  private kind?: Delta;
  private readonly running = new Map<string, Tool>();
  private readonly updates = new Map<string, string>();
  private readonly ended = new Set<string>();
  private turn = false;
  constructor(private readonly secrets: string[]) {}
  private write(type: string, fields: Record<string, unknown> = {}) {
    const event = { type, occurredAt: new Date().toISOString(), ...fields };
    process.stdout.write(JSON.stringify(sanitizeRecording(event, this.secrets)) + "\n");
  }

  private defer() {
    this.timer ??= setTimeout(() => this.flush(), 100);
  }
  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.text)
      this.write("message_update", { assistantMessageEvent: { type: this.kind, delta: this.text } });
    this.text = "";
    for (const [id, text] of this.updates) {
      const tool = this.running.get(id);
      if (tool) this.write("tool_execution_update", { ...tool, partialResult: result(text) });
    }
    this.updates.clear();
  }
  start() {
    this.write("agent_start");
  }
  begin() {
    if (this.turn) return;
    this.turn = true;
    this.write("turn_start");
    this.write("message_start", { message: { role: "assistant", content: [] } });
  }
  delta(kind: Delta, text: string) {
    if (!text) return;
    this.begin();
    if (kind !== this.kind) this.flush();
    this.kind = kind;
    this.text += text;
    if (this.text.length >= 4096) this.flush();
    else this.defer();
  }
  message(responseId: string, model: string, text: string, stopReason: string, usage?: LocalUsage) {
    this.begin();
    this.flush();
    this.write("message_end", {
      message: {
        role: "assistant",
        responseId,
        model,
        timestamp: Date.now(),
        stopReason,
        content: text ? [{ type: "text", text }] : [],
        ...(usage
          ? {
              usage: {
                input: usage.input,
                output: usage.output,
                cacheRead: usage.cacheRead ?? 0,
                cacheWrite: usage.cacheWrite ?? 0,
                tokenUsageReported: true,
                cacheReadReported: usage.cacheRead !== undefined,
                cacheWriteReported: usage.cacheWrite !== undefined,
                totalTokens: usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
                ...(usage.cost === undefined ? {} : { cost: { total: usage.cost } })
              }
            }
          : {})
      }
    });
    this.write("turn_end");
    this.turn = false;
  }
  toolStart(id: string, name: string, args: unknown) {
    if (this.running.has(id) || this.ended.has(id)) return;
    this.flush();
    const tool = { toolCallId: id, toolName: name };
    this.running.set(id, tool);
    this.write("tool_execution_start", { ...tool, args: summarizeToolArgs(args).args });
  }
  toolUpdate(id: string, text: string) {
    if (!this.running.has(id)) return;
    this.updates.set(id, text);
    this.defer();
  }
  toolEnd(id: string, text: string, isError: boolean, details?: Record<string, unknown>) {
    const tool = this.running.get(id);
    if (!tool) return;
    this.flush();
    this.write("tool_execution_end", { ...tool, result: { ...result(text), details }, isError });
    this.running.delete(id);
    this.ended.add(id);
  }
  finish(error?: string) {
    this.flush();
    for (const id of this.running.keys()) this.toolEnd(id, error ?? "Tool ended without a result", true);
    if (this.turn) this.write("turn_end");
    this.write("agent_end", { messages: [], ...(error ? { error } : {}) });
  }
}
