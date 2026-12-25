// Claude stream and echo handling adapted from T3 Code 450315e7 ClaudeAdapter.ts
// (MIT) and Paseo 41b6cfdc providers/claude/agent.ts (Apache-2.0, Copyright (c)
// 2025-present Mohamed Boudra). Translate to the existing Pi trace, not a provider database.
import { randomUUID } from "node:crypto";
import { isRecord } from "../../kit/is-record.js";
import type { LocalEvents, LocalUsage } from "../events.js";
import { toolName } from "./permissions.js";

type Frame = Record<string, unknown>;
export function echoedPromptUuids(message: Frame): string[] {
  if (message.type === "user" && message.isReplay === true && typeof message.uuid === "string")
    return [message.uuid];
  if (message.type !== "result" && message.type !== "assistant" && message.type !== "stream_event") return [];
  const uuids = message.user_message_uuids;
  if (Array.isArray(uuids) && uuids.length)
    return uuids.filter((uuid): uuid is string => typeof uuid === "string");
  const uuid = message.user_message_uuid;
  if (typeof uuid === "string") return [uuid];
  return [];
}
export function contentText(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []
    )
    .join("");
}
function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function tokenUsage(row: unknown): LocalUsage | undefined {
  if (!isRecord(row)) return;
  const input = number(row.input_tokens);
  const output = number(row.output_tokens);
  if (input === undefined || output === undefined) return;
  return {
    input,
    output,
    cacheRead: number(row.cache_read_input_tokens),
    cacheWrite: number(row.cache_creation_input_tokens)
  };
}

interface Response {
  id: string;
  text: string;
  model: string;
  usage?: LocalUsage;
  stop: string;
}

/** Claude may split one assistant reply into several complete content frames with the same
 * message id and cumulative usage. Count only the last usage for that response. */
export class ClaudeMessages {
  private current?: Response;
  private streamed = "";
  private lastText = "";
  private cost = 0;
  private readonly emitted = new Set<string>();
  private responses = 0;
  private reported = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  constructor(
    private readonly events: LocalEvents,
    private readonly model: string
  ) {}

  private flush() {
    const pending = this.current;
    if (!pending) return;
    this.current = undefined;
    if (this.emitted.has(pending.id)) return;
    this.emitted.add(pending.id);
    this.responses++;
    if (pending.usage) {
      this.reported.input += pending.usage.input;
      this.reported.output += pending.usage.output;
      this.reported.cacheRead += pending.usage.cacheRead ?? 0;
      this.reported.cacheWrite += pending.usage.cacheWrite ?? 0;
    }
    const text = pending.text || this.streamed;
    this.streamed = "";
    if (text) this.lastText = text;
    this.events.message(pending.id, pending.model, text, pending.stop, pending.usage);
  }
  private partial(frame: Frame) {
    const event = frame.event;
    if (!isRecord(event)) return;
    if (event.type === "message_start") {
      this.flush();
      this.streamed = "";
      this.events.begin();
    }
    if (event.type === "message_delta" && this.current?.usage && isRecord(event.usage)) {
      this.current.usage.output = number(event.usage.output_tokens) ?? this.current.usage.output;
    }
    if (event.type !== "content_block_delta" || !isRecord(event.delta)) return;
    const { type, text, thinking } = event.delta;
    if (type === "text_delta" && typeof text === "string") {
      this.streamed += text;
      this.events.delta(type, text);
    }
    if (type === "thinking_delta" && typeof thinking === "string") this.events.delta(type, thinking);
  }
  private assistant(frame: Frame) {
    const message = frame.message;
    if (!isRecord(message)) return;
    const id =
      typeof message.id === "string"
        ? message.id
        : typeof frame.uuid === "string"
          ? frame.uuid
          : randomUUID();
    if (this.current?.id !== id) this.flush();
    const reply: Response = this.current ?? {
      id,
      model: typeof message.model === "string" ? message.model : this.model,
      text: "",
      stop: "stop"
    };
    this.current = reply;
    reply.text += contentText(message.content);
    reply.usage = tokenUsage(message.usage) ?? reply.usage;
    if (!Array.isArray(message.content)) return;
    for (const part of message.content) {
      if (
        !isRecord(part) ||
        part.type !== "tool_use" ||
        typeof part.name !== "string" ||
        typeof part.id !== "string"
      )
        continue;
      reply.stop = "toolUse";
      const input = part.input;
      const args =
        isRecord(input) && typeof input.file_path === "string" ? { ...input, path: input.file_path } : input;
      this.events.toolStart(part.id, toolName(part.name), args);
    }
  }
  observe(frame: Frame) {
    if (frame.type === "stream_event") this.partial(frame);
    if (frame.type === "assistant") this.assistant(frame);
    if (frame.type === "user" && isRecord(frame.message) && Array.isArray(frame.message.content)) {
      for (const block of frame.message.content) {
        if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string")
          continue;
        this.flush();
        this.events.toolEnd(block.tool_use_id, contentText(block.content), block.is_error === true);
      }
    }
    if (
      frame.type === "tool_progress" &&
      typeof frame.tool_use_id === "string" &&
      typeof frame.tool_name === "string"
    ) {
      this.events.toolStart(frame.tool_use_id, toolName(frame.tool_name), {});
      const description =
        typeof frame.description === "string"
          ? frame.description
          : String(frame.elapsed_time_seconds ?? 0) + "s";
      this.events.toolUpdate(frame.tool_use_id, description);
    }
  }

  result(frame: Frame) {
    const text = typeof frame.result === "string" ? frame.result.trim() : "";
    // Result usage covers the whole turn. Never add it on top of the assistant messages.
    if (!this.current && !this.responses)
      this.current = { id: randomUUID(), model: this.model, text, stop: "stop" };
    if (this.current) {
      if (!this.current.text && text) this.current.text = text;
      // The assistant block's output count can be provisional. Attribute only
      // the balance of the turn to this reply, preserving missing cache fields.
      const turn = tokenUsage(frame.usage);
      if (turn && turn.input >= this.reported.input && turn.output >= this.reported.output) {
        this.current.usage = {
          input: turn.input - this.reported.input,
          output: turn.output - this.reported.output,
          cacheRead:
            turn.cacheRead === undefined
              ? this.current.usage?.cacheRead
              : Math.max(0, turn.cacheRead - this.reported.cacheRead),
          cacheWrite:
            turn.cacheWrite === undefined
              ? this.current.usage?.cacheWrite
              : Math.max(0, turn.cacheWrite - this.reported.cacheWrite)
        };
      }
      const total = number(frame.total_cost_usd);
      if (total !== undefined && total >= this.cost && this.current.usage) {
        this.current.usage.cost = total - this.cost;
        this.cost = total;
      }
    }
    this.flush();
    const response = text || this.lastText.trim();
    this.responses = 0;
    this.reported = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    this.lastText = "";
    return response;
  }

  end() {
    this.flush();
  }
}
