import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { SqlTransaction } from "./project-data/database.js";

/**
 * This machine's own index, kept next to the Task directories it describes.
 *
 * It is separate from the shared project data: when that data lives on another
 * backend, this machine still lists its projects and conversations. Every
 * process that holds a storage root (backend, Main, CLI) finds it from the root.
 */
export const LOCAL_INDEX_FILE = "index.sqlite";
const SCHEMA_VERSION = 2;

const SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS projects (
     project_id TEXT PRIMARY KEY,
     project_name TEXT NOT NULL,
     project_directory TEXT NOT NULL UNIQUE,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     removed_at TEXT
   )`,
  // A Task's metadata (status, title, project, active Run). Its events and
  // working files stay in the Task's directory.
  `CREATE TABLE IF NOT EXISTS tasks (
     task_id TEXT PRIMARY KEY,
     record TEXT NOT NULL
   )`
];

export function localIndexPath(storageRoot: string): string {
  return join(resolve(storageRoot), LOCAL_INDEX_FILE);
}

/**
 * The cross-process lock that orders project edits against work starting in a
 * project's folder. '+' keeps its lock directory out of the Task listing.
 */
export function localIndexLockPath(storageRoot: string): string {
  return join(resolve(storageRoot), ".index+operation");
}

/**
 * Load SQLite on first use, so commands that never open the index do not load
 * it. Node reports `node:sqlite` as experimental on load; that notice would
 * land in a CLI conversation's terminal, so only it is dropped.
 */
let sqlite: Promise<typeof import("./project-data/sqlite-database.js")> | undefined;
function loadSqlite() {
  // One load per process: concurrent callers share it, so the warning hook is
  // installed and restored exactly once.
  sqlite ??= (async () => {
    const emitWarning = process.emitWarning;
    process.emitWarning = (warning: string | Error, ...rest: unknown[]) => {
      if (String(warning).includes("SQLite is an experimental feature")) return;
      Reflect.apply(emitWarning, process, [warning, ...rest]);
    };
    try {
      return await import("./project-data/sqlite-database.js");
    } finally {
      process.emitWarning = emitWarning;
    }
  })();
  return sqlite;
}

async function storedVersion(database: SqlTransaction): Promise<number> {
  const [{ user_version: version }] = await database.query<{ user_version: number }>("PRAGMA user_version");
  return version;
}

/** The version the index is at now, left as it is; 0 when there is none. */
export async function localIndexVersion(storageRoot: string): Promise<number> {
  const path = localIndexPath(storageRoot);
  if (!(await indexExists(path))) return 0;
  const { SqliteDatabase } = await loadSqlite();
  const database = await SqliteDatabase.open(path);
  try {
    return await storedVersion(database);
  } finally {
    await database.close();
  }
}

/**
 * Open the index for one operation and close it afterwards.
 *
 * Connections are not cached: a cached handle would keep the file open after
 * the storage root is removed, which Windows refuses.
 */
export async function withLocalIndex<T>(
  storageRoot: string,
  action: (index: SqlTransaction) => Promise<T>,
  mode: "read" | "write" = "read"
): Promise<T> {
  const path = localIndexPath(storageRoot);
  const { SqliteDatabase } = await loadSqlite();
  const database = await SqliteDatabase.open(path);
  try {
    const version = await storedVersion(database);
    if (version > SCHEMA_VERSION)
      throw new Error(
        `本机索引 ${path} 的版本 ${version} 高于当前程序支持的 ${SCHEMA_VERSION}，请升级 Formicand`
      );
    if (version < SCHEMA_VERSION)
      await database.transaction(async (transaction) => {
        for (const statement of SCHEMA) await transaction.execute(statement);
        await transaction.execute(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
    return await database.transaction(action, mode);
  } finally {
    await database.close();
  }
}

async function indexExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Read the index only when it exists. A storage root nothing has written to
 * has no projects or Tasks, and reading it must not create files.
 */
export async function withExistingLocalIndex<T>(
  storageRoot: string,
  action: (index: SqlTransaction) => Promise<T>
): Promise<T | undefined> {
  if (!(await indexExists(localIndexPath(storageRoot)))) return undefined;
  return withLocalIndex(storageRoot, action);
}

/** A Task's stored record as written, or undefined when this root has no such Task. */
export async function readStoredTask(storageRoot: string, taskId: string): Promise<string | undefined> {
  const rows = await withExistingLocalIndex(storageRoot, (index) =>
    index.query<{ record: string }>("SELECT record FROM tasks WHERE task_id = ?", [taskId])
  );
  return rows?.length ? rows[0].record : undefined;
}

/** Put back a record read by readStoredTask, for a transaction that undoes its own writes. */
export async function restoreStoredTask(storageRoot: string, taskId: string, record: string): Promise<void> {
  await withLocalIndex(
    storageRoot,
    (index) =>
      index.execute(
        "INSERT INTO tasks (task_id, record) VALUES (?, ?) ON CONFLICT (task_id) DO UPDATE SET record = excluded.record",
        [taskId, record]
      ),
    "write"
  );
}
