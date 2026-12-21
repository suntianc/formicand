import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  BINDING_CHECK_LIMIT,
  ProjectDataError,
  ProjectDataInvalidError,
  ledgerProjectDirectory,
  type ProjectBindingChange,
  ProjectDirectoryConflictError,
  type ProjectBindingCheck
} from "../domain/project-ledger.js";
import type { ProjectRecord } from "./project-catalog.js";
import type { ProjectDataGateway } from "./project-data-gateway.js";
import type { SqlTransaction } from "../storage/project-data/database.js";

/**
 * Before the local index, projects.json was the backend's catalog. An entry
 * can corroborate an existing binding, never create one on its own. In-flight
 * edits and contradictory records are not evidence of ownership.
 */
async function legacyProjects(runtimeRoot: string): Promise<Map<string, string>> {
  const projects = new Map<string, string>();
  let document: unknown;
  try {
    document = JSON.parse(await readFile(join(runtimeRoot, "projects.json"), "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return projects;
    throw error;
  }
  if (
    !document ||
    typeof document !== "object" ||
    !("version" in document) ||
    document.version !== 1 ||
    "pending" in document ||
    !("projects" in document) ||
    !Array.isArray(document.projects)
  )
    return projects;
  const ids = new Set<string>();
  for (const entry of document.projects as unknown[]) {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("projectId" in entry) ||
      !("projectDirectory" in entry) ||
      typeof entry.projectId !== "string" ||
      !/^project_[a-f0-9-]+$/.test(entry.projectId) ||
      typeof entry.projectDirectory !== "string" ||
      !isAbsolute(entry.projectDirectory) ||
      !("projectName" in entry) ||
      typeof entry.projectName !== "string" ||
      !entry.projectName.trim() ||
      !("createdAt" in entry) ||
      typeof entry.createdAt !== "string" ||
      !("updatedAt" in entry) ||
      typeof entry.updatedAt !== "string" ||
      ids.has(entry.projectId) ||
      projects.has(entry.projectDirectory)
    )
      return new Map();
    ids.add(entry.projectId);
    projects.set(entry.projectDirectory, entry.projectId);
  }
  return projects;
}

/** Only unstarted Tasks from a failed first send can follow a recovered identity. */
export async function canRestoreTasks(index: SqlTransaction, projectId: string): Promise<boolean> {
  const history = await index.query(
    `SELECT 1 FROM tasks WHERE json_extract(record, '$.projectId') = ?
       AND (json_extract(record, '$.status') IS NOT 'created'
         OR json_extract(record, '$.activeRunId') IS NOT NULL
         OR json_extract(record, '$.temporaryWorkspaceRoot') IS NOT NULL) LIMIT 1`,
    [projectId]
  );
  return !history.length;
}

export async function restoreIdentity(
  index: SqlTransaction,
  projectId: string,
  ownerId: string
): Promise<boolean> {
  if (!(await canRestoreTasks(index, projectId))) return false;
  await index.execute("UPDATE projects SET project_id = ? WHERE project_id = ?", [ownerId, projectId]);
  await index.execute(
    `UPDATE tasks SET record = json_set(record, '$.projectId', ?)
     WHERE json_extract(record, '$.projectId') = ?`,
    [ownerId, projectId]
  );
  return true;
}

/** Serialize all binding decisions with local catalog changes, including archived projects. */
export class ProjectBindings {
  constructor(
    private readonly service: () => Promise<ProjectDataGateway>,
    private readonly backendId: string,
    private readonly runtimeRoot: string
  ) {}

  async bind(project: ProjectRecord, bindingChange?: ProjectBindingChange): Promise<void> {
    const service = await this.service();
    const { projectId, projectDirectory, projectName } = project;
    try {
      await service.ensureProject(
        { projectId, projectDirectory, projectName, backendId: this.backendId, bindingChange },
        { bindingOnly: true }
      );
    } catch (error) {
      // A remote commit may have succeeded even when its response was lost.
      // Publish the catalog row only after reading back this exact binding.
      if (!(error instanceof ProjectDataError) || error.status < 500) throw error;
      const [actual] = await service.checkBindings(this.backendId, [project]);
      if (actual.ownerId !== projectId) throw error;
    }
  }

  /** A directory alone is insufficient: it might still belong to another storage root. */
  async resolve(
    project: ProjectRecord,
    catalog: ProjectRecord[],
    mode: "new" | "shared" | "move",
    restoreProjectId?: string
  ): Promise<ProjectRecord> {
    const service = await this.service();
    const [check] = await service.checkBindings(this.backendId, [project]);
    if (mode !== "move" && check.elsewhereSince)
      throw new ProjectDirectoryConflictError("该项目已绑定其他文件夹，请使用原工作区修改项目目录");
    if (restoreProjectId && restoreProjectId !== check.ownerId)
      throw new ProjectDirectoryConflictError("文件夹绑定已变化，请重新添加项目");
    if (check.ownerId === null || check.ownerId === project.projectId) return project;

    const localOwner = catalog.some((entry) => entry.projectId === check.ownerId);
    if (mode !== "new" || localOwner || check.registered || !/^project_[a-f0-9-]+$/.test(check.ownerId))
      throw new ProjectDirectoryConflictError("此文件夹已绑定其他项目，请选择其他文件夹");

    if (
      restoreProjectId ||
      (await legacyProjects(this.runtimeRoot)).get(project.projectDirectory) === check.ownerId
    )
      return { ...project, projectId: check.ownerId };
    const owner = (await service.projects()).find((entry) => entry.projectId === check.ownerId);
    if (!owner) throw new ProjectDirectoryConflictError();
    throw new ProjectDirectoryConflictError("此文件夹已绑定其他项目，请恢复原项目或选择其他文件夹", {
      projectId: owner.projectId,
      projectName: owner.projectName
    });
  }

  /** Repair pre-upgrade catalog entries before Tasks are published or runs resumed. */
  async recover(
    projects: ProjectRecord[],
    previousDirectories: (project: ProjectRecord, since: string) => Promise<string[]>,
    restore: (projectId: string, ownerId: string) => Promise<void>
  ): Promise<void> {
    const catalog = projects.filter(({ projectDirectory }) => {
      try {
        ledgerProjectDirectory(projectDirectory);
        return true;
      } catch (error) {
        if (!(error instanceof ProjectDataInvalidError)) throw error;
        console.error("[formicand] 跳过不支持的旧项目目录", { code: error.code });
        return false;
      }
    });
    const service = await this.service();
    const checks: ProjectBindingCheck[] = [];
    for (let start = 0; start < catalog.length; start += BINDING_CHECK_LIMIT)
      checks.push(
        ...(await service.checkBindings(this.backendId, catalog.slice(start, start + BINDING_CHECK_LIMIT)))
      );

    // A folder used by another local project identifies the old location of
    // its owner. An id merely bound elsewhere may belong to another workspace.
    const ids = new Set(projects.map((project) => project.projectId));
    const followers = new Map<string, number>();
    let legacy: Map<string, string> | undefined;
    for (const [i, project] of catalog.entries()) {
      const { ownerId, registered } = checks[i];
      if (!ownerId || ownerId === project.projectId) continue;
      if (ids.has(ownerId)) {
        followers.set(ownerId, i);
      } else if (!registered) {
        legacy ??= await legacyProjects(this.runtimeRoot);
        if (legacy.get(project.projectDirectory) === ownerId) await restore(project.projectId, ownerId);
      }
    }

    // Move the owner whose destination is free, then the project waiting for
    // its old folder. Cycles have no free destination and stay untouched.
    const free = catalog.flatMap((_, i) => (!checks[i].ownerId && checks[i].elsewhereSince ? [i] : []));
    for (const i of free) {
      const project = catalog[i];
      const { elsewhereSince } = checks[i];
      if (!elsewhereSince || project.updatedAt <= elsewhereSince) continue;
      const follower = followers.get(project.projectId);
      // A previous folder must still be bound to this id. If several moves
      // happened without an intervening ledger read the last one may not be it.
      const candidates =
        follower === undefined
          ? await previousDirectories(project, elsewhereSince)
          : [catalog[follower].projectDirectory];
      if (!candidates.length && !checks[i].ownerId) continue;
      try {
        let previous = candidates[0];
        if (candidates.length > 1) {
          const match = await this.matchPrevious(service, project.projectId, candidates);
          if (!match) continue;
          previous = match;
        }
        await this.bind(
          project,
          previous
            ? { kind: "move", previousDirectory: previous }
            : { kind: "repair", previousUpdatedAt: elsewhereSince }
        );
      } catch (error) {
        if (!(error instanceof ProjectDataError) || error.status !== 409) throw error;
        console.error("[formicand] 已保留变更过的项目绑定", { code: error.code });
        continue;
      }
      if (follower !== undefined) free.push(follower);
    }
  }
  private async matchPrevious(service: ProjectDataGateway, projectId: string, directories: string[]) {
    for (let start = 0; start < directories.length; start += BINDING_CHECK_LIMIT) {
      const targets = directories
        .slice(start, start + BINDING_CHECK_LIMIT)
        .map((projectDirectory) => ({ projectId, projectDirectory }));
      const checks = await service.checkBindings(this.backendId, targets);
      const match = checks.findIndex(({ ownerId }) => ownerId === projectId);
      if (match >= 0) return targets[match].projectDirectory;
    }
    return undefined;
  }
}
