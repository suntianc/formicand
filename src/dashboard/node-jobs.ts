import { setTimeout as delay } from "node:timers/promises";
import type { MainCapacityQueueEntry } from "../domain/main-capacity.js";
import type { TaskRecord } from "../domain/types.js";
import { RequestInputError } from "../kit/request-input-error.js";
import { HumanRequestStore, type HumanQuestion, type HumanRequest } from "../runtime/human.js";
import { lastEndingReply, latestMainReply } from "../runtime/main-message-edit.js";
import { clearSleep } from "../runtime/main-sleep.js";
import { stopJobs } from "../tools/jobs.js";
import { awaitsWork, mainFiles } from "./awaited-work.js";
import { publishTask, unarchiveOnMessage } from "./catalog-publication.js";
import { HttpError } from "./http.js";
import { answerHumanRequest, readHumanReply, type HumanAnswerPorts } from "./human-answer.js";
import {
  transientDispatchFailure,
  type MainCapacityService,
  type MainCapacityWaiting
} from "./main-capacity-service.js";
import { runCommand } from "./management-commands.js";
import { createJobBoard, type JobBoard, type JobRecord, type Resident } from "./node-job-board.js";
import { hasUnreadTurn } from "./resident-main.js";
import type { DashboardRoutePorts } from "./routes.js";
import { isMissingTask, type TaskLocation } from "./workspace-directory.js";

const JOB_ID = /^[a-z0-9][a-z0-9-]{6,62}[a-z0-9]$/;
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
  /** The conversation it is in, once one has taken it up. */
  taskId?: string;
  state: NodeJobState;
  /** Its place in line, from 1, while it is `queued`. */
  position?: number;
  updatedAt: string;
  /** The id of what was last said in it, once something was. */
  messageId?: string;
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

/** The id of a job's place in line, and of the conversation opened for it if one is. */
const requestOf = (id: string) => `queen-${id}`;
const NEW_JOB = /^queen-(.+)$/;

const goalOf = (prompt: string) => prompt.slice(0, 4_000);

/** Named by its place in line until a conversation is chosen. */
const unplaced = (id: string) => ({ taskId: requestOf(id), sessionId: requestOf(id) });

/** Its first Run. */
const runOf = (id: string) => `main-${id}`;

/** Tells the model that what the history leaves open is not its to finish. */
const MOVED_ON =
  "[Formicand] This conversation goes on with new jobs. Whatever the ones above left open is carried on in a conversation of its own, with its checkout, its questions and what follows: leave that alone here. What they finished can be built on.";

/** A job as it stands here: in line, or in the conversation that took it up. */
interface FoundJob {
  record: JobRecord;
  waiting?: MainCapacityWaiting;
  location?: TaskLocation;
}

/**
 * Work a paired Queen sends this computer, marked as hers; she can follow,
 * answer and stop that and nothing else.
 *
 * A resident Maestro takes one new job after another in the same conversation.
 * A job that is not over when the next one comes, because it asked something,
 * was stopped or left changes to merge, keeps the conversation, and the
 * resident goes on in a copy. A job that was over gets a copy up to its end
 * when something more is said about it. So each job that goes on has a
 * conversation where nothing else has happened since.
 *
 * New jobs start in resident slots; whatever goes on with one takes a
 * continuation slot, so neither holds up the other.
 */
export function createNodeJobs(
  ports: HumanAnswerPorts &
    Pick<
      DashboardRoutePorts,
      | "cancelTask"
      | "commands"
      | "computer"
      | "createProjectTask"
      | "forkConversation"
      | "interjectionTarget"
      | "launchMainRun"
      | "listProjects"
      | "mainTurnActive"
      | "queueInterjection"
      | "stopTask"
      | "subagents"
    > & {
      /** Where the jobs are written down. */
      path: string;
      mainCapacity: Pick<
        MainCapacityService,
        | "assign"
        | "cancelProject"
        | "cancelRequest"
        | "release"
        | "residentTasks"
        | "retry"
        | "submit"
        | "waiting"
        | "waitingFor"
      >;
      closeIdleMain(taskId: string): Promise<boolean>;
      mainProcessRunning(taskId: string): boolean;
      /** Whether a conversation still has changes that were neither merged nor given up. */
      openWork(taskId: string): Promise<boolean>;
    }
) {
  const board = createJobBoard(ports.path);
  const starting = new Map<string, Promise<void>>();
  /** Why a job that is being sent could not start, for the answer to that. */
  const refusals = new Map<string, unknown>();
  /** Conversations being stopped: no new job goes there meanwhile. */
  const stopping = new Set<string>();

  function jobId(id: unknown): string {
    if (typeof id !== "string" || !JOB_ID.test(id)) throw new RequestInputError("活的编号不合法");
    return id;
  }

  async function conversation(taskId: string): Promise<TaskLocation | undefined> {
    try {
      return await ports.locateTask(taskId);
    } catch (error) {
      if (isMissingTask(error)) return undefined;
      throw error;
    }
  }

  /** What more was said in a conversation and waits; a new job that is to go there is not part of it yet. */
  async function saidInLine(taskId: string): Promise<MainCapacityWaiting | undefined> {
    const waiting = await ports.mainCapacity.waiting(taskId);
    return waiting && NEW_JOB.test(waiting.requestId) ? undefined : waiting;
  }

  async function find(id: string): Promise<FoundJob | undefined> {
    // Asked first: a job leaves the line only once it is written down where it went.
    const waiting = await ports.mainCapacity.waitingFor(requestOf(jobId(id)));
    const record = await board.job(id);
    if (!record) return undefined;
    if (waiting || !record.taskId) return { record, waiting };
    const location = await conversation(record.taskId);
    return location && { record, location };
  }

  /** The job, once a start under way has come to its end. */
  async function settled(id: string): Promise<FoundJob> {
    await Promise.allSettled([starting.get(id)]);
    return required(id);
  }

  async function required(id: string): Promise<FoundJob> {
    const job = await find(id);
    if (!job) throw new HttpError(404, "这台电脑上没有这件活，会话可能已被删除", "job_missing");
    return job;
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

  async function publish(taskId: string): Promise<void> {
    await publishTask(ports.events, await ports.taskListItem(await ports.locateTask(taskId)));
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
    return (await awaitsWork(location, ports.subagents)) ? "working" : "stopped";
  }

  async function view(id: string, { record, waiting: inLine, location }: FoundJob): Promise<NodeJob> {
    const { projectId, title, taskId, ended } = record;
    const job = { id, projectId, title, taskId, messageId: record.said };
    if (ended) return { ...job, state: "done", updatedAt: ended.at };
    if (record.dropped) return { ...job, state: "stopped", updatedAt: record.at };
    const task: TaskRecord | undefined = location?.task;
    const open =
      location && task && ["running", "waiting"].includes(task.status)
        ? await new HumanRequestStore(location.workspaceRoot).list(task.taskId, "pending", task.activeRunId)
        : [];
    const waiting = inLine ?? (task && (await saidInLine(task.taskId)));
    const state = location
      ? await stateOf(location, open.length > 0, waiting)
      : (waiting?.state ?? "starting");
    const error = waiting?.lastError ?? task?.lastError;
    return {
      ...job,
      state,
      ...(state === "queued" ? { position: waiting?.position } : {}),
      updatedAt: task?.updatedAt ?? record.at,
      ...(state === "failed" && error ? { error } : {}),
      ...(open.length ? { questions: open.map(questionView) } : {})
    };
  }

  const seen = async (id: string) => view(id, await required(id));

  /** Jobs by id; one whose conversation is gone is left out. */
  async function list(ids: string[]): Promise<Array<NodeJob | UnreadableNodeJob>> {
    ids.forEach(jobId);
    const jobs = await Promise.all(
      ids.map(async (id) => {
        try {
          const job = await find(id);
          return job && (await view(id, job));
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
    const found = await required(id);
    const { record, location } = found;
    // Read after the state, so an answer that ends the job is not missed.
    const job = await view(id, found);
    const reply =
      location &&
      (await latestMainReply(location.workspaceRoot, location.task.taskId, record.ended?.messageId));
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

  /** Whether a resident's last job is over and left nothing open. */
  const isOver = async (location: TaskLocation) =>
    location.task.status === "completed" &&
    (await stateOf(location, false, undefined)) === "done" &&
    !(await ports.openWork(location.task.taskId));

  /** Remove a conversation that was opened for a job and in which nothing has run. */
  async function discard(taskId: string): Promise<void> {
    await (await conversation(taskId))?.store.deleteTask(taskId);
  }

  /**
   * Choose the conversation for a job that has just been given a slot, and
   * write it down. A resident that holds a slot is at work. There is always
   * one that is not, or room for one more: this job has one of the slots.
   */
  async function place(
    id: string,
    { projectId, requestId, prompt }: MainCapacityQueueEntry,
    { jobs, residents }: JobBoard
  ): Promise<{ taskId: string; opened: boolean }> {
    const record = jobs.get(id)!;
    // An earlier try that was cut short may have named one already.
    const atWork = await ports.mainCapacity.residentTasks(requestId);
    const free: Array<{ resident: Resident; location: TaskLocation; reply?: string; over: boolean }> = [];
    for (const resident of residents.filter((each) => each.projectId === projectId)) {
      const { taskId } = resident;
      if (atWork.has(taskId)) continue;
      try {
        const location = await conversation(taskId);
        // One that was deleted or put away is not taken up again.
        if (!location || location.task.archived) {
          residents.splice(residents.indexOf(resident), 1);
          continue;
        }
        const reply = await lastEndingReply(location.workspaceRoot, taskId);
        free.push({ resident, location, reply, over: await isOver(location) });
      } catch (error) {
        // The job waits for a service that is away, rather than leave its resident for that.
        if (transientDispatchFailure(error)) throw error;
        console.error(
          `[formicand] ${taskId} cannot be read, so this job goes elsewhere: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    for (const { resident, location, reply, over } of free) {
      const { task } = location;
      const { taskId } = task;
      if (
        !over ||
        !reply ||
        stopping.has(taskId) ||
        !(await ports.mainCapacity.assign(requestId, { taskId, sessionId: taskId })) ||
        !(await ports.closeIdleMain(taskId))
      )
        continue;
      const before = jobs.get(resident.jobId);
      // It is not what ended here if it was called off before it began.
      if (before?.taskId === taskId) before.ended = { messageId: reply, at: task.updatedAt, goal: task.goal };
      resident.jobId = id;
      record.taskId = taskId;
      return { taskId, opened: false };
    }
    const taskId = requestOf(id);
    await discard(taskId);
    await ports.mainCapacity.assign(requestId, unplaced(id));
    const from = free.find(({ reply }) => reply) ?? free.at(0);
    if (from?.reply)
      await ports.forkConversation(from.resident.taskId, {
        taskId,
        messageId: from.reply,
        goal: goalOf(prompt),
        title: record.title,
        dispatchedBy: "queen",
        note: MOVED_ON
      });
    else
      await ports.createProjectTask(taskId, projectId, {
        goal: goalOf(prompt),
        title: record.title,
        dispatchedBy: "queen"
      });
    if (from) Object.assign(from.resident, { taskId, jobId: id });
    else residents.push({ projectId, taskId, jobId: id });
    record.taskId = taskId;
    return { taskId, opened: true };
  }

  /**
   * Start what has just been given a slot, if it is a job; whether it was. One
   * that cannot start leaves everything as it was, and stays in line as failed.
   */
  async function take(entry: MainCapacityQueueEntry): Promise<boolean> {
    const id = NEW_JOB.exec(entry.requestId)?.[1];
    if (!id) return false;
    const { projectId, requestId, runId, prompt, submission, origin } = entry;
    try {
      const started = await board.change(async (kept, save) => {
        const record = kept.jobs.get(id);
        // Called off while its start waited for its turn here.
        if (!record || record.dropped) {
          await ports.mainCapacity.release(requestId);
          return undefined;
        }
        await requireListed(projectId);
        // A restart may have come between choosing the conversation and running it there.
        const chosen = record.taskId && (await conversation(record.taskId)) ? record.taskId : undefined;
        if (chosen) await ports.closeIdleMain(chosen);
        const { taskId, opened } = chosen ? { taskId: chosen, opened: false } : await place(id, entry, kept);
        await save();
        const { task, store } = await ports.locateTask(taskId);
        // A name the person gave the conversation stays; that of a job goes with it.
        const named = [...kept.jobs.values()].some((job) => job.title === task.title);
        const title = task.title && !named ? task.title : record.title;
        try {
          await store.updateTask(taskId, { goal: goalOf(prompt), title, slotKind: "regular" });
          const result = await ports.launchMainRun({
            taskId,
            prompt,
            body: submission?.body,
            source: "composer",
            runId,
            origin,
            admittedRequestId: requestId
          });
          return {
            taskId,
            ...(result.status === "failed" ? { failure: { error: new Error(result.error) } } : {})
          };
        } catch (error) {
          // Once its Run is written down, the job is where it is.
          if ((await store.readTask(taskId)).activeRunId === runId) return { taskId, failure: { error } };
          if (opened) await discard(taskId);
          else await store.updateTask(taskId, { goal: task.goal, title: task.title });
          if (!chosen) await ports.mainCapacity.assign(requestId, unplaced(id));
          throw error;
        }
      });
      if (!started) return true;
      await publish(started.taskId);
      if (started.failure) throw started.failure.error;
    } catch (error) {
      if (starting.has(id)) refusals.set(id, error);
      throw error;
    }
    return true;
  }

  async function begin(
    id: string,
    { projectId, title, message }: Record<"projectId" | "title" | "message", string>
  ): Promise<void> {
    await board.change(async ({ jobs }) => {
      const record = jobs.get(id);
      if (record && record.projectId !== projectId)
        throw new HttpError(409, "这件活已经派到这台电脑的另一个项目里");
      if (record) return;
      await requireListed(projectId);
      jobs.set(id, { projectId, title, at: new Date().toISOString() });
    });
    const job = await find(id);
    if (job?.waiting?.state === "failed") await ports.mainCapacity.retry(job.waiting.requestId);
    if (!job || job.waiting || job.record.dropped) return;
    if (job.location) {
      // The backend went away between accepting the message and handing it to Main.
      const { task } = job.location;
      const inbox =
        !job.record.ended && ["running", "waiting"].includes(task.status) && mainFiles(job.location)?.inbox;
      if (inbox && !(await inbox.list("main")).length) await launch(job.location);
      return;
    }
    await ports.mainCapacity
      .submit({
        requestId: requestOf(id),
        ...unplaced(id),
        projectId,
        kind: "regular",
        runId: runOf(id),
        resume: false,
        prompt: message,
        submission: { body: message },
        origin: "http",
        queueWhenFull: true
      })
      .catch(async (error: unknown) => {
        await forget(id);
        throw error;
      });
    const refusal = refusals.get(id);
    if (!refusal || (await find(id))?.waiting?.state !== "failed" || (await board.job(id))?.taskId) return;
    // It never began: the refusal is the whole story.
    await ports.mainCapacity.cancelRequest(requestOf(id));
    await forget(id);
    throw refusal instanceof Error ? refusal : new Error(JSON.stringify(refusal));
  }

  const forget = (id: string) =>
    board.change(({ jobs }) => {
      jobs.delete(id);
      return Promise.resolve();
    });

  /** Take on a job; one already here is left as it is. */
  async function start(input: Record<string, unknown>): Promise<NodeJob> {
    const id = jobId(input.id);
    const projectId = text(input.projectId, "项目");
    const title = text(input.title, "标题");
    if (title.length > 100 || /[\r\n]/.test(title)) throw new RequestInputError("标题需为 1–100 个字符");
    const message = text(input.message, "要做的事");
    // A repeat that arrives while the first is still starting waits for that one.
    let run = starting.get(id);
    if (!run) {
      run = begin(id, { projectId, title, message }).finally(() => {
        starting.delete(id);
        refusals.delete(id);
      });
      starting.set(id, run);
    }
    await run;
    return seen(id);
  }

  /** Say something in a job's conversation; without a message, Main takes up what is there. */
  async function launch({ projectId, task: { taskId } }: TaskLocation, message?: string): Promise<void> {
    await requireListed(projectId);
    await ports.launchMainRun({
      taskId,
      ...(message === undefined
        ? { prompt: "", resume: true }
        : { prompt: message, body: message, source: "composer" }),
      origin: "http",
      queueWhenFull: true
    });
  }

  /** Put a message into the turn under way; false when there is none it can reach. */
  async function interject(taskId: string, message: string): Promise<boolean> {
    if (!(await ports.mainTurnActive(taskId))) return false;
    const target = await ports.interjectionTarget(taskId);
    return (
      Boolean(target) && !("error" in (await ports.queueInterjection(taskId, target!, message, "steer")))
    );
  }

  /** A job's conversation, for something more to be said in it: a copy up to its end if other jobs came after. */
  async function resumed(id: string, { jobs }: JobBoard, { location }: FoundJob): Promise<TaskLocation> {
    const record = jobs.get(id)!;
    if (!location) throw new HttpError(409, "这件活没有开始过，要重新派一件", "job_not_started");
    if (!record.ended) return location;
    const taskId = `${requestOf(id)}-own`;
    await discard(taskId);
    try {
      await ports.forkConversation(location.task.taskId, {
        taskId,
        messageId: record.ended.messageId,
        goal: record.ended.goal,
        title: record.title,
        dispatchedBy: "queen"
      });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      throw new HttpError(
        409,
        "这件活做完后，它的会话在那台电脑上被改写过，接不上了，要重新派一件",
        "job_rewritten"
      );
    }
    record.taskId = taskId;
    delete record.ended;
    return ports.locateTask(taskId);
  }

  /** Add to what was asked: into the turn under way, or as the next one. */
  async function message(id: string, input: Record<string, unknown>): Promise<NodeJob> {
    await settled(id);
    const said = text(input.message, "消息");
    await runCommand(ports.commands, {
      principalId: "queen",
      // The same message sent again, after its answer was lost, is not said twice.
      operationId: input.messageId,
      command: "node-jobs.message",
      content: { id, message: said },
      apply: async () => {
        // Until it is under way, no new job may take its conversation for a free one.
        const { taskId, failure } = await board.change(async (kept, save) => {
          const job = await required(id);
          const waiting =
            job.waiting ??
            (job.location && !job.record.ended ? await saidInLine(job.location.task.taskId) : undefined);
          if (waiting?.state === "failed")
            throw new HttpError(
              409,
              `上一次没能启动：${waiting.lastError ?? "原因不明"}。先停掉，再重新发`,
              "job_failed"
            );
          if (waiting) throw new HttpError(409, "这件活还在排队，等它开始后才能补充", "job_queued");
          const location = await resumed(id, kept, job);
          requireNotPaused(location);
          await save();
          const { taskId } = location.task;
          // The turn may end while this is on its way to it; then it starts the next one.
          if (!(await interject(taskId, said)))
            try {
              await launch(location, said);
            } catch (error) {
              // Main was on its way up, too early to be reached; by now it is.
              if (!(await interject(taskId, said))) return { taskId, failure: { error } };
            }
          // Not before it is there: its id beside the end that came before would pass that for its own.
          kept.jobs.get(id)!.said = input.messageId as string;
          return { taskId };
        });
        if (failure) throw failure.error;
        await unarchiveOnMessage(ports, taskId);
        await publish(taskId);
        return { status: 202, body: { id } };
      }
    });
    return seen(id);
  }

  async function answer(id: string, questionId: string, input: Record<string, unknown>): Promise<NodeJob> {
    const { record, location } = await settled(id);
    const asked =
      location && !record.ended
        ? await new HumanRequestStore(location.workspaceRoot).list(location.task.taskId)
        : [];
    const question = asked.find((request) => request.requestId === questionId);
    if (!location || !question) throw new HttpError(404, "没有这个问题", "question_missing");
    if (question.proposal) throw new HttpError(403, "这一项要在那台电脑上由主人确认，不能代答", "owner_only");
    await requireListed(location.projectId);
    const sent = readHumanReply(question, undefined, input.answers).answer;
    const { request, resume } = await answerHumanRequest(ports, location.task.taskId, questionId, () =>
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
    return seen(id);
  }

  /** Call a job off if it has not begun; whether it had not. */
  async function callOff(id: string, record: JobRecord): Promise<boolean> {
    if (record.taskId) {
      const inLine = await ports.mainCapacity.waitingFor(requestOf(id));
      if (!inLine || (await conversation(record.taskId))?.task.activeRunId === runOf(id)) return false;
      delete record.taskId;
    }
    record.dropped = true;
    return true;
  }

  /**
   * Take a job that was called off, or whose start came to nothing, out of
   * line. One that is just being started leaves by itself, or comes back as
   * failed or to be tried again and is taken out then.
   */
  async function leaveLine(id: string): Promise<void> {
    const requestId = requestOf(id);
    while (!(await ports.mainCapacity.cancelRequest(requestId)))
      if (await ports.mainCapacity.waitingFor(requestId)) await delay(20);
      else return;
  }

  /**
   * Stop what is under way or in line: the turn, what it handed off, its background
   * commands and a wake it set itself. Queen has no other way to end those.
   * A merge check already running in the backend goes to its end; until its
   * result is in, the job is still `working`.
   */
  async function stop(id: string): Promise<NodeJob> {
    await settled(id);
    // Decided between starts, so a job is stopped either before it begins or once it has. Stopping
    // itself takes a while and holds up no other job.
    const location = await board.change(async ({ jobs }) => {
      const found = await required(id);
      const record = jobs.get(id)!;
      // One that is over, in a conversation that has gone on with another, has nothing to stop.
      if (record.ended || (await callOff(id, record))) return undefined;
      const current = found.location ?? (await ports.locateTask(record.taskId!));
      requireNotPaused(current);
      stopping.add(current.task.taskId);
      return current;
    });
    if (!location) {
      if ((await board.job(id))?.dropped) await leaveLine(id);
      return seen(id);
    }
    const { taskId } = location.task;
    try {
      await leaveLine(id);
      const until = Date.now() + TURN_END_MS;
      // What was said since may be in line, or just starting.
      while (Date.now() < until && (await saidInLine(taskId))?.state === "starting") await delay(50);
      const said = await saidInLine(taskId);
      if (said) await ports.mainCapacity.cancelRequest(said.requestId);
      await ports.stopTask(taskId);
      // A turn still ending could start one more command or set one more wake.
      while (Date.now() < until && (await ports.mainTurnActive(taskId))) await delay(50);
      await clearSleep(location.workspaceRoot, taskId);
      const main = mainFiles(await ports.locateTask(taskId));
      if (main) await stopJobs({ directory: main.jobsDirectory });
      ports.computer.finishTask(taskId);
    } finally {
      stopping.delete(taskId);
    }
    return seen(id);
  }

  /**
   * A project was put away or deleted: nothing for it stays in line. Called once
   * its conversations are let go, since a job that is starting may hold one.
   */
  async function leaveProject(projectId: string, { deleted }: { deleted: boolean }): Promise<void> {
    const calledOff = await board.change(async ({ jobs, residents }) => {
      const off: string[] = [];
      for (const [id, record] of jobs) {
        if (record.projectId !== projectId) continue;
        if (!record.ended && (await callOff(id, record))) off.push(id);
        if (deleted) jobs.delete(id);
      }
      if (deleted)
        for (const resident of residents.filter((each) => each.projectId === projectId))
          residents.splice(residents.indexOf(resident), 1);
      return off;
    });
    await ports.mainCapacity.cancelProject(projectId);
    for (const id of calledOff) await leaveLine(id);
  }

  return { list, read, start, message, answer, stop, take, leaveProject };
}

export type NodeJobs = ReturnType<typeof createNodeJobs>;
