/** The public search services both apps offer, in the order the settings list them. */
export const SEARCH_SERVICES = [
  { id: "exa", label: "Exa", keyless: true, keyUrl: "https://dashboard.exa.ai/api-keys" },
  { id: "tavily", label: "Tavily", keyless: true, keyUrl: "https://app.tavily.com/home" },
  { id: "firecrawl", label: "Firecrawl", keyless: true, keyUrl: "https://www.firecrawl.dev/app/api-keys" },
  {
    id: "anysearch",
    label: "AnySearch",
    keyless: true,
    keyUrl: "https://www.anysearch.com/console/api-keys"
  },
  { id: "keenable", label: "Keenable", keyless: true, keyUrl: "https://app.keenable.ai/console/api-keys" },
  { id: "deepseek", label: "DeepSeek", keyless: false, keyUrl: "https://platform.deepseek.com/api_keys" }
] as const;

export type SearchServiceId = (typeof SEARCH_SERVICES)[number]["id"];

export const SEARCH_SERVICE_IDS: readonly SearchServiceId[] = SEARCH_SERVICES.map((service) => service.id);

/** Maximum excerpt length per source, also requested from services that accept a limit. */
export const EXCERPT_CHARS = 800;

/** Services that can read a page, best first when this computer cannot: Firecrawl runs the page's scripts. */
export const PAGE_READERS: readonly SearchServiceId[] = [
  "firecrawl",
  "tavily",
  "exa",
  "anysearch",
  "keenable",
  "deepseek"
];

export function isSearchServiceId(value: unknown): value is SearchServiceId {
  return typeof value === "string" && (SEARCH_SERVICE_IDS as readonly string[]).includes(value);
}

export function searchServiceLabel(id: SearchServiceId): string {
  return SEARCH_SERVICES.find((service) => service.id === id)!.label;
}

/** One enabled service: its key, when it has one, and an endpoint only tests replace. */
export interface SearchServiceSetting {
  id: SearchServiceId;
  apiKey?: string;
  endpoint?: string;
}

/**
 * Why a service should be left alone for a while.
 *
 * `quota`: what it allows is spent. Without a key that is the day's free
 * allowance, waiting for the next reset; with one it is the owner's account,
 * which can be topped up at any time, so it is tried again an hour later.
 * `rate`: it asked for fewer requests, so it waits the time it named.
 */
export type ServiceRestReason = "quota" | "rate";

export class SearchServiceError extends Error {
  constructor(
    readonly service: SearchServiceId,
    message: string,
    readonly rest?: { reason: ServiceRestReason; until: number }
  ) {
    super(message);
  }
}

/** Daily free allowances of these services reset at midnight UTC. */
export function nextUtcMidnight(now = Date.now()): number {
  const day = new Date(now);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
}

/** How long an account that ran out of credit is left alone before the next try. */
export const ACCOUNT_REST_MS = 60 * 60_000;

/** The rest after a spent quota: the free allowance's next day, or an hour for the owner's own account. */
export function quotaRest(keyed: boolean, now = Date.now()): { reason: "quota"; until: number } {
  return { reason: "quota", until: keyed ? now + ACCOUNT_REST_MS : nextUtcMidnight(now) };
}

/** The words for a resting service, as the tools tell the model and the settings page shows. */
export function restWords(reason: ServiceRestReason, keyed: boolean): string {
  if (reason === "rate") return "请求太频繁，稍后再试";
  return keyed ? "账户额度已用完" : "今天的免费次数已用完";
}
