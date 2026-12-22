import { EventEmitter } from "node:events";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { attachmentFormat } from "../src/kit/attachments/formats.js";
import { containsFilePath } from "../src/kit/file-path.js";
import { replaceFile } from "../src/kit/replace-file.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { keepReference } from "./brain/attachments.js";
import { brainPaths } from "./brain/launch.js";
import type { KeptEvent } from "./brain/transcript.js";

/** A file Queen made for the owner: written during a turn, and named in what she said at its end. */
export interface Output {
  name: string;
  /** What `/brain/preview` opens it by; where it lies on this machine stays here. */
  path: string;
  size: number;
  /** When she handed it over, and in which turn. */
  at: string;
  turn: string;
}

interface KeptOutput extends Output {
  file: string;
}

const KEPT_OUTPUTS = 200;
/** A reply names a file in a link or as code; more of them than this is a listing, not a handover. */
const NAMED_AT_ONCE = 50;

function isKept(value: unknown): value is KeptOutput {
  if (typeof value !== "object" || value === null) return false;
  const output = value as Record<string, unknown>;
  return (
    ["name", "path", "at", "turn", "file"].every((field) => typeof output[field] === "string") &&
    typeof output.size === "number"
  );
}

/** What a turn was asked, when, and the last thing it said. */
function turnOf(events: KeptEvent[], id: string): { since: number; reply: string } {
  let since = Infinity;
  let reply = "";
  for (const event of events) {
    if (event.id !== id) continue;
    if (event.type === "message") since = Date.parse(event.at);
    if (event.type !== "activity" || event.record.type !== "message_end") continue;
    const { content } = event.record.message as { content: { type: string; text?: string }[] };
    const said = content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("\n");
    if (said.trim()) reply = said;
  }
  return { since, reply };
}

/** The files a reply names, as paths on this machine; anything else it marks up is not one. */
export function namedFiles(reply: string, work: string, home = homedir()): string[] {
  const named = [...reply.matchAll(/\]\(\s*<?([^)>\n]+?)>?\s*\)|`([^`\n]+)`/g)].map(
    // Only one of the two takes part in a match.
    ([, link, code]) => link || code
  );
  const files = named.flatMap((text) => {
    let path = text.trim();
    if (path.startsWith("file:")) {
      if (!URL.canParse(path)) return [];
      path = fileURLToPath(path);
    } else if (/^[a-z][a-z0-9+.-]+:/i.test(path) || path.includes("\0")) return [];
    if (/^~[\\/]/.test(path)) path = join(home, path.slice(2));
    return attachmentFormat(path) ? [isAbsolute(path) ? path : join(work, path)] : [];
  });
  return [...new Set(files)].slice(0, NAMED_AT_ONCE);
}

/** The files Queen has made for the owner, newest first, kept in `outputs.json` in the data home. */
export class Outputs extends EventEmitter<{ change: [Output[]] }> {
  private outputs: KeptOutput[] = [];
  private readonly file: string;
  private working: Promise<void> = Promise.resolve();

  constructor(private readonly home: string) {
    super();
    // Each open event stream is one listener.
    this.setMaxListeners(0);
    this.file = join(home, "outputs.json");
  }

  async open(): Promise<void> {
    let saved: string;
    try {
      saved = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const { outputs } = JSON.parse(saved) as { outputs?: unknown };
    if (!Array.isArray(outputs) || !outputs.every(isKept)) throw new Error(`产出的记录损坏：${this.file}`);
    this.outputs = outputs;
  }

  list(): Output[] {
    return this.outputs.map(({ file: _file, ...output }) => output);
  }

  /** A turn ended: keep the files it made and named. One after another, as turns end. */
  settled(events: KeptEvent[], turn: string, at: string): Promise<void> {
    const { since, reply } = turnOf(events, turn);
    const take = () => this.take(reply, since, turn, at);
    this.working = this.working.then(take, take);
    return this.working;
  }

  /** Wait for a turn still being looked through. */
  async close(): Promise<void> {
    await Promise.allSettled([this.working]);
  }

  private async take(reply: string, since: number, turn: string, at: string): Promise<void> {
    const { work } = brainPaths(this.home);
    const made: KeptOutput[] = [];
    for (const path of namedFiles(reply, work)) {
      const output = await this.made(path, since);
      if (output) made.push({ ...output, turn, at });
    }
    if (!made.length) return;
    const files = new Set(made.map((output) => output.file));
    this.outputs = [...made, ...this.outputs.filter((output) => !files.has(output.file))].slice(
      0,
      KEPT_OUTPUTS
    );
    await replaceFile(this.file, `${JSON.stringify({ outputs: this.outputs }, null, 2)}\n`, { mode: 0o600 });
    this.emit("change", this.list());
  }

  /** The file as it is kept, if it is one and was written since then. */
  private async made(path: string, since: number): Promise<Omit<KeptOutput, "turn" | "at"> | undefined> {
    let file: string;
    try {
      file = await realpath(path);
      const found = await stat(file);
      // File times can be a little coarser than the clock.
      if (!found.isFile() || found.mtimeMs < since - 1_000) return undefined;
      const work = await realpath(brainPaths(this.home).work);
      if (containsFilePath(work, file)) {
        const name = relative(work, file).split(sep);
        return { name: name.at(-1) ?? "", path: `work/${name.join("/")}`, size: found.size, file };
      }
      const known = this.outputs.find((output) => output.file === file);
      const kept = known ?? (await keepReference(this.home, file));
      return { name: kept.name, path: kept.path, size: found.size, file };
    } catch (error) {
      // Only spoken of, gone already, or not a file she may hand over.
      if (error instanceof RequestInputError) return undefined;
      if (
        ["ENOENT", "ENOTDIR", "EACCES", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "")
      )
        return undefined;
      throw error;
    }
  }
}
