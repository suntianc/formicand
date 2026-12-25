// Adapted from Paseo 41b6cfdc codex-app-server-agent.ts and
// codex/background-inventory.ts (Apache-2.0, Copyright (c) 2025-present
// Mohamed Boudra). Only a turn result and the program's inventory end work.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../../kit/is-record.js";
import { LocalFailure } from "../launch.js";
import { untilAborted } from "../probe.js";
import type { LocalRun } from "../runner.js";
import { approvals } from "./approvals.js";
import type { CodexConfig } from "./config.js";
import { codexRetry, protocolError, RpcError, unavailable } from "./errors.js";
import { CodexMessages } from "./messages.js";
import type { CodexClient } from "./transport.js";

type Frame = Record<string, unknown>;
type Prompt = { text: string; uuid: string };
const prompt = ({ text, uuid }: Prompt) => ({
  clientUserMessageId: uuid,
  input: [{ type: "text", text, text_elements: [] }]
});

async function waitForCommands(client: CodexClient, threadId: string) {
  for (;;) {
    let cursor: unknown = null;
    const pages = new Set<string>();
    do {
      const page: Frame = await client.request(
        "thread/backgroundTerminals/list",
        { threadId, cursor },
        10_000
      );
      if (!Array.isArray(page.data)) throw protocolError();
      if (page.data.some((row) => !isRecord(row) || typeof row.processId !== "string" || !row.processId))
        throw protocolError();
      if (page.data.length) break;
      cursor = page.nextCursor;
      if (cursor === null) return;
      if (typeof cursor !== "string" || !cursor || pages.has(cursor)) throw protocolError();
      pages.add(cursor);
    } while (cursor);
    await delay(300, undefined, { signal: client.signal });
  }
}

export class CodexTurn {
  private id?: string;
  private readonly early: Array<[string, Frame]> = [];
  private ended = false;
  private pausing = false;
  private interrupting?: Promise<void>;
  private sending = Promise.resolve();
  private accepted = false;
  private failure?: unknown;
  private readonly retries = new Set<string>();
  private complete!: (turn: Frame) => void;
  private readonly finished = new Promise<Frame>((resolve) => {
    this.complete = resolve;
  });
  private readonly messages: CodexMessages;
  private readonly approve;
  private audit = Promise.resolve();

  constructor(
    private readonly client: CodexClient,
    private readonly threadId: string,
    private readonly input: LocalRun,
    private readonly queue: Prompt[],
    config: CodexConfig
  ) {
    this.messages = new CodexMessages(input.events, config.aliases);
    this.approve = approvals(input, config);
  }

  get active() {
    if (this.id && !this.ended) return { threadId: this.threadId, turnId: this.id };
  }

  async answer(method: string, p: Frame) {
    if (!this.active || this.pausing || p.threadId !== this.threadId || p.turnId !== this.id) {
      if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
      if (method.endsWith("/requestApproval")) return { decision: "decline" };
    }
    return this.approve(method, p, this.messages.item(p.itemId));
  }

  pause() {
    this.pausing = true;
    const active = this.active;
    if (!active || this.interrupting) return;
    this.interrupting = this.client.request("turn/interrupt", active).then(
      () => {},
      (error: unknown) => {
        if (!this.ended) this.client.fail(error);
      }
    );
  }

  steer() {
    if (!this.accepted || !this.active || this.pausing) return;
    this.sending = this.sending
      .then(async () => {
        while (this.queue.length && this.active && !this.pausing) {
          const { turnId, threadId } = this.active;
          const next = this.queue[0];
          try {
            const result = await this.client.request("turn/steer", {
              threadId,
              expectedTurnId: turnId,
              ...prompt(next)
            });
            if (result.turnId !== turnId) throw protocolError();
          } catch (error) {
            // A completion can win the race. A rejected steer is still ours to
            // deliver in a new turn. Never replay a lost or ambiguous response.
            if (
              error instanceof RpcError &&
              /no active turn|turn.*(?:ended|completed|not active)/i.test(error.message)
            )
              return;
            throw error;
          }
          await this.input.controls.accepted([next.uuid]);
          this.queue.shift();
        }
      })
      .catch((error: unknown) => this.client.fail(error));
  }

  private identify(id: unknown) {
    if (typeof id !== "string" || !id || (this.id && this.id !== id)) throw protocolError();
    if (this.id) return;
    this.id = id;
    for (const [method, params] of this.early.splice(0)) this.observe(method, params);
    if (this.pausing) this.pause();
  }

  observe(method: string, p: Frame) {
    if (p.threadId !== this.threadId) return;
    const turn = isRecord(p.turn) ? p.turn : undefined;
    if (method === "turn/started" && !this.id) this.identify(turn?.id);
    const id = turn?.id ?? p.turnId;
    if (method === "turn/completed" && (typeof turn?.id !== "string" || !turn.id)) throw protocolError();
    if (!this.id) {
      if (id) this.early.push([method, p]);
      return;
    }
    if (id !== this.id) return;
    if (method === "model/rerouted" && p.toModel !== this.input.launch.model)
      throw unavailable(this.input.launch.model);
    if (method === "error") {
      if (p.willRetry === true) {
        const message = codexRetry(p.error);
        if (!this.retries.has(message)) this.input.events.delta("thinking_delta", message + "\n");
        this.retries.add(message);
      } else this.failure = p.error ?? protocolError();
    } else if (method.startsWith("item/")) {
      // Usage and status notifications can arrive between attempts.
      this.retries.clear();
    }
    // Sandboxed commands can fail before Codex ever asks for approval. Run
    // the same path check for its explicit denial, once per tool call.
    const item = p.item;
    if (
      method === "item/completed" &&
      isRecord(item) &&
      item.type === "commandExecution" &&
      item.status === "failed" &&
      item.aggregatedOutput === "Command denied by sandbox"
    ) {
      this.audit = this.audit
        .then(async () => {
          await this.approve("item/commandExecution/requestApproval", { itemId: item.id }, item);
        })
        .catch((error: unknown) => this.client.fail(error));
    }
    this.messages.observe(method, p);
    if (method === "turn/completed" && !this.ended) {
      if (!turn || !["completed", "failed", "interrupted"].includes(String(turn.status)))
        throw protocolError();
      this.ended = true;
      this.complete(turn);
    }
  }

  async run(options: CodexConfig["turn"], next: Prompt, previousCommands: boolean) {
    const { controls, events, launch } = this.input;
    events.begin();
    const result = await this.client.request("turn/start", {
      ...options,
      threadId: this.threadId,
      ...prompt(next)
    });
    if (!isRecord(result.turn)) throw protocolError();
    this.identify(result.turn.id);
    if (result.turn.status !== "inProgress") {
      this.observe("turn/completed", { threadId: this.threadId, turn: result.turn });
    }
    await controls.accepted([next.uuid]);
    this.accepted = true;
    this.steer();
    const turn = await untilAborted(this.finished, this.client.signal);
    await this.sending;
    await this.interrupting;
    this.client.signal.throwIfAborted();
    const hasCommands = previousCommands || this.messages.hasCommands;
    if (turn.status === "completed" && hasCommands) await waitForCommands(this.client, this.threadId);
    await this.audit;
    this.client.signal.throwIfAborted();
    const answer = this.messages.finish(String(turn.id), launch.model, turn.status);
    if (turn.status === "interrupted" && this.pausing) {
      return { resume: true, answer, hasCommands };
    }
    if (turn.status === "interrupted") throw new LocalFailure("Codex 本轮意外中断，请检查会话后重新派活。");
    if (turn.status !== "completed" || turn.error || this.failure)
      throw turn.error ?? this.failure ?? protocolError();
    return { resume: false, answer, hasCommands };
  }
}

export async function runTurns(
  input: LocalRun,
  client: CodexClient,
  threadId: string,
  config: CodexConfig,
  select: (turn: CodexTurn) => void
) {
  const { controls } = input;
  const queue: Prompt[] = [];
  let turn: CodexTurn | undefined;
  // The background terminal inventory belongs to the thread, including interrupted turns.
  let hasCommands = false;
  await controls.start((text, uuid) => {
    queue.push({ text, uuid });
    turn?.steer();
  });
  await controls.onPause(() => turn?.pause());
  let next: Prompt = { text: input.brief, uuid: randomUUID() };
  for (;;) {
    await untilAborted(controls.beforeTool(), client.signal);
    turn = new CodexTurn(client, threadId, input, queue, config);
    select(turn);
    const result = await turn.run(config.turn, next, hasCommands);
    hasCommands = result.hasCommands;
    await controls.deliver();
    client.signal.throwIfAborted();
    if (!result.resume && !queue.length) {
      if (result.answer.trim()) return result.answer;
      const review = input.tools.review;
      if (review) return review.report?.trim() || "Review verdict: " + review.verdict;
      throw new LocalFailure("Codex 已结束本轮，但未返回任务结果，请检查会话后重新派活。");
    }
    next = queue.shift() ?? {
      text: "Resume the interrupted work in this thread. Keep existing progress and finish the original assignment.",
      uuid: randomUUID()
    };
  }
}
