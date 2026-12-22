import { join } from "node:path";
import type { TaskRecord } from "../domain/types.js";
import { RequestInputError } from "../kit/request-input-error.js";
import { HumanRequestStore, type HumanQuestion, type HumanRequest } from "../runtime/human.js";
import { latestMainReply } from "../runtime/main-message-edit.js";
import { readSleep } from "../runtime/main-sleep.js";
import { countOwedNotices } from "../runtime/owed-notices.js";
import { InboxStore } from "../runtime/scheduler.js";
import { SubagentQuestionStore } from "../runtime/subagent-questions.js";
import { listJobs } from "../tools/jobs.js";
import { publishTask, unarchiveOnMessage } from "./catalog-publication.js";
import { HttpError } from "./http.js";
import { answerHumanRequest, type HumanAnswerPorts } from "./human-answer.js";
import { runCommand } from "./management-commands.js";
import { hasQueuedTurn } from "./resident-main.js";
import type { DashboardRoutePorts } from "./routes.js";
import { isMissingTask, type TaskLocation } from "./workspace-directory.js";

const JOB_ID = /^[a-z0-9-]{8,64}$/;
const MESSAGE_BYTES = 128 * 1024;
const REPLY_CHARS = 20_000;

/**
 * Where a job stands:
 * - `starting`: its conversation exists and Main has not taken it yet; sending
 *   the job again starts one whose start was cut short.
 * - `working`: Main, or work it is waiting for, is under way.
 * - `asking`: a question waits for an answer; Main may go on with other parts.
 * - `done` / `failed`: the last turn ended with an answer, or could not go on.
 * - `stopped`: nothing is under way and nothing was concluded, because someone
 *   stopped, paused or closed it. A message starts it again.
 */
export type NodeJobState = "starting" | "working" | "asking" | "done" | "failed" | "stopped";

export interface NodeJobQuestion {
  id: string;
  askedAt: string;
  /** It approves a change that takes a secret or an authorization: only the person at this computer may. */
  ownerOnly?: true;
  /** Answered together, one answer each. */
  parts: HumanQuestion[];
}

export interface NodeJob {
  id: string;
  projectId: string;
  title?: string;
  state: NodeJobState;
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
      | "commands"
      | "createProjectTask"
      | "interjectionTarget"
      | "launchMainRun"
      | "mainTurnActive"
      | "queueInterjection"
      | "stopTask"
      | "subagents"
    >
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

  async function required(id: string): Promise<TaskLocation> {
    const location = await find(id);
    if (!location) throw new HttpError(404, "这台电脑上没有这件活，会话可能已被删除", "job_missing");
    return location;
  }

  /** Whether a conversation whose turn ended still expects something that will wake it. */
  async function awaitsWork({ workspaceRoot, task }: TaskLocation): Promise<boolean> {
    const { taskId, activeRunId: runId } = task;
    if (!runId) return false;
    const directory = join(workspaceRoot, taskId, "runs", runId, "agents", "main");
    return (
      (await listJobs({ directory: join(directory, "jobs") })).some((job) => job.state === "running") ||
      (await countOwedNotices(workspaceRoot, taskId)) > 0 ||
      // eslint-disable-next-line no-restricted-syntax -- 与会话详情一致：停泊记录损坏按未停泊处理，不能让这台电脑上的其他活也查不到
      Boolean(await readSleep(workspaceRoot, taskId).catch(() => undefined)) ||
      (await new SubagentQuestionStore(workspaceRoot).list(taskId, "pending")).length > 0 ||
      (await hasQueuedTurn(new InboxStore(join(directory, "inbox-store.json")))) ||
      ((await ports.subagents?.unfinishedWork({ taskId, runId })) ?? false)
    );
  }

  async function stateOf(location: TaskLocation, asking: boolean): Promise<NodeJobState> {
    const { status, taskId } = location.task;
    if (status === "completed") return "done";
    if (status === "failed") return "failed";
    if (status === "paused" || status === "cancelled") return "stopped";
    if (status === "created") return "starting";
    if (asking) return "asking";
    if (status === "running" || (await ports.mainTurnActive(taskId)) || (await awaitsWork(location)))
      return "working";
    return "stopped";
  }

  async function view(id: string, location: TaskLocation): Promise<NodeJob> {
    const task: TaskRecord = location.task;
    const open = ["running", "waiting"].includes(task.status)
      ? await new HumanRequestStore(location.workspaceRoot).list(task.taskId, "pending", task.activeRunId)
      : [];
    const state = await stateOf(location, open.length > 0);
    return {
      id,
      projectId: location.projectId,
      ...(task.title ? { title: task.title } : {}),
      state,
      updatedAt: task.updatedAt,
      ...(state === "failed" && task.lastError ? { error: task.lastError } : {}),
      ...(open.length ? { questions: open.map(questionView) } : {})
    };
  }

  /** Jobs by id; one whose conversation is gone is left out. */
  async function list(ids: string[]): Promise<NodeJob[]> {
    const jobs = await Promise.all(
      ids.map(async (id) => {
        const location = await find(id);
        return location && view(id, location);
      })
    );
    return jobs.filter((job) => job !== undefined);
  }

  /** One job with what Main last said in answer to it. */
  async function read(id: string): Promise<NodeJob & { reply?: string }> {
    const location = await required(id);
    const reply = await latestMainReply(location.workspaceRoot, location.task.taskId);
    return {
      ...(await view(id, location)),
      ...(reply
        ? {
            reply:
              reply.length > REPLY_CHARS ? `${reply.slice(0, REPLY_CHARS)}\n\n（后面还有，已省略）` : reply
          }
        : {})
    };
  }

  async function launch(taskId: string, message: string): Promise<void> {
    await ports.launchMainRun({
      taskId,
      prompt: message,
      body: message,
      source: "composer",
      origin: "http",
      queueWhenFull: true
    });
  }

  async function begin(
    id: string,
    { taskId, projectId, title, message }: Record<"taskId" | "projectId" | "title" | "message", string>
  ): Promise<void> {
    if (!(await find(id)))
      await ports.createProjectTask(taskId, projectId, {
        goal: message.slice(0, 4_000),
        title,
        dispatchedBy: "queen"
      });
    const created = await ports.locateTask(taskId);
    if (created.projectId !== projectId) throw new HttpError(409, "这件活已经派到这台电脑的另一个项目里");
    if (created.task.status !== "created") return;
    try {
      await launch(taskId, message);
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

  /** Add to what was asked: into the turn under way, or as the next one. */
  async function message(id: string, input: Record<string, unknown>): Promise<NodeJob> {
    const { taskId } = (await required(id)).task;
    const said = text(input.message, "消息");
    await runCommand(ports.commands, {
      principalId: "queen",
      // The same message sent again, after its answer was lost, is not said twice.
      operationId: input.messageId,
      command: "node-jobs.message",
      content: { id, message: said },
      apply: async () => {
        const target = (await ports.mainTurnActive(taskId))
          ? await ports.interjectionTarget(taskId)
          : undefined;
        // The turn may end while this is on its way to it; then it starts the next one.
        const late = !target || (await ports.queueInterjection(taskId, target, said, "steer")).error;
        if (late) await launch(taskId, said);
        await unarchiveOnMessage(ports, taskId);
        return { status: 202, body: { id } };
      }
    });
    return view(id, await required(id));
  }

  async function answer(id: string, questionId: string, input: Record<string, unknown>): Promise<NodeJob> {
    const { workspaceRoot, task } = await required(id);
    const asked = await new HumanRequestStore(workspaceRoot).list(task.taskId);
    const question = asked.find((request) => request.requestId === questionId);
    if (!question) throw new HttpError(404, "没有这个问题", "question_missing");
    if (question.proposal) throw new HttpError(403, "这一项要在那台电脑上由主人确认，不能代答", "owner_only");
    await answerHumanRequest(ports, task.taskId, questionId, () => Promise.resolve({ parts: input.answers }));
    return view(id, await required(id));
  }

  /** Stop what is under way. A job already at rest stays as it is. */
  async function stop(id: string): Promise<NodeJob> {
    await ports.stopTask((await required(id)).task.taskId);
    return view(id, await required(id));
  }

  return { list, read, start, message, answer, stop };
}

export type NodeJobs = ReturnType<typeof createNodeJobs>;
