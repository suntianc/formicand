import type { RuntimeTool } from "../tool.js";
import { sanitizeRecording } from "../redact.js";
import { createExaSearchProvider } from "./exa-search-provider.js";
import { PageAnswerError, PageFormatError, readableAddress, readPageLocally } from "./page-reader.js";
import { readableLength } from "./page-text.js";
import { RefusedAddressError, validatePublicUrl } from "./public-url.js";
import { createRestSearchProvider } from "./rest-search-providers.js";
import type { SearchProvider, WebPage, WebSource } from "./search-provider.js";
import {
  PAGE_READERS,
  restWords,
  SearchServiceError,
  searchServiceLabel,
  type SearchServiceId,
  type SearchServiceSetting
} from "./search-services.js";
import { restBook, type RestBook, type ServiceRest } from "./service-rest.js";
import { withWebDeadline } from "./web-request.js";

export interface WebToolOptions {
  /** The services turned on, in the order the settings list them; at least one. */
  services: readonly SearchServiceSetting[];
  /** Where services resting after a spent quota or a rate limit are remembered; absent keeps it in this process. */
  restFile?: string;
  /** false sends every page straight to the services. */
  localRead?: boolean;
  /** Only tests set it, to read pages from a local server. */
  allowPrivateAddresses?: boolean;
  timeoutMs?: number;
  maxResults?: number;
  maxContentBytes?: number;
  maxContentChars?: number;
}

/** What a tool gives the model, and the structured part the interface and activity read. */
export interface WebToolResult {
  text: string;
  details: Record<string, unknown>;
}

export const WEB_TOOL_DESCRIPTIONS = {
  search:
    "Search the public web. Several search services are asked at once and their results merged; each result names the services that found it. Returns titles, URLs, excerpts and available dates. Read a source with visit and cite its URL. Tool failure means evidence is unavailable, never zero results or verified facts.",
  visit:
    "Read a public HTTP(S) web page and return its main text as Markdown, with its title, final URL and whether it was cut short. A long page comes in parts: each part says where the next one starts, and visiting the same URL with that start reads on. The page is read on this computer first; a search service reads the ones this computer cannot."
} as const;

/** A reader that did not answer, or answered with next to nothing, and why. */
type Failure = { service: SearchServiceId | "local"; message: string };

interface WebConfig {
  providers: readonly SearchProvider[];
  rests: RestBook;
  /** Pages read in the last few minutes, by the address asked for. */
  pages: Map<string, { page: WebPage; reader: string; notes: Failure[]; at: number }>;
  options: WebToolOptions;
  secrets: readonly string[];
  searchMs: number;
  visitMs: number;
  maxResults: number;
  maxContentChars: number;
  maxPageBytes: number;
}

/** A slow service gets this long; once one has answered, the rest get only the grace below. */
const SERVICE_MS = 15_000;
const GRACE_MS = 6_000;
/** This computer gets this long to read a page before a service is asked, and at most half the visit. */
const LOCAL_READ_MS = 12_000;
/** A service is not asked to read a page with less time than this left. */
const SERVICE_READ_MIN_MS = 2_000;
/** A page read on this computer with less text than this probably needs its scripts run. */
const SHORT_PAGE_CHARS = 200;
/** Services asked for one page after this computer could not read it; each request may cost the account. */
const SERVICE_READS = 2;
/**
 * A tool result stays under this many characters. Past 20,000 the session
 * archives it and the model gets a short preview (context-windows), and the
 * personal Agent cannot open that archive; a long page comes in parts instead,
 * the later ones from the pages kept below.
 */
const RESULT_CHARS = 18_000;
/** Room a part keeps for its text however long its header is, and room for the lines that place it. */
const PART_MIN_CHARS = 2_000;
const PART_LINES_CHARS = 200;
/** Each result keeps this much of its excerpt at most, and all of them this much together; the page itself is for visit. */
const EXCERPT_CHARS = 800;
const EXCERPTS_CHARS = 10_000;
const CACHE_MS = 15 * 60_000;
const CACHE_PAGES = 64;

/** Every execution owns and closes its provider connections. */
export function createWebTools(options: WebToolOptions): ReadonlyMap<string, RuntimeTool> {
  if (!options.services.length) throw new Error("web tools need at least one search service");
  const timeoutMs =
    options.timeoutMs === undefined ? undefined : limit(options.timeoutMs, 30_000, 3_600_000, "timeoutMs");
  const maxContentChars = limit(options.maxContentChars, 150_000, 16_000_000, "maxContentChars");
  const maxContentBytes = limit(options.maxContentBytes, 1_000_000, 16_000_000, "maxContentBytes");
  const providers = options.services.map((service) =>
    service.id === "exa"
      ? createExaSearchProvider({
          exaApiKey: service.apiKey,
          exaEndpoint: service.endpoint,
          timeoutMs: timeoutMs ?? 30_000,
          maxContentBytes,
          maxContentChars
        })
      : createRestSearchProvider(service.id, {
          apiKey: service.apiKey,
          endpoint: service.endpoint,
          maxContentBytes,
          maxContentChars
        })
  );
  const config: WebConfig = {
    providers,
    rests: restBook(options.restFile),
    pages: new Map(),
    options,
    secrets: options.services.flatMap((service) => (service.apiKey ? [service.apiKey.trim()] : [])),
    searchMs: timeoutMs ?? 30_000,
    visitMs: timeoutMs ?? 45_000,
    maxResults: limit(options.maxResults, 10, 20, "maxResults"),
    maxContentChars,
    maxPageBytes: Math.max(maxContentBytes, 8_000_000)
  };
  return new Map([
    [
      "search",
      {
        executionMode: "parallel",
        description: WEB_TOOL_DESCRIPTIONS.search,
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "A focused web search query." },
            numResults: { type: "integer", minimum: 1, maximum: 20 }
          },
          required: ["query"],
          additionalProperties: false
        },
        execute: (input, signal) =>
          withWebDeadline(config.searchMs, signal, (active) => searchWeb(config, input, active))
      } satisfies RuntimeTool
    ],
    [
      "visit",
      {
        executionMode: "parallel",
        description: WEB_TOOL_DESCRIPTIONS.visit,
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "The public HTTP(S) URL to read." },
            start: {
              type: "integer",
              minimum: 0,
              description: "Where to read on in a long page, as the previous part gave it."
            }
          },
          required: ["url"],
          additionalProperties: false
        },
        execute: (input, signal) =>
          withWebDeadline(config.visitMs, signal, (active) => visitUrl(config, input, active))
      } satisfies RuntimeTool
    ]
  ]);
}

interface MergedSource extends WebSource {
  from: SearchServiceId[];
}

async function searchWeb(config: WebConfig, rawInput: unknown, signal: AbortSignal): Promise<WebToolResult> {
  const input = asRecord(rawInput);
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query) throw new Error("search requires a non-empty query");
  const num = limit(input.numResults, config.maxResults, 20, "numResults");
  const rests = config.rests.read();
  const asked = config.providers.filter((provider) => !rests[provider.id]);
  const resting = config.providers.flatMap((provider) => {
    const rest = rests[provider.id];
    return rest ? [{ service: provider.id, ...rest }] : [];
  });
  if (!asked.length)
    throw new Error(
      `开着的搜索服务都在休息：${resting.map((rest) => `${searchServiceLabel(rest.service)}${restLine(config, rest)}`).join("；")}。未获得搜索结果。`
    );
  const settled = await askAll(
    asked,
    (provider, active) => provider.search(query, num, active),
    signal,
    config.searchMs
  );
  const failures = settled.flatMap((entry) =>
    entry.ok ? [] : [failureOf(config, entry.provider.id, entry.error)]
  );
  const answered = settled.flatMap((entry) =>
    entry.ok ? [{ id: entry.provider.id, sources: entry.value.sources }] : []
  );
  if (!answered.length)
    throw new Error(safe(config, `搜索服务都没有成功：${reasons(failures)}。未获得搜索结果。`));
  const sources = merged(answered, num);
  const details = {
    query,
    services: answered.map((entry) => entry.id),
    sources,
    ...(failures.length ? { failures } : {}),
    ...(resting.length ? { resting } : {})
  };
  return sanitizeRecording(
    { text: searchText(config, query, details, failures, resting), details },
    config.secrets
  ) as WebToolResult;
}

/** Take results in turn from each service, so no one service fills the list; a page found twice is listed once. */
function merged(answered: { id: SearchServiceId; sources: WebSource[] }[], num: number): MergedSource[] {
  const byKey = new Map<string, MergedSource>();
  const longest = Math.max(...answered.map((entry) => entry.sources.length));
  for (let rank = 0; rank < longest; rank++)
    for (const { id, sources } of answered) {
      const source = sources[rank] as WebSource | undefined;
      if (!source) continue;
      const key = sourceKey(source.url);
      const known = byKey.get(key);
      if (!known) {
        byKey.set(key, { ...source, from: [id] });
        continue;
      }
      if (!known.from.includes(id)) known.from.push(id);
      known.title ??= source.title;
      known.date ??= source.date;
      if ((source.text ?? source.snippet ?? "").length > (known.text ?? known.snippet ?? "").length) {
        known.snippet = source.snippet ?? known.snippet;
        known.text = source.text ?? known.text;
      }
    }
  return [...byKey.values()].slice(0, num);
}

// Only parameters that never change the page; `ref` and `from` often do (a branch, a list).
const TRACKING = /^(?:utm_\w+|spm|fbclid|gclid|msclkid|ref_src)$/i;

function sourceKey(url: string): string {
  const parsed = new URL(url);
  for (const name of [...parsed.searchParams.keys()])
    if (TRACKING.test(name)) parsed.searchParams.delete(name);
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${host}${parsed.port ? `:${parsed.port}` : ""}${path}${parsed.search}`;
}

function searchText(
  config: WebConfig,
  query: string,
  details: { services: SearchServiceId[]; sources: MergedSource[] },
  failures: { service: SearchServiceId; message: string }[],
  resting: ({ service: SearchServiceId } & ServiceRest)[]
): string {
  const lines = [
    `Search results for ${JSON.stringify(query)} from ${details.services.map(searchServiceLabel).join(", ")}.`
  ];
  for (const failure of failures) lines.push(`Not included: ${failure.message}`);
  for (const rest of resting)
    lines.push(`Not asked: ${searchServiceLabel(rest.service)}${restLine(config, rest)}。`);
  if (!details.sources.length) lines.push("", "No results.");
  const excerptChars = Math.min(
    EXCERPT_CHARS,
    Math.floor(EXCERPTS_CHARS / Math.max(1, details.sources.length))
  );
  details.sources.forEach((source, index) => {
    lines.push("", `[${index + 1}] ${oneLine(source.title ?? source.url)}`, `URL: ${source.url}`);
    if (source.date) lines.push(`Date: ${source.date}`);
    lines.push(`Found by: ${source.from.map(searchServiceLabel).join(", ")}`);
    const excerpt = (source.text ?? source.snippet ?? "").trim();
    if (excerpt) lines.push(excerpt.length > excerptChars ? `${excerpt.slice(0, excerptChars)}…` : excerpt);
  });
  return lines.join("\n");
}

async function visitUrl(config: WebConfig, rawInput: unknown, signal: AbortSignal): Promise<WebToolResult> {
  const input = asRecord(rawInput);
  const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
  if (!rawUrl) throw new Error("visit requires a non-empty url");
  const start = partStart(input.start);
  const requested = config.options.allowPrivateAddresses ? new URL(rawUrl).href : validatePublicUrl(rawUrl);
  const target = readableAddress(requested);
  const started = Date.now();
  const cached = config.pages.get(target);
  if (cached && Date.now() - cached.at < CACHE_MS)
    return visitResult(config, cached.page, cached.reader, cached.notes, start);
  const failures: Failure[] = [];
  // A page with next to no readable text, such as a sign-in wall or a "loading" shell, is kept
  // only in case no reader does better; the longest one is then the answer.
  let short: { page: WebPage; reader: SearchServiceId | "local" } | undefined;
  const keepShort = (page: WebPage, reader: SearchServiceId | "local") => {
    if (!short || readableLength(page.content) > readableLength(short.page.content)) short = { page, reader };
  };
  const rests = config.rests.read();
  const readers = PAGE_READERS.flatMap((id) => {
    const provider = config.providers.find((candidate) => candidate.id === id);
    return provider && !rests[id] ? [provider] : [];
  }).slice(0, SERVICE_READS);
  if (config.options.localRead !== false) {
    // Half the visit stays for the services, when there are any to ask.
    const local = readers.length ? Math.min(LOCAL_READ_MS, Math.floor(config.visitMs / 2)) : config.visitMs;
    try {
      const page = await withWebDeadline(local, signal, (active) =>
        readPageLocally(target, active, {
          maxPageBytes: config.maxPageBytes,
          allowPrivateAddresses: config.options.allowPrivateAddresses
        })
      );
      if (readableLength(page.content) >= SHORT_PAGE_CHARS)
        return remember(config, target, start, page, "local");
      keepShort(page, "local");
      failures.push({ service: "local", message: "本机读到的正文很短，网页可能要运行脚本才显示内容。" });
    } catch (error) {
      signal.throwIfAborted();
      // The site's own answer, or an address that must never be read, is not worth a service's request.
      if (error instanceof PageAnswerError) throw new Error(`${error.message}未读到正文。`);
      if (error instanceof RefusedAddressError) throw error;
      failures.push({
        service: "local",
        message:
          error instanceof PageFormatError
            ? error.message
            : error instanceof DOMException && error.name === "TimeoutError"
              ? "本机读取超时。"
              : `本机没读到：${error instanceof Error ? error.message : String(error)}`
      });
    }
  }
  for (const [index, provider] of readers.entries()) {
    // Readers still to come share what is left, so a stalled one leaves time for the next.
    const remaining = config.visitMs - (Date.now() - started) - 250;
    if (remaining < SERVICE_READ_MIN_MS) break;
    const left = Math.max(SERVICE_READ_MIN_MS, Math.floor(remaining / (readers.length - index)));
    try {
      const page = await withWebDeadline(left, signal, (active) => provider.fetch(target, active));
      // This computer's failure is no news once a service has read the page.
      if (readableLength(page.content) >= SHORT_PAGE_CHARS)
        return remember(
          config,
          target,
          start,
          page,
          provider.id,
          failures.filter((failure) => failure.service !== "local")
        );
      keepShort(page, provider.id);
      failures.push({
        service: provider.id,
        message: `${searchServiceLabel(provider.id)} 读到的正文很短，可能是验证页、登录页或要运行脚本的网页。`
      });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PageAnswerError) throw new Error(`${error.message}未读到正文。`);
      failures.push(failureOf(config, provider.id, error));
    }
  }
  if (short) return remember(config, target, start, short.page, short.reader, failures);
  throw new Error(safe(config, `没有读到这个网页：${reasons(failures) || "没有可用的读取方式"}。`));
}

function remember(
  config: WebConfig,
  key: string,
  start: number,
  page: WebPage,
  reader: string,
  notes: Failure[] = []
): WebToolResult {
  // Keep only what a reader is shown; a long page would otherwise hold its whole text here.
  const kept =
    page.content.length > config.maxContentChars
      ? { ...page, content: page.content.slice(0, config.maxContentChars), truncated: true }
      : page;
  config.pages.delete(key);
  config.pages.set(key, { page: kept, reader, notes, at: Date.now() });
  while (config.pages.size > CACHE_PAGES) config.pages.delete(config.pages.keys().next().value!);
  return visitResult(config, kept, reader, notes, start);
}

function partStart(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("start must be a whole number of characters, 0 or more");
  return value;
}

/** Where a part from `start` ends: at a line break near the end of its room, never inside a character pair. */
function partEnd(text: string, start: number, room: number): number {
  const end = start + room;
  if (end >= text.length) return text.length;
  const lineBreak = text.lastIndexOf("\n", end - 1);
  if (lineBreak >= start + room * 0.8) return lineBreak + 1;
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** One part of a page `remember` kept; the first part also says what went wrong on the way. */
function visitResult(
  config: WebConfig,
  page: WebPage,
  reader: string,
  failures: Failure[],
  start: number
): WebToolResult {
  const text = page.content;
  if (start > 0 && start >= text.length)
    throw new Error(`这个网页的正文只有 ${text.length} 字，start ${start} 超出了范围。`);
  const by = reader === "local" ? "this computer" : searchServiceLabel(reader as SearchServiceId);
  const head = [
    ...(page.title ? [`Title: ${oneLine(page.title)}`] : []),
    `URL: ${page.url}`,
    `Read by: ${by}`,
    ...(page.truncated ? ["Note: the page was cut short."] : []),
    ...(start === 0 ? failures.map((failure) => `Note: ${failure.message}`) : [])
  ];
  const room = Math.max(PART_MIN_CHARS, RESULT_CHARS - head.join("\n").length - PART_LINES_CHARS);
  const end = partEnd(text, start, room);
  const whole = start === 0 && end === text.length;
  if (!whole)
    head.push(
      `Part: characters ${start}–${end} of ${text.length}.${end < text.length ? ` Visit this URL with start ${end} for the next part.` : " This is the last part."}`
    );
  const content = text.slice(start, end);
  const lines = [...head, "", content, ...(end < text.length ? ["", `[Continues at start ${end}.]`] : [])];
  const details = {
    url: page.url,
    ...(page.title ? { title: page.title } : {}),
    status: page.status,
    contentType: page.contentType,
    truncated: page.truncated,
    bytes: Buffer.byteLength(content),
    reader,
    ...(whole ? {} : { start, end, length: text.length })
  };
  return sanitizeRecording({ text: lines.join("\n"), details }, config.secrets) as WebToolResult;
}

type Settled<T> =
  { provider: SearchProvider; ok: true; value: T } | { provider: SearchProvider; ok: false; error: unknown };

/** Ask every service at once; once one has answered, slower ones get a short grace and are then left out. */
async function askAll<T>(
  providers: readonly SearchProvider[],
  work: (provider: SearchProvider, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  totalMs: number
): Promise<Settled<T>[]> {
  const cut = new AbortController();
  let grace: ReturnType<typeof setTimeout> | undefined;
  // Each service ends before the whole call does, so one stalled service cannot take the others' answers down.
  const limitMs = Math.min(SERVICE_MS, Math.floor(totalMs * 0.75));
  try {
    return await Promise.all(
      providers.map((provider) =>
        withWebDeadline(limitMs, AbortSignal.any([signal, cut.signal]), (active) =>
          work(provider, active)
        ).then(
          (value): Settled<T> => {
            grace ??= setTimeout(() => cut.abort(), GRACE_MS);
            return { provider, ok: true, value };
          },
          (error: unknown): Settled<T> => {
            signal.throwIfAborted();
            return { provider, ok: false, error: cut.signal.aborted ? new SlowService() : error };
          }
        )
      )
    );
  } finally {
    clearTimeout(grace);
  }
}

class SlowService extends Error {}

/** One service's failure in words, remembering when it asked to be left alone. */
function failureOf(
  config: WebConfig,
  service: SearchServiceId,
  error: unknown
): { service: SearchServiceId; message: string } {
  const label = searchServiceLabel(service);
  if (error instanceof SearchServiceError && error.rest) config.rests.record(service, error.rest);
  const message =
    error instanceof SlowService
      ? `${label} 太慢，先用了其他服务的结果。`
      : error instanceof DOMException && error.name === "TimeoutError"
        ? `${label} 超时。`
        : error instanceof SearchServiceError
          ? error.message
          : `${label} 出错：${error instanceof Error ? error.message : String(error)}`;
  return { service, message };
}

/** Error text with every key this configuration holds taken out. */
function safe(config: WebConfig, message: string): string {
  return sanitizeRecording(message, config.secrets) as string;
}

function restLine(config: WebConfig, rest: { service: SearchServiceId } & ServiceRest): string {
  const keyed = Boolean(config.options.services.find((service) => service.id === rest.service)?.apiKey);
  return restWords(rest.reason, keyed);
}

/** Several reasons in one sentence, each without its own full stop. */
function reasons(failures: readonly { message: string }[]): string {
  return failures.map((failure) => failure.message.replace(/[。.\s]+$/, "")).join("；");
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function limit(value: unknown, fallback: number, maximum: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw new Error(`${name} must be an integer between 1 and ${maximum}`);
  return value;
}

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}
