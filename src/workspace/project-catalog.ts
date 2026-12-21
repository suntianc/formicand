import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { ProjectDataError, ProjectDirectoryConflictError } from "../domain/project-ledger.js";
import { id, now } from "../domain/types.js";
import { withFileLock } from "../storage/file-lock.js";
import { canRestoreTasks, restoreIdentity, type ProjectBindings } from "./project-bindings.js";
import { localIndexLockPath, withExistingLocalIndex, withLocalIndex } from "../storage/local-index.js";
import type { SqlTransaction } from "../storage/project-data/database.js";

export interface ProjectRecord {
  projectId: string;
  projectName: string;
  projectDirectory: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Set when the person removed the project from the list. The record stays so
   * its conversations keep their owner; adding the same folder again restores it.
   */
  removedAt?: string;
}

export class ProjectCatalogError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}

function projectName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120 || /[\0-\x1f\x7f]/.test(value))
    throw new ProjectCatalogError("项目名称须为 1–120 个字符");
  return value.trim();
}
async function projectDirectory(value: unknown): Promise<string> {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || !isAbsolute(value))
    throw new ProjectCatalogError("projectDirectory 必须是本机绝对路径");
  const directory = resolve(value);
  try {
    if (!(await stat(directory)).isDirectory()) throw new Error("not directory");
  } catch {
    throw new ProjectCatalogError("项目文件夹不存在或无法访问");
  }
  return directory;
}
/**
 * A shared project keeps the same id on every backend. It is an opaque
 * identity, never a directory or Task id.
 */
function sharedId(value: unknown): string {
  if (typeof value !== "string" || !/^project_[a-f0-9-]+$/.test(value))
    throw new ProjectCatalogError("共享项目 ID 格式不合法");
  return value;
}

interface ProjectRow {
  project_id: string;
  project_name: string;
  project_directory: string;
  created_at: string;
  updated_at: string;
  removed_at: string | null;
}

function record(row: ProjectRow): ProjectRecord {
  return {
    projectId: row.project_id,
    projectName: row.project_name,
    projectDirectory: row.project_directory,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.removed_at ? { removedAt: row.removed_at } : {})
  };
}

const SELECT = `SELECT project_id, project_name, project_directory, created_at, updated_at, removed_at FROM projects`;

async function listRows(index: SqlTransaction): Promise<ProjectRecord[]> {
  return (await index.query<ProjectRow>(`${SELECT} ORDER BY created_at, rowid`)).map(record);
}

/** Read every project of a storage root once, for a batch of Task reads. */
export function readProjects(storageRoot: string): Promise<ProjectRecord[]> {
  return withLocalIndex(storageRoot, listRows);
}

/** Read one project's record; undefined when the index does not hold it. */
export async function readProject(
  storageRoot: string,
  projectId: string
): Promise<ProjectRecord | undefined> {
  const rows = await withLocalIndex(storageRoot, (index) =>
    index.query<ProjectRow>(`${SELECT} WHERE project_id = ?`, [projectId])
  );
  return rows.length ? record(rows[0]) : undefined;
}

/** The project whose folder is `directory`, for a conversation started there outside the App. */
export async function projectForDirectory(
  storageRoot: string,
  directory: string
): Promise<ProjectRecord | undefined> {
  const folder = resolve(directory);
  return (await readProjects(storageRoot)).find((project) => project.projectDirectory === folder);
}

/**
 * This machine's projects, kept in the local index of the storage root that
 * holds their conversations. A Task records only its project id; the folder is
 * read from here, so changing it is one row.
 */
export class ProjectCatalog {
  constructor(
    private readonly storageRoot: string,
    private readonly bindings?: ProjectBindings
  ) {}

  async recoverBindings(
    previousDirectories: (project: ProjectRecord, since: string) => Promise<string[]>
  ): Promise<void> {
    const bindings = this.bindings;
    if (!bindings) return;
    try {
      await this.withOperation(async () => {
        const projects = await withExistingLocalIndex(this.storageRoot, listRows);
        if (projects?.length)
          await bindings.recover(projects, previousDirectories, async (projectId, ownerId) => {
            await withLocalIndex(
              this.storageRoot,
              (index) => restoreIdentity(index, projectId, ownerId),
              "write"
            );
          });
      });
    } catch (error) {
      // Older authorities may not yet support binding checks. Keep the local
      // catalog readable; mutations will still have to pass a fresh check.
      console.error("[formicand] 项目目录核对未完成", {
        code: error instanceof ProjectDataError ? error.code : error instanceof Error ? error.name : "unknown"
      });
    }
  }

  list(): Promise<ProjectRecord[]> {
    return readProjects(this.storageRoot);
  }
  async get(projectId: string): Promise<ProjectRecord> {
    const project = await readProject(this.storageRoot, projectId);
    if (!project) throw new ProjectCatalogError("找不到项目，请刷新项目列表", 404);
    return project;
  }
  /**
   * App, CLI and Main launches share this cross-process ordering boundary: a
   * folder change and the start of work in that folder never interleave.
   */
  withProjectLock<T>(projectId: string, action: (project: ProjectRecord) => Promise<T>): Promise<T> {
    return this.withOperation(async () => action(await this.get(projectId)));
  }

  async create(
    input: { projectName: unknown; projectDirectory: unknown },
    {
      projectId: requestedProjectId,
      restoreProjectId: restore
    }: { projectId?: unknown; restoreProjectId?: unknown } = {}
  ): Promise<ProjectRecord & { replacedProjectId?: string }> {
    const name = projectName(input.projectName);
    const directory = await projectDirectory(input.projectDirectory);
    const sharedProjectId = requestedProjectId === undefined ? undefined : sharedId(requestedProjectId);
    const restoreProjectId = restore === undefined ? undefined : sharedId(restore);
    if (restoreProjectId && (!this.bindings || sharedProjectId))
      throw new ProjectCatalogError("恢复项目时请只指定原项目 ID");
    return this.withOperation(async () => {
      const projects = await this.list();
      const existing = projects.find((project) => project.projectDirectory === directory);
      if (existing && sharedProjectId && sharedProjectId !== existing.projectId)
        throw new ProjectCatalogError("此文件夹已有项目，请使用现有项目", 409);
      if (sharedProjectId && !existing && projects.some((project) => project.projectId === sharedProjectId))
        throw new ProjectCatalogError("该共享项目已在此后端映射，请刷新项目列表", 409);

      const timestamp = now();
      const proposed: ProjectRecord = {
        projectId: existing?.projectId ?? sharedProjectId ?? id("project"),
        projectName: name,
        projectDirectory: directory,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp
      };
      const mayRecover =
        this.bindings &&
        !sharedProjectId &&
        (!existing ||
          (await withLocalIndex(this.storageRoot, (index) => canRestoreTasks(index, existing.projectId))));
      if (existing && !existing.removedAt && !mayRecover)
        throw new ProjectCatalogError("此文件夹已有项目，请使用现有项目", 409);
      const project = this.bindings
        ? await this.bindings.resolve(proposed, projects, mayRecover ? "new" : "shared", restoreProjectId)
        : proposed;
      const recovered = project.projectId !== proposed.projectId;
      if (existing && !existing.removedAt && !recovered)
        throw new ProjectCatalogError("此文件夹已有项目，请使用现有项目", 409);
      await this.bindings?.bind(project, recovered ? { kind: "restore" } : undefined);
      return withLocalIndex(
        this.storageRoot,
        async (index) => {
          if (existing) {
            if (recovered && !(await restoreIdentity(index, existing.projectId, project.projectId)))
              throw new ProjectDirectoryConflictError("该项目有会话历史，请从原工作区打开项目");
            await index.execute(
              `UPDATE projects SET project_name = ?, updated_at = ?, removed_at = NULL WHERE project_id = ?`,
              [name, timestamp, project.projectId]
            );
          } else {
            await index.execute(
              `INSERT INTO projects (project_id, project_name, project_directory, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?)`,
              [project.projectId, name, directory, timestamp, timestamp]
            );
          }
          return recovered && existing ? { ...project, replacedProjectId: existing.projectId } : project;
        },
        "write"
      );
    });
  }

  /**
   * Rename a project or move it to another folder. A folder change runs
   * `prepare`, which checks the project is idle before `commit` writes it.
   */
  async update(
    projectId: string,
    input: { projectName?: unknown; projectDirectory?: unknown },
    prepare: (
      previous: ProjectRecord,
      next: ProjectRecord,
      commit: () => Promise<ProjectRecord>
    ) => Promise<ProjectRecord>
  ): Promise<ProjectRecord> {
    if (input.projectName === undefined && input.projectDirectory === undefined)
      throw new ProjectCatalogError("请提供项目名称或文件夹");
    const name = input.projectName === undefined ? undefined : projectName(input.projectName);
    const directory =
      input.projectDirectory === undefined ? undefined : await projectDirectory(input.projectDirectory);
    return this.withProjectLock(projectId, async (previous) => {
      if (previous.removedAt) throw new ProjectCatalogError("找不到项目，请刷新项目列表", 404);
      const next: ProjectRecord = {
        ...previous,
        projectName: name ?? previous.projectName,
        projectDirectory: directory ?? previous.projectDirectory,
        updatedAt: now()
      };
      const commit = () =>
        withLocalIndex(
          this.storageRoot,
          async (index) => {
            const taken = await index.query<{ project_id: string }>(
              `SELECT project_id FROM projects WHERE project_directory = ? AND project_id <> ?`,
              [next.projectDirectory, projectId]
            );
            if (taken.length) throw new ProjectCatalogError("此文件夹已有项目，请使用现有项目", 409);
            await index.execute(
              `UPDATE projects SET project_name = ?, project_directory = ?, updated_at = ? WHERE project_id = ?`,
              [next.projectName, next.projectDirectory, next.updatedAt, projectId]
            );
            return next;
          },
          "write"
        );
      if (next.projectDirectory === previous.projectDirectory) return commit();
      // Refuse a taken folder before the idle check stops any of this project's work;
      // commit checks again in its own transaction.
      const projects = await this.list();
      if (
        projects.some(
          (project) => project.projectId !== projectId && project.projectDirectory === next.projectDirectory
        )
      )
        throw new ProjectCatalogError("此文件夹已有项目，请使用现有项目", 409);
      await this.bindings?.resolve(next, projects, "move");
      return prepare(previous, next, async () => {
        const bindings = this.bindings;
        if (!bindings) return commit();
        await bindings.bind(next, { kind: "move", previousDirectory: previous.projectDirectory });
        try {
          return await commit();
        } catch (error) {
          // No SQLite writer is held during network I/O. Undo only the exact
          // move we made, and only while the old catalog row still exists.
          const current = await this.get(projectId);
          if (current.projectDirectory === previous.projectDirectory)
            await bindings.bind(previous, { kind: "move", previousDirectory: next.projectDirectory });
          throw error;
        }
      });
    });
  }

  /**
   * Archive a project: take it off the list. Nothing on disk is deleted: the
   * record keeps its id and folder, and `prepare` checks the project is idle
   * before `commit`. Adding the same folder again brings it back.
   */
  async archive(
    projectId: string,
    prepare: (project: ProjectRecord, commit: () => Promise<ProjectRecord>) => Promise<ProjectRecord>
  ): Promise<ProjectRecord> {
    return this.withProjectLock(projectId, async (project) => {
      if (project.removedAt) throw new ProjectCatalogError("找不到项目，请刷新项目列表", 404);
      return prepare(project, () =>
        withLocalIndex(
          this.storageRoot,
          async (index) => {
            const timestamp = now();
            await index.execute(`UPDATE projects SET removed_at = ?, updated_at = ? WHERE project_id = ?`, [
              timestamp,
              timestamp,
              projectId
            ]);
            return { ...project, removedAt: timestamp, updatedAt: timestamp };
          },
          "write"
        )
      );
    });
  }

  /**
   * Delete a project's record, archived or not. `prepare` runs under the
   * catalog lock and decides whether `commit` drops the row.
   */
  async delete(
    projectId: string,
    prepare: (project: ProjectRecord, commit: () => Promise<void>) => Promise<void>
  ): Promise<void> {
    return this.withProjectLock(projectId, (project) =>
      prepare(project, () =>
        withLocalIndex(
          this.storageRoot,
          async (index) => {
            await index.execute(`DELETE FROM projects WHERE project_id = ?`, [projectId]);
          },
          "write"
        )
      )
    );
  }

  private withOperation<T>(action: () => Promise<T>): Promise<T> {
    return withFileLock(localIndexLockPath(this.storageRoot), action, { recoverDeadOwner: true });
  }
}
