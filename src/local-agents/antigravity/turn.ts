// Adapted from Paseo 41b6cfdc providers/acp-agent.ts and provider.ts
// (Apache-2.0, Copyright (c) 2025-present Mohamed Boudra) and T3 Code
// 450315e7 AntigravityProtocol.ts and AntigravityTurnOutcome.ts (MIT).
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../../kit/is-record.js";
import { watchFiles } from "../../runtime/file-watch.js";
import { untilAborted } from "../probe.js";
import type { LocalRun } from "../runner.js";
import { Background } from "./background.js";
import { AgyFailure, agyError } from "./errors.js";
import { preToolUse } from "./hook.js";
import { AgyMessages, turnUsage } from "./messages.js";
import { readBlock, managed } from "./native.js";
import type { AgyPermissions } from "./permissions.js";
import type { AgyProfile } from "./profile.js";
import { cancelled, type AgyClient, type Frame } from "./protocol.js";
import { select } from "./session.js";
import { agyOutput, agyTool, mergeCall } from "./tool-calls.js";

type Prompt = { text: string; uuid?: string };
function operation(id: string, call: Frame, hint?: string) {
  const { native, name, files } = agyTool(call);
  const target = files[0] && basename(files[0]);
  return {
    id: id.slice(0, 160),
    tool: native ?? name,
    hint,
    file: target && /^[\p{L}\p{N}_. -]{1,120}$/u.test(target) ? target : undefined
  };
}
const relayed = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}:.+/i;

export class AgyTurn {
  private readonly messages: AgyMessages;
  private returned = false;
  private readonly calls = new Map<string, Frame>();
  private readonly active = new Set<string>();
  private approvals = 0;
  private readonly ended = new Set<string>();
  private readonly denied = new Map<string, ReturnType<typeof operation>>();
  private readonly skipped = new Map<string, ReturnType<typeof operation>>();
  private pausing = false;
  private sent = false;
  private completed = false;
  private reply = false;
  private boundary = false;
  private deferred = false;
  private revision = 0;
  private wake?: () => void;
  private logOffset = 0;
  constructor(
    private readonly input: LocalRun,
    private readonly client: AgyClient,
    private readonly profile: AgyProfile,
    private readonly sessionId: string,
    private readonly background: Background,
    private readonly permissions: AgyPermissions
  ) {
    this.messages = new AgyMessages(input.events, input.launch.model);
  }

  stderr(chunk: string) {
    this.messages.stderr(chunk);
  }
  private async log() {
    const block = await readBlock(this.profile.home, ["agy.log"], this.logOffset, 256 * 1024);
    if (block) {
      this.logOffset = block.end;
      this.stderr(block.bytes.toString("utf8"));
    }
  }
  pause() {
    if (this.pausing || this.completed || !this.sent) return;
    this.pausing = true;
    this.client.cancel(this.sessionId);
    this.wake?.();
  }

  private continuation() {
    // Tool IDs identify the calls in this session. Don't repeat command
    // text, file contents or the CLI error body in a new prompt.
    return [
      "Formicand denied these operations: " + JSON.stringify([...this.denied.values()]) + ".",
      ...(this.skipped.size
        ? [
            "These other operations in the same batch did not run: " +
              JSON.stringify([...this.skipped.values()]) +
              "."
          ]
        : []),
      "Do not retry denied operations or bypass the restriction. Continue the remaining permitted work.",
      this.input.tools.names.includes("submit_review")
        ? "Give your final verdict using submit_review."
        : "Give your final conclusion."
    ].join("\n");
  }

  private tool(update: Frame) {
    const id = update.toolCallId;
    if (typeof id !== "string" || !id) throw new AgyFailure("protocol");
    if (relayed.test(id) || this.ended.has(id)) return;
    const known = this.calls.get(id);
    const call = mergeCall(known, update);
    this.calls.set(id, call);
    const { name, args, detached, subagent } = agyTool(call);
    const { events } = this.input;
    const terminal = call.status === "completed" || call.status === "failed" || call.status === "cancelled";
    if (
      (!known || known.status === "pending") &&
      call.status === "failed" &&
      this.denied.size &&
      !this.denied.has(id)
    )
      this.skipped.set(id, operation(id, call));
    if (!known) {
      if (this.returned) this.deferred = true;
      this.messages.step();
      this.messages.advance();
      this.boundary = this.reply = false;
    }
    if (name !== "tool" || terminal) events.toolStart(id, name, args);
    const { text, failed, exit } = agyOutput(call);
    if (terminal || detached) {
      if (!failed && !detached)
        this.background.output(text, subagent ? "invoke_subagent" : name, call.rawOutput);
      const result = this.denied.has(id)
        ? "Formicand 已拒绝此操作。"
        : this.skipped.has(id)
          ? "同批操作已取消。"
          : text;
      events.toolEnd(id, result, failed, exit === undefined ? undefined : { exitCode: exit });
      this.active.delete(id);
      this.ended.add(id);
      if (!this.active.size) this.messages.waiting();
    } else {
      this.active.add(id);
      if (text) events.toolUpdate(id, text);
    }
  }

  private observe(id: string, update: Frame) {
    if (id !== this.sessionId || !this.sent || this.completed) return;
    const { sessionUpdate, content } = update;
    if (isRecord(update._meta) && update._meta.hideFromScrollback === true) return;
    switch (sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        if (!isRecord(content) || content.type !== "text" || typeof content.text !== "string") return;
        this.messages.chunk(content.text, sessionUpdate === "agent_thought_chunk");
        if (sessionUpdate === "agent_message_chunk" && content.text.trim() && !this.active.size)
          this.reply = true;
        this.boundary = false;
        break;
      case "tool_call":
      case "tool_call_update":
      case "tool_call_content_chunk":
        this.tool(update);
        break;
      case "usage_update": {
        // used/size counts the context window, never bill it as turn usage.
        const answered = this.messages.step();
        this.messages.usage = turnUsage(update) ?? this.messages.usage;
        if (!this.active.size && this.reply && answered) this.boundary = true;
        break;
      }
      case "state_update":
        this.boundary = update.state === "idle" && !this.active.size;
        break;
      case "current_mode_update":
        if (!this.profile.full && update.currentModeId !== "default") throw new AgyFailure("mode");
        break;
      case "config_option_update": {
        const model = select(update.configOptions, "model");
        if (model && model.current !== this.input.launch.model)
          throw new AgyFailure("model", this.input.launch.model);
        const mode = select(update.configOptions, "mode");
        if (!this.profile.full && mode && mode.current !== "default") throw new AgyFailure("mode");
        break;
      }
      case "retry":
      case "retry_update":
        this.messages.retry(JSON.stringify(update));
        break;
      case "error":
        if (update.willRetry === true || (isRecord(update.error) && update.error.willRetry === true)) {
          this.messages.retry(JSON.stringify(update.error ?? update));
          break;
        }
        throw agyError(update.error ?? update, this.input.launch.model);
      default:
        return;
    }
    this.wake?.();
  }

  private async settle(result: Frame) {
    const { stopReason } = result;
    const { model } = this.input.launch;
    if (result.error) throw agyError(result.error, model);
    if (stopReason === "cancelled") {
      if (this.pausing) return;
      throw new AgyFailure("cancelled");
    }
    if (stopReason === "max_tokens" || stopReason === "max_turn_requests") throw new AgyFailure("length");
    if (stopReason !== "end_turn" && stopReason !== "refusal") throw new AgyFailure("protocol");
    for (;;) {
      this.client.signal.throwIfAborted();
      const revision = this.revision;
      const changed = new Promise<void>((resolve) => {
        this.wake = () => {
          this.revision++;
          resolve();
        };
      });
      const active = this.active.size > 0 || this.approvals > 0;
      const rejected = this.denied.size > 0 && !active;
      const state = await this.background.state(active, this.boundary, rejected);
      if (state.error !== undefined) throw agyError(state.error, model);
      // agy maps QUOTA_EXHAUSTED to refusal. A real, different error
      // (including a native error step) always takes priority over this.
      if (stopReason === "refusal") throw new AgyFailure("quota", JSON.stringify(result._meta ?? {}), model);
      if (this.pausing) return;
      // If a frame arrived while reading the native state, check both
      // together again before consuming the reply or clearing its boundary.
      if (this.revision !== revision) continue;
      if (!this.active.size && !this.approvals && !state.pending) {
        if (rejected) return state.text;
        if (!this.deferred || this.boundary || (state.final && this.reply)) return;
        if (state.text) {
          this.messages.chunk(state.text);
          return;
        }
      } else this.reply = this.boundary = false;
      if (this.client.operation !== "background") {
        this.client.operation = "background";
        this.input.events.delta("thinking_delta", "Antigravity 正在等待后台任务和后续回复。\n");
        this.deferred = true;
      }
      // Disk-only worker reports can arrive without an ACP event. A timer
      // merely requests another read. Silence is never a completion signal.
      await untilAborted(Promise.race([changed, delay(350, undefined, { ref: false })]), this.client.signal);
    }
  }

  async run(next: Prompt) {
    const { events, controls, launch, signal } = this.input;
    const client = this.client;
    await this.background.start();
    this.logOffset = (await managed(this.profile.home, ["agy.log"]))?.size ?? 0;
    let logged = Promise.resolve();
    const stop = await watchFiles([this.profile.log], () => {
      logged = logged.then(() => this.log()).catch((error: unknown) => client.fail(error));
    });
    const cancel = () => this.pause();
    try {
      await untilAborted(controls.beforeTool(), client.signal);
      client.update = (id, update) => this.observe(id, update);
      client.promptReturned = ({ stopReason, error }) => {
        // Finish this step at its actual wire boundary. The first chunk
        // of the next reply can precede the request promise's continuation.
        if (!error && (stopReason === "end_turn" || stopReason === "refusal")) this.messages.step();
        this.returned = true;
        this.deferred = this.active.size > 0 || this.approvals > 0;
        // A usage sample for the provisional reply cannot settle work that
        // outlived the RPC. Only a later reply can do that.
        this.reply = this.boundary = false;
      };
      const inactive = () => this.pausing || this.completed || !this.sent || client.signal.aborted;
      if (!this.profile.full)
        this.input.tools.setPreToolUse(
          preToolUse(this.sessionId, async (id, call) => {
            // agy may wait for the hook to exit before acknowledging cancel.
            // Only the turn loop can wait for resume here.
            if (!inactive() && (await controls.pauseState())) this.pause();
            if (inactive())
              return {
                decision: "deny",
                reason: this.pausing ? "The assignment is paused." : "The assignment is not active."
              };
            return this.permissions.hook(id, call, this.calls.get(id));
          })
        );
      client.permission = async (params) => {
        if (params.sessionId !== this.sessionId || inactive()) return cancelled;
        const id = isRecord(params.toolCall) ? params.toolCall.toolCallId : undefined;
        if (this.returned) this.deferred = true;
        this.approvals++;
        try {
          await controls.beforeTool();
          if (inactive()) return cancelled;
          const { result, pending, denied } = await this.permissions.answer(
            params,
            typeof id === "string" ? this.calls.get(id) : undefined
          );
          if (inactive()) return cancelled;
          if (denied && typeof id === "string") {
            this.denied.set(id, operation(id, denied.call, denied.hint));
            this.messages.discardDraft();
          }
          // agy may report a pending tool in the permission request before
          // any tool_call frame. Approving the request does not finish it.
          if (pending && typeof id === "string" && !this.calls.has(id)) this.tool(pending);
          return result;
        } finally {
          this.approvals--;
          this.wake?.();
        }
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.sent = true;
      events.begin();
      this.messages.waiting();
      const result = await client.request("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text: next.text }]
      });
      const final = await this.settle(result);
      if (next.uuid) await controls.accepted([next.uuid]);
      client.signal.throwIfAborted();
      this.completed = true;
      const text = this.messages.finish(final);
      const resume = this.pausing;
      events.message(
        randomUUID(),
        launch.model,
        text,
        resume ? "aborted" : "stop",
        turnUsage(result) ?? this.messages.usage
      );
      const continuation =
        this.denied.size && !text.trim() && !this.input.tools.review ? this.continuation() : undefined;
      return { resume, text, continuation };
    } finally {
      signal.removeEventListener("abort", cancel);
      client.update = undefined;
      client.promptReturned = undefined;
      client.permission = undefined;
      this.input.tools.setPreToolUse();
      this.messages.stop();
      stop();
      await logged;
    }
  }
}

export async function runTurns(
  input: LocalRun,
  client: AgyClient,
  profile: AgyProfile,
  sessionId: string,
  brief: string,
  permissions: AgyPermissions,
  selectTurn: (turn: AgyTurn | undefined) => void
) {
  const queue: Prompt[] = [];
  const background = new Background(profile.data, sessionId, client.signal);
  const { controls } = input;
  let active: AgyTurn | undefined;
  await controls.start((text, uuid) => queue.push({ text, uuid }));
  await controls.onPause(() => active?.pause());
  let next: Prompt = { text: brief };
  let denials = 0;
  for (;;) {
    active = new AgyTurn(input, client, profile, sessionId, background, permissions);
    selectTurn(active);
    const { resume, text, continuation } = await active.run(next);
    active = undefined;
    selectTurn(undefined);
    if (resume) await untilAborted(controls.beforeTool(), client.signal);
    await controls.deliver();
    client.signal.throwIfAborted();
    if (continuation) {
      if (++denials > 2) throw new AgyFailure("permission");
      const guidance = queue.shift();
      next = guidance ? { ...guidance, text: continuation + "\n\n" + guidance.text } : { text: continuation };
      continue;
    }
    denials = 0;
    if ((!resume || input.tools.review) && !queue.length) {
      if (text.trim()) return text;
      const review = input.tools.review;
      if (review) return review.report?.trim() || "Review verdict: " + review.verdict;
      throw new AgyFailure("empty");
    }
    next = queue.shift() ?? {
      text: "Resume the interrupted work in this session. Keep existing progress and finish the original assignment."
    };
  }
}
