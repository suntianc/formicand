import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { SEARCH_SERVICES, type SearchServiceId } from "../src/kit/web/search-services.js";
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
  type SearchServiceChanges,
  type SearchServiceChoices
} from "../src/kit/web/search-settings.js";
import { restBook } from "../src/kit/web/service-rest.js";
import type { WebToolOptions } from "../src/kit/web/web-tools.js";
import type { AgentModel } from "./model.js";
import type { SecretStore } from "./secrets.js";

/**
 * The brain's web search: which services it asks, in `search.json`, and their
 * keys, in the secret store. Without a file the four services that need no
 * key are on and DeepSeek is off.
 */
interface SavedSearch {
  enabled?: boolean;
  services?: SearchServiceChoices;
}

/** Tests name the services the brain may use, so their searches stay off the internet. */
const SERVICES_ENV = "FORMICAND_AGENT_WEB_SEARCH_SERVICES";
/** Tests point Exa at a local server. */
const EXA_ENDPOINT_ENV = "FORMICAND_AGENT_EXA_MCP_ENDPOINT";
/** Tests turn off reading pages on this computer. */
const LOCAL_READ_ENV = "FORMICAND_AGENT_WEB_LOCAL_READ";

const searchFile = (home: string) => join(home, "search.json");
/** Where the brain remembers services resting after a spent quota, for the settings page to show. */
export const searchRestFile = (home: string) => join(home, "search-rests.json");
export const searchKeyName = (id: SearchServiceId) => `search-${id}-key`;

export async function readAgentSearch(home: string): Promise<SavedSearch> {
  let text: string;
  try {
    text = await readFile(searchFile(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const damaged = (why: string) => new Error(`搜索设置文件损坏：${searchFile(home)}（${why}）`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw damaged(error.message);
    throw error;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw damaged("内容不是对象");
  const saved = value as Record<string, unknown>;
  if (saved.enabled !== undefined && typeof saved.enabled !== "boolean") throw damaged("enabled 须为布尔值");
  validateServiceChoices(saved.services, `${searchFile(home)} services`);
  return saved;
}

/** The saved keys, by service. */
async function searchKeys(store: SecretStore): Promise<Partial<Record<SearchServiceId, string>>> {
  const entries = await Promise.all(
    SEARCH_SERVICES.map(async ({ id }) => [id, await store.get(searchKeyName(id))] as const)
  );
  return Object.fromEntries(entries.filter(([, key]) => key !== undefined));
}

function chosen(saved: SavedSearch, env: NodeJS.ProcessEnv): Set<SearchServiceId> {
  const listed = env[SERVICES_ENV];
  return listed === undefined ? chosenServiceIds(saved.services) : listedServiceIds(listed, SERVICES_ENV);
}

/** The model's key, when the model is DeepSeek's own API and the owner chose to search with it. */
function reusedKey(saved: SavedSearch, model: AgentModel | undefined, modelKey: string | undefined) {
  return saved.services?.deepseek?.reuseModelKey === true && isDeepSeekApi(model?.baseUrl)
    ? modelKey
    : undefined;
}

/** What has been read once for a request: the settings file and the saved keys. */
interface SearchState {
  saved: SavedSearch;
  keys: Partial<Record<SearchServiceId, string>>;
}

async function readState(home: string, store: SecretStore): Promise<SearchState> {
  const [saved, keys] = await Promise.all([readAgentSearch(home), searchKeys(store)]);
  return { saved, keys };
}

/**
 * What the brain's search tools are given, keys included; null when search
 * is off or no service it chose can run.
 */
export async function brainSearch(
  home: string,
  store: SecretStore,
  model: AgentModel | undefined,
  modelKey: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<WebToolOptions | null> {
  const saved = await readAgentSearch(home);
  if (saved.enabled === false) return null;
  return searchFrom(home, { saved, keys: await searchKeys(store) }, model, modelKey, env);
}

function searchFrom(
  home: string,
  { saved, keys }: SearchState,
  model: AgentModel | undefined,
  modelKey: string | undefined,
  env: NodeJS.ProcessEnv
): WebToolOptions | null {
  if (saved.enabled === false) return null;
  const reused = reusedKey(saved, model, modelKey);
  const services = usableServices(
    chosen(saved, env),
    (id) => keys[id] ?? (id === "deepseek" ? reused : undefined),
    (id) => (id === "exa" ? env[EXA_ENDPOINT_ENV] || undefined : undefined)
  );
  if (!services.length) return null;
  return {
    services,
    restFile: searchRestFile(home),
    ...(env[LOCAL_READ_ENV] === "0" ? { localRead: false } : {})
  };
}

/** The settings page's view: no key in it, only whether one is saved. */
export async function agentSearchStatus(
  home: string,
  store: SecretStore,
  model: AgentModel | undefined,
  modelKey: string | undefined,
  env: NodeJS.ProcessEnv = process.env
) {
  const state = await readState(home, store);
  const { saved, keys } = state;
  const active = searchFrom(home, state, model, modelKey, env)?.services ?? [];
  return {
    enabled: saved.enabled !== false,
    managedByEnvironment: env[SERVICES_ENV] !== undefined,
    services: serviceStatusList({
      chosen: chosen(saved, env),
      hasKey: (id) => keys[id] !== undefined,
      reuseModelKey: saved.services?.deepseek?.reuseModelKey === true,
      modelKeyAvailable: isDeepSeekApi(model?.baseUrl) && modelKey !== undefined,
      active,
      rests: restBook(searchRestFile(home)).read()
    })
  };
}

/** Saves waiting on the one before them, by home: each reads what the last one wrote. */
const saving = new Map<string, Promise<void>>();

/**
 * One save from the settings page: `enabled`, and per service
 * `{ enabled?, apiKey?, clearApiKey?, reuseModelKey? }` under `services`.
 * A blank key keeps the saved one. Saves from several devices go one at a time.
 */
export async function saveAgentSearch(
  home: string,
  store: SecretStore,
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (env[SERVICES_ENV] !== undefined)
    throw new RequestInputError(`搜索服务由启动环境的 ${SERVICES_ENV} 指定，请在那里修改`);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean")
    throw new RequestInputError("enabled 必须为布尔值");
  const changes = parseServiceChanges(input.services);
  const before = saving.get(home) ?? Promise.resolve();
  // A failed save is its own caller's error; the next one still runs.
  const run = before.then(() => writeSearch(home, store, input, changes));
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  saving.set(home, settled);
  try {
    await run;
  } finally {
    if (saving.get(home) === settled) saving.delete(home);
  }
}

async function writeSearch(
  home: string,
  store: SecretStore,
  input: Record<string, unknown>,
  changes: SearchServiceChanges
): Promise<void> {
  const saved = await readAgentSearch(home);
  const next: SavedSearch = {
    ...saved,
    enabled: typeof input.enabled === "boolean" ? input.enabled : saved.enabled !== false,
    services: withServiceChanges(saved.services, changes)
  };
  for (const [id, change] of Object.entries(changes) as [
    SearchServiceId,
    NonNullable<(typeof changes)[SearchServiceId]>
  ][]) {
    const key = savedKey(change);
    if (change.clearApiKey === true) await store.delete(searchKeyName(id));
    else if (key) await store.set(searchKeyName(id), key);
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  const staged = `${searchFile(home)}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    await rename(staged, searchFile(home));
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
  restBook(searchRestFile(home)).clear(freshTryServices(changes));
}
