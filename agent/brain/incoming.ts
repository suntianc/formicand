import { z } from "zod";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import type { MessageFile } from "./uploads.js";

/** Client display metadata. Only the message text goes into the model's envelope. */
const scalar = z.union([z.string().max(2048), z.number(), z.boolean()]);
const choiceSchema = z
  .strictObject({
    turnId: z.uuid(),
    block: z.string().regex(/^[a-z0-9]{1,7}\.\d{1,5}$/),
    path: z
      .string()
      .max(512)
      .regex(/^body\[\d+\](?:\.\w+\[\d+\])*$/),
    group: z.string().max(512),
    caption: z.string().max(512),
    values: z.record(
      z
        .string()
        .regex(/^[A-Za-z_]\w{0,127}$/)
        .refine((key) => !["__proto__", "prototype", "constructor"].includes(key)),
      z.union([scalar, z.array(scalar).max(128)])
    )
  })
  .refine(({ path, group }) => group === path || group === path.replace(/\[\d+\]$/, ""));

export type MessageChoice = z.infer<typeof choiceSchema>;

export function parseChoice(value: unknown): MessageChoice {
  const choice = choiceSchema.safeParse(value);
  if (!choice.success || Buffer.byteLength(JSON.stringify(choice.data)) > 16_384)
    throw new RequestInputError("选择记录无效或过长");
  return choice.data;
}

/**
 * Where a message came from. The brain keeps one session for everyone, so
 * every message carries its source, and only the owner's are instructions.
 */
export type MessageSource =
  | {
      from: "owner";
      /**
       * How the owner reached it: the local `chat` command, a paired Formicand
       * client, or their answer to a proposal, which the service writes down for them.
       */
      via: "terminal" | "client" | "confirmation";
      choice?: MessageChoice;
    }
  /** The program's report on jobs other computers were given, quoting what those said. */
  | { from: "node" };

export const MAX_MESSAGE_CHARS = 32_000;

/** A message's text; it may be empty when the message carries files. */
export function parseMessageText(value: unknown, { withFiles = false } = {}): string {
  if (withFiles && (value === undefined || (typeof value === "string" && !value.trim()))) return "";
  if (typeof value !== "string" || !value.trim()) throw new RequestInputError("消息不能为空");
  if (value.length > MAX_MESSAGE_CHARS)
    throw new RequestInputError(`消息太长，最多 ${String(MAX_MESSAGE_CHARS)} 个字`);
  return value;
}

function localTime(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const pad = (value: number) => String(Math.floor(Math.abs(value))).padStart(2, "0");
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 16).replace("T", " ");
  return `${local} ${sign}${pad(offset / 60)}:${pad(offset % 60)}`;
}

export function xmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Whether a message in the session is the program's report rather than something said to the brain. */
export function isNodeMessage(text: string): boolean {
  return text.startsWith('<message from="node"');
}

/**
 * The text the brain sees: the message in an envelope naming its source and
 * time, and the files sent with it by their place in the working folder. A
 * closing tag inside the text is broken up so it cannot end the envelope early.
 */
export function envelope(text: string, source: MessageSource, at: Date, files: MessageFile[] = []): string {
  const body = text.replace(/<\/message/gi, "<\\/message");
  const attached = files
    .map(
      (file) =>
        `\n<file path="${xmlAttribute(file.path)}" size="${String(file.size)}"${file.reference ? ' name="' + xmlAttribute(file.name) + '" reference="true"' : ""} />`
    )
    .join("");
  const via = source.from === "owner" ? ` via="${source.via}"` : "";
  return `<message from="${source.from}"${via} at="${localTime(at)}">\n${body}${attached}\n</message>`;
}
