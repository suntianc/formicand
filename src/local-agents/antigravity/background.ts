// Adapted from T3 Code 450315e7 AntigravityChildWork.ts (MIT) and Paseo
// 41b6cfdc subagent-transcript.ts (Apache-2.0, Mohamed Boudra).
import { readdir } from "node:fs/promises";
import { isRecord } from "../../kit/is-record.js";
import { AgyFailure } from "./errors.js";
import { boundedText, managed, nativeStep, readBlock } from "./native.js";
import type { Frame } from "./protocol.js";

const generated = (id: string) => ["brain", id, ".system_generated"];
const transcript = (id: string) => [...generated(id), "logs", "transcript.jsonl"];
const childId = /^[a-z0-9][\w-]{0,254}$/i;
function json(line: string) {
  try {
    return JSON.parse(line) as unknown;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function parse(line: string) {
  const item = json(line);
  return isRecord(item) ? item : undefined;
}

async function jsonFiles(root: string, path: string[]) {
  const dir = await managed(root, path, true);
  if (!dir) return [];
  const files = (await readdir(dir.path)).filter((name) => name.endsWith(".json"));
  if (files.length > 2048) throw new AgyFailure("session");
  return files;
}

async function inbox(root: string, id: string) {
  const path = [...generated(id), "messages"];
  const files = await jsonFiles(root, path);
  const messages: Frame[] = [];
  let read: Frame = {};
  for (const name of files) {
    const item = parse(await boundedText(root, [...path, name]));
    if (!item) continue;
    if (name === "read.json") read = item;
    else messages.push({ ...item, id: item.id ?? name.slice(0, -5) });
  }
  return { messages, read };
}
function time(item: Frame, otherwise: number) {
  const at = typeof item.timestamp === "string" ? Date.parse(item.timestamp) : NaN;
  return Number.isFinite(at) ? at : otherwise;
}

// Child launches can already be "completed" on ACP while their worker is
// still running. Check reports (including idle notices), newer instructions,
// descendants and live swarm membership independently of the launch call.
async function workers(
  root: string,
  id: string,
  ancestors: string[],
  old: Set<string>,
  reported: Set<string>
) {
  if (ancestors.includes(id) || ancestors.length > 8) throw new AgyFailure("session");
  const dir = [...generated(id), "subagents"];
  const files = await jsonFiles(root, dir);
  const roster = parse(await boundedText(root, [...generated(id), "swarm", "members.json"]));
  const members = new Map<string, Frame>();
  if (isRecord(roster?.members))
    for (const item of Object.values(roster.members)) {
      if (
        isRecord(item) &&
        typeof item.conversation_id === "string" &&
        item.role !== "coordinator" &&
        item.conversation_id !== id
      )
        members.set(item.conversation_id, item);
    }
  const children = new Set([...files.map((name) => name.slice(0, -5)), ...members.keys()]);
  const { messages, read } = await inbox(root, id);
  const reports = new Map<string, number>();
  let stopped = -Infinity;
  for (const item of messages) {
    const source = isRecord(item.sourceMetadata) ? item.sourceMetadata.conversationId : undefined;
    const sender = item.sender === "system" ? source : item.sender;
    if (
      item.sender === "system" &&
      !source &&
      typeof item.content === "string" &&
      /^\[Notice\].*stopped due to (?:server restart|user force cancellation)/s.test(item.content)
    )
      stopped = Math.max(stopped, time(item, -Infinity));
    if (item.priority === "MESSAGE_PRIORITY_HIGH" && typeof item.id === "string" && read[item.id] !== true)
      return true;
    if (typeof sender !== "string" || !children.has(sender)) continue;
    reports.set(sender, Math.max(reports.get(sender) ?? -Infinity, time(item, Infinity)));
  }
  for (const child of children) {
    if (!childId.test(child) || old.has(child)) continue;
    const member = members.get(child);
    const record = parse(await boundedText(root, [...dir, child + ".json"]));
    if (
      record?.state === "SUBAGENT_STATE_KILLED" ||
      member?.killed === true ||
      [member?.desired_state, member?.phase].some((value) => value === "KILLED" || value === "STOPPED")
    ) {
      reported.add(child);
      continue;
    }
    if (member) {
      if (member.wake_mode === "working") return true;
    } else if (record?.state !== "SUBAGENT_STATE_IDLE") {
      const last = Math.max(stopped, reports.get(child) ?? -Infinity);
      if (last === -Infinity && !reported.has(child)) return true;
      const next = await inbox(root, child);
      if (next.messages.some((item) => item.sender === id && time(item, -Infinity) > last)) return true;
    }
    if (await workers(root, child, [...ancestors, id], old, reported)) return true;
    reported.add(child);
  }
  return false;
}

const running = /^(?:RUNNING|IN_PROGRESS|PENDING)$/i;
export class Background {
  private readonly tasks = new Set<string>();
  private readonly children = new Set<string>();
  private readonly reported = new Set<string>();
  private readonly prior = new Set<string>();
  private offset = 0;
  private skippingLine = false;
  private index = -1;
  private awaitingReply = false;
  private final?: string;
  private started = false;
  constructor(
    private readonly root: string,
    private readonly id: string,
    private readonly signal: AbortSignal
  ) {}
  async start() {
    this.index = (await nativeStep(this.root, this.id, this.signal))?.idx ?? -1;
    if (this.started) {
      // A cancelled prompt can leave an unanswered planner record. Keep
      // worker start/finish evidence, but never wait for the old reply.
      await this.readSteps();
      this.awaitingReply = false;
      this.final = undefined;
      return;
    }
    this.started = true;
    this.offset = (await managed(this.root, transcript(this.id)))?.size ?? 0;
    const path = [...generated(this.id), "subagents"];
    for (const name of await jsonFiles(this.root, path)) this.prior.add(name.slice(0, -5));
  }

  output(text: string, tool: string, raw?: unknown) {
    if (tool === "bash" || tool === "powershell") {
      const start = /^Tool is running as a background task with task id: (\S+)$/m.exec(text)?.[1];
      if (start) this.tasks.add(start);
    } else if (tool === "manage_task") {
      const cancelled = /^(?:Created At: .*\nCompleted At: .*\n)*Task "([^"]+)" cancelled\.\s*$/.exec(
        text
      )?.[1];
      if (cancelled) this.tasks.delete(cancelled);
    } else if (tool === "invoke_subagent") {
      const marker = "Created the following subagent:";
      const body = text.slice(text.includes(marker) ? text.indexOf(marker) + marker.length : 0);
      const start = body.indexOf("{"),
        end = body.lastIndexOf("}");
      const record = isRecord(raw) ? raw : parse(body.slice(start, end + 1));
      const id = record?.conversationId ?? record?.conversation_id;
      if (typeof id === "string" && childId.test(id)) {
        this.prior.delete(id);
        this.children.add(id);
      }
    } else if (tool === "manage_subagents") {
      const list = /^You have \d+ active subagent\(s\):\r?\n([^\r\n]+)/m.exec(text)?.[1];
      const statuses = list ? json(list) : undefined;
      if (Array.isArray(statuses))
        for (const status of statuses) {
          if (
            !isRecord(status) ||
            typeof status.conversationId !== "string" ||
            !this.children.has(status.conversationId)
          )
            continue;
          if (status.state === "idle" || status.state === "killed") this.reported.add(status.conversationId);
          else this.reported.delete(status.conversationId);
        }
    }
  }
  private step(step: Frame) {
    const content = typeof step.content === "string" ? step.content : "";
    if (step.type === "PLANNER_RESPONSE") {
      this.awaitingReply = Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
      this.final =
        step.status === "DONE" &&
        (!Array.isArray(step.tool_calls) || !step.tool_calls.length) &&
        content.trim()
          ? content
          : undefined;
      return;
    }
    if (step.type === "CHECKPOINT") return;
    this.final = undefined;
    if (step.type === "SYSTEM_MESSAGE") {
      const header = content.match(/^\[Message\] [^\r\n]*/m)?.[0];
      // Only the first message header belongs to the sender. Tool output
      // after "content=" can quote another command's finish notice.
      const at = header?.indexOf(" content=") ?? -1;
      const sender = header && at >= 0 ? /\bsender=([^ ]+)/.exec(header.slice(0, at))?.[1] : undefined;
      const body = header && at >= 0 ? header.slice(at + 9) : content;
      const end = /^Task id "([^"]+)" finished with result:/.exec(body)?.[1];
      if (end && sender === end) this.tasks.delete(end);
      const idle = /^Subagent ([\w-]+) has gone idle\.?/.exec(body)?.[1];
      if (idle) this.reported.add(idle);
      if ((end && sender === end) || idle || header?.includes("MESSAGE_PRIORITY_HIGH"))
        this.awaitingReply = true;
    } else if (
      step.type === "INVOKE_SUBAGENT" ||
      step.type === "MANAGE_TASK" ||
      step.type === "MANAGE_SUBAGENTS"
    ) {
      this.output(content, step.type.toLowerCase());
    } else if (running.test(String(step.status))) this.output(content, "bash");
  }

  private async readSteps() {
    const limit = 4 * 1024 * 1024;
    for (;;) {
      const block = await readBlock(this.root, transcript(this.id), this.offset, limit);
      if (!block) return;
      const { bytes, more } = block;
      let start = 0;
      while (start < bytes.length) {
        const newline = bytes.indexOf(10, start);
        // A large file dump can span many reads. Scan through its LF,
        // including when the writer has not appended it yet, then resume
        // at the next JSON record without accumulating the whole line.
        if (this.skippingLine || (newline < 0 && start === 0 && more)) {
          this.skippingLine = newline < 0;
          start = newline < 0 ? bytes.length : newline + 1;
          continue;
        }
        if (newline < 0 && more) break;
        const end = newline < 0 ? bytes.length : newline;
        const step = parse(bytes.toString("utf8", start, end));
        if (step) this.step(step);
        else if (newline < 0) break; // JSON record is still being appended.
        start = end + (newline < 0 ? 0 : 1);
      }
      this.offset += start;
      if (!more) return;
    }
  }
  async state(active: boolean, answered: boolean, rejected: boolean) {
    await this.readSteps();
    const native = await nativeStep(this.root, this.id, this.signal, this.index);
    const busy = await workers(this.root, this.id, [], this.prior, this.reported);
    // After an ACP denial agy 1.6.4 fails the rest of that batch and
    // returns end_turn. No further planner reply will arrive for it.
    if (rejected) this.awaitingReply = false;
    const pending =
      busy ||
      (!rejected && native?.pending === true) ||
      this.tasks.size > 0 ||
      (this.awaitingReply && !answered) ||
      [...this.children].some((id) => !this.reported.has(id));
    // The planner can publish a provisional DONE while a worker is live.
    // Never reuse that row to settle its subsequent reply.
    if (active || pending) {
      this.final = undefined;
      if (native?.final) this.index = native.idx;
    } else if (answered) this.awaitingReply = false;
    return { pending, final: !!this.final || native?.final === true, text: this.final, error: native?.error };
  }
}
