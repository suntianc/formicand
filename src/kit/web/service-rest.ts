import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isSearchServiceId, type SearchServiceId, type ServiceRestReason } from "./search-services.js";

/** A service left alone until `until` (epoch milliseconds). */
export interface ServiceRest {
  reason: ServiceRestReason;
  until: number;
}

export type ServiceRests = Partial<Record<SearchServiceId, ServiceRest>>;

/**
 * Services resting after a spent quota or a rate limit, kept in a small file
 * every process of one app shares, so the settings page can say so and a new
 * session does not spend a request learning it again. The file is only a hint:
 * a missing or damaged one means nothing is resting.
 */
const VERSION = 1;

export interface RestBook {
  /** Services still resting now. */
  read(now?: number): ServiceRests;
  record(id: SearchServiceId, rest: ServiceRest): void;
  /** A new key, or the service turned back on, deserves a fresh try. */
  clear(ids: readonly SearchServiceId[]): void;
}

/**
 * The book kept in `file`; without one, only this book remembers. A file this
 * process cannot read or write is logged and the book carries on in memory:
 * a search that has its results does not fail over a hint.
 */
export function restBook(file?: string): RestBook {
  let memory: ServiceRests = {};
  let shared = file;
  const fallBack = (action: string, error: unknown) => {
    console.warn(
      `[Formicand] 搜索服务休息记录${action}失败，改为只在本进程记录：${error instanceof Error ? error.message : String(error)}`
    );
    shared = undefined;
  };
  const read = (now = Date.now()): ServiceRests => {
    let stored = memory;
    if (shared)
      try {
        stored = readFile(shared);
      } catch (error) {
        fallBack("读取", error);
      }
    const current: ServiceRests = {};
    for (const [id, rest] of Object.entries(stored) as [SearchServiceId, ServiceRest][])
      if (rest.until > now) current[id] = rest;
    return current;
  };
  const update = (change: (rests: ServiceRests) => ServiceRests) => {
    const next = change(read());
    memory = next;
    if (!shared) return;
    try {
      mkdirSync(dirname(shared), { recursive: true });
      const temporary = `${shared}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify({ version: VERSION, services: next })}\n`, { mode: 0o600 });
      renameSync(temporary, shared);
    } catch (error) {
      fallBack("写入", error);
    }
  };
  return {
    read,
    record: (id, rest) => update((rests) => ({ ...rests, [id]: rest })),
    clear(ids) {
      if (ids.length)
        update((rests) =>
          Object.fromEntries(Object.entries(rests).filter(([id]) => !ids.includes(id as SearchServiceId)))
        );
    }
  };
}

function readFile(file: string): ServiceRests {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    // A half-written or damaged hint file only means no service is known to be resting.
    if (error instanceof SyntaxError) return {};
    throw error;
  }
  const services = (value as { version?: unknown; services?: unknown } | null)?.services;
  if (
    (value as { version?: unknown } | null)?.version !== VERSION ||
    !services ||
    typeof services !== "object"
  )
    return {};
  const rests: ServiceRests = {};
  for (const [id, rest] of Object.entries(services)) {
    const { reason, until } = (rest ?? {}) as Partial<ServiceRest>;
    if (isSearchServiceId(id) && (reason === "quota" || reason === "rate") && Number.isFinite(until))
      rests[id] = { reason, until: until! };
  }
  return rests;
}
