import { isAbsolute, join, resolve } from "node:path";
import { ProjectDataError } from "../../domain/project-ledger.js";
import { SqliteDatabase } from "./sqlite-database.js";
import { migrateProjectData, projectDataVersion } from "./migrations.js";

export interface ProjectDataAuthority {
  /** Origin of the one authoritative project data service. */
  url?: string;
  /** Host credential for that service; kept server-side, never returned to a renderer. */
  token?: string;
}

export interface ProjectDataConfig {
  /** The one engine there is. 0.1.0 also took `postgres`, which is refused by name. */
  engine?: "sqlite";
  sqlite?: { path?: string };
  /**
   * A secondary backend does not open a local database; it reads and writes the
   * same facts through the authenticated authority client.
   */
  authority?: ProjectDataAuthority;
}

export type ResolvedProjectDataConfig =
  | {
      mode: "local";
      /** The configuration file or environment variable that chose the database. */
      source: string;
      sqlitePath: string;
    }
  | {
      mode: "authority";
      source: string;
      authority: { url: string; token: string };
    };

function configurationError(source: string, detail: string): ProjectDataError {
  return new ProjectDataError(`项目数据配置错误（${source}）：${detail}`, 500, "storage_config");
}

/**
 * Resolve where the data is once, at service start.
 *
 * An explicit choice is final: a configuration still naming PostgreSQL refuses
 * to start instead of silently writing a new local file, which would look like
 * lost data. Environment variables override the file so an operator can point
 * one process at a dedicated database without editing user configuration.
 */
export function resolveProjectDataConfig(options: {
  config?: ProjectDataConfig;
  env?: NodeJS.ProcessEnv;
  configPath: string;
  dataRoot: string;
}): ResolvedProjectDataConfig {
  const { config = {}, env = process.env, configPath, dataRoot } = options;
  if (typeof config !== "object" || Array.isArray(config))
    throw configurationError(configPath, "projectData 必须是对象");
  if (
    config.authority !== undefined &&
    (typeof config.authority !== "object" || Array.isArray(config.authority))
  )
    throw configurationError(configPath, "projectData.authority 必须是对象");
  if (config.sqlite !== undefined && (typeof config.sqlite !== "object" || Array.isArray(config.sqlite)))
    throw configurationError(configPath, "projectData.sqlite 必须是对象");
  const authorityUrl = env.FORMICAND_PROJECT_DATA_AUTHORITY?.trim() || config.authority?.url;
  const engineValue = env.FORMICAND_PROJECT_DATA_ENGINE?.trim() || config.engine;
  const source = env.FORMICAND_PROJECT_DATA_ENGINE?.trim()
    ? "FORMICAND_PROJECT_DATA_ENGINE"
    : `${configPath} 的 projectData`;
  if (authorityUrl !== undefined) {
    const authoritySource = env.FORMICAND_PROJECT_DATA_AUTHORITY?.trim()
      ? "FORMICAND_PROJECT_DATA_AUTHORITY"
      : `${configPath} 的 projectData.authority`;
    if (engineValue !== undefined || config.sqlite !== undefined)
      throw configurationError(authoritySource, "authority 不能与 engine 或 sqlite 同时配置");
    if (typeof authorityUrl !== "string" || !authorityUrl.trim())
      throw configurationError(authoritySource, "authority.url 须为非空字符串");
    let parsed: URL;
    try {
      parsed = new URL(authorityUrl);
    } catch {
      throw configurationError(authoritySource, "authority.url 须为有效的 http:// 或 https:// 地址");
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.origin !== authorityUrl.replace(/\/+$/, "") ||
      parsed.username ||
      parsed.password
    )
      throw configurationError(authoritySource, "authority.url 只填写协议、主机和端口，不要包含路径或凭据");
    const token = env.FORMICAND_PROJECT_DATA_TOKEN?.trim() || config.authority?.token;
    if (typeof token !== "string" || !token.trim())
      throw configurationError(
        authoritySource,
        "authority 需要访问凭据（token 或 FORMICAND_PROJECT_DATA_TOKEN）"
      );
    return {
      mode: "authority",
      source: authoritySource,
      authority: { url: parsed.origin, token: token.trim() }
    };
  }
  if (engineValue === "postgres")
    throw configurationError(
      source,
      "Formicand 不再支持 PostgreSQL，原数据库没有改动。请先用 0.1.0 备份项目数据，再恢复到 SQLite，步骤见使用手册的「项目数据」"
    );
  if (engineValue !== undefined && engineValue !== "sqlite")
    throw configurationError(source, "engine 只能是 sqlite");
  return {
    mode: "local",
    source: engineValue === undefined ? `${configPath} 默认 SQLite` : source,
    sqlitePath: resolveSqlitePath(config, env, dataRoot)
  };
}

function resolveSqlitePath(config: ProjectDataConfig, env: NodeJS.ProcessEnv, dataRoot: string): string {
  const value = env.FORMICAND_PROJECT_DATA_SQLITE?.trim() || config.sqlite?.path;
  if (value === undefined) return join(dataRoot, "project-data.sqlite");
  if (typeof value !== "string" || !value.trim())
    throw configurationError("FORMICAND_PROJECT_DATA_SQLITE", "sqlite.path 须为非空字符串");
  return isAbsolute(value) ? resolve(value) : resolve(dataRoot, value);
}

/** Open the database, migrate it, and report what is being served. */
export async function openProjectDataDatabase(
  path: string
): Promise<{ database: SqliteDatabase; serverVersion: string; schemaVersion: number }> {
  const database = await SqliteDatabase.open(path);
  try {
    const schemaVersion = await migrateProjectData(database);
    const software = await database.query<{ version: string }>("SELECT sqlite_version() AS version");
    return { database, serverVersion: software[0]?.version ?? "unknown", schemaVersion };
  } catch (error) {
    // eslint-disable-next-line no-restricted-syntax -- 这里关闭的是迁移失败的 SQLite 连接；close 自身的失败不能覆盖下面要抛出的原始迁移错误
    await database.close().catch(() => undefined);
    throw error;
  }
}

/** The version the configured database is at, left as it is; undefined where another backend keeps the data. */
export async function storedProjectDataVersion(
  config: ResolvedProjectDataConfig
): Promise<number | undefined> {
  if (config.mode === "authority") return undefined;
  const database = await SqliteDatabase.open(config.sqlitePath);
  try {
    return await projectDataVersion(database);
  } finally {
    await database.close();
  }
}
