import { createInterface, type Interface } from "node:readline";
import { Writable } from "node:stream";
import { RequestInputError } from "../src/kit/request-input-error.js";

/**
 * Read one secret line without showing it. Piped input (a script, a test) is
 * read to its end instead.
 */
export function readHiddenLine(
  prompt: string,
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stderr
): Promise<string> {
  if (!input.isTTY)
    return new Promise((resolve, reject) => {
      let text = "";
      input.setEncoding("utf8");
      input.on("data", (chunk: string) => (text += chunk));
      input.once("end", () => resolve(text.split(/\r?\n/)[0] ?? ""));
      input.once("error", reject);
    });
  output.write(prompt);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      output.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return finish();
        if (char === "\u0003") return finish(new Error("已取消"));
        if (char === "\u007f" || char === "\b") value = Array.from(value).slice(0, -1).join("");
        else if (char >= " ") value += char;
      }
    };
    input.setEncoding("utf8");
    input.setRawMode(true);
    input.on("data", onData);
    input.resume();
  });
}

/** Terminal output that can be silenced while a secret is typed. */
export function maskableOutput(output: NodeJS.WritableStream) {
  let masked = false;
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (!masked) output.write(chunk);
      callback();
    }
  });
  // readline sizes its line from the output's columns.
  Object.defineProperty(stream, "columns", {
    get: () => (output as { columns?: number }).columns
  });
  return { stream, mask: (value: boolean) => (masked = value) };
}

/** The owner left a question unanswered: Ctrl+C, Ctrl+D, or the input ended. */
export class PromptClosedError extends RequestInputError {}

/**
 * Asks the owner one question after another. In a terminal only a line typed
 * while its question is open answers it, so nothing typed ahead becomes an
 * answer or a secret by accident; piped input is taken line by line.
 */
export class Prompter {
  private readonly lines: Interface;
  private readonly mask: (value: boolean) => void;
  private readonly early: string[] = [];
  private open: { answer: (line: string) => void; leave: () => void } | undefined;
  private closed = false;

  constructor(
    private readonly input: NodeJS.ReadStream = process.stdin,
    private readonly output: NodeJS.WriteStream = process.stderr
  ) {
    const { stream, mask } = maskableOutput(output);
    this.mask = mask;
    const terminal = input.isTTY;
    // Without a history no answer comes back with Up, a secret least of all.
    this.lines = createInterface({ input, output: stream, terminal, historySize: 0 });
    this.lines.on("line", (line) => {
      if (this.open) this.open.answer(line);
      else if (!terminal) this.early.push(line);
    });
    this.lines.on("SIGINT", () => this.lines.close());
    this.lines.once("close", () => {
      this.closed = true;
      this.open?.leave();
    });
  }

  /** One line, trimmed; an empty one gives `fallback`. A hidden answer is not shown as it is typed. */
  async line(question: string, options: { fallback?: string; hidden?: boolean } = {}): Promise<string> {
    const said = await new Promise<string>((resolve, reject) => {
      const early = this.early.shift();
      if (early !== undefined) {
        this.output.write(`${question}\n`);
        resolve(early);
        return;
      }
      if (this.closed) {
        reject(new PromptClosedError("已取消"));
        return;
      }
      const finish = (settle: () => void) => {
        this.open = undefined;
        if (options.hidden) {
          this.mask(false);
          this.output.write("\n");
        }
        settle();
      };
      this.open = {
        answer: (line) => finish(() => resolve(line)),
        leave: () => finish(() => reject(new PromptClosedError("已取消")))
      };
      this.lines.setPrompt(question);
      this.lines.prompt();
      if (options.hidden) this.mask(true);
    });
    return said.trim() || (options.fallback ?? "");
  }

  /** Waits for work between two questions; leaving meanwhile stops the wait as it would a question. */
  async during<T>(work: Promise<T>): Promise<T> {
    let leave = () => {};
    const left = new Promise<never>((_resolve, reject) => {
      leave = () => reject(new PromptClosedError("已取消"));
      if (this.closed) leave();
      else this.lines.once("close", leave);
    });
    try {
      return await Promise.race([work, left]);
    } finally {
      this.lines.off("close", leave);
    }
  }

  /** The owner has gone, so nothing more can be asked. */
  get left(): boolean {
    return this.closed;
  }

  async yes(question: string, fallback = false): Promise<boolean> {
    const said = await this.line(`${question}[${fallback ? "Y/n" : "y/N"}] `);
    return said ? /^y(?:es)?$/i.test(said) : fallback;
  }

  /** One of several, by its number; an empty answer takes `fallback`, when there is one. */
  async choose<T>(
    question: string,
    options: readonly { value: T; label: string }[],
    fallback?: T
  ): Promise<T> {
    const preset = options.findIndex((option) => option.value === fallback);
    options.forEach((option, index) => this.output.write(`  ${String(index + 1)}  ${option.label}\n`));
    for (;;) {
      const said = await this.line(
        `${question}（输入编号${preset < 0 ? "" : `，回车选 ${String(preset + 1)}`}）：`,
        preset < 0 ? {} : { fallback: String(preset + 1) }
      );
      const option = /^\d+$/.test(said) ? options[Number(said) - 1] : undefined;
      if (option) return option.value;
      this.output.write(`请输入 1 到 ${String(options.length)} 之间的编号\n`);
    }
  }

  /** Done asking. A pause made while a key was being handled does not last, so the input is let go. */
  close() {
    this.lines.close();
    this.input.destroy();
  }
}
