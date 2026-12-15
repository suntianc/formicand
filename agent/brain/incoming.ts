import { RequestInputError } from "../../src/kit/request-input-error.js";
import type { MessageFile } from "./uploads.js";

/**
 * Where a message came from. The brain keeps one session for everyone, so
 * every message carries its source; for now only the owner talks to it.
 */
export interface MessageSource {
  from: "owner";
  /**
   * How the owner reached it: the local `chat` command, a paired Formicand
   * client, or their answer to a proposal, which the service writes down for them.
   */
  via: "terminal" | "client" | "confirmation";
}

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

/**
 * The text the brain sees: the message in an envelope naming its source and
 * time, and the files sent with it by their place in the working folder. A
 * closing tag inside the text is broken up so it cannot end the envelope early.
 */
export function envelope(text: string, source: MessageSource, at: Date, files: MessageFile[] = []): string {
  const body = text.replace(/<\/message/gi, "<\\/message");
  const xml = (value: string) =>
    value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const attached = files
    .map(
      (file) =>
        `\n<file path="${xml(file.path)}" size="${String(file.size)}"${file.reference ? ' name="' + xml(file.name) + '" reference="true"' : ""} />`
    )
    .join("");
  return `<message from="${source.from}" via="${source.via}" at="${localTime(at)}">\n${body}${attached}\n</message>`;
}
