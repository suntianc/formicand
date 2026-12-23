import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { MODELS_DEV_SNAPSHOT } from "./models-dev-snapshot.js";
import type { PiThinkingLevel } from "./model-settings.js";

/**
 * What models.dev, the open model catalog, says about a model: whether it
 * reasons, the levels it takes and its limits. A copy trimmed to these facts
 * ships with Formicand (`models-dev-snapshot.ts`, written by
 * `scripts/update-models-dev.mjs`); a process refreshes it from models.dev at
 * most once a day into the file its application names, and keeps the copy it has when that fails.
 *
 * A model is looked up at the provider whose address the connection uses;
 * when that provider does not list it, the same model at other providers
 * answers whether it reasons and its levels (a GLM served by Volcengine), also
 * under its id without a date or snapshot suffix.
 */

/** The trimmed catalog: one entry per models.dev provider. */
export interface ModelsDevTable {
  version: 1;
  providers: Array<{
    /** The provider's API address. */
    api: string;
    /**
     * Model id to [levels, context window, largest output, reads images (0/1), name?].
     * Levels: "-" does not reason; "?" reasons at levels unknown; otherwise the
     * levels it takes besides off, comma separated.
     */
    models: Record<string, [string, number, number, number, string?]>;
  }>;
}

/** One model as the catalog knows it. */
export interface ModelsDevModel {
  reasoning: boolean;
  /** Levels Pi can send, off first; absent when the catalog does not say. */
  levels?: PiThinkingLevel[];
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  images?: boolean;
}

/** The levels the catalog offers; `minimal` is left out, as the settings never offer it. */
const LEVELS: readonly PiThinkingLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** The SDKs' own addresses for providers models.dev lists without one. */
const DEFAULT_API: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com/v1beta",
  togetherai: "https://api.together.xyz/v1",
  xai: "https://api.x.ai/v1",
  mistral: "https://api.mistral.ai/v1",
  groq: "https://api.groq.com/openai/v1"
};

/** models.dev's `api.json`, trimmed to what Formicand reads. Throws when it is not that shape. */
export function trimModelsDev(source: unknown): ModelsDevTable {
  if (!isRecord(source)) throw new Error("models.dev 数据不是对象");
  const providers: ModelsDevTable["providers"] = [];
  for (const [providerId, provider] of Object.entries(source)) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    const api = typeof provider.api === "string" && provider.api ? provider.api : DEFAULT_API[providerId];
    if (!api || !URL.canParse(api)) continue;
    const models: ModelsDevTable["providers"][number]["models"] = {};
    for (const [id, model] of Object.entries(provider.models)) {
      if (!isRecord(model)) continue;
      const limit = isRecord(model.limit) ? model.limit : {};
      const input = isRecord(model.modalities) ? model.modalities.input : undefined;
      const name = typeof model.name === "string" && model.name !== id ? model.name : undefined;
      const row: [string, number, number, number, string?] = [
        levelsOf(model),
        positive(limit.context) ?? 0,
        positive(limit.output) ?? 0,
        Array.isArray(input) && input.includes("image") ? 1 : 0
      ];
      if (name) row.push(name);
      models[id] = row;
    }
    if (Object.keys(models).length) providers.push({ api: api.replace(/\/+$/, ""), models });
  }
  if (!providers.length) throw new Error("models.dev 数据里没有服务商");
  return { version: 1, providers };
}

/**
 * The levels field for one models.dev model. Off is always offered, since
 * Formicand sends nothing at off; a model that only switches thinking on takes
 * high, as Pi sends it. One that thinks on a token budget alone names no
 * level, so the person chooses its levels.
 */
function levelsOf(model: Record<string, unknown>): string {
  if (model.reasoning !== true) return "-";
  const options = Array.isArray(model.reasoning_options) ? model.reasoning_options.filter(isRecord) : [];
  const effort = options.find((option) => option.type === "effort")?.values;
  if (Array.isArray(effort)) {
    const levels = LEVELS.filter((level) => effort.includes(level));
    if (levels.length) return levels.join(",");
  }
  if (options.some((option) => option.type === "toggle")) return "high";
  return "?";
}

let table: ModelsDevTable | undefined;
/** When the next refresh may start: a day after one, an hour after a failure. */
let nextRefresh = 0;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * The catalog in use: the refreshed copy once one was read, else the shipped
 * one. Each application names its copy in `FORMICAND_MODEL_CATALOG_CACHE`,
 * inside its own data home; a process without it keeps the shipped copy.
 */
function current(): ModelsDevTable {
  const cache = process.env.FORMICAND_MODEL_CATALOG_CACHE;
  if (cache && Date.now() >= nextRefresh) {
    nextRefresh = Date.now() + DAY;
    refreshModelsDev(cache).catch((error: unknown) => {
      nextRefresh = Date.now() + HOUR;
      console.warn("models.dev 刷新失败", error);
    });
  }
  table ??= JSON.parse(MODELS_DEV_SNAPSHOT) as ModelsDevTable;
  return table;
}

/**
 * Read the day's copy from `file` in the application's data home, or fetch a
 * new one when it is older than a day. `FORMICAND_MODEL_CATALOG_URL` names
 * another address; empty, or `PI_OFFLINE=1` as tests and offline hosts set,
 * turns the refresh off.
 */
export async function refreshModelsDev(file: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.FORMICAND_MODEL_CATALOG_URL ?? "https://models.dev/api.json";
  if (!url || env.PI_OFFLINE === "1") return;
  // A copy that no longer reads as the catalog is fetched again, whatever its age.
  const saved = await keptModelsDev(file);
  if (saved && Date.now() - saved.mtimeMs < DAY) return;
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`models.dev 返回 ${response.status}`);
  const next = trimModelsDev(await response.json());
  await mkdir(dirname(file), { recursive: true });
  // Two backends sharing a data home each write their own file and rename it over.
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(next));
  await rename(temporary, file);
  table = next;
}

/** Use the copy last fetched, however old, and fetch none: for a command that is over before one would arrive. */
export async function keptModelsDev(file: string): Promise<{ mtimeMs: number } | undefined> {
  const saved = await stat(file).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  const kept = saved ? readTable(await readFile(file, "utf8")) : undefined;
  if (!kept) return undefined;
  table = kept;
  return saved;
}

function readTable(text: string): ModelsDevTable | undefined {
  try {
    const value = JSON.parse(text) as Partial<ModelsDevTable>;
    return value.version === 1 && Array.isArray(value.providers) ? (value as ModelsDevTable) : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** For tests: use this table and skip the refresh. */
export function useModelsDevTable(next: ModelsDevTable | undefined): void {
  table = next;
  nextRefresh = next ? Infinity : 0;
}

/** The catalog's word on one model at one provider address, or undefined when it has none. */
export function modelsDevModel(baseUrl: string, model: string): ModelsDevModel | undefined {
  const catalog = current();
  const own = providersAt(catalog, baseUrl);
  for (const provider of own) {
    const row = Object.hasOwn(provider.models, model)
      ? provider.models[model]
      : caseless(provider.models, model);
    if (row) return { ...reasoningOf([row[0]]), ...limitsOf(row) };
  }
  return borrowed(catalog, model);
}

/** The providers at this address: the same API path first, then the same host. */
function providersAt(catalog: ModelsDevTable, baseUrl: string) {
  const address = normalized(baseUrl);
  if (!address) return [];
  const sameHost = catalog.providers.filter((provider) => normalized(provider.api)?.host === address.host);
  return [
    ...sameHost.filter((provider) => normalized(provider.api)?.path === address.path),
    ...sameHost.filter((provider) => normalized(provider.api)?.path !== address.path)
  ];
}

function normalized(url: string) {
  if (!URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  return { host: parsed.host.toLowerCase(), path: parsed.pathname.replace(/\/+$/, "").toLowerCase() };
}

function caseless<T>(models: Record<string, T>, id: string): T | undefined {
  const wanted = id.toLowerCase();
  for (const [key, value] of Object.entries(models)) if (key.toLowerCase() === wanted) return value;
  return undefined;
}

/**
 * The same model at other providers: matched by its bare id (without an
 * `owner/` prefix, any case), then without a date or snapshot suffix. Whether
 * it reasons is what most of them say; its levels are the ones most of those
 * naming levels give.
 */
function borrowed(catalog: ModelsDevTable, model: string): ModelsDevModel | undefined {
  const index = byBareId(catalog);
  for (const id of [bare(model), undated(bare(model))]) {
    const fields = id ? index.get(id) : undefined;
    if (fields) return reasoningOf(fields);
  }
  return undefined;
}

const indexes = new WeakMap<ModelsDevTable, Map<string, string[]>>();
/** Every provider's levels fields by bare model id, built once per table. */
function byBareId(catalog: ModelsDevTable): Map<string, string[]> {
  let index = indexes.get(catalog);
  if (!index) {
    index = new Map();
    for (const provider of catalog.providers)
      for (const [id, row] of Object.entries(provider.models)) {
        const fields = index.get(bare(id)) ?? [];
        fields.push(row[0]);
        index.set(bare(id), fields);
      }
    indexes.set(catalog, index);
  }
  return index;
}

const bare = (id: string) => id.slice(id.lastIndexOf("/") + 1).toLowerCase();

/** An id without its date or snapshot suffix (`-2026-09-29`, `-0528`, `-260628`), or "" when it has none. */
function undated(id: string): string {
  const base = id.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{4,8})$/, "");
  return base === id ? "" : base;
}

/** Reasoning and levels from one or more levels fields: the most common answer wins. */
function reasoningOf(fields: string[]): ModelsDevModel {
  const reasons = fields.filter((field) => field !== "-");
  if (reasons.length * 2 < fields.length) return { reasoning: false, levels: ["off"] };
  // "" is how an older copy wrote a model thinking on a budget alone: no level named either.
  const named = mostCommon(reasons.filter((field) => field !== "?" && field !== ""));
  return {
    reasoning: true,
    ...(named === undefined
      ? {}
      : { levels: ["off", ...LEVELS.filter((level) => named.split(",").includes(level))] })
  };
}

function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: string | undefined;
  for (const [value, count] of counts)
    if (best === undefined || count > (counts.get(best) ?? 0)) best = value;
  return best;
}

function limitsOf(row: [string, number, number, number, string?]) {
  const [, contextWindow, maxTokens, images, name] = row;
  return {
    ...(name ? { name } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    images: images === 1
  };
}

const positive = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
