import { createHttpTransport } from "../model/http-transport.js";
import { FINAL_STATUSES, PageAnswerError } from "./page-reader.js";
import type { SearchProvider, WebPage, WebSource } from "./search-provider.js";
import {
  EXCERPT_CHARS,
  quotaRest,
  SearchServiceError,
  searchServiceLabel,
  type SearchServiceId
} from "./search-services.js";

/** One JSON request per call. Exa speaks MCP (exa-search-provider.ts). */
export type RestSearchServiceId = Exclude<SearchServiceId, "exa">;

export interface RestProviderOptions {
  apiKey?: string;
  /** Replaces the public address; tests point it at a local server. */
  endpoint?: string;
  maxContentBytes: number;
  maxContentChars: number;
}

const ENDPOINTS: Record<RestSearchServiceId, string> = {
  tavily: "https://api.tavily.com",
  firecrawl: "https://api.firecrawl.dev",
  anysearch: "https://api.anysearch.com",
  keenable: "https://api.keenable.ai",
  deepseek: "https://api.deepseek.com"
};

export function createRestSearchProvider(
  id: RestSearchServiceId,
  options: RestProviderOptions
): SearchProvider {
  const base = endpointOf(id, options.endpoint);
  const key = options.apiKey?.trim();
  if (key !== undefined && (!key || /[\r\n\0]/.test(key)))
    throw new Error(`${searchServiceLabel(id)} API key must be a single-line string`);
  if (id === "deepseek" && !key) throw new Error("DeepSeek search needs an API key");
  const bearer: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  const post = (path: string, body: unknown, signal: AbortSignal, headers = bearer) =>
    postJson(id, base + path, body, headers, signal, options.maxContentBytes, Boolean(key));
  const page = (url: string, title: unknown, content: unknown, status = 200): WebPage => {
    const text = typeof content === "string" ? content : "";
    if (!text.trim()) throw new SearchServiceError(id, `${searchServiceLabel(id)} 没有读到这个网页的正文。`);
    const limited = text.slice(0, options.maxContentChars);
    return {
      url,
      ...(typeof title === "string" && title.trim() ? { title: title.trim() } : {}),
      content: limited,
      status,
      contentType: "text/markdown",
      truncated: limited.length < text.length,
      bytes: Buffer.byteLength(limited)
    };
  };
  switch (id) {
    case "tavily": {
      // Without a key Tavily serves a rate-limited free tier only when asked for it by name.
      const headers = key ? bearer : { "x-tavily-access-mode": "keyless" };
      return {
        id,
        async search(query, numResults, signal) {
          const value = record(
            await post(
              "/search",
              { query, max_results: numResults, search_depth: "basic", include_published_date: true },
              signal,
              headers
            )
          );
          return {
            sources: sources(id, value.results, (item) => ({
              url: item.url,
              title: item.title,
              snippet: item.content,
              date: item.published_date
            }))
          };
        },
        async fetch(url, signal) {
          const value = record(await post("/extract", { urls: [url], format: "markdown" }, signal, headers));
          const item = Array.isArray(value.results) ? record(value.results[0]) : {};
          if (typeof item.raw_content !== "string") {
            const failed = Array.isArray(value.failed_results) ? record(value.failed_results[0]) : {};
            throw new SearchServiceError(
              id,
              `Tavily 读不到这个网页${typeof failed.error === "string" ? `：${clip(failed.error)}` : "。"}`
            );
          }
          return page(httpUrl(item.url) ?? url, item.title, item.raw_content);
        }
      };
    }
    case "firecrawl":
      return {
        id,
        async search(query, numResults, signal) {
          const value = record(await post("/v2/search", { query, limit: numResults }, signal));
          return {
            sources: sources(id, record(value.data).web, (item) => ({
              url: item.url,
              title: item.title,
              snippet: item.description
            }))
          };
        },
        async fetch(url, signal) {
          const value = record(
            await post("/v2/scrape", { url, formats: ["markdown"], onlyMainContent: true }, signal)
          );
          const data = record(value.data);
          const metadata = record(data.metadata);
          const status = typeof metadata.statusCode === "number" ? metadata.statusCode : 200;
          if (FINAL_STATUSES.has(status)) throw new PageAnswerError(`网页返回 HTTP ${status}。`, status);
          if (status >= 400)
            throw new SearchServiceError(id, `Firecrawl 打开这个网页时对方返回 HTTP ${status}。`);
          return page(
            httpUrl(metadata.url) ?? httpUrl(metadata.sourceURL) ?? url,
            metadata.title,
            data.markdown,
            status
          );
        }
      };
    case "anysearch":
      return {
        id,
        async search(query, numResults, signal) {
          const data = anysearchData(await post("/v1/search", { query, max_results: numResults }, signal));
          return {
            sources: sources(id, data.results, (item) => ({
              url: item.url,
              title: item.title,
              snippet: item.snippet ?? item.content,
              date: item.published_at
            }))
          };
        },
        async fetch(url, signal) {
          const data = anysearchData(await post("/v1/extract", { url }, signal));
          return page(url, data.title, data.content);
        }
      };
    case "keenable": {
      const suffix = key ? "" : "/public";
      const headers: Record<string, string> = key
        ? { "x-api-key": key }
        : { "x-keenable-title": "Formicand" };
      const request = async (operation: "search" | "fetch", body: unknown, signal: AbortSignal) =>
        record(await post(`/v1/${operation}${suffix}`, body, signal, headers));
      return {
        id,
        async search(query, numResults, signal) {
          const value = await request(
            "search",
            { query, max_results: numResults, snippet_max_length: EXCERPT_CHARS },
            signal
          );
          return {
            sources: sources(id, value.results, (item) => ({
              url: item.url,
              title: item.title,
              snippet: item.snippet,
              date: item.published_at
            }))
          };
        },
        async fetch(url, signal) {
          const value = await request(
            "fetch",
            { urls: [url], content: { max_chars: options.maxContentChars } },
            signal
          );
          // HTTP 200 can still carry an error for the requested URL.
          const item = Array.isArray(value.results) ? record(value.results[0]) : {};
          if (item.error || (item.status !== undefined && item.status !== "ok")) {
            const reason = keenableSiteError(item.error) ?? serviceMessage(item);
            throw new SearchServiceError(id, `Keenable 读不到这个网页${reason ? `：${clip(reason)}` : "。"}`);
          }
          const result = page(httpUrl(item.url) ?? url, item.title, item.content);
          if (item.truncated === true) result.truncated = true;
          return result;
        }
      };
    }
    case "deepseek":
      return {
        id,
        async search(query, numResults, signal) {
          // The service takes at most 128 characters and 50 results.
          const value = record(
            await post(
              "/v1/tools/search",
              { query: [...query].slice(0, 128).join(""), count: Math.min(numResults, 50) },
              signal
            )
          );
          return {
            sources: sources(id, value.results, (item) => ({
              url: item.url,
              title: item.title,
              // The long summary is the part written for a model to read.
              snippet: item.summary ?? item.snippet,
              date: item.date
            }))
          };
        },
        async fetch(url, signal) {
          const value = record(await post("/v1/tools/fetch", { url }, signal));
          return page(url, value.title, value.content);
        }
      };
  }
}

function endpointOf(id: RestSearchServiceId, endpoint: string | undefined): string {
  const url = new URL(endpoint ?? ENDPOINTS[id]);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash || url.search)
    throw new Error(
      `${searchServiceLabel(id)} endpoint must be an HTTP(S) URL without credentials, query or fragment`
    );
  return url.href.replace(/\/+$/, "");
}

/** This restriction follows a domain, so other searches need not wait. */
function keenableSiteError(error: unknown): string | undefined {
  return record(error).code === "public_domain_requires_api_key"
    ? "这个网站需要密钥，请在联网搜索设置里填写"
    : undefined;
}

async function postJson(
  id: RestSearchServiceId,
  url: string,
  body: unknown,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number,
  keyed: boolean
): Promise<unknown> {
  const label = searchServiceLabel(id);
  const http = createHttpTransport();
  try {
    let response: Response;
    try {
      response = await http.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...headers },
        body: JSON.stringify(body),
        redirect: "error",
        signal
      });
    } catch {
      signal.throwIfAborted();
      throw new SearchServiceError(id, `${label} 网络连接失败；检查网络和代理后重试。`);
    }
    let text: string;
    try {
      text = await boundedText(id, response, maxBytes);
    } catch (error) {
      if (error instanceof SearchServiceError) throw error;
      signal.throwIfAborted();
      throw new SearchServiceError(id, `${label} 的响应中途断开；稍后重试。`);
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
      // eslint-disable-next-line no-restricted-syntax -- 出错时服务可能返回网页或纯文字，解析不了就只按状态码说明原因
    } catch {
      value = undefined;
    }
    if (!response.ok) throw statusFailure(id, response, value, keyed);
    if (value === undefined) throw new SearchServiceError(id, `${label} 返回的内容无法识别；稍后重试。`);
    return value;
  } finally {
    await http.close();
  }
}

async function boundedText(id: SearchServiceId, response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new SearchServiceError(id, `${searchServiceLabel(id)} 的响应超出大小限制。`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** What went wrong, in words the model can pass on, and how long to leave the service alone. */
function statusFailure(
  id: RestSearchServiceId,
  response: Response,
  body: unknown,
  keyed: boolean
): SearchServiceError {
  const label = searchServiceLabel(id);
  const status = response.status;
  if (id === "keenable" && status === 429) {
    const reason = keenableSiteError(body);
    if (reason) return new SearchServiceError(id, `Keenable HTTP 429：${reason}。`);
  }
  const said = serviceMessage(body);
  const detail = said ? `（${clip(said)}）` : "";
  // A spent allowance lasts the day; a per-minute limit that calls itself a quota does not.
  const daily =
    /daily|per day|today|monthly|credit|exhausted|used up/i.test(said) ||
    (/quota/i.test(said) && !/minute|second|rate/i.test(said));
  if (status === 402 || (status === 429 && id !== "keenable" && daily))
    return new SearchServiceError(
      id,
      keyed
        ? `${label} HTTP ${status}：账户额度已用完${detail}。检查账户额度，一小时后会再试。`
        : `${label} HTTP ${status}：今天的免费次数已用完${detail}。可以在联网搜索设置里填写密钥。`,
      quotaRest(keyed)
    );
  if (status === 429)
    return new SearchServiceError(id, `${label} HTTP 429：请求太频繁${detail}，稍后再试。`, {
      reason: "rate",
      until: Date.now() + retryAfterMs(id, response, body)
    });
  if (status === 401 || status === 403)
    return new SearchServiceError(
      id,
      keyed
        ? `${label} HTTP ${status}：密钥无效或没有权限${detail}；检查联网搜索设置里的密钥。`
        : `${label} HTTP ${status}：不填密钥时被拒绝${detail}；可以在联网搜索设置里填写密钥。`
    );
  if (status === 408 || status >= 500)
    return new SearchServiceError(id, `${label} HTTP ${status}：服务暂时不可用${detail}，稍后再试。`);
  return new SearchServiceError(id, `${label} HTTP ${status}：请求没有成功${detail}。`);
}

function serviceMessage(body: unknown): string {
  const value = record(body);
  const error = value.error;
  if (typeof error === "string") return error;
  const nested = record(error);
  for (const candidate of [nested.message, nested.code, value.message, value.error_code, value.detail])
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  return "";
}

/** The wait a service named, in a header or its body; a minute when it named none. */
function retryAfterMs(id: RestSearchServiceId, response: Response, body: unknown): number {
  const header = Number(response.headers.get("retry-after"));
  const value = record(body);
  const named = Number(
    id === "keenable" ? value.retry_after_seconds : record(value.error).retry_after_seconds
  );
  const seconds = [header, named].find((value) => Number.isFinite(value) && value > 0) ?? 60;
  // Keenable's keyless budget rolls over 30 days, so its retry can be more than an hour away.
  const maximum = id === "keenable" && value.code === "keyless_monthly_budget_exhausted" ? 30 * 86_400 : 3600;
  return Math.min(seconds, maximum) * 1000;
}

function anysearchData(value: unknown): Record<string, unknown> {
  const envelope = record(value);
  if (envelope.code !== 0)
    throw new SearchServiceError(
      "anysearch",
      `AnySearch 没有成功${typeof envelope.message === "string" ? `：${clip(envelope.message)}` : "。"}`
    );
  return record(envelope.data);
}

/** The service's result list as sources; a missing list means a format this code does not know. */
function sources(
  id: SearchServiceId,
  list: unknown,
  pick: (item: Record<string, unknown>) => Record<string, unknown>
): WebSource[] {
  if (!Array.isArray(list))
    throw new SearchServiceError(id, `${searchServiceLabel(id)} 返回的结果格式无法识别；稍后重试。`);
  const found: WebSource[] = [];
  for (const entry of list) {
    const item = pick(record(entry));
    const url = httpUrl(item.url);
    if (!url) continue;
    const title = text(item.title);
    const snippet = text(item.snippet);
    const date = text(item.date);
    found.push({
      url,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
      ...(date && !/^(?:n\/a|unknown)$/i.test(date) ? { date } : {})
    });
  }
  return found;
}

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function clip(value: string): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
