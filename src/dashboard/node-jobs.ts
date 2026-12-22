import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TaskRecord } from "../domain/types.js";
import { RequestInputError } from "../kit/request-input-error.js";
import { HumanRequestStore, type HumanQuestion, type HumanRequest } from "../runtime/human.js";
import { latestMainReply } from "../runtime/main-message-edit.js";
import { clearSleep, readSleep } from "../runtime/main-sleep.js";
import { countOwedNotices } from "../runtime/owed-notices.js";
import { InboxStore } from "../runtime/scheduler.js";
import { SubagentQuestionStore } from "../runtime/subagent-questions.js";
import { listJobs, stopJobs } from "../tools/jobs.js";
import { publishTask, unarchiveOnMessage } from "./catalog-publication.js";
import { HttpError } from "./http.js";
import { answerHumanRequest, readHumanReply, type HumanAnswerPorts } from "./human-answer.js";
import type { MainCapacityService, MainCapacityWaiting } from "./main-capacity-service.js";
import { runCommand } from "./management-commands.js";
import { hasUnreadTurn } from "./resident-main.js";
import type { DashboardRoutePorts } from "./routes.js";
import { isMissingTask, type TaskLocation } from "./workspace-directory.js";

const JOB_ID = /^[a-z0-9-]{8,64}$/;
const MESSAGE_BYTES = 128 * 1024;
const REPLY_CHARS = 20_000;
/** How long a stop waits for the turn to end before it ends what the turn left running. */
const TURN_END_MS = 3_000;

/**
 * Where a job stands:
 * - `queued`: this computer already runs as many as it may; the job, or the
 *   message that goes on with it, starts by itself when its turn comes.
 * - `starting`: its conversation exists and Maestro has not taken it yet;
 *   sending the job again starts one whose start was cut short.
 * - `working`: Main, or work it is waiting for, is under way; also while it
 *   writes the answer after declaring the work finished.
 * - `asking`: a question waits for an answer; Main may go on with other parts.
 * - `done` / `failed`: the last turn ended with an answer, or could not go on.
 * - `stopped`: nothing is under way and nothing was concluded, because someone
 *   stopped, paused or closed it. A message starts it again, except that a
 *   pause is in the hands of the person at this computer.
 */
export type NodeJobState = "queued" | "starting" | "working" | "asking" | "done" | "failed" | "stopped";

export interface NodeJobQuestion {
  id: string;
  askedAt: string;
  /** It approves a change that takes a secret or an authorization: only the person at this computer may. */
  ownerOnly?: true;
  /** Answered together, one answer each. */
  parts: HumanQuestion[];
}

/** A job whose records cannot be read; the others are still listed. */
export interface UnreadableNodeJob {
  id: string;
  state: "unknown";
  error: string;
}

export interface NodeJob {
  id: string;
  projectId: string;
  title?: string;
  state: NodeJobState;
  /** Its place in line, from 1, while it is `queued`. */
  position?: number;
  updatedAt: string;
  error?: string;
  questions?: NodeJobQuestion[];
}

function questionView(request: HumanRequest): NodeJobQuestion {
  const { requestId, createdAt, proposal } = request;
  return {
    id: requestId,
    askedAt: createdAt,
    ...(proposal ? { ownerOnly: true as const } : {}),
    parts: (request.questions ?? [request]).map(
      ({ question, required, label, context, options, multiple, recommended }) =>
        // What a proposal would change is shown where it can be approved.
        proposal ? { question } : { question, required, label, context, options, multiple, recommended }
    )
  };
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim()) throw new RequestInputError(`${what}不能为空`);
  if (value.includes("\0")) throw new RequestInputError(`${what}包含不支持的二进制字符`);
  if (Buffer.byteLength(value, "utf8") > MESSAGE_BYTES) throw new RequestInputError(`${what}不能超过 128 KB`);
  return value.trim();
}

/**
 * Work a paired Queen sends this computer. Each job is one conversation in the
 * project she named, marked as hers; she can follow, answer and stop those and
 * no other. The conversation's id comes from the job's, so a job that arrives
 * twice is one conversation.
 */
export function createNodeJobs(
  ports: HumanAnswerPorts &
    Pick<
      DashboardRoutePorts,
      | "cancelTask"
      | "commands"
      | "computer"
      | "createProjectTask"
      | "interjectionTarget"
      | "launchMainRun"
      | "listProjects"
      | "mainTurnActive"
      | "queueInterjection"
      | "stopTask"
      | "subagents"
    > & {
      mainCapacity: Pick<MainCapacityService, "cancelTask" | "retry" | "waiting">;
      mainProcessRunning(taskId: string): boolean;
    }
) {
  const starting = new Map<string, Promise<void>>();

  function taskIdOf(id: unknown): string {
    if (typeof id !== "string" || !JOB_ID.test(id)) throw new RequestInputError("活的编号不合法");
    return `queen-${id}`;
  }

  async function find(id: string): Promise<TaskLocation | undefined> {
    let location: TaskLocation;
    try {
      location = await ports.locateTask(taskIdOf(id));
    } catch (error) {
      if (isMissingTask(error)) return undefined;
      throw error;
    }
    return location.task.dispatchedBy === "queen" ? location : undefined;
  }

  /** The job, once a start under way has come to its end. */
  async function settled(id: string): Promise<TaskLocation> {
    await Promise.allSettled([starting.get(id)]);
    return required(id);
  }

  async function required(id: string): Promise<TaskLocation> {
    const location = await find(id);
    if (!location) throw new HttpError(404, "这台电脑上没有这件活，会话可能已被删除", "job_missing");
    return location;
  }

  /** Work goes only into a project the person at this computer can see it in. */
  async function requireListed(projectId: string): Promise<void> {
    if (!(await ports.listProjects()).some((project) => project.projectId === projectId))
      throw new HttpError(404, "这台电脑的列表里没有这个项目，可能已被移除", "project_missing");
  }

  function requireNotPaused({ task }: TaskLocation): void {
    if (task.pause || task.status === "paused")
      throw new HttpError(409, "主人在那台电脑上暂停了这个会话，要先在那里继续", "job_paused");
  }

  function mainFiles({ workspaceRoot, task }: TaskLocation) {
    if (!task.activeRunId) return undefined;
    const directory = join(workspaceRoot, task.taskId, "runs", task.activeRunId, "agents", "main");
    return {
      runId: task.activeRunId,
      jobsDirectory: join(directory, "jobs"),
      inbox: new InboxStore(join(directory, "inbox-store.json"))
    };
  }

  /** Whether a conversation whose turn ended still expects something that will wake it. */
  async function awaitsWork(location: TaskLocation): Promise<boolean> {
    const { workspaceRoot, task } = location;
    const { taskId } = task;
    const main = mainFiles(location);
    if (!main) return false;
    return (
      (await listJobs({ directory: main.jobsDirectory })).some((job) => job.state === "running") ||
      (await countOwedNotices(workspaceRoot, taskId)) > 0 ||
      Boolean(await readSleep(workspaceRoot, taskId)) ||
      (await new SubagentQuestionStore(workspaceRoot).list(taskId, "pending")).length > 0 ||
      // A stopped turn leaves what it had picked up to the next one.
      (await hasUnreadTurn(main.inbox, task.completion?.signal !== "interrupted")) ||
      ((await ports.subagents?.unfinishedWork({ taskId, runId: main.runId })) ?? false)
    );
  }

  async function stateOf(
    location: TaskLocation,
    asking: boolean,
    waiting: MainCapacityWaiting | undefined
  ): Promise<NodeJobState> {
    const { status, taskId } = location.task;
    if (status === "paused" || status === "cancelled") return "stopped";
    if (waiting) return waiting.state;
    if (status === "failed") return "failed";
    if (status === "created") return "starting";
    if (asking) return "asking";
    // A finished Task may still be writing its answer.
    if (status === "running" || (await ports.mainTurnActive(taskId))) return "working";
    if (status === "completed") {
      // A message that reached Main as its turn ended opens the next one.
      const inbox = ports.mainProcessRunning(taskId) ? mainFiles(location)?.inbox : undefined;
      return inbox && (await hasUnreadTurn(inbox)) ? "working" : "done";
    }
    return (await awaitsWork(location)) ? "working" : "stopped";
  }

  async function view(id: string, location: TaskLocation): Promise<NodeJob> {
    const task: TaskRecord = location.task;
    const open = ["running", "waiting"].includes(task.status)
      ? await new HumanRequestStore(location.workspaceRoot).list(task.taskId, "pending", task.activeRunId)
      : [];
    const waiting = await ports.mainCapacity.waiting(task.taskId);
    const state = await stateOf(location, open.length > 0, waiting);
    const error = waiting?.lastError ?? task.lastError;
    return {
      id,
      projectId: location.projectId,
      ...(task.title ? { title: task.title } : {}),
      state,
      ...(state === "queued" ? { position: waiting?.position } : {}),
      updatedAt: task.updatedAt,
      ...(state === "failed" && error ? { error } : {}),
      ...(open.length ? { questions: open.map(questionView) } : {})
    };
  }

  /** Jobs by id; one whose conversation is gone is left out. */
  async function list(ids: string[]): Promise<Array<NodeJob | UnreadableNodeJob>> {
    ids.forEach(taskIdOf);
    const jobs = await Promise.all(
      ids.map(async (id) => {
        try {
          const location = await find(id);
          return location && (await view(id, location));
        } catch (error) {
          console.error(
            `[formicand] reading job ${id} failed: ${error instanceof Error ? error.message : String(error)}`
          );
          return { id, state: "unknown" as const, error: "这件活的记录读不出来，请到那台电脑上查看" };
        }
      })
    );
    return jobs.filter((job) => job !== undefined);
  }

  /** One job with what Main last said in answer to it. */
  async function read(id: string): Promise<NodeJob & { reply?: string }> {
    const location = await required(id);
    // Read after the state, so an answer that ends the job is not missed.
    const job = await view(id, location);
    const reply = await latestMainReply(location.workspaceRoot, location.task.taskId);
    return {
      ...job,
      ...(reply
        ? {
            reply:
              reply.length > REPLY_CHARS ? `${reply.slice(0, REPLY_CHARS)}\n\n（后面还有，已省略）` : reply
          }
        : {})
    };
  }

  /** Without a message, Main takes up the one this conversation was started with. */
  async function launch({ projectId, task: { taskId } }: TaskLocation, message?: string): Promise<void> {
    await requireListed(projectId);
    await ports.launchMainRun({
      taskId,
      ...(message === undefined ? { prompt: "", resume: true } : { prompt: message, body: message }),
      source: "composer",
      origin: "http",
      queueWhenFull: true
    });
  }

  async function begin(
    id: string,
    { taskId, projectId, title, message }: Record<"taskId" | "projectId" | "title" | "message", string>
  ): Promise<void> {
    if (!(await find(id))) {
      await requireListed(projectId);
      await ports.createProjectTask(taskId, projectId, {
        goal: message.slice(0, 4_000),
        title,
        dispatchedBy: "queen"
      });
    }
    const created = await ports.locateTask(taskId);
    if (created.projectId !== projectId) throw new HttpError(409, "这件活已经派到这台电脑的另一个项目里");
    if (created.task.status !== "created") {
      // The backend went away between accepting the message and handing it to Main.
      const inbox = ["running", "waiting"].includes(created.task.status) && mainFiles(created)?.inbox;
      if (inbox && !(await inbox.list("main")).length) await launch(created);
      return;
    }
    const waiting = await ports.mainCapacity.waiting(taskId);
    if (waiting) {
      if (waiting.state === "failed") await ports.mainCapacity.retry(waiting.requestId);
      return;
    }
    try {
      await launch(created, message);
    } catch (error) {
      // It never began: leave no empty conversation, so the refusal is the whole story.
      const { store, task } = await ports.locateTask(taskId);
      if (task.status === "created" && !task.activeRunId) await store.deleteTask(taskId);
      throw error;
    }
    await publishTask(ports.events, await ports.taskListItem(await ports.locateTask(taskId)));
  }

  /** Open a conversation for the job and start it; a job already here is left as it is. */
  async function start(input: Record<string, unknown>): Promise<NodeJob> {
    const taskId = taskIdOf(input.id);
    const id = input.id as string;
    const projectId = text(input.projectId, "项目");
    const title = text(input.title, "标题");
    if (title.length > 100 || /[\r\n]/.test(title)) throw new RequestInputError("标题需为 1–100 个字符");
    const message = text(input.message, "要做的事");
    // A repeat that arrives while the first is still starting waits for that one.
    let run = starting.get(id);
    if (!run) {
      run = begin(id, { taskId, projectId, title, message }).finally(() => starting.delete(id));
      starting.set(id, run);
    }
    await run;
    return view(id, await required(id));
  }

  /** Put a message into the turn under way; false when there is none it can reach. */
  async function interject(taskId: string, message: string): Promise<boolean> {
    if (!(await ports.mainTurnActive(taskId))) return false;
    const target = await ports.interjectionTarget(taskId);
    return (
      Boolean(target) && !("error" in (await ports.queueInterjection(taskId, target!, message, "steer")))
    );
  }

  /** Add to what was asked: into the turn under way, or as the next one. */
  async function message(id: string, input: Record<string, unknown>): Promise<NodeJob> {
    const location = await settled(id);
    const { taskId } = location.task;
    const said = text(input.message, "消息");
    requireNotPaused(location);
    await runCommand(ports.commands, {
      principalId: "queen",
      // The same message sent again, after its answer was lost, is not said twice.
      operationId: input.messageId,
      command: "node-jobs.message",
      content: { id, message: said },
      apply: async () => {
        const waiting = await ports.mainCapacity.waiting(taskId);
        if (waiting?.state === "failed")
          throw new HttpError(
            409,
            `上一次没能启动：${waiting.lastError ?? "原因不明"}。先停掉，再重新发`,
            "job_failed"
          );
        if (waiting) throw new HttpError(409, "这件活还在排队，等它开始后才能补充", "job_queued");
        if (!location.task.activeRunId)
          throw new HttpError(409, "这件活没有开始过，要重新派一件", "job_not_started");
        // The turn may end while this is on its way to it; then it starts the next one.
        if (!(await interject(taskId, said)))
          try {
            await launch(location, said);
          } catch (error) {
            // Main was on its way up, too early to be reached; by now it is.
            if (!(await interject(taskId, said))) throw error;
          }
        await unarchiveOnMessage(ports, taskId);
        return { status: 202, body: { id } };
      }
    });
    return view(id, await required(id));
  }

  async function answer(id: string, questionId: string, input: Record<string, unknown>): Promise<NodeJob> {
    const { workspaceRoot, task, projectId } = await settled(id);
    const asked = await new HumanRequestStore(workspaceRoot).list(task.taskId);
    const question = asked.find((request) => request.requestId === questionId);
    if (!question) throw new HttpError(404, "没有这个问题", "question_missing");
    if (question.proposal) throw new HttpError(403, "这一项要在那台电脑上由主人确认，不能代答", "owner_only");
    await requireListed(projectId);
    const sent = readHumanReply(question, undefined, input.answers).answer;
    const { request, resume } = await answerHumanRequest(ports, task.taskId, questionId, () =>
      Promise.resolve({ parts: input.answers })
    );
    // The first answer stands. The same one again only makes sure Main goes on.
    if (request.answer !== sent)
      throw new HttpError(409, `这个问题已经有人回答了：${request.answer ?? ""}`, "already_answered");
    if (resume.status === "error")
      throw new HttpError(
        409,
        `答案已经记下，但没能让它继续：${resume.error ?? "原因不明"}`,
        "resume_failed"
      );
    return view(id, await required(id));
  }

  /**
   * Stop what is under way or in line: the turn, what it handed off, its background
   * commands and a wake it set itself. Queen has no other way to end those.
   * A merge check already running in the backend goes to its end; until its
   * result is in, the job is still `working`.
   */
  async function stop(id: string): Promise<NodeJob> {
    const location = await settled(id);
    const { taskId } = location.task;
    requireNotPaused(location);
    const until = Date.now() + TURN_END_MS;
    // One the queue is just starting is let start, for the stop below to find.
    while (Date.now() < until && (await ports.mainCapacity.waiting(taskId))?.state === "starting")
      await delay(50);
    await ports.mainCapacity.cancelTask(taskId);
    if (!(await required(id)).task.activeRunId) {
      await ports.cancelTask(taskId);
      await publishTask(ports.events, await ports.taskListItem(await required(id)));
      return view(id, await required(id));
    }
    await ports.stopTask(taskId);
    // A turn still ending could start one more command or set one more wake.
    while (Date.now() < until && (await ports.mainTurnActive(taskId))) await delay(50);
    await clearSleep(location.workspaceRoot, taskId);
    const main = mainFiles(location);
    if (main) await stopJobs({ directory: main.jobsDirectory });
    ports.computer.finishTask(taskId);
    return view(id, await required(id));
  }

  return { list, read, start, message, answer, stop };
}

export type NodeJobs = ReturnType<typeof createNodeJobs>;
