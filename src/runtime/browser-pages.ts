import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { ConversationMessage } from "./conversation-view.js";
import { referencesBlock, stripReferencesBlock } from "./composer-references.js";

const pageSchema = z.object({
  tabId: z.number().int().nonnegative(),
  url: z
    .string()
    .max(4096)
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && !url.username && !url.password;
    }),
  title: z.string().max(300),
  selection: z.boolean().optional(),
  truncated: z.boolean().optional()
});

export const capturedPagesSchema = z
  .array(
    pageSchema
      .extend({
        text: z
          .string()
          .trim()
          .min(1)
          .max(24_000)
          .refine((text) => !text.includes("\0"))
      })
      .strict()
  )
  .max(5)
  .refine((pages) => pages.reduce((n, p) => n + p.text.length, 0) <= 60_000);
type CapturedPage = z.infer<typeof capturedPagesSchema>[number];

export const browserReference = z.string().regex(/^[a-f0-9]{12}-\d{1,4}$/);
export const browserSourceSchema = pageSchema.extend({
  quote: z.string().min(1).max(600).optional(),
  reference: browserReference.optional(),
  reused: z.boolean().optional()
});
export type BrowserSource = z.infer<typeof browserSourceSchema>;
const manifest = z.object({
  version: z.literal(1),
  references: z.array(z.unknown()).optional(),
  browserReference: browserReference.optional(),
  browserPages: z
    .array(
      pageSchema.extend({
        passages: z
          .array(
            z.object({
              id: browserReference,
              text: z.string().min(1).max(600)
            })
          )
          .min(1)
          .max(1024)
      })
    )
    .max(5)
    .optional()
});

export type BrowserContext = Pick<z.infer<typeof manifest>, "browserReference" | "browserPages">;

// Keep excerpts verbatim, without deriving quote text or URLs from model output.
// Combine very short lines to bound the token overhead on lists and code pages.
function passages(text: string) {
  const parts: string[] = [];
  let current = "";
  for (const line of text.split(/\n+/)) {
    const clean = line.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (current && (current.length >= 36 || current.length + clean.length >= 600)) {
      parts.push(current);
      current = "";
    }
    current = current ? current + " " + clean : clean;
    while (current.length > 600) {
      const boundary = Math.max(...["。", "！", "？", ". ", " "].map((s) => current.lastIndexOf(s, 598)));
      let cut = boundary > 240 ? boundary + 1 : 600;
      if (/[\uD800-\uDBFF]/.test(current[cut - 1])) cut--;
      parts.push(current.slice(0, cut).trim());
      current = current.slice(cut).trim();
    }
  }
  if (current) parts.push(current);
  return parts;
}

const open = "<formicand_references>\n";
const close = "\n</formicand_references>";

export function browserPrompt(pages: CapturedPage[], question: string): string {
  if (!pages.length) return question;
  const capture = randomBytes(6).toString("hex");
  let serial = 0;
  return (
    referencesBlock(undefined, [], {
      browserPages: pages.map(({ text, ...page }) => ({
        ...page,
        passages: passages(text).map((part) => ({ id: capture + "-" + ++serial, text: part }))
      }))
    }) + question
  );
}

export function readBrowserContext(text: string) {
  if (!text.startsWith(open)) return;
  const end = text.indexOf(close, open.length);
  if (end < 0) return;
  try {
    const parsed = manifest.safeParse(JSON.parse(text.slice(open.length, end)));
    if (parsed.success) return parsed.data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

/** Leave tool calls, thinking, uploads and the saved Pi transcript untouched. */
function mapText(content: unknown, fn: (text: string) => string) {
  if (typeof content === "string") return fn(content);
  if (!Array.isArray(content)) return content;
  return content.map((part: unknown) => {
    if (typeof part === "string") return fn(part);
    if (
      part &&
      typeof part === "object" &&
      "type" in part &&
      part.type === "text" &&
      "text" in part &&
      typeof part.text === "string"
    )
      return { ...part, text: fn(part.text) };
    return part;
  });
}

export function projectBrowserHistory(
  messages: ConversationMessage[],
  runtimeEvents: Record<string, unknown>[] = [],
  earlier: ConversationMessage[] = []
) {
  const excerpts = new Map<string, BrowserSource>();
  function register(pages: NonNullable<z.infer<typeof manifest>["browserPages"]>, sources?: BrowserSource[]) {
    for (const { passages, ...page } of pages) {
      for (const { id, text: quote } of passages) excerpts.set(id, { ...page, quote });
      sources?.push({
        ...page,
        reference: passages[0].id,
        ...(page.selection ? { quote: passages[0].text } : {})
      });
    }
  }
  // A follow-up can cite a capture outside this history page. Resolve only
  // missing ids, scanning the already loaded transcript at most once.
  let cursor = earlier.length;
  function lookup(id: string) {
    if (!browserReference.safeParse(id).success) return;
    while (!excerpts.has(id) && cursor > 0) {
      const prior = earlier[--cursor];
      if (prior.role === "user")
        mapText(prior.content, (text) => {
          const pages = readBrowserContext(text)?.browserPages;
          if (pages) register(pages);
          return text;
        });
    }
    return excerpts.get(id);
  }
  function project(message: ConversationMessage): ConversationMessage {
    const sources: BrowserSource[] = [];
    const content = mapText(message.content, (text) => {
      if (message.role === "user") {
        const info = readBrowserContext(text);
        if (info?.browserReference) {
          const page = lookup(info.browserReference);
          if (page)
            sources.push({
              ...page,
              reference: info.browserReference,
              reused: true,
              quote: page.selection ? page.quote : undefined
            });
        }
        if (!info?.browserPages) return text;
        register(info.browserPages, sources);
        const body = stripReferencesBlock(text);
        return info.references?.length
          ? open + JSON.stringify({ version: 1, references: info.references }) + close + "\n\n" + body
          : body;
      }
      return text.replace(/\[\[web:([a-zA-Z0-9_-]{1,64})\]\]/g, (_, id: string) => {
        const source = lookup(id);
        if (!source) return "";
        let n = sources.indexOf(source);
        if (n === -1) {
          if (sources.length >= 24) return "";
          n = sources.push(source) - 1;
        }
        return "〔" + (n + 1) + "〕";
      });
    });
    return { ...message, content, ...(sources.length ? { browserSources: sources } : {}) };
  }
  const projected = messages.map(project);
  // Main's message_end also drives the activity view. Its text must agree
  // with the settled answer or the renderer shows the same answer twice.
  const events = runtimeEvents.map((record) => {
    const payload = record.payload;
    if (!payload || typeof payload !== "object" || !("message" in payload)) return record;
    const message = payload.message;
    if (!message || typeof message !== "object" || !("role" in message) || !("content" in message))
      return record;
    if (message.role !== "assistant" && message.role !== "user") return record;
    const { content } = project({ role: message.role, content: message.content });
    return { ...record, payload: { ...payload, message: { ...message, content } } };
  });
  return { messages: projected, events };
}
