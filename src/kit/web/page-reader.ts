import { lookup, type LookupAddress, type LookupOptions } from "node:dns";
import { createHttpTransport, proxyEnvironment } from "../model/http-transport.js";
import type { WebPage } from "./search-provider.js";
import { isPrivateHost, validatePublicUrl } from "./public-url.js";

/**
 * Read a page on this computer and keep only its main text.
 *
 * The small things that make this work on real sites: ask for Markdown first
 * (sites behind Cloudflare's Markdown for Agents answer with it), look like a
 * browser, decode the charset the page declares (GBK is common), check every
 * redirect and every resolved address against private networks, and let
 * Defuddle keep the article, then drop the link lists it leaves at the end.
 */
export interface PageReadOptions {
  maxPageBytes: number;
  /** Only tests set it, to read pages from a local server. */
  allowPrivateAddresses?: boolean;
}

/** The site answered, and its answer is final: another reader would get the same page. */
export class PageAnswerError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

/** The page is not text this computer can read, such as a PDF; a service may still read it. */
export class PageFormatError extends Error {}

const BROWSER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const HEADERS = {
  accept: "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, text/plain;q=0.8, */*;q=0.5",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  "user-agent": BROWSER_AGENT
};
const MAX_REDIRECTS = 5;
/** Statuses that say the page itself is gone or wrong, not that this computer was turned away. */
export const FINAL_STATUSES = new Set([400, 404, 405, 410, 414, 451]);
const TEXT_TYPES = /^(?:text\/|application\/(?:json|xml|[\w.+-]+\+(?:json|xml))$)/;

export async function readPageLocally(
  url: string,
  signal: AbortSignal,
  options: PageReadOptions
): Promise<WebPage> {
  const env = proxyEnvironment({}, process.env);
  const proxied = Boolean(env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy);
  const transport =
    proxied || options.allowPrivateAddresses ? createHttpTransport() : await guardedTransport();
  try {
    const { response, finalUrl } = await fetchFollowing(transport.fetch, url, signal, options, proxied);
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!response.ok) {
      await response.body?.cancel();
      const message = `网页返回 HTTP ${response.status}。`;
      if (FINAL_STATUSES.has(response.status)) throw new PageAnswerError(message, response.status);
      throw new Error(message);
    }
    const markup = !contentType || contentType === "text/html" || contentType === "application/xhtml+xml";
    if (!markup && !TEXT_TYPES.test(contentType)) {
      await response.body?.cancel();
      throw new PageFormatError(`网页内容是 ${contentType}，本机只读文字网页。`);
    }
    const { bytes, cut } = await readBounded(response, options.maxPageBytes);
    const text = new TextDecoder(charsetOf(response.headers.get("content-type"), bytes, markup)).decode(
      bytes
    );
    const page = markup ? await mainText(text, finalUrl) : plainText(text, contentType);
    return {
      url: finalUrl,
      ...(page.title ? { title: page.title } : {}),
      content: page.content,
      status: response.status,
      contentType: contentType || "text/html",
      truncated: cut,
      bytes: Buffer.byteLength(page.content)
    };
  } finally {
    await transport.close();
  }
}

/** GitHub file pages are an app shell around the file; its raw text is the page worth reading. */
export function readableAddress(url: string): string {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(url.split("#")[0]);
  return match ? `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}` : url;
}

type PageFetch = (url: string, init: RequestInit) => Promise<Response>;

async function fetchFollowing(
  fetch: PageFetch,
  start: string,
  signal: AbortSignal,
  options: PageReadOptions,
  proxied: boolean
): Promise<{ response: Response; finalUrl: string }> {
  let url = start;
  for (let hop = 0; ; hop++) {
    if (!options.allowPrivateAddresses) {
      validatePublicUrl(url);
      // Behind a proxy the proxy connects, so check the name here; a name this
      // computer cannot resolve is left to the proxy.
      if (proxied) await refusePrivateName(new URL(url).hostname);
    }
    let response = await fetch(url, { headers: HEADERS, redirect: "manual", signal });
    // Cloudflare turns away browser-looking clients it cannot verify; a plain name often passes.
    if (response.status === 403 && response.headers.get("cf-mitigated") === "challenge") {
      await response.body?.cancel();
      response = await fetch(url, {
        headers: { ...HEADERS, "user-agent": "Formicand" },
        redirect: "manual",
        signal
      });
    }
    const location = response.headers.get("location");
    if (response.status < 300 || response.status > 399 || !location) return { response, finalUrl: url };
    await response.body?.cancel();
    if (hop >= MAX_REDIRECTS) throw new Error("网页跳转次数太多。");
    url = new URL(location, url).href;
  }
}

/** A direct connection that refuses, after resolving, any address on a private network. */
async function guardedTransport() {
  const { Agent, fetch } = await import("undici");
  const agent = new Agent({ connect: { lookup: publicLookup } });
  const guarded: PageFetch = (input, init) =>
    fetch(input, { ...init, dispatcher: agent } as Parameters<
      typeof fetch
    >[1]) as unknown as Promise<Response>;
  return { fetch: guarded, close: () => agent.close() };
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

function publicLookup(hostname: string, options: LookupOptions, callback: LookupCallback) {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    const refused = addresses.find((entry) => isPrivateHost(entry.address));
    if (refused || !addresses.length)
      return callback(
        Object.assign(new Error("visit refuses localhost/private-network URLs"), { code: "EPRIVATE" }),
        []
      );
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

async function refusePrivateName(hostname: string): Promise<void> {
  const addresses = await new Promise<LookupAddress[]>((resolve) =>
    lookup(hostname.replace(/^\[|\]$/g, ""), { all: true }, (error, found) => resolve(error ? [] : found))
  );
  if (addresses.some((entry) => isPrivateHost(entry.address)))
    throw new Error("visit refuses localhost/private-network URLs");
}

async function readBounded(
  response: Response,
  maxBytes: number
): Promise<{ bytes: Uint8Array; cut: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(), cut: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { bytes: Buffer.concat(chunks), cut: false };
    chunks.push(value);
    size += value.byteLength;
    if (size >= maxBytes) {
      await reader.cancel();
      return { bytes: Buffer.concat(chunks).subarray(0, maxBytes), cut: true };
    }
  }
}

/** The declared charset: the header, then a byte order mark, then the page's own meta tag. */
export function charsetOf(header: string | null, bytes: Uint8Array, markup: boolean): string {
  const declared = /charset\s*=\s*["']?([\w.:-]+)/i.exec(header ?? "")?.[1];
  if (declared && knownCharset(declared)) return declared;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (markup) {
    const head = Buffer.from(bytes.subarray(0, 4096)).toString("latin1");
    const meta = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1];
    if (meta && knownCharset(meta)) return meta;
  }
  return "utf-8";
}

function knownCharset(label: string): boolean {
  try {
    new TextDecoder(label);
    return true;
  } catch (error) {
    // An unknown label is the page's mistake; the next declaration or UTF-8 decides.
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** Defuddle keeps the article; these repairs cover what it leaves on Chinese and lazily loaded pages. */
async function mainText(html: string, url: string): Promise<{ title?: string; content: string }> {
  const [{ parseHTML }, { Defuddle }] = await Promise.all([import("linkedom"), import("defuddle/node")]);
  const { document } = parseHTML(html);
  // Lazily loaded images keep a placeholder in src and the picture under a name
  // such as data-src, data-original or #src.
  for (const image of Array.from(document.querySelectorAll("img"))) {
    const real = Array.from(image.attributes).find(
      (attribute) =>
        attribute.name !== "src" &&
        !/srcset/i.test(attribute.name) &&
        /src|original|lazy/i.test(attribute.name) &&
        /^(?:https?:)?\/\//i.test(attribute.value.trim())
    );
    if (real) image.setAttribute("src", real.value.trim());
  }
  const fallbackTitle = document.title.trim();
  // useAsync off: some site extractors would otherwise ask third-party services for the page.
  const result = await Defuddle(document, url, { markdown: true, useAsync: false });
  let content = withoutTrailingLinks(result.content.trim());
  const article = articleBody(result.schemaOrgData);
  if (article && visibleLength(content) < 500 && article.length > visibleLength(content)) content = article;
  const title = result.title.trim() || fallbackTitle;
  return { ...(title ? { title } : {}), content };
}

/** Markdown names its title in front matter or a first heading. */
function plainText(text: string, contentType: string): { title?: string; content: string } {
  const content = text.trim();
  if (contentType !== "text/markdown") return { content };
  const front = /^---\n([\s\S]*?)\n---/.exec(content)?.[1];
  const title =
    (front && /^title:\s*["']?(.+?)["']?\s*$/m.exec(front)?.[1]) ?? /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
  return { ...(title ? { title } : {}), content };
}

const LINK = /!?\[[^\]]*\]\([^)]*\)/g;

/** Related-article and footer link lists Defuddle keeps after the article; a block of only links goes. */
export function withoutTrailingLinks(markdown: string): string {
  const blocks = markdown.split(/\n{2,}/);
  const total = markdown.length;
  let dropped = 0;
  while (blocks.length > 1) {
    const last = blocks[blocks.length - 1];
    const links = last.match(LINK)?.length ?? 0;
    const rest = last.replace(LINK, "").replace(/[\s|·•,，、/*+>#\d.():：（）\-–—]+/g, "");
    if (links < 2 || rest.length > links * 2 || dropped + last.length > total / 2) break;
    dropped += last.length;
    blocks.pop();
  }
  return blocks.join("\n\n");
}

function articleBody(data: unknown): string | undefined {
  const stack = [data];
  while (stack.length) {
    const value = stack.pop();
    if (Array.isArray(value)) stack.push(...(value as unknown[]));
    else if (value && typeof value === "object") {
      const body = (value as { articleBody?: unknown }).articleBody;
      if (typeof body === "string" && body.trim()) return body.trim();
      stack.push(...Object.values(value));
    }
  }
  return undefined;
}

function visibleLength(markdown: string): number {
  return markdown.replace(LINK, "").replace(/\s+/g, "").length;
}
