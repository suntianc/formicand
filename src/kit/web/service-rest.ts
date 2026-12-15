import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
 * The book kept in `file`; without one, only this book remembers. When the
 * file cannot be read or written, as while another process replaces it on
 * Windows, the book goes on from what it last knew and tries the file again
 * next time: a search that has its results does not fail over a hint.
 */
export function restBook(file?: string): RestBook {
  let memory: ServiceRests = {};
  /**
   * What this book changed that the file does not hold yet: a rest, or null
   * for one cleared. Every read lays it over the file; only a write that
   * lands empties it, so a rest learnt or cleared while the file failed is
   * neither lost nor brought back once the file works again.
   */
  const pending = new Map<SearchServiceId, ServiceRest | null>();
  /** A failure is logged once, until the file works again. */
  let warned = false;
  const failed = (action: string, error: unknown) => {
    if (!warned)
      console.warn(
        `[Formicand] 搜索服务休息记录${action}失败，暂时只在本进程记录：${error instanceof Error ? error.message : String(error)}`
      );
    warned = true;
  };
  const read = (now = Date.now()): ServiceRests => {
    let base = memory;
    if (file)
      try {
        base = readFile(file);
        if (!pending.size) warned = false;
      } catch (error) {
        failed("读取", error);
      }
    const next = { ...base };
    for (const [id, rest] of pending)
      if (rest) next[id] = rest;
      else delete next[id];
    memory = next;
    const current: ServiceRests = {};
    for (const [id, rest] of Object.entries(next) as [SearchServiceId, ServiceRest][])
      if (rest.until > now) current[id] = rest;
    return current;
  };
  const update = (changes: [SearchServiceId, ServiceRest | null][]) => {
    for (const [id, rest] of changes) pending.set(id, rest);
    const next = read();
    if (!file) {
      pending.clear();
      return;
    }
    // Each write has its own staging file, so two processes never share one.
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(temporary, `${JSON.stringify({ version: VERSION, services: next })}\n`, { mode: 0o600 });
      renameSync(temporary, file);
      pending.clear();
      warned = false;
    } catch (error) {
      failed("写入", error);
      try {
        rmSync(temporary, { force: true });
      } catch (cleanup) {
        console.warn(`[Formicand] 没能删除搜索服务休息记录的临时文件 ${temporary}：${String(cleanup)}`);
      }
    }
  };
  return {
    read,
    record: (id, rest) => update([[id, rest]]),
    clear(ids) {
      if (ids.length) update(ids.map((id) => [id, null]));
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
