import { join } from "node:path";
import { RequestInputError } from "../kit/request-input-error.js";
import {
  isSearchServiceId,
  SEARCH_SERVICES,
  type SearchServiceId,
  type SearchServiceSetting
} from "../kit/web/search-services.js";
import { restBook } from "../kit/web/service-rest.js";
import type { WebToolOptions } from "../kit/web/web-tools.js";
import { formicandDataPaths } from "../../scripts/data-home.cjs";

export type WebSearchKeyField = `${SearchServiceId}ApiKey`;

/** What the settings choose for one service; an absent choice turns on the services that need no key. */
export interface WebSearchServiceChoice {
  enabled?: boolean;
  /** DeepSeek only: search with the key of the DeepSeek model connection. */
  reuseModelKey?: boolean;
}

/**
 * Search settings. Keys live in the host's credential store and are laid over
 * this object in memory under `<service>ApiKey`; `exaApiKey` keeps the name
 * the first version used.
 *
 * Version 1 saved `{ provider: "exa" | "off", exaApiKey? }`. It is still read:
 * `off` turns search off and `exa` means the defaults. The next save writes
 * `enabled` and `services` instead and drops `provider`.
 */
export interface WebSearchConfig {
  webSearch?: {
    enabled?: boolean;
    services?: Partial<Record<SearchServiceId, WebSearchServiceChoice>>;
    /** Version 1. */
    provider?: "exa" | "off";
  } & Partial<Record<WebSearchKeyField, string>>;
}

export const keyField = (id: SearchServiceId): WebSearchKeyField => `${id}ApiKey`;

/** Environment names for each service's key and test endpoint. */
const ENV_KEYS: Record<SearchServiceId, string[]> = {
  exa: ["FORMICAND_EXA_API_KEY", "EXA_API_KEY"],
  tavily: ["FORMICAND_TAVILY_API_KEY"],
  firecrawl: ["FORMICAND_FIRECRAWL_API_KEY"],
  anysearch: ["FORMICAND_ANYSEARCH_API_KEY"],
  deepseek: ["FORMICAND_DEEPSEEK_SEARCH_API_KEY"]
};
const ENV_ENDPOINTS: Record<SearchServiceId, string> = {
  exa: "FORMICAND_EXA_MCP_ENDPOINT",
  tavily: "FORMICAND_TAVILY_ENDPOINT",
  firecrawl: "FORMICAND_FIRECRAWL_ENDPOINT",
  anysearch: "FORMICAND_ANYSEARCH_ENDPOINT",
  deepseek: "FORMICAND_DEEPSEEK_SEARCH_ENDPOINT"
};
/** Environment settings that decide search instead of the settings page. */
const MANAGING_ENV = [
  "FORMICAND_WEB_TOOLS",
  "FORMICAND_WEB_SEARCH_SERVICES",
  ...Object.values(ENV_KEYS).flat()
];

export function validateWebSearchConfig(config: WebSearchConfig): void {
  const search = config.webSearch;
  if (search === undefined) return;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- webSearch 来自 config.json 的自由 JSON，为 null 时 typeof 也是 object，必须先由 !search 拦成配置错误
  if (!search || typeof search !== "object" || Array.isArray(search))
    throw new Error("webSearch must be an object");
  if (search.provider !== undefined && !["exa", "off"].includes(search.provider))
    throw new Error("webSearch.provider must be exa or off");
  if (search.enabled !== undefined && typeof search.enabled !== "boolean")
    throw new Error("webSearch.enabled must be a boolean");
  for (const { id } of SEARCH_SERVICES) {
    const key = search[keyField(id)];
    if (key !== undefined && (typeof key !== "string" || key.length > 4096 || /[\r\n\0]/.test(key)))
      throw new Error(`webSearch.${keyField(id)} must be a single-line string`);
  }
  const services: unknown = search.services;
  if (services === undefined) return;
  if (!services || typeof services !== "object" || Array.isArray(services))
    throw new Error("webSearch.services must be an object");
  for (const [id, choice] of Object.entries(services)) {
    // A later version may know more services; this one leaves their choices alone.
    if (!isSearchServiceId(id)) continue;
    if (!choice || typeof choice !== "object" || Array.isArray(choice))
      throw new Error(`webSearch.services.${id} must be an object`);
    for (const field of ["enabled", "reuseModelKey"] as const) {
      const value = (choice as Record<string, unknown>)[field];
      if (value !== undefined && typeof value !== "boolean")
        throw new Error(`webSearch.services.${id}.${field} must be a boolean`);
    }
  }
}

/** Search is on unless an explicit choice turned it off. */
function searchEnabled(config: WebSearchConfig): boolean {
  return config.webSearch?.enabled ?? config.webSearch?.provider !== "off";
}

/** The services the settings turn on; absent choices turn on those that need no key. */
function chosenServices(config: WebSearchConfig, env: NodeJS.ProcessEnv): Set<SearchServiceId> {
  const listed = env.FORMICAND_WEB_SEARCH_SERVICES;
  if (listed !== undefined) {
    const ids = listed
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    for (const id of ids)
      if (!isSearchServiceId(id))
        throw new Error(`FORMICAND_WEB_SEARCH_SERVICES names an unknown service: ${id}`);
    return new Set(ids as SearchServiceId[]);
  }
  return new Set(
    SEARCH_SERVICES.filter(
      (service) => config.webSearch?.services?.[service.id]?.enabled ?? service.keyless
    ).map((service) => service.id)
  );
}

/** The key of a DeepSeek model connection, for DeepSeek search when the settings say to reuse it. */
export function deepseekModelKey(config: {
  modelProviders?: { providers: { baseUrl: string; apiKey?: string }[] };
  baseUrl?: string;
  apiBase?: string;
  apiKey?: string;
}): string | undefined {
  const isDeepSeek = (url: string | undefined) =>
    Boolean(url && URL.canParse(url) && new URL(url).hostname === "api.deepseek.com");
  const provider = config.modelProviders?.providers.find(
    (entry) => isDeepSeek(entry.baseUrl) && entry.apiKey
  );
  if (provider) return provider.apiKey;
  return isDeepSeek(config.baseUrl ?? config.apiBase) ? config.apiKey : undefined;
}

function serviceKey(
  config: WebSearchConfig & Parameters<typeof deepseekModelKey>[0],
  id: SearchServiceId,
  env: NodeJS.ProcessEnv
): string | undefined {
  const fromEnv = ENV_KEYS[id].map((name) => env[name]).find((value) => value?.trim());
  if (fromEnv) return fromEnv.trim();
  const saved = config.webSearch?.[keyField(id)];
  if (saved) return saved;
  if (id === "deepseek" && config.webSearch?.services?.deepseek?.reuseModelKey)
    return deepseekModelKey(config);
  return undefined;
}

/** Where every process of this host remembers services resting after a spent quota or a rate limit. */
export function webSearchRestFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(formicandDataPaths(env).home, "runtime", "web-search-rests.json");
}

/** The services search uses now: turned on, and holding a key when they need one. None means search is off. */
export function configuredWebTools(
  config: WebSearchConfig & Parameters<typeof deepseekModelKey>[0] = {},
  env: NodeJS.ProcessEnv = process.env
): WebToolOptions | undefined {
  validateWebSearchConfig(config);
  if (env.FORMICAND_WEB_TOOLS !== undefined && !["0", "1"].includes(env.FORMICAND_WEB_TOOLS))
    throw new Error("FORMICAND_WEB_TOOLS must be 0 or 1");
  if (env.FORMICAND_WEB_LOCAL_READ !== undefined && !["0", "1"].includes(env.FORMICAND_WEB_LOCAL_READ))
    throw new Error("FORMICAND_WEB_LOCAL_READ must be 0 or 1");
  if (env.FORMICAND_WEB_TOOLS === "0" || !searchEnabled(config)) return undefined;
  const chosen = chosenServices(config, env);
  const services: SearchServiceSetting[] = [];
  for (const service of SEARCH_SERVICES) {
    if (!chosen.has(service.id)) continue;
    const apiKey = serviceKey(config, service.id, env);
    if (!service.keyless && !apiKey) continue;
    const endpoint = env[ENV_ENDPOINTS[service.id]];
    services.push({ id: service.id, ...(apiKey ? { apiKey } : {}), ...(endpoint ? { endpoint } : {}) });
  }
  if (!services.length) return undefined;
  return {
    services,
    restFile: webSearchRestFile(env),
    ...(env.FORMICAND_WEB_LOCAL_READ === "0" ? { localRead: false } : {})
  };
}

/** Whether two configurations would build the same tools; equal ones keep the tools already built. */
export function sameWebTools(a: WebToolOptions | undefined, b: WebToolOptions | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The secrets a configuration carries, for redacting request records. */
export function webToolSecrets(web: WebToolOptions | undefined): string[] {
  return web?.services.flatMap((service) => (service.apiKey ? [service.apiKey] : [])) ?? [];
}

export function publicWebSearchStatus(
  config: WebSearchConfig & Parameters<typeof deepseekModelKey>[0],
  env: NodeJS.ProcessEnv = process.env
) {
  const web = configuredWebTools(config, env);
  const chosen = chosenServices(config, env);
  const rests = restBook(webSearchRestFile(env)).read();
  const modelKey = Boolean(deepseekModelKey(config));
  return {
    enabled: searchEnabled(config) && env.FORMICAND_WEB_TOOLS !== "0",
    managedByEnvironment: MANAGING_ENV.some((key) => env[key] !== undefined),
    services: SEARCH_SERVICES.map((service) => {
      const reuse = service.id === "deepseek" && config.webSearch?.services?.deepseek?.reuseModelKey === true;
      return {
        id: service.id,
        label: service.label,
        keyless: service.keyless,
        keyUrl: service.keyUrl,
        enabled: chosen.has(service.id),
        hasKey: Boolean(
          config.webSearch?.[keyField(service.id)] ?? ENV_KEYS[service.id].some((name) => env[name])
        ),
        ...(service.id === "deepseek" ? { reuseModelKey: reuse, modelKeyAvailable: modelKey } : {}),
        active: Boolean(web?.services.some((entry) => entry.id === service.id)),
        ...(rests[service.id] ? { resting: rests[service.id] } : {})
      };
    }),
    /** Version 1 fields, read by a settings page from before the service list. */
    provider: web ? ("exa" as const) : ("off" as const),
    authenticated: Boolean(web?.services.find((service) => service.id === "exa")?.apiKey)
  };
}

/**
 * Apply one save from the settings page.
 *
 * Input: `enabled`, and per service `{ enabled?, apiKey?, clearApiKey?, reuseModelKey? }`
 * under `services`. The version 1 page's `{ provider, exaApiKey?, clearExaApiKey? }`
 * is read as the same change.
 */
export function saveWebSearchConfig(
  config: WebSearchConfig,
  rawInput: Record<string, unknown>
): WebSearchConfig {
  const input = fromVersionOne(rawInput);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean")
    throw new RequestInputError("enabled 必须为布尔值");
  const changes: unknown = input.services ?? {};
  if (!changes || typeof changes !== "object" || Array.isArray(changes))
    throw new RequestInputError("services 必须为对象");
  const previous = config.webSearch ?? {};
  const enabled = input.enabled ?? searchEnabled(config);
  const next: NonNullable<WebSearchConfig["webSearch"]> = {
    ...previous,
    enabled,
    // Versions before the service list read only this, and refuse a file without it.
    provider: enabled ? "exa" : "off",
    services: { ...previous.services }
  };
  for (const [id, rawChange] of Object.entries(changes)) {
    if (!isSearchServiceId(id)) throw new RequestInputError(`没有这个搜索服务：${id}`);
    if (!rawChange || typeof rawChange !== "object" || Array.isArray(rawChange))
      throw new RequestInputError(`${id} 的设置必须为对象`);
    const change = rawChange as Record<string, unknown>;
    for (const field of ["enabled", "clearApiKey", "reuseModelKey"])
      if (change[field] !== undefined && typeof change[field] !== "boolean")
        throw new RequestInputError(`${id}.${field} 必须为布尔值`);
    if (change.reuseModelKey !== undefined && id !== "deepseek")
      throw new RequestInputError("只有 DeepSeek 可以沿用模型的密钥");
    const key = change.apiKey;
    if (key !== undefined && (typeof key !== "string" || key.length > 4096 || /[\r\n\0]/.test(key)))
      throw new RequestInputError(`${id} 的密钥必须为单行字符串`);
    const choice: WebSearchServiceChoice = { ...next.services![id] };
    if (typeof change.enabled === "boolean") choice.enabled = change.enabled;
    if (typeof change.reuseModelKey === "boolean") choice.reuseModelKey = change.reuseModelKey;
    if (Object.keys(choice).length) next.services![id] = choice;
    if (change.clearApiKey === true) delete next[keyField(id)];
    else if (typeof key === "string" && key.trim()) next[keyField(id)] = key.trim();
  }
  return { ...config, webSearch: next };
}

function fromVersionOne(input: Record<string, unknown>): Record<string, unknown> {
  if (input.provider === undefined) return input;
  if (!["exa", "off"].includes(String(input.provider)))
    throw new RequestInputError("搜索服务必须为 Exa 或关闭");
  if (input.clearExaApiKey !== undefined && typeof input.clearExaApiKey !== "boolean")
    throw new RequestInputError("clearExaApiKey 必须为布尔值");
  if (
    input.exaApiKey !== undefined &&
    (typeof input.exaApiKey !== "string" || input.exaApiKey.length > 4096 || /[\r\n\0]/.test(input.exaApiKey))
  )
    throw new RequestInputError("Exa API Key 必须为单行字符串");
  const exa = {
    ...(input.exaApiKey !== undefined ? { apiKey: input.exaApiKey } : {}),
    ...(input.clearExaApiKey === true ? { clearApiKey: true } : {})
  };
  return { enabled: input.provider === "exa", ...(Object.keys(exa).length ? { services: { exa } } : {}) };
}

/** The key fields a save clears. */
export function clearedKeyFields(input: Record<string, unknown>): WebSearchKeyField[] {
  const changes = (fromVersionOne(input).services ?? {}) as Record<
    string,
    Record<string, unknown> | undefined
  >;
  return Object.entries(changes)
    .filter(([id, change]) => isSearchServiceId(id) && change?.clearApiKey === true)
    .map(([id]) => keyField(id as SearchServiceId));
}

/** The services whose key changed in a save; a resting one gets a fresh try. */
export function changedKeyServices(input: Record<string, unknown>): SearchServiceId[] {
  const normalized = fromVersionOne(input);
  const changes = (normalized.services ?? {}) as Record<string, Record<string, unknown> | undefined>;
  return Object.entries(changes)
    .filter(
      ([id, change]) =>
        isSearchServiceId(id) &&
        ((typeof change?.apiKey === "string" && change.apiKey.trim() !== "") ||
          change?.clearApiKey === true ||
          change?.enabled === true ||
          change?.reuseModelKey !== undefined)
    )
    .map(([id]) => id as SearchServiceId);
}
