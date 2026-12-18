import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { reportFinishedJobs } from "../../dist/src/runtime/job-notices.js";
import { InboxStore } from "../../dist/src/runtime/scheduler.js";
import { LocalWorkspaceStore } from "../../dist/src/workspace/workspace-store.js";
import { errorMessage, type RuntimeToolResult } from "./helpers.ts";

/** How often a Main looks at jobs it did not start itself while any still runs. */
const JOB_WATCH_MS = 2_000;

/** Local job tools and their durable completion notifications for one Main Run. */
export function createMainJobs(
  workspaceRoot: string,
  taskId: string,
  mainRunId: string,
  taskWorkspace: string,
  projectDirectory: string
) {
  // Main's own jobs, kept beside its Run rather than in the Subagent tree so
  // one Task's long commands stay separable from its delegations'.
  const jobsDirectory = join(taskWorkspace, "runs", mainRunId, "agents", "main", "jobs");
  const currentCapabilities = async () =>
    new LocalWorkspaceStore(workspaceRoot)
      .readTask(taskId)
      .then((task) => task.capabilities)
      // eslint-disable-next-line no-restricted-syntax -- 任务记录缺失时按没有能力授予处理，长任务工具因此保持禁用
      .catch(() => undefined);
  // Read per call for the same reason as the guard: a grant made mid-session
  // has to work on the next call, not the next process.
  const refuseWithoutLongRunning = async (tool: string): Promise<RuntimeToolResult | undefined> => {
    if ((await currentCapabilities())?.longRunning === true) return undefined;
    const payload = {
      ok: false,
      reason: "capability_required",
      note: `${tool} needs the longRunning capability. Ask the user with askhuman whether this work runs for minutes or hours, then record it with grant_capabilities. Short commands do not need it — use bash.`
    };
    return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload, isError: true };
  };
  // spawn reports a missing cwd as ENOENT on the shell itself, which reads as
  // "no /bin/sh" and sends the model looking in the wrong place. Main's work
  // directory may not exist yet on the first job of a fresh Task.
  const jobCwd = async () => {
    const directory =
      (await currentCapabilities())?.projectWrite === true
        ? projectDirectory
        : join(taskWorkspace, "agents", "main", "work");
    // eslint-disable-next-line no-restricted-syntax -- 创建 work 目录是尽力而为，失败时由 spawn 返回真实错误，不在这里中断工具调用
    await mkdir(directory, { recursive: true }).catch(() => {});
    return directory;
  };
  const mainInbox = new InboxStore(
    join(taskWorkspace, "runs", mainRunId, "agents", "main", "inbox-store.json")
  );
  const reported = new Set<string>();
  let watch: NodeJS.Timeout | undefined;
  // A check that keeps failing the same way is logged once.
  let lastFailure: string | undefined;
  const logFailure = (error: unknown) => {
    const message = errorMessage(error);
    if (message === lastFailure) return;
    lastFailure = message;
    console.error(`[Formicand] Reporting finished background jobs failed: ${message}`);
  };

  /**
   * Count running jobs and queue a wake for any that ended since the last check.
   *
   * Main is told the moment a job it started ends (`jobExited`). A job a
   * previous Main of this Run started has no exit handler here, so while any
   * job runs this process also looks every few seconds; a job that ended
   * between two processes is found on the first look.
   */
  const pollJobs = async (): Promise<number> => {
    const { running } = await reportFinishedJobs({ jobsDirectory, inbox: mainInbox, reported });
    lastFailure = undefined;
    if (running && !watch) {
      watch = setInterval(() => void pollJobs().catch(logFailure), JOB_WATCH_MS);
      watch.unref();
    } else if (!running && watch) stopWatching();
    return running;
  };
  const jobExited = () => void pollJobs().catch(logFailure);
  const stopWatching = () => {
    clearInterval(watch);
    watch = undefined;
  };
  return { jobsDirectory, jobCwd, pollJobs, jobExited, stopWatching, refuseWithoutLongRunning };
}
