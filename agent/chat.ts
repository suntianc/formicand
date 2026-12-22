import { createInterface, type Interface } from "node:readline";
import { Writable } from "node:stream";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { toolTarget, type ActivityRecord } from "./brain/activity.js";
import type { BrainEvent } from "./brain/brain.js";
import { controlAddress, controlEvents, controlRequest } from "../src/kit/link/local.js";
import { proposalCard } from "./proposal-card.js";
import type { Proposal } from "./proposals.js";
import type { ServiceEvent } from "./service.js";

interface Turn {
  id: string;
  streamed: boolean;
  settle(): void;
}

/** The text of a message the brain wrote. */
function saidIn(record: ActivityRecord): string {
  const { content = [] } = record.message as { content?: { type: string; text?: string }[] };
  return content.map((item) => (item.type === "text" ? (item.text ?? "") : "")).join("");
}

/** Terminal output that can be silenced while a secret is typed. */
function maskableOutput() {
  let masked = false;
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (!masked) process.stdout.write(chunk);
      callback();
    }
  });
  // readline sizes its line from the output's columns.
  Object.defineProperty(stream, "columns", { get: () => process.stdout.columns });
  return { stream, mask: (value: boolean) => (masked = value) };
}

/**
 * Talk to the brain from this terminal: one message as arguments, or a
 * conversation read line by line. Each reply is printed as it is written, and
 * each tool the brain uses is noted on stderr. Ctrl+C stops the running turn;
 * pressed again before it ends, or with no turn running, it leaves.
 *
 * Proposals the brain makes are shown here by the program, and in a terminal
 * the owner answers each one after the turn; secrets are typed without being
 * shown and go to the service beside the answer.
 */
export async function chat(home: string, words: string[]) {
  const address = controlAddress(home);
  let turn: Turn | undefined;
  /** Turns in which Queen reports on a job, by id: nobody here began them, but the owner is meant to hear them. */
  const reports = new Map<string, Turn>();
  let ready: (state: BrainEvent & { type: "state" }) => void = () => {};
  const firstState = new Promise<BrainEvent & { type: "state" }>((resolve) => (ready = resolve));
  // Events of a turn can arrive before the reply naming its id; they wait here.
  const early: Exclude<BrainEvent, { type: "state" }>[] = [];
  const pending = new Map<string, Proposal>();
  /** One step of a turn: the reply as it is written, each tool on stderr, and retries. */
  const step = (record: ActivityRecord, shown: Turn) => {
    if (record.type === "message_update") {
      const update = record.assistantMessageEvent as { type?: unknown; delta?: unknown };
      if (update.type !== "text_delta" || typeof update.delta !== "string") return;
      process.stdout.write(update.delta);
      shown.streamed = true;
    } else if (record.type === "tool_execution_start") {
      const target = toolTarget(record.args);
      console.error(`  › ${String(record.toolName)}${target ? `：${target}` : ""}`);
    } else if (record.type === "message_end" && !shown.streamed) {
      process.stdout.write(saidIn(record));
    } else if (record.type === "auto_retry_start")
      console.error(
        `\n（模型请求失败，第 ${String(record.attempt)} 次重试：${String(record.errorMessage)}）`
      );
  };
  /** Proposals the owner left for later in this chat. */
  const later = new Set<string>();
  const show = (event: BrainEvent, shown: Turn) => {
    if (event.type === "activity") step(event.record, shown);
    else if (event.type === "error") console.error(`\n出错了：${event.message}`);
    else if (event.type === "settled") {
      process.stdout.write("\n");
      shown.settle();
    }
  };
  const terminal = process.stdin.isTTY;
  let lines: Interface | undefined;
  /** A question is on screen, to be drawn again below whatever was printed over it. */
  let asking = false;
  const report = (id: string) =>
    reports.set(id, {
      id,
      streamed: false,
      settle: () => {
        if (asking) lines?.prompt(true);
      }
    });
  const events = controlEvents(address, "/brain/events", (value) => {
    const event = value as BrainEvent | ServiceEvent;
    if (event.type === "proposal") pending.set(event.proposal.id, event.proposal);
    else if (event.type === "proposal-closed") pending.delete(event.id);
    else if (event.type === "state") ready(event);
    // The terminal has `formicand-agent update` and `formicand-agent devices` for the first two; the rest is the page's.
    else if (
      event.type === "update" ||
      event.type === "devices" ||
      event.type === "jobs" ||
      event.type === "job" ||
      event.type === "job-gone" ||
      event.type === "outputs"
    )
      return;
    else if (terminal && event.type === "message" && event.source.from === "node") {
      report(event.id);
      process.stdout.write("\n");
    } else if (reports.has(event.id)) show(event, reports.get(event.id)!);
    else if (!turn?.id) early.push(event);
    else if (event.id === turn.id) show(event, turn);
  });
  const output = maskableOutput();
  try {
    const state = await Promise.race([firstState, events.done.then(() => undefined)]);
    if (!state) throw new Error("personal Agent 关闭了连接");
    if (state.state === "unconfigured")
      throw new RequestInputError("还没有设置模型连接，请先运行 formicand-agent model set");
    const listed = (await controlRequest(address, "/proposals")) as { proposals: Proposal[] };
    for (const proposal of listed.proposals) pending.set(proposal.id, proposal);
    let stopping = false;
    /** Ctrl+C: stop the running turn, or leave when there is none or it was already asked to stop. */
    const interrupt = (leave: () => void) => {
      if (!turn || stopping) {
        leave();
        return;
      }
      stopping = true;
      console.error("\n（正在停止…）");
      controlRequest(address, "/brain/stop", "POST").catch((error: unknown) => {
        console.error(`停止失败：${error instanceof Error ? error.message : String(error)}`);
      });
    };
    const quit = () => process.exit(130);
    process.on("SIGINT", () => interrupt(quit));
    /** Follow one turn to its end; `start` sends what begins it and returns its message id. */
    const follow = async (start: () => Promise<string>) => {
      let settle = () => {};
      const settled = new Promise<void>((resolve) => (settle = resolve));
      const current: Turn = { id: "", streamed: false, settle: () => settle() };
      early.length = 0;
      turn = current;
      try {
        current.id = await start();
        if (!current.id) return;
        for (const event of early.splice(0)) if (event.id === current.id) show(event, current);
        await Promise.race([
          settled,
          events.done.then(() => Promise.reject(new Error("personal Agent 断开了连接")))
        ]);
      } finally {
        turn = undefined;
        stopping = false;
      }
    };
    const ask = (text: string) =>
      follow(
        async () =>
          ((await controlRequest(address, "/brain/messages", "POST", { text })) as { id: string }).id
      );
    const typedAhead: string[] = [];
    // Kept so answers other than messages can be taken out again: Up must never bring back a secret.
    const history: string[] = [];
    if (terminal) {
      lines = createInterface({ input: process.stdin, output: output.stream, terminal: true, history });
      const reader = lines;
      // A terminal's Ctrl+C reaches the line reader, not the process.
      reader.on("SIGINT", () => interrupt(() => reader.close()));
      // Lines typed while no question is open, such as during a turn, wait for the next message prompt.
      reader.on("line", (line) => typedAhead.push(line));
    }
    /**
     * One line from the owner, or undefined once they leave. A hidden line is
     * not echoed; only the message prompt takes a line typed ahead, so one
     * never answers a proposal or becomes a secret by accident.
     */
    const question = (prompt: string, kind: "message" | "answer" | "hidden" = "answer") =>
      new Promise<string | undefined>((resolve) => {
        const reader = lines;
        const hidden = kind === "hidden";
        if (!reader) {
          resolve(undefined);
          return;
        }
        const ahead = kind === "message" ? typedAhead.shift() : undefined;
        if (ahead !== undefined) {
          resolve(ahead);
          return;
        }
        const closed = () => {
          asking = false;
          resolve(undefined);
        };
        reader.once("close", closed);
        asking = true;
        reader.question(prompt, (answer) => {
          asking = false;
          reader.off("close", closed);
          if (hidden) {
            output.mask(false);
            process.stdout.write("\n");
          }
          // Only messages are recalled with Up; never a secret, nor a y or n.
          if (kind !== "message") {
            const at = history.indexOf(answer);
            if (at >= 0) history.splice(at, 1);
          }
          resolve(answer);
        });
        if (hidden) output.mask(true);
      });
    /** Ask about each waiting proposal; false once the owner leaves. */
    const review = async (): Promise<boolean> => {
      for (const proposal of [...pending.values()].sort((a, b) => Number(a.id) - Number(b.id))) {
        if (later.has(proposal.id)) continue;
        console.log(`\n${proposalCard(proposal)}`);
        if (!lines) {
          console.log("在终端里运行 formicand-agent chat 答复这个申请。");
          later.add(proposal.id);
          continue;
        }
        const choice = await question("\n确认吗？输入 y 确认，n 拒绝，直接回车先不答：");
        if (choice === undefined) return false;
        const approve = /^y(es)?$/i.test(choice.trim())
          ? true
          : /^no?$/i.test(choice.trim())
            ? false
            : undefined;
        if (approve === undefined) {
          later.add(proposal.id);
          console.log("先放着，下次打开 chat 再问你。");
          continue;
        }
        const secrets: Record<string, string> = {};
        if (approve && proposal.kind === "add_mcp_server")
          for (const label of proposal.secrets) {
            const value = await question(`${label}（输入时不显示）：`, "hidden");
            if (value === undefined) return false;
            secrets[label] = value.trim();
          }
        try {
          await follow(async () => {
            const answered = (await controlRequest(address, `/proposals/${proposal.id}/answer`, "POST", {
              approve,
              ...(Object.keys(secrets).length ? { secrets } : {})
            })) as { message: string | null };
            console.log(approve ? "已确认。" : "已拒绝。");
            if (!answered.message) console.log("（大脑现在接不了消息，这次答复它暂时不知道。）");
            return answered.message ?? "";
          });
        } catch (error) {
          later.add(proposal.id);
          console.error(`答复没有生效：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return true;
    };
    /** What Queen reported since the owner last spoke, when nobody was here to hear it. */
    const missed = async () => {
      const { events: kept } = (await controlRequest(address, "/brain/history")) as { events: BrainEvent[] };
      let spoke = kept.length - 1;
      for (; spoke >= 0; spoke -= 1) {
        const event = kept[spoke];
        if (event.type === "message" && event.source.from === "owner") break;
      }
      const since = kept.slice(spoke + 1);
      const ids = new Set(
        since.flatMap((event) => (event.type === "message" && !reports.has(event.id) ? [event.id] : []))
      );
      for (const event of since)
        if (event.type === "activity" && ids.has(event.id) && event.record.type === "message_end") {
          const said = saidIn(event.record);
          if (said) console.log(`\n${said}`);
        }
      // One still under way goes on here.
      ids.forEach(report);
    };
    if (terminal) await missed();
    if (words.length > 0) {
      await ask(words.join(" "));
      await review();
      return;
    }
    if (!lines) {
      // Piped input: read every line as a message; proposals are only shown.
      const piped = createInterface({ input: process.stdin, terminal: false });
      try {
        for await (const line of piped) {
          const text = line.trim();
          if (text === "exit") return;
          if (text) await ask(text);
          await review();
        }
      } finally {
        piped.close();
      }
      return;
    }
    console.log("和 personal Agent 对话，输入 exit 或按 Ctrl+D 结束。");
    if (!(await review())) return;
    for (;;) {
      const line = await question("\n你：", "message");
      if (line === undefined || line.trim() === "exit") return;
      if (line.trim()) await ask(line.trim());
      if (!(await review())) return;
    }
  } finally {
    lines?.close();
    events.close();
  }
}
