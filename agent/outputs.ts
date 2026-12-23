import { EventEmitter } from "node:events";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { attachmentFormat } from "../src/kit/attachments/formats.js";
import { containsFilePath } from "../src/kit/file-path.js";
import { localReference } from "../src/kit/attachments/reference.js";
import { replaceFile } from "../src/kit/replace-file.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { keepReference } from "./brain/attachments.js";
import { brainPaths } from "./brain/launch.js";
import type { KeptEvent } from "./brain/transcript.js";
import { MAX_UPLOAD_BYTES } from "./brain/uploads.js";

/** A file Queen made for the owner: written during a turn, and named in what she said at its end. */
export interface Output {
  name: string;
  /**
   * What `/brain/preview` opens it by; where it lies on this machine stays
   * here. None for one too large to be read over the link.
   */
  path?: string;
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
    ["name", "at", "turn", "file"].every((field) => typeof output[field] === "string") &&
    (output.path === undefined || typeof output.path === "string") &&
    typeof output.size === "number"
  );
}

/** The last thing a turn said. */
function replyOf(events: KeptEvent[], id: string): string {
  let reply = "";
  for (const event of events) {
    if (event.id !== id || event.type !== "activity" || event.record.type !== "message_end") continue;
    const { content } = event.record.message as { content: { type: string; text?: string }[] };
    const said = content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("\n");
    if (said.trim()) reply = said;
  }
  return reply;
}

/** Where a link that opens at `start` leads, without its title; brackets within it are its own. */
function linkTarget(reply: string, start: number): string {
  const line = reply.slice(start).split("\n", 1)[0].trimStart();
  if (line.startsWith("<")) return line.slice(1, Math.max(1, line.indexOf(">")));
  let depth = 0;
  let end = 0;
  for (; end < line.length; end += 1) {
    if (line[end] === "(") depth += 1;
    else if (line[end] === ")" && (depth -= 1) < 0) break;
  }
  return line.slice(0, end).replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "");
}

/** A path as it stands, and as it reads once its `%20` and the like are undone. */
function spellings(path: string): string[] {
  try {
    return [path, decodeURIComponent(path)];
  } catch (error) {
    // A name with a plain per cent sign.
    if (error instanceof URIError) return [path];
    throw error;
  }
}

function fromFileUrl(url: string): string[] {
  if (!URL.canParse(url)) return [];
  try {
    return [fileURLToPath(url)];
  } catch (error) {
    // Another machine's file, or a path this system cannot have.
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ERR_INVALID_FILE_URL_HOST" || code === "ERR_INVALID_FILE_URL_PATH") return [];
    throw error;
  }
}

/** The files a reply names in its links and code, as paths they may be at on this machine. */
export function namedFiles(reply: string, work: string, home = homedir()): string[] {
  const named = [...reply.matchAll(/\]\(|`([^`\n]+)`/g)].flatMap((match) => {
    const code = match[1] as string | undefined;
    const text = (code ?? linkTarget(reply, match.index + match[0].length)).trim();
    if (text.startsWith("file:")) return fromFileUrl(text);
    if (/^[a-z][a-z0-9+.-]+:/i.test(text) || text.includes("\0")) return [];
    return code === undefined ? spellings(text) : [text];
  });
  const files = named
    .map((path) => (/^~[\\/]/.test(path) ? join(home, path.slice(2)) : path))
    .filter((path) => attachmentFormat(path))
    .map((path) => (isAbsolute(path) ? path : join(work, path)));
  return [...new Set(files)].slice(0, NAMED_AT_ONCE);
}

/** The files Queen has made for the owner, newest first, kept in `outputs.json` in the data home. */
export class Outputs extends EventEmitter<{ change: [Output[]] }> {
  private outputs: KeptOutput[] = [];
  private readonly file: string;
  /** The turn under way and when it was asked for; the history may have dropped a long one's beginning. */
  private turn: { id: string; at: string } | undefined;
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

  /** A turn began; one taken up again after it failed is still the same. */
  began(id: string, at: string): void {
    if (this.turn?.id !== id) this.turn = { id, at };
  }

  /** A turn ended: keep the files it made and named. One after another, as turns end. */
  settled(events: KeptEvent[], turn: string, at: string): Promise<void> {
    if (this.turn?.id !== turn) return Promise.resolve();
    const since = Date.parse(this.turn.at);
    const reply = replyOf(events, turn);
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

  /** The file as it is kept, if it is one she may hand over and was written since then. */
  private async made(path: string, since: number): Promise<Omit<KeptOutput, "turn" | "at"> | undefined> {
    try {
      const file = await realpath(path);
      const found = await stat(file);
      // File times can be a little coarser than the clock.
      if (!found.isFile() || found.mtimeMs < since - 1_000) return undefined;
      const { size } = found;
      const work = await realpath(brainPaths(this.home).work);
      const inside = containsFilePath(work, file);
      // Her own data is not hers to hand over.
      if (!inside && containsFilePath(await realpath(this.home), file)) return undefined;
      const output = { name: basename(file), size, file };
      if (size > MAX_UPLOAD_BYTES) return output;
      if (inside) {
        await localReference(file, MAX_UPLOAD_BYTES);
        return { ...output, path: `work/${relative(work, file).split(sep).join("/")}` };
      }
      const known = this.outputs.find((kept) => kept.file === file)?.path;
      return { ...output, path: known ?? (await keepReference(this.home, file)).path };
    } catch (error) {
      // Only spoken of, gone already, or not what its name says it is.
      if (error instanceof RequestInputError) return undefined;
      if (
        ["ENOENT", "ENOTDIR", "EACCES", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "")
      )
        return undefined;
      throw error;
    }
  }
}
