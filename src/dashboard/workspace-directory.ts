import { RequestInputError } from "../kit/request-input-error.js";
import { mkdir } from "node:fs/promises";
import { recoverMessageEditTransaction } from "../runtime/main-message-edit-transaction.js";
import { readTaskActivity, type TaskActivityMetrics } from "../runtime/activity-metrics.js";
import { HumanRequestStore } from "../runtime/human.js";
import { withFileLock } from "../storage/file-lock.js";
export interface TaskListItem {
  taskId: string;
  status: string;
  goal?: string;
  /** Queen sent this work to this computer. */
  dispatchedBy?: "queen";
  browserSession?: TaskMetadata["browserSession"];
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  model?: string;
  constraints?: string[];
  successCriteria?: string[];
  activeRunId?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  version: number;
  workspaceRoot: string;
  storageRoot: string;
  projectId: string | null;
  projectName: string;
  projectDirectory: string;
  /** Sampled activity of Main and its Subagents; absent when nothing ran in the retained window. */
  activity?: TaskActivityMetrics;
  /** Main stopped on a question for the user; the sidebar marks this session until answered. */
  pendingQuestion?: true;
}

export interface ProjectListItem {
  projectId: string;
  projectName: string;
  workspaceRoot: string;
  projectDirectory: string;
  createdAt: string;
  updatedAt: string;
  removedAt?: string;
  tasks: TaskListItem[];
}

export interface TaskLocation {
  projectRemovedAt?: string;
  workspaceRoot: string;
  store: LocalWorkspaceStore;
  task: Awaited<ReturnType<LocalWorkspaceStore["readTask"]>>;
  projectId: string;
  projectName: string;
  projectDirectory: string;
}

import { dirname, join, resolve } from "node:path";
import type { ProjectBindings } from "../workspace/project-bindings.js";
import { TemporaryWorkspaceStore } from "../workspace/temporary-workspaces.js";
import { LocalWorkspaceStore, TaskNotFound } from "../workspace/workspace-store.js";
import {
  ProjectCatalog,
  ProjectCatalogError,
  readProject,
  type ProjectRecord
} from "../workspace/project-catalog.js";
import type { TaskMetadata } from "../workspace/workspace-store.js";

/** No registered workspace holds this Task. */
export class UnknownTaskError extends RequestInputError {}

/** The Task's project record is gone, so the Task cannot be placed anywhere. */
export class TaskProjectMissingError extends ProjectCatalogError {
  constructor() {
    super("找不到会话所属项目", 404);
  }
}

/** A Task lookup failed because the Task, or the project it belongs to, no longer exists. */
export function isMissingTask(error: unknown): boolean {
  return error instanceof UnknownTaskError || error instanceof TaskProjectMissingError;
}

/** Owns the workspace catalog and cross-workspace lookup, independently of HTTP/Run state. */
export function createWorkspaceDirectory(
  workspaceRoot: string,
  globalIndexPath: string,
  runtimeValue: (name: "FORMICAND_MODEL") => string | undefined,
  ownsMainProcess?: (root: string, taskId: string, runId: string) => boolean,
  bindings?: ProjectBindings
) {
  const temporaryWorkspaces = new TemporaryWorkspaceStore(dirname(globalIndexPath));
  // Projects live in the local index of the storage root that holds their conversations.
  const projectCatalog = new ProjectCatalog(workspaceRoot, bindings);
  const catalogReady = mkdir(workspaceRoot, { recursive: true });

  /**
   * Projects being deleted. Work may not start in one, nor queue behind the
   * deletion while holding the catalog lock every project shares.
   */
  const deleting = new Set<string>();
  function refuseDeleting(projectId: string) {
    if (deleting.has(projectId)) throw new ProjectCatalogError("项目正在删除", 409);
  }

  /** One storage root holds every conversation of this backend. */
  async function knownWorkspaceRoots(): Promise<string[]> {
    await catalogReady;
    return [workspaceRoot];
  }

  async function listGlobalProjects(): Promise<{ tasks: TaskListItem[]; projects: ProjectListItem[] }> {
    const roots = await knownWorkspaceRoots();
    const locations = await storedTasks(roots, { skipUnreadable: true });
    const records = await projectCatalog.list();
    const grouped = new Map(
      records.map((project) => [
        project.projectId,
        { ...project, workspaceRoot: project.projectDirectory, tasks: [] as TaskListItem[] }
      ])
    );
    const temporaryTasks = await Promise.all(
      locations
        .filter((location) => location.task.temporaryWorkspaceRoot)
        .map((location) =>
          taskListItem({
            ...location,
            projectId: "",
            projectName: "",
            projectDirectory: location.task.temporaryWorkspaceRoot!
          })
        )
    );
    const assigned = await Promise.all(
      locations
        .filter((location) => !location.task.temporaryWorkspaceRoot)
        .map(async (location) => {
          const project = resolveProject(location.task, records);
          if (!project) return undefined;
          return {
            project,
            task: await taskListItem({
              ...location,
              projectId: project.projectId,
              projectName: project.projectName,
              projectDirectory: project.projectDirectory
            })
          };
        })
    );
    for (const entry of assigned) {
      if (!entry) continue;
      grouped.get(entry.project.projectId)!.tasks.push(entry.task);
    }
    const projects = [...grouped.values()]
      // A removed project and its conversations leave the list; nothing on disk is deleted.
      // Keep projects in their stable catalog order so active conversations never jump projects around.
      .filter((project) => !project.removedAt);
    for (const project of projects) project.tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const tasks = [...temporaryTasks, ...projects.flatMap((project) => project.tasks)].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
    return { tasks, projects };
  }

  /**
   * Every Task in the given roots. The sidebar skips a root whose index cannot
   * be read and names it; project archive and delete must see every Task, so
   * for them the failure stands.
   */
  async function storedTasks(roots?: string[], { skipUnreadable = false } = {}) {
    const locations: Array<{
      workspaceRoot: string;
      store: LocalWorkspaceStore;
      task: TaskLocation["task"];
    }> = [];
    for (const root of roots ?? (await knownWorkspaceRoots())) {
      const store = new LocalWorkspaceStore(root);
      // A root whose folder is gone lists nothing by itself.
      const tasks = await store.listTasks().catch((error: unknown) => {
        if (!skipUnreadable) throw error;
        console.error(
          `[formicand] 工作区 ${root} 的会话列表无法读取，本次略过：${error instanceof Error ? error.message : String(error)}`
        );
        return [];
      });
      for (let task of tasks) {
        if (await recoverMessageEditTransaction(root, task.taskId, ownsMainProcess))
          task = await store.readTask(task.taskId);
        locations.push({ workspaceRoot: root, store, task });
      }
    }
    return locations;
  }
  async function projectTaskIds(projectId: string): Promise<string[]> {
    return (await storedTasks())
      .filter(({ task }) => !task.temporaryWorkspaceRoot && task.projectId === projectId)
      .map(({ task }) => task.taskId);
  }
  function resolveProject(task: TaskLocation["task"], records: ProjectRecord[]): ProjectRecord | undefined {
    return records.find((record) => record.projectId === task.projectId);
  }

  async function globalTaskPayload(): Promise<{
    workspaceRoot: string;
    currentWorkspaceRoot: string;
    model: string | undefined;
    tasks: TaskListItem[];
    projects: ProjectListItem[];
  }> {
    const grouped = await listGlobalProjects();
    return {
      workspaceRoot,
      currentWorkspaceRoot: workspaceRoot,
      model: runtimeValue("FORMICAND_MODEL"),
      ...grouped
    };
  }

  async function locateTask(taskId: string): Promise<TaskLocation> {
    for (const root of await knownWorkspaceRoots()) {
      const taskStore = new LocalWorkspaceStore(root);
      await recoverMessageEditTransaction(root, taskId, ownsMainProcess);
      try {
        const task = await taskStore.readTask(taskId);
        if (task.temporaryWorkspaceRoot)
          return {
            workspaceRoot: root,
            store: taskStore,
            task,
            projectId: "",
            projectName: "",
            projectDirectory: task.temporaryWorkspaceRoot
          };
        const project = task.projectId ? await readProject(root, task.projectId) : undefined;
        if (!project) throw new TaskProjectMissingError();
        return {
          ...(project.removedAt ? { projectRemovedAt: project.removedAt } : {}),
          workspaceRoot: root,
          store: taskStore,
          task,
          projectId: project.projectId,
          projectName: project.projectName,
          projectDirectory: project.projectDirectory
        };
        // A Task may belong to another registered workspace root.
      } catch (error) {
        if (!(error instanceof TaskNotFound)) throw error;
      }
    }
    throw new UnknownTaskError(`unknown task: ${taskId}`);
  }

  async function taskListItem(location: TaskLocation): Promise<TaskListItem> {
    const activity = await readTaskActivity({
      storageRoot: location.workspaceRoot,
      task: location.task
    });
    // Only a Task that can still be waiting on a person is checked, so the
    // catalog does not read a request directory for every archived session.
    const pendingQuestion =
      ["running", "waiting"].includes(location.task.status) &&
      (
        await new HumanRequestStore(location.workspaceRoot).list(
          location.task.taskId,
          "pending",
          location.task.activeRunId
        )
      ).length > 0;
    return {
      ...location.task,
      workspaceRoot: location.projectDirectory,
      storageRoot: location.workspaceRoot,
      projectId: location.task.temporaryWorkspaceRoot ? null : location.projectId,
      projectName: location.projectName,
      projectDirectory: location.projectDirectory,
      ...(activity ? { activity } : {}),
      ...(pendingQuestion ? { pendingQuestion: true as const } : {})
    };
  }

  async function persistProjectTask(taskId: string, projectId: string, metadata: TaskMetadata) {
    await catalogReady;
    await withFileLock(join(dirname(globalIndexPath), "task-creation.lock"), () =>
      projectCatalog.withProjectLock(projectId, async () => {
        refuseDeleting(projectId);
        for (const root of await knownWorkspaceRoots()) {
          const existing = await new LocalWorkspaceStore(root).readTask(taskId).catch((error: unknown) => {
            if (error instanceof TaskNotFound) return undefined;
            throw error;
          });
          if (existing) throw new ProjectCatalogError("会话 ID 已存在，请创建新的会话", 409);
        }
        await new LocalWorkspaceStore(workspaceRoot).createNewTask(taskId, { ...metadata, projectId });
      })
    );
  }

  return {
    knownWorkspaceRoots,
    createTemporaryWorkspace: () => temporaryWorkspaces.create(workspaceRoot),
    async createTemporaryTask(taskId: string, metadata: TaskMetadata, existingRoot?: unknown) {
      await catalogReady;
      return withFileLock(join(dirname(globalIndexPath), "task-creation.lock"), async () => {
        for (const root of await knownWorkspaceRoots()) {
          const existing = await new LocalWorkspaceStore(root).readTask(taskId).catch((error: unknown) => {
            if (error instanceof TaskNotFound) return undefined;
            throw error;
          });
          if (existing) throw new ProjectCatalogError("会话 ID 已存在", 409);
        }
        let root: string;
        if (existingRoot !== undefined) {
          if (typeof existingRoot !== "string" || !(await temporaryWorkspaces.roots()).includes(existingRoot))
            throw new ProjectCatalogError("临时工作区不存在", 400);
          root = existingRoot;
        } else root = (await temporaryWorkspaces.create(workspaceRoot)).root;
        await new LocalWorkspaceStore(workspaceRoot).createTask(taskId, {
          ...metadata,
          temporaryWorkspaceRoot: root,
          projectDirectory: root
        });
        return taskListItem(await locateTask(taskId));
      });
    },
    async projectForRoot(root: string) {
      await catalogReady;
      // Hidden migration remnants cannot be resurrected by opening another
      // unassigned editor in the same internal/test directory.
      const project = (await listGlobalProjects()).projects.find(
        (entry) => resolve(entry.projectDirectory) === resolve(root)
      );
      return project
        ? {
            projectId: project.projectId,
            projectName: project.projectName,
            projectDirectory: project.projectDirectory
          }
        : null;
    },
    /** The projects in the sidebar, without their conversations. */
    async listProjects() {
      await catalogReady;
      return (await projectCatalog.list()).filter(
        (project) => !project.removedAt && !deleting.has(project.projectId)
      );
    },
    async projectForId(projectId: string) {
      await catalogReady;
      return (await projectCatalog.list()).find((entry) => entry.projectId === projectId) ?? null;
    },
    locateTask,
    taskListItem,
    globalTaskPayload,
    /** One project's conversations, for the session list's lazy compatibility map. */
    async projectTasks(projectId: string): Promise<TaskListItem[]> {
      await catalogReady;
      const project = (await listGlobalProjects()).projects.find((entry) => entry.projectId === projectId);
      return project?.tasks ?? [];
    },
    projectCatalog,
    async createProject(input: {
      projectName: unknown;
      projectDirectory: unknown;
      projectId?: unknown;
      restoreProjectId?: unknown;
    }) {
      await catalogReady;
      const project = await projectCatalog.create(
        { projectName: input.projectName, projectDirectory: input.projectDirectory },
        { projectId: input.projectId, restoreProjectId: input.restoreProjectId }
      );
      // A restored project brings back the conversations it had when it was removed.
      const tasks =
        (await listGlobalProjects()).projects.find((entry) => entry.projectId === project.projectId)?.tasks ??
        [];
      return { ...project, workspaceRoot: project.projectDirectory, tasks };
    },
    /** Archive an idle project: it leaves the list; its folder and conversations stay on disk. */
    async archiveProject(
      projectId: string,
      guard: <T>(taskIds: string[], action: () => Promise<T>) => Promise<T>
    ) {
      await catalogReady;
      let taskIds: string[] = [];
      const project = await projectCatalog.archive(projectId, async (previous, commit) => {
        refuseDeleting(previous.projectId);
        taskIds = await projectTaskIds(previous.projectId);
        return guard(taskIds, commit);
      });
      return { projectId: project.projectId, removedAt: project.removedAt!, taskIds };
    },
    /** Every conversation of a project, archived ones included. */
    projectTaskIds,
    /**
     * Delete an idle project and every conversation in it. `purge` removes the
     * project's other data while its conversations are held idle; the
     * conversations go next and the project's record last, so a failure leaves
     * the project listed for another try. The project folder is never touched.
     *
     * The catalog lock, which every project shares, is taken only briefly and
     * never while holding a conversation's queue, the order every start uses:
     * once to mark the project as being deleted and list its conversations,
     * and again to drop its record. The slow removals run between, under the
     * conversations' own queues, while starts in the project are refused.
     * The mark lives in this backend's process, the one that serves the
     * storage root.
     */
    async deleteProject(
      projectId: string,
      guard: <T>(taskIds: string[], action: () => Promise<T>) => Promise<T>,
      purge: (project: ProjectRecord, taskIds: string[]) => Promise<void>
    ): Promise<{ projectId: string; taskIds: string[] }> {
      await catalogReady;
      const taskIds = await projectCatalog.withProjectLock(projectId, async () => {
        refuseDeleting(projectId);
        const ids = await projectTaskIds(projectId);
        deleting.add(projectId);
        return ids;
      });
      try {
        await guard(taskIds, async () => {
          await purge(await projectCatalog.get(projectId), taskIds);
          const store = new LocalWorkspaceStore(workspaceRoot);
          for (const taskId of taskIds) await store.deleteTask(taskId);
        });
        await projectCatalog.delete(projectId, async (_project, commit) => {
          // A conversation another process started in the project meanwhile is
          // not covered by this deletion; refuse rather than orphan it.
          if ((await projectTaskIds(projectId)).length)
            throw new ProjectCatalogError("删除期间项目里有新会话，请再删除一次", 409);
          await commit();
        });
      } finally {
        deleting.delete(projectId);
      }
      return { projectId, taskIds };
    },
    persistProjectTask,
    async moveBrowserTask(
      taskId: string,
      projectId: string,
      guard: <T>(taskIds: string[], action: () => Promise<T>) => Promise<T>
    ) {
      await catalogReady;
      // Use the same lock order as a project directory change. Retire an idle Main
      // before switching its cwd and keep all history and uploads in the Task root.
      return projectCatalog.withProjectLock(projectId, async (project) => {
        if (project.removedAt) throw new ProjectCatalogError("找不到项目，请刷新项目列表", 404);
        refuseDeleting(projectId);
        const current = await locateTask(taskId);
        if (!current.task.browserSession || !current.task.temporaryWorkspaceRoot)
          throw new ProjectCatalogError("只能移动尚未加入项目的浏览器会话", 409);
        return guard([taskId], async () => {
          const { task, store } = await locateTask(taskId);
          if (!task.temporaryWorkspaceRoot || task.archived)
            throw new ProjectCatalogError("会话已移动或归档，请刷新列表", 409);
          await store.updateTask(taskId, {
            projectId,
            temporaryWorkspaceRoot: undefined,
            projectDirectory: undefined,
            pinned: false
          });
          return taskListItem(await locateTask(taskId));
        });
      });
    },
    async createProjectTask(taskId: string, projectId: string, metadata: TaskMetadata) {
      await persistProjectTask(taskId, projectId, metadata);
      return taskListItem(await locateTask(taskId));
    },
    async updateProject(
      projectId: string,
      input: { projectName?: unknown; projectDirectory?: unknown },
      guard: <T>(taskIds: string[], action: () => Promise<T>) => Promise<T>
    ) {
      await catalogReady;
      const project = await projectCatalog.update(projectId, input, async (previous, _next, commit) => {
        refuseDeleting(previous.projectId);
        return guard(await projectTaskIds(previous.projectId), commit);
      });
      return {
        ...project,
        workspaceRoot: project.projectDirectory,
        tasks:
          (await listGlobalProjects()).projects.find((record) => record.projectId === projectId)?.tasks ?? []
      };
    },
    /** Every stored conversation, those of removed projects included. */
    async storedConversations() {
      const [locations, records] = await Promise.all([
        storedTasks(undefined, { skipUnreadable: true }),
        projectCatalog.list()
      ]);
      return locations.map(({ task }) => ({
        task,
        projectName: task.temporaryWorkspaceRoot ? undefined : resolveProject(task, records)?.projectName
      }));
    },
    async withTaskProjectLock<T>(taskId: string, action: () => Promise<T>): Promise<T> {
      const location = await locateTask(taskId);
      return location.task.temporaryWorkspaceRoot
        ? action()
        : projectCatalog.withProjectLock(location.projectId, (project) => {
            refuseDeleting(location.projectId);
            if (location.task.browserSession && project.removedAt)
              throw new ProjectCatalogError("找不到项目，请刷新项目列表", 404);
            return action();
          });
    },
    get root() {
      return workspaceRoot;
    }
  };
}
