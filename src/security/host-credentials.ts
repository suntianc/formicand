import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { FormicandConfig } from "../runtime/config.js";
import { modelConnections } from "../runtime/model-providers.js";
import { keyField, type WebSearchKeyField } from "../runtime/web-search-config.js";
import { SEARCH_SERVICE_IDS } from "../kit/web/search-services.js";
import { withFileLock } from "../storage/file-lock.js";

/**
 * Credentials owned by the execution host.
 *
 * The public configuration names connections; this file holds the secrets they
 * use. It lives beside the configuration, is written only by the host service
 * and never travels back through a settings response. The format is versioned
 * so an unreadable or future file is reported instead of being replaced.
 */
export interface HostCredentials {
  version: 1;
  /** Provider keys by provider id; `default` holds a single-connection host's key. */
  modelProviders: Record<string, string>;
  /** Search service keys by `<service>ApiKey`; `exaApiKey` is the field the first version wrote. */
  webSearch?: Partial<Record<WebSearchKeyField, string>>;
}

const SEARCH_KEY_FIELDS = SEARCH_SERVICE_IDS.map(keyField);

const unavailable = (path: string) =>
  new Error(`凭据存储无法读取（${path}），请从备份恢复或删除该文件后重新填写密钥`);

export function emptyHostCredentials(): HostCredentials {
  return { version: 1, modelProviders: {} };
}

/** `FORMICAND_CREDENTIALS` supports an isolated host; the default sits beside the configuration. */
export function hostCredentialsPath(configPath: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.FORMICAND_CREDENTIALS
    ? resolve(env.FORMICAND_CREDENTIALS)
    : join(dirname(configPath), "credentials.json");
}

function parseCredentials(path: string, raw: string): HostCredentials {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw unavailable(path);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unavailable(path);
  const record = value as Record<string, unknown>;
  if (record.version !== 1) throw unavailable(path);
  const models: unknown = record.modelProviders ?? {};
  if (!models || typeof models !== "object" || Array.isArray(models)) throw unavailable(path);
  const entries: Array<[string, string]> = [];
  for (const [id, secret] of Object.entries(models as Record<string, unknown>)) {
    if (!id || typeof secret !== "string" || !secret || /[\r\n\0]/.test(secret)) throw unavailable(path);
    entries.push([id, secret]);
  }
  const search: unknown = record.webSearch;
  const searchKeys: HostCredentials["webSearch"] = {};
  if (search !== undefined) {
    if (!search || typeof search !== "object" || Array.isArray(search)) throw unavailable(path);
    for (const field of SEARCH_KEY_FIELDS) {
      const candidate = (search as Record<string, unknown>)[field];
      if (candidate === undefined) continue;
      if (typeof candidate !== "string" || !candidate || /[\r\n\0]/.test(candidate)) throw unavailable(path);
      searchKeys[field] = candidate;
    }
  }
  return {
    version: 1,
    modelProviders: Object.fromEntries(entries),
    ...(Object.keys(searchKeys).length ? { webSearch: searchKeys } : {})
  };
}

export function readHostCredentials(path: string): HostCredentials {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyHostCredentials();
    throw unavailable(path);
  }
  return parseCredentials(path, raw);
}

/** One atomic private write; a failed write leaves the previous credentials readable. */
export async function writeHostCredentials(path: string, value: HostCredentials): Promise<void> {
  await withFileLock(path, async () => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.tmp-${randomUUID()}`;
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    await rename(temporary, path);
    await chmod(path, 0o600);
  });
}

/**
 * The in-memory view of the host store.
 *
 * A damaged file is remembered rather than thrown from assembly, so the backend
 * still starts, reports the concrete error and refuses to overwrite the file.
 */
export class HostCredentialStore {
  readonly path: string;
  #value: HostCredentials = emptyHostCredentials();
  #error?: string;

  constructor(path: string) {
    this.path = path;
    this.reload();
  }

  get error(): string | undefined {
    return this.#error;
  }

  get value(): HostCredentials {
    return this.#value;
  }

  reload(): void {
    try {
      this.#value = readHostCredentials(this.path);
      this.#error = undefined;
    } catch (error) {
      this.#value = emptyHostCredentials();
      this.#error = (error as Error).message;
    }
  }

  async write(next: HostCredentials): Promise<void> {
    await writeHostCredentials(this.path, next);
    this.#value = next;
    this.#error = undefined;
  }
}

/** Overlay host-owned secrets on a loaded configuration in memory only. */
export function applyHostCredentials(config: FormicandConfig, credentials: HostCredentials): void {
  const providers = config.modelProviders?.providers;
  if (providers?.length) {
    for (const provider of providers) {
      const secret = credentials.modelProviders[provider.id];
      if (secret) provider.apiKey = secret;
    }
    // The single-connection fields mirror the default connection, key included.
    const registry = modelConnections(config);
    const active = registry.profiles.find((profile) => profile.id === registry.activeId);
    if (active?.apiKey) config.apiKey = active.apiKey;
  } else if (credentials.modelProviders.default) {
    config.apiKey = credentials.modelProviders.default;
  }
  const searchKeys = credentials.webSearch;
  if (searchKeys && Object.keys(searchKeys).length) config.webSearch = { ...config.webSearch, ...searchKeys };
}

/**
 * Remove plaintext secrets from a configuration that is about to be persisted.
 * The returned values belong in the host store; nothing is written here.
 */
export function takeHostCredentials(config: FormicandConfig): HostCredentials {
  const credentials = emptyHostCredentials();
  const providers = config.modelProviders?.providers;
  if (providers?.length) {
    for (const provider of providers) {
      if (!provider.apiKey) continue;
      credentials.modelProviders[provider.id] = provider.apiKey;
      delete provider.apiKey;
    }
    // The top-level copy only mirrors the default connection's provider key.
    delete config.apiKey;
  } else if (config.apiKey) {
    credentials.modelProviders.default = config.apiKey;
    delete config.apiKey;
  }
  const search = config.webSearch;
  if (search)
    for (const field of SEARCH_KEY_FIELDS) {
      const secret = search[field];
      if (!secret) continue;
      credentials.webSearch = { ...credentials.webSearch, [field]: secret };
      delete search[field];
    }
  return credentials;
}

/** Drop keys of providers the configuration no longer has. */
export function retainProviderCredentials(
  credentials: HostCredentials,
  config: FormicandConfig
): HostCredentials {
  const providers = config.modelProviders?.providers;
  if (!providers) return credentials;
  const keep = new Set(providers.map((provider) => provider.id));
  return {
    ...credentials,
    modelProviders: Object.fromEntries(
      Object.entries(credentials.modelProviders).filter(([id]) => keep.has(id))
    )
  };
}

export function mergeHostCredentials(current: HostCredentials, incoming: HostCredentials): HostCredentials {
  const webSearch = { ...current.webSearch, ...incoming.webSearch };
  return {
    version: 1,
    modelProviders: { ...current.modelProviders, ...incoming.modelProviders },
    ...(Object.keys(webSearch).length ? { webSearch } : {})
  };
}

/** The store without the named search keys, for a save that clears them. */
export function withoutSearchKeys(
  credentials: HostCredentials,
  fields: readonly WebSearchKeyField[]
): HostCredentials {
  const webSearch = Object.fromEntries(
    Object.entries(credentials.webSearch ?? {}).filter(
      ([field]) => !fields.includes(field as WebSearchKeyField)
    )
  );
  return {
    version: 1,
    modelProviders: credentials.modelProviders,
    ...(Object.keys(webSearch).length ? { webSearch } : {})
  };
}

export function hasHostCredentials(credentials: HostCredentials): boolean {
  return (
    Object.keys(credentials.modelProviders).length > 0 || Object.keys(credentials.webSearch ?? {}).length > 0
  );
}
