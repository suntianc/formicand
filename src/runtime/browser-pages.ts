import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { ConversationMessage } from "./conversation-view.js";
import { RequestInputError } from "../kit/request-input-error.js";
import {
  partHash,
  passages,
  readBrowserPage,
  saveBrowserPart,
  saveBrowserSnapshot,
  snapshotSchema
} from "./browser-snapshots.js";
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
  truncated: z.boolean().optional(),
  incomplete: z.enum(["loading", "virtualized"]).optional()
});

const capturedText = z
  .string()
  .min(1)
  .refine((text) => !/[\0\uD800-\uDFFF]/u.test(text));

export const pagePartText = capturedText.max(128 * 1024);
export const capturedPagesSchema = z
  .array(
    z.union([
      pageSchema.extend({ text: capturedText.refine((text) => !!text.trim()) }).strict(),
      pageSchema.extend({ chunks: z.array(partHash).min(1) }).strict()
    ])
  )
  .max(5);
type CapturedPage = z.infer<typeof capturedPagesSchema>[number];

export const browserReference = z.string().regex(/^[a-f0-9]{12}(?:[a-f0-9]{12})?-\d{1,10}$/);
export const browserSourceSchema = pageSchema.extend({
  quote: z.string().min(1).max(600).optional(),
  reference: browserReference.optional(),
  reused: z.boolean().optional(),
  saved: z.boolean().optional()
});
export type BrowserSource = z.infer<typeof browserSourceSchema>;
const manifest = z.object({
  version: z.literal(1),
  references: z.array(z.unknown()).optional(),
  browserReference: browserReference.optional(),
  browserPages: z
    .array(
      pageSchema.extend({
        snapshot: snapshotSchema.optional(),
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

const open = "<formicand_references>\n";
const close = "\n</formicand_references>";

// Spend the inline allowance on complete pages, shortest first. Page order
// in the prompt is always the order the person selected in the sidebar.
export async function browserPrompt(
  taskRoot: string,
  pages: CapturedPage[],
  question: string,
  allowance: number
): Promise<string> {
  if (!pages.length) return question;
  const capture = randomBytes(6).toString("hex");
  let serial = 0;
  const browserPages: NonNullable<BrowserContext["browserPages"]> = [];
  const pending = [];
  const costOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value).replaceAll("<", "\\u003c"));
  for (const [index, page] of pages.entries()) {
    if ("chunks" in page) {
      const { chunks, ...metadata } = page;
      pending.push({ index, metadata, chunks });
      continue;
    }
    const { text, ...metadata } = page;
    if (text.length > 32_000) {
      const { chunk } = await saveBrowserPart(taskRoot, text);
      pending.push({ index, metadata, chunks: [chunk] });
      continue;
    }
    const excerpts = passages(text.trim()).map((part) => ({ id: capture + "-" + ++serial, text: part }));
    const cost = costOf(excerpts);
    pending.push({ index, metadata, text, excerpts, cost });
  }
  for (const item of pending.sort((a, b) => (a.cost ?? Infinity) - (b.cost ?? Infinity))) {
    const { index, metadata } = item;
    if (item.excerpts && item.excerpts.length <= 1024 && item.cost <= allowance) {
      browserPages[index] = { ...metadata, passages: item.excerpts };
      allowance -= item.cost;
      continue;
    }
    const chunks = item.chunks ?? [(await saveBrowserPart(taskRoot, item.text)).chunk];
    const saved = await saveBrowserSnapshot(taskRoot, metadata, chunks);
    browserPages[index] = { ...metadata, ...saved };
  }
  // Keep an anchor for every saved page. Additional preview passages share
  // only the space left after complete short pages have been placed.
  for (const page of browserPages) {
    allowance -= costOf(page.url) + costOf(page.title);
    if (page.snapshot) allowance -= costOf(page.passages[0]);
  }
  for (const page of browserPages) {
    if (!page.snapshot) continue;
    const [first, ...rest] = page.passages;
    const extra = [];
    for (const passage of rest.reverse()) {
      const cost = costOf(passage);
      if (cost <= allowance) {
        extra.unshift(passage);
        allowance -= cost;
      }
    }
    page.passages = [first, ...extra];
  }
  return referencesBlock(undefined, [], { browserPages }) + question;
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

export function browserSnapshotIds(messages: ConversationMessage[]) {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    mapText(message.content, (text) => {
      for (const page of readBrowserContext(text)?.browserPages ?? []) {
        if (page.snapshot) ids.add(page.snapshot.id);
      }
      return text;
    });
  }
  return ids;
}

export async function projectBrowserHistory(
  messages: ConversationMessage[],
  runtimeEvents: Record<string, unknown>[] = [],
  earlier: ConversationMessage[] = [],
  taskRoot?: string
) {
  const excerpts = new Map<string, BrowserSource>();
  const snapshots = new Map<string, BrowserSource>();
  function register(pages: NonNullable<z.infer<typeof manifest>["browserPages"]>, sources?: BrowserSource[]) {
    for (const { passages, snapshot, ...page } of pages) {
      if (snapshot) snapshots.set(snapshot.id, page);
      for (const { id, text: quote } of passages) excerpts.set(id, { ...page, quote });
      sources?.push({
        ...page,
        reference: passages[0].id,
        ...(snapshot ? { saved: true } : {}),
        ...(page.selection ? { quote: passages[0].text } : {})
      });
    }
  }
  // A follow-up can cite a capture outside this history page. Resolve only
  // missing ids, scanning the already loaded transcript at most once.
  let cursor = earlier.length;
  async function lookup(id: string) {
    if (!browserReference.safeParse(id).success) return;
    const [prefix, number] = id.split("-");
    while (!excerpts.has(id) && !snapshots.has(prefix) && cursor > 0) {
      const prior = earlier[--cursor];
      if (prior.role === "user")
        mapText(prior.content, (text) => {
          const pages = readBrowserContext(text)?.browserPages;
          if (pages) register(pages);
          return text;
        });
    }
    const page = snapshots.get(prefix);
    if (taskRoot && page && !excerpts.has(id) && Number(number) > 0) {
      try {
        const result = await readBrowserPage(taskRoot, { id: prefix, start: Number(number), limit: 1 });
        const passage = result.passages.at(0);
        if (passage?.id === id) excerpts.set(id, { ...page, quote: passage.text });
      } catch (error) {
        // A removed snapshot must not make the rest of the history unreadable.
        if (!(error instanceof RequestInputError)) throw error;
      }
    }
    return excerpts.get(id);
  }
  async function project(message: ConversationMessage): Promise<ConversationMessage> {
    const requested = new Set<string>();
    mapText(message.content, (text) => {
      if (message.role === "user") {
        const reference = readBrowserContext(text)?.browserReference;
        if (reference) requested.add(reference);
      } else {
        for (const match of text.matchAll(/\[\[web:([a-f0-9]+-\d+)\]\]/g)) {
          if (requested.size >= 24) break;
          requested.add(match[1]);
        }
      }
      return text;
    });
    for (const id of requested) await lookup(id);
    const sources: BrowserSource[] = [];
    const content = mapText(message.content, (text) => {
      if (message.role === "user") {
        const info = readBrowserContext(text);
        if (info?.browserReference) {
          const page = excerpts.get(info.browserReference);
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
        const source = excerpts.get(id);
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
  const projected = [];
  for (const message of messages) projected.push(await project(message));
  // Main's message_end also drives the activity view. Its text must agree
  // with the settled answer or the renderer shows the same answer twice.
  const events = await Promise.all(
    runtimeEvents.map(async (record) => {
      const payload = record.payload;
      if (!payload || typeof payload !== "object" || !("message" in payload)) return record;
      const message = payload.message;
      if (!message || typeof message !== "object" || !("role" in message) || !("content" in message))
        return record;
      if (message.role !== "assistant" && message.role !== "user") return record;
      const { content } = await project({ role: message.role, content: message.content });
      return { ...record, payload: { ...payload, message: { ...message, content } } };
    })
  );
  return { messages: projected, events };
}
