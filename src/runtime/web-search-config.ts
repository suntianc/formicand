import { join } from "node:path";
import { RequestInputError } from "../kit/request-input-error.js";
import { isSearchServiceId, SEARCH_SERVICES, type SearchServiceId } from "../kit/web/search-services.js";
import { restBook } from "../kit/web/service-rest.js";
import {
  chosenServiceIds,
  freshTryServices,
  isDeepSeekApi,
  listedServiceIds,
  parseServiceChanges,
  savedKey,
  serviceStatusList,
  usableServices,
  validateServiceChoices,
  withServiceChanges,
  type SearchServiceChange,
  type SearchServiceChoice
} from "../kit/web/search-settings.js";
import type { WebToolOptions } from "../kit/web/web-tools.js";
import { formicandDataPaths } from "../../scripts/data-home.cjs";

export type WebSearchKeyField = `${SearchServiceId}ApiKey`;

/** What the settings choose for one service; an absent choice turns on the services that need no key. */
export type WebSearchServiceChoice = SearchServiceChoice;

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
  keenable: ["FORMICAND_KEENABLE_API_KEY"],
  deepseek: ["FORMICAND_DEEPSEEK_SEARCH_API_KEY"]
};
const ENV_ENDPOINTS: Record<SearchServiceId, string> = {
  exa: "FORMICAND_EXA_MCP_ENDPOINT",
  tavily: "FORMICAND_TAVILY_ENDPOINT",
  firecrawl: "FORMICAND_FIRECRAWL_ENDPOINT",
  anysearch: "FORMICAND_ANYSEARCH_ENDPOINT",
  keenable: "FORMICAND_KEENABLE_ENDPOINT",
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
  validateServiceChoices(search.services, "webSearch.services");
}

/** Search is on unless an explicit choice turned it off. */
function searchEnabled(config: WebSearchConfig): boolean {
  return config.webSearch?.enabled ?? config.webSearch?.provider !== "off";
}

/** The services the settings turn on; absent choices turn on those that need no key. */
function chosenServices(config: WebSearchConfig, env: NodeJS.ProcessEnv): Set<SearchServiceId> {
  const listed = env.FORMICAND_WEB_SEARCH_SERVICES;
  if (listed !== undefined) return listedServiceIds(listed, "FORMICAND_WEB_SEARCH_SERVICES");
  return chosenServiceIds(config.webSearch?.services);
}

/** The key of a DeepSeek model connection, for DeepSeek search when the settings say to reuse it. */
export function deepseekModelKey(config: {
  modelProviders?: { providers: { baseUrl: string; apiKey?: string }[] };
  baseUrl?: string;
  apiBase?: string;
  apiKey?: string;
}): string | undefined {
  const provider = config.modelProviders?.providers.find(
    (entry) => isDeepSeekApi(entry.baseUrl) && entry.apiKey
  );
  if (provider) return provider.apiKey;
  return isDeepSeekApi(config.baseUrl ?? config.apiBase) ? config.apiKey : undefined;
}

/** The service's own key: from the launch environment, else saved; blank counts as none. */
function ownKey(config: WebSearchConfig, id: SearchServiceId, env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = ENV_KEYS[id].map((name) => env[name]?.trim()).find(Boolean);
  return fromEnv || config.webSearch?.[keyField(id)]?.trim() || undefined;
}

function serviceKey(
  config: WebSearchConfig & Parameters<typeof deepseekModelKey>[0],
  id: SearchServiceId,
  env: NodeJS.ProcessEnv
): string | undefined {
  const own = ownKey(config, id, env);
  if (own) return own;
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
  const services = usableServices(
    chosenServices(config, env),
    (id) => serviceKey(config, id, env),
    (id) => env[ENV_ENDPOINTS[id]] || undefined
  );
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
  return {
    enabled: searchEnabled(config) && env.FORMICAND_WEB_TOOLS !== "0",
    managedByEnvironment: MANAGING_ENV.some((key) => env[key] !== undefined),
    services: serviceStatusList({
      chosen,
      hasKey: (id) => ownKey(config, id, env) !== undefined,
      reuseModelKey: config.webSearch?.services?.deepseek?.reuseModelKey === true,
      modelKeyAvailable: Boolean(deepseekModelKey(config)),
      active: web?.services ?? [],
      rests: restBook(webSearchRestFile(env)).read()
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
  const changes = parseServiceChanges(input.services);
  const previous = config.webSearch ?? {};
  const enabled = input.enabled ?? searchEnabled(config);
  const next: NonNullable<WebSearchConfig["webSearch"]> = {
    ...previous,
    enabled,
    // Versions before the service list read only this, and refuse a file without it.
    provider: enabled ? "exa" : "off",
    services: withServiceChanges(previous.services, changes)
  };
  for (const [id, change] of Object.entries(changes) as [SearchServiceId, SearchServiceChange][]) {
    const key = savedKey(change);
    if (change.clearApiKey === true) delete next[keyField(id)];
    else if (key) next[keyField(id)] = key;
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
  return freshTryServices(parseServiceChanges(fromVersionOne(input).services));
}
