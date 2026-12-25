import { chmod, mkdir } from "node:fs/promises";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { ProjectDataConflictError, ProjectDataError } from "../../domain/project-ledger.js";
import type { SqlParameter, SqlTransaction } from "./database.js";
import { setTimeout as delay } from "node:timers/promises";
import { dirname } from "node:path";

const BUSY_TIMEOUT_MS = 5000;

function bindable(params: readonly SqlParameter[]): Array<string | number | null> {
  return params.map((value) => (typeof value === "boolean" ? (value ? 1 : 0) : value));
}

/** Map a driver failure onto the domain's observable outcomes. */
function storageFailure(path: string, error: unknown): ProjectDataError {
  const message = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed/i.test(message))
    return new ProjectDataConflictError("项目数据已存在", undefined, "duplicate");
  if (/FOREIGN KEY constraint failed/i.test(message))
    return new ProjectDataConflictError("关联的项目或需求不存在", undefined, "missing_reference");
  if (/CHECK constraint failed/i.test(message))
    return new ProjectDataConflictError("项目数据不满足约束", undefined, "constraint");
  if (/database is locked|SQLITE_BUSY/i.test(message))
    return new ProjectDataConflictError("项目数据正被占用，请重试", undefined, "busy");
  return new ProjectDataError(`项目数据操作失败（${path}）：${message}`, 500, "storage_error");
}

/**
 * `node:sqlite` is synchronous; this keeps an asynchronous contract and runs
 * one transaction at a time on the one connection. A write takes the file's
 * write lock before it reads, so what it read still holds when it commits,
 * whichever process wrote before it.
 */
export class SqliteDatabase implements SqlTransaction {
  private readonly database: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly path: string,
    database: DatabaseSync
  ) {
    this.database = database;
  }

  static async open(path: string): Promise<SqliteDatabase> {
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const database = new DatabaseSync(path);
      // A bounded wait, so a second process writing the same file makes this
      // one retry instead of failing immediately.
      // The ledger is private host data; keep the file itself owner-only like
      // the other stores, even where the process umask would widen it.
      // eslint-disable-next-line no-restricted-syntax -- 数据库文件已经创建可写；chmod 受挂载点或 ACL 限制失败时数据仍可读写，不能因此报告数据库打不开
      await chmod(path, 0o600).catch(() => undefined);
      database.exec("PRAGMA busy_timeout = 0");
      database.exec("PRAGMA foreign_keys = ON");
      return new SqliteDatabase(path, database);
    } catch (error) {
      throw new ProjectDataError(
        `无法打开 SQLite 项目数据库 ${path}：${error instanceof Error ? error.message : String(error)}`,
        500,
        "storage_unavailable"
      );
    }
  }

  private async withLockRetry<T>(operation: () => T): Promise<T> {
    const deadline = performance.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      try {
        return operation();
      } catch (error) {
        const remaining = deadline - performance.now();
        if (!(error instanceof Error && "errcode" in error && error.errcode === 5) || remaining <= 0)
          throw storageFailure(this.path, error);
        await delay(Math.min(25, remaining));
      }
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private readonly connection: SqlTransaction = {
    query: <T>(sql: string, params: readonly SqlParameter[] = []) =>
      this.withLockRetry(() => this.statement(sql).all(...bindable(params)) as T[]),
    execute: (sql, params = []) =>
      this.withLockRetry(() => Number(this.statement(sql).run(...bindable(params)).changes))
  };

  query<T>(sql: string, params: readonly SqlParameter[] = []): Promise<T[]> {
    return this.enqueue(() => this.connection.query<T>(sql, params));
  }

  execute(sql: string, params: readonly SqlParameter[] = []): Promise<number> {
    return this.enqueue(() => this.connection.execute(sql, params));
  }

  transaction<T>(
    action: (transaction: SqlTransaction) => Promise<T>,
    mode: "read" | "write" = "write"
  ): Promise<T> {
    return this.enqueue(async () => {
      await this.withLockRetry(() => this.database.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE"));
      try {
        const result = await action(this.connection);
        await this.withLockRetry(() => this.database.exec("COMMIT"));
        return result;
      } catch (error) {
        if (this.database.isTransaction) this.database.exec("ROLLBACK");
        throw error;
      }
    });
  }

  async close(): Promise<void> {
    await this.queue;
    this.statements.clear();
    this.database.close();
  }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.database.prepare(sql);
      if (this.statements.size >= 256) {
        const oldest = this.statements.keys().next();
        if (!oldest.done) this.statements.delete(oldest.value);
      }
      this.statements.set(sql, statement);
    }
    return statement;
  }
}
