import { createInterface } from "node:readline";
import { RequestInputError } from "../src/kit/request-input-error.js";
import type { BrainEvent } from "./brain/brain.js";
import { controlAddress, controlEvents, controlRequest } from "./control.js";

interface Turn {
  id: string;
  streamed: boolean;
  settle(): void;
}

/**
 * Talk to the brain from this terminal: one message as arguments, or a
 * conversation read line by line. Each reply is printed as it is written, and
 * each tool the brain uses is noted on stderr. Ctrl+C stops the running turn;
 * pressed again before it ends, or with no turn running, it leaves.
 */
export async function chat(home: string, words: string[]) {
  const address = controlAddress(home);
  let turn: Turn | undefined;
  let ready: (state: BrainEvent & { type: "state" }) => void = () => {};
  const firstState = new Promise<BrainEvent & { type: "state" }>((resolve) => (ready = resolve));
  // Events of a turn can arrive before the reply naming its id; they wait here.
  const early: Exclude<BrainEvent, { type: "state" }>[] = [];
  const show = (event: BrainEvent) => {
    if (event.type === "text") {
      process.stdout.write(event.delta);
      if (turn) turn.streamed = true;
    } else if (event.type === "tool")
      console.error(`  › ${event.name}${event.target ? `：${event.target}` : ""}`);
    else if (event.type === "reply" && !turn?.streamed) process.stdout.write(event.text);
    else if (event.type === "notice") console.error(`\n（${event.text}）`);
    else if (event.type === "error") console.error(`\n出错了：${event.message}`);
    else if (event.type === "settled") {
      process.stdout.write("\n");
      turn?.settle();
    }
  };
  const events = controlEvents(address, "/brain/events", (value) => {
    const event = value as BrainEvent;
    if (event.type === "state") {
      ready(event);
      return;
    }
    if (!turn?.id) early.push(event);
    else if (event.id === turn.id) show(event);
  });
  try {
    const state = await Promise.race([firstState, events.done.then(() => undefined)]);
    if (!state) throw new Error("personal Agent 关闭了连接");
    if (state.state === "unconfigured")
      throw new RequestInputError("还没有设置模型连接，请先运行 formicand-agent model set");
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
    const ask = async (text: string) => {
      let settle = () => {};
      const settled = new Promise<void>((resolve) => (settle = resolve));
      const current: Turn = { id: "", streamed: false, settle: () => settle() };
      early.length = 0;
      turn = current;
      try {
        const answer = (await controlRequest(address, "/brain/messages", "POST", { text })) as { id: string };
        current.id = answer.id;
        for (const event of early.splice(0)) if (event.id === current.id) show(event);
        await Promise.race([
          settled,
          events.done.then(() => Promise.reject(new Error("personal Agent 断开了连接")))
        ]);
      } finally {
        turn = undefined;
        stopping = false;
      }
    };
    if (words.length > 0) {
      await ask(words.join(" "));
      return;
    }
    const terminal = process.stdin.isTTY;
    const lines = createInterface({
      input: process.stdin,
      ...(terminal ? { output: process.stdout } : {}),
      terminal
    });
    lines.setPrompt("\n你：");
    // A terminal's Ctrl+C reaches the line reader, not the process.
    lines.on("SIGINT", () => interrupt(() => lines.close()));
    try {
      if (terminal) {
        console.log("和 personal Agent 对话，输入 exit 或按 Ctrl+D 结束。");
        lines.prompt();
      }
      for await (const line of lines) {
        const text = line.trim();
        if (text === "exit") return;
        if (text) await ask(text);
        if (terminal) lines.prompt();
      }
    } finally {
      lines.close();
    }
  } finally {
    events.close();
  }
}
