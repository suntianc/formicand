import { RequestInputError } from "../request-input-error.js";
import {
  isSearchServiceId,
  SEARCH_SERVICES,
  type SearchServiceId,
  type SearchServiceSetting
} from "./search-services.js";
import type { ServiceRest, ServiceRests } from "./service-rest.js";

/**
 * The search settings both apps share: which services the owner turned on,
 * one save's changes, and the list a settings page shows. Where the choices
 * and keys are kept is each app's own.
 */

/** What the owner chose for one service; an absent choice turns on the services that need no key. */
export interface SearchServiceChoice {
  enabled?: boolean;
  /** DeepSeek only: search with the key of the DeepSeek model connection. */
  reuseModelKey?: boolean;
}

export type SearchServiceChoices = Partial<Record<SearchServiceId, SearchServiceChoice>>;

/** One save's change to one service. */
export interface SearchServiceChange {
  enabled?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
  reuseModelKey?: boolean;
}

export type SearchServiceChanges = Partial<Record<SearchServiceId, SearchServiceChange>>;

/** One row of a settings page; keys are never in it, only whether one is saved. */
export interface SearchServiceStatus {
  id: SearchServiceId;
  label: string;
  keyless: boolean;
  keyUrl: string;
  enabled: boolean;
  hasKey: boolean;
  reuseModelKey?: boolean;
  modelKeyAvailable?: boolean;
  /** Search uses it now: turned on, and holding a key when it needs one. */
  active: boolean;
  resting?: ServiceRest;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Saved choices, as a file holds them. A service this version does not know
 * belongs to a later one and is left alone; a known one must be well formed.
 */
export function validateServiceChoices(services: unknown, where: string): void {
  if (services === undefined) return;
  if (!isObject(services)) throw new Error(`${where} must be an object`);
  for (const [id, choice] of Object.entries(services)) {
    if (!isSearchServiceId(id)) continue;
    if (!isObject(choice)) throw new Error(`${where}.${id} must be an object`);
    for (const field of ["enabled", "reuseModelKey"] as const)
      if (choice[field] !== undefined && typeof choice[field] !== "boolean")
        throw new Error(`${where}.${id}.${field} must be a boolean`);
  }
}

/** A save's `services`, checked field by field; a service this version does not know is refused. */
export function parseServiceChanges(raw: unknown): SearchServiceChanges {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new RequestInputError("services 必须为对象");
  const changes: SearchServiceChanges = {};
  for (const [id, change] of Object.entries(raw)) {
    if (!isSearchServiceId(id)) throw new RequestInputError(`没有这个搜索服务：${id}`);
    if (!isObject(change)) throw new RequestInputError(`${id} 的设置必须为对象`);
    for (const field of ["enabled", "clearApiKey", "reuseModelKey"])
      if (change[field] !== undefined && typeof change[field] !== "boolean")
        throw new RequestInputError(`${id}.${field} 必须为布尔值`);
    if (change.reuseModelKey !== undefined && id !== "deepseek")
      throw new RequestInputError("只有 DeepSeek 可以沿用模型的密钥");
    const key = change.apiKey;
    if (key !== undefined && (typeof key !== "string" || key.length > 4096 || /[\r\n\0]/.test(key)))
      throw new RequestInputError(`${id} 的密钥必须为单行字符串`);
    changes[id] = {
      ...(typeof change.enabled === "boolean" ? { enabled: change.enabled } : {}),
      ...(typeof key === "string" ? { apiKey: key } : {}),
      ...(change.clearApiKey === true ? { clearApiKey: true } : {}),
      ...(typeof change.reuseModelKey === "boolean" ? { reuseModelKey: change.reuseModelKey } : {})
    };
  }
  return changes;
}

/** The choices after a save; keys are the caller's to keep or drop. */
export function withServiceChanges(
  choices: SearchServiceChoices | undefined,
  changes: SearchServiceChanges
): SearchServiceChoices {
  const next: SearchServiceChoices = { ...choices };
  for (const [id, change] of Object.entries(changes) as [SearchServiceId, SearchServiceChange][]) {
    const choice: SearchServiceChoice = { ...next[id] };
    if (change.enabled !== undefined) choice.enabled = change.enabled;
    if (change.reuseModelKey !== undefined) choice.reuseModelKey = change.reuseModelKey;
    if (Object.keys(choice).length) next[id] = choice;
  }
  return next;
}

/** The key a change saves: a blank one keeps the key already saved. */
export const savedKey = (change: SearchServiceChange): string | undefined =>
  change.apiKey?.trim() || undefined;

/** The services a save gives a fresh try, even if they were resting: a new key, or turned back on. */
export function freshTryServices(changes: SearchServiceChanges): SearchServiceId[] {
  return (Object.entries(changes) as [SearchServiceId, SearchServiceChange][])
    .filter(
      ([, change]) =>
        savedKey(change) !== undefined ||
        change.clearApiKey === true ||
        change.enabled === true ||
        change.reuseModelKey !== undefined
    )
    .map(([id]) => id);
}

/** The services the owner turned on; without a choice, those that need no key. */
export function chosenServiceIds(choices: SearchServiceChoices | undefined): Set<SearchServiceId> {
  return new Set(
    SEARCH_SERVICES.filter((service) => choices?.[service.id]?.enabled ?? service.keyless).map(
      (service) => service.id
    )
  );
}

/** The services an environment variable names, comma-separated; an unknown name is an error. */
export function listedServiceIds(value: string, variable: string): Set<SearchServiceId> {
  const ids = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  for (const id of ids)
    if (!isSearchServiceId(id)) throw new Error(`${variable} names an unknown service: ${id}`);
  return new Set(ids as SearchServiceId[]);
}

/** The services search uses: chosen, and holding a key when they need one. */
export function usableServices(
  chosen: Set<SearchServiceId>,
  keyOf: (id: SearchServiceId) => string | undefined,
  endpointOf: (id: SearchServiceId) => string | undefined = () => undefined
): SearchServiceSetting[] {
  return SEARCH_SERVICES.flatMap((service) => {
    if (!chosen.has(service.id)) return [];
    const apiKey = keyOf(service.id);
    if (!service.keyless && !apiKey) return [];
    const endpoint = endpointOf(service.id);
    return [{ id: service.id, ...(apiKey ? { apiKey } : {}), ...(endpoint ? { endpoint } : {}) }];
  });
}

/** The rows a settings page shows, in the services' order. */
export function serviceStatusList(input: {
  chosen: Set<SearchServiceId>;
  hasKey: (id: SearchServiceId) => boolean;
  reuseModelKey: boolean;
  modelKeyAvailable: boolean;
  active: readonly SearchServiceSetting[];
  rests: ServiceRests;
}): SearchServiceStatus[] {
  return SEARCH_SERVICES.map((service) => ({
    id: service.id,
    label: service.label,
    keyless: service.keyless,
    keyUrl: service.keyUrl,
    enabled: input.chosen.has(service.id),
    hasKey: input.hasKey(service.id),
    ...(service.id === "deepseek"
      ? { reuseModelKey: input.reuseModelKey, modelKeyAvailable: input.modelKeyAvailable }
      : {}),
    active: input.active.some((entry) => entry.id === service.id),
    ...(input.rests[service.id] ? { resting: input.rests[service.id] } : {})
  }));
}

/** Whether a model connection's address is DeepSeek's own API, whose key also opens DeepSeek search. */
export function isDeepSeekApi(baseUrl: string | undefined): boolean {
  return Boolean(baseUrl && URL.canParse(baseUrl) && new URL(baseUrl).hostname === "api.deepseek.com");
}
