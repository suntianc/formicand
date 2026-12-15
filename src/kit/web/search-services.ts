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
  { id: "deepseek", label: "DeepSeek", keyless: false, keyUrl: "https://platform.deepseek.com/api_keys" }
] as const;

export type SearchServiceId = (typeof SEARCH_SERVICES)[number]["id"];

export const SEARCH_SERVICE_IDS: readonly SearchServiceId[] = SEARCH_SERVICES.map((service) => service.id);

/** Services that can read a page, best first when this computer cannot: Firecrawl runs the page's scripts. */
export const PAGE_READERS: readonly SearchServiceId[] = [
  "firecrawl",
  "tavily",
  "exa",
  "anysearch",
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
 * `quota`: its free allowance for the day is spent, so it waits for the next
 * reset; `rate`: it asked for fewer requests, so it waits the time it named.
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
