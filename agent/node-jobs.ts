import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LinkError } from "../src/kit/link/link.js";
import { replaceFile } from "../src/kit/replace-file.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import type { Brain } from "./brain/brain.js";
import { xmlAttribute } from "./brain/incoming.js";
import {
  NodeAwayError,
  NodeUnsureError,
  type NodeJobAnswer,
  type NodeJobQuestion,
  type Nodes
} from "./nodes.js";

/**
 * Where a job stands, as its computer last said, or as far as is known here:
 * - `sending`: that computer has not confirmed it; it is sent again until it does.
 * - `starting`: it is there but has not begun, and is sent again in case its start was cut short.
 * - `undelivered`: it could not be confirmed in time, and that computer does not have it.
 * - `gone`: its conversation was deleted there.
 * - `unpaired`: the owner removed that computer; what it was doing is theirs to look after there.
 */
export type JobState = NodeJobAnswer["state"] | "sending" | "undelivered" | "gone" | "unpaired";

/** A moment in a job the owner can follow it by: where it stood from then on, or what Queen said to it. */
export interface JobStep {
  at: string;
  what: Exclude<JobState, "sending" | "starting"> | "sent" | "message" | "answered";
  /** What was asked, answered or said, or why it ended. */
  text?: string;
}

/** Work the brain sent to a paired computer. */
export interface Job {
  id: string;
  /** The device it went to and what the owner calls it, and the name the project had then. */
  computer: string;
  computerName: string;
  project: string;
  projectName: string;
  title: string;
  /** What was sent, kept until it has begun there. */
  message?: string;
  createdAt: string;
  updatedAt: string;
  state: JobState;
  position?: number;
  error?: string;
  /** What the state alone would hide. */
  note?: string;
  questions?: NodeJobQuestion[];
  /** The brain still expects to hear of it, so its computer is asked about it. */
  open: boolean;
  /** The end the brain was last told of, and every question it was told. */
  told?: JobState;
  toldQuestions: string[];
  /** The conversation it is in on that computer. */
  taskId?: string;
  /** When it was last taken up: after its sending, its wait in line or an earlier end. */
  since?: string;
  /**
   * Messages that may not have arrived in a job that had ended, oldest first. The computer says
   * what it was last told, which shows one did, even where the job has come to the same end again.
   */
  unsure?: { messageIds: string[]; at: string };
  steps: JobStep[];
}

/** A job as the owner's page shows it. */
export type JobCard = Omit<Job, "message" | "open" | "told" | "toldQuestions" | "unsure">;

/** A job as the brain's tools show it. */
export type JobView = Omit<JobCard, "taskId" | "since" | "steps"> & { online: boolean };

const CHECK_MS = 5_000;
const RESEND_MS = 30_000;
/** Past this a job that never arrived is given up, rather than starting when nobody expects it. */
const DELIVER_MS = 10 * 60_000;
const KEPT_JOBS = 100;
const KEPT_STEPS = 40;
const STEP_CHARS = 200;
/** The most a computer answers for in one request. */
const ASKED_AT_ONCE = 100;
/** What a report quotes of a reply; the whole of it is one tool call away. */
const REPORTED_CHARS = 6_000;
/** The longest wait before a report the brain could not take is offered again. */
const MAX_HOLD_MS = 60 * 60_000;
const UNSEEN_START =
  "Its last message was in line and was never seen to run. It may have been taken out of line; then this end, and the reply, are from before that message.";

const ENDS = new Set<JobState>(["done", "failed", "stopped", "gone", "undelivered", "unpaired", "unknown"]);
/** Ends nothing more is expected after, unless the brain takes the job up again. */
const FINAL = new Set<JobState>(["done", "failed", "gone", "undelivered", "unpaired"]);

/** A job kept before its course was, with the one step that is known of it. */
function withSteps(value: unknown): unknown {
  if (typeof value !== "object" || value === null || "steps" in value) return value;
  return { ...value, steps: [{ at: (value as Partial<Job>).createdAt, what: "sent" }] };
}

function isJob(value: unknown): value is Job {
  if (typeof value !== "object" || value === null) return false;
  const job = value as Record<string, unknown>;
  return (
    [
      "id",
      "computer",
      "computerName",
      "project",
      "projectName",
      "title",
      "createdAt",
      "updatedAt",
      "state"
    ].every((field) => typeof job[field] === "string") &&
    typeof job.open === "boolean" &&
    Array.isArray(job.toldQuestions) &&
    Array.isArray(job.steps)
  );
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim()) throw new RequestInputError(`${what}不能为空`);
  return value.trim();
}

/** What the program adds to every job, so how far it may go never hangs on the brain's wording. */
function terms(message: string, merge: boolean): string {
  const chinese = /[\u4e00-\u9fff]/.test(message);
  if (merge)
    return chinese
      ? "（这件活由主人的 Queen 派来。主人已同意做完直接合入。）"
      : "(Sent by the owner's Queen. The owner has agreed to this being merged once it is done.)";
  return chinese
    ? "（这件活由主人的 Queen 派来。如果有改动，做到可以合入就停下：先不合入、不推送、不发布，说明结果和怎么检查，等下一步指示。）"
    : "(Sent by the owner's Queen. If it changes anything, stop once it is ready to merge: do not merge, push or publish yet. Say what was done and how to check it, then wait for the next instruction.)";
}

/**
 * The jobs the brain sent to the owner's computers, kept in `jobs.json` in the
 * data home. Each keeps its id, so a computer that gets it twice opens one
 * conversation. The computers are asked how their jobs stand while they are
 * online and as soon as they come back; the brain is told, as a message, when
 * one ends, stops or asks something, and only then. What it was told is
 * written down as it takes the message up, so a restart loses no report.
 */
export class NodeJobs extends EventEmitter<{ job: [JobCard]; gone: [string] }> {
  private jobs: Job[] = [];
  /** Each job as it was last announced. */
  private readonly announced = new Map<string, string>();
  private readonly file: string;
  private writing: Promise<void> = Promise.resolve();
  private readonly asking = new Set<string>();
  /**
   * Counts every change to a job, here or there, so an answer asked for before
   * one is not taken for news, nor a report made before one for the last word.
   */
  private readonly turns = new Map<string, number>();
  private readonly sentAt = new Map<string, number>();
  /** A message that may not have arrived; the same words again are the same message. */
  private readonly unsure = new Map<string, { message: string; messageId: string }>();
  /** A report the brain has not taken up yet; what comes meanwhile joins the next. */
  private reporting = false;
  /** The brain failed to take the last report: when to offer it again, and how long to wait after the next failure. */
  private heldUntil = 0;
  private holdMs = RESEND_MS;
  private timer: NodeJS.Timeout | undefined;
  private readonly checks = new Set<Promise<void>>();
  private closed = false;

  constructor(
    home: string,
    private readonly nodes: Nodes,
    private readonly brain: Pick<Brain, "send">,
    private readonly now: () => number = Date.now
  ) {
    super();
    // Each open event stream is one listener.
    this.setMaxListeners(0);
    this.file = join(home, "jobs.json");
  }

  async open(): Promise<void> {
    let saved: string;
    try {
      saved = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const { jobs: kept } = JSON.parse(saved) as { jobs?: unknown };
    const jobs = Array.isArray(kept) && kept.map(withSteps);
    if (!jobs || !jobs.every(isJob)) throw new Error(`派出去的活的记录损坏：${this.file}`);
    this.jobs = jobs;
    this.announce();
  }

  /** Ask after the open jobs from now on. */
  start(everyMs = CHECK_MS): void {
    this.timer = setInterval(() => this.look(), everyMs);
    this.timer.unref();
    this.look();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.all(this.checks);
    await this.writing;
  }

  /** Check now, as when a computer has just come online. */
  look(): void {
    if (this.closed) return;
    const check = this.check()
      .catch((error: unknown) => console.error("[jobs] 核对派出去的活时出错：", error))
      .finally(() => this.checks.delete(check));
    this.checks.add(check);
  }

  /** The owner calls a computer something else now, and so do the jobs on it. */
  async renamed(computer: string, name: string): Promise<void> {
    const there = this.jobs.filter((job) => job.computer === computer && job.computerName !== name);
    if (!there.length) return;
    for (const job of there) job.computerName = name;
    await this.save();
  }

  private save(): Promise<void> {
    const write = () => {
      const closed = this.jobs.filter((job) => !job.open || job.told === job.state);
      const dropped = new Set(closed.slice(0, Math.max(0, closed.length - KEPT_JOBS)));
      if (dropped.size) this.jobs = this.jobs.filter((job) => !dropped.has(job));
      return replaceFile(this.file, `${JSON.stringify({ jobs: this.jobs }, null, 2)}\n`, { mode: 0o600 });
    };
    this.announce();
    const run = this.writing.then(write, write);
    this.writing = run;
    return run;
  }

  /** Tell the open pages of every job that looks different now. */
  private announce(): void {
    const ids = new Set(this.jobs.map((job) => job.id));
    for (const id of this.announced.keys())
      if (!ids.has(id)) {
        this.announced.delete(id);
        this.emit("gone", id);
      }
    for (const job of this.jobs) {
      const card = this.card(job);
      const text = JSON.stringify(card);
      if (this.announced.get(job.id) === text) continue;
      this.announced.set(job.id, text);
      this.emit("job", card);
    }
  }

  private card(job: Job): JobCard {
    const {
      message: _message,
      open: _open,
      told: _told,
      toldQuestions: _questions,
      unsure: _unsure,
      ...card
    } = job;
    return card;
  }

  /** The jobs as the owner's page shows them, newest first. */
  cards(): JobCard[] {
    return this.jobs.map((job) => this.card(job)).reverse();
  }

  private step(job: Job, what: JobStep["what"], text?: string): void {
    const said = text?.replace(/\s+/g, " ").trim();
    job.steps.push({
      at: new Date(this.now()).toISOString(),
      what,
      ...(said ? { text: said.length > STEP_CHARS ? `${said.slice(0, STEP_CHARS)}…` : said } : {})
    });
    // The first says when it was sent.
    if (job.steps.length > KEPT_STEPS) job.steps.splice(1, job.steps.length - KEPT_STEPS);
  }

  private view(job: Job): JobView {
    const { taskId: _taskId, since: _since, steps: _steps, ...shown } = this.card(job);
    return { ...shown, online: this.nodes.online(job.computer) };
  }

  private required(id: string): Job {
    const job = this.jobs.find((known) => known.id === id);
    if (!job) throw new RequestInputError("没有这件活，用 read_jobs 看有哪些");
    return job;
  }

  /** Take what the computer says of a job. */
  private apply(job: Job, answer: NodeJobAnswer): void {
    const { state, position, error, questions, title, taskId, messageId } = answer;
    const before = job.state;
    const asked = new Set(job.questions?.map((question) => question.id));
    // One whose start was cut short begins only once it is sent again.
    if (state !== "starting") delete job.message;
    job.state = state;
    if (title) job.title = title;
    if (taskId) job.taskId = taskId;
    job.position = position;
    job.error = error;
    job.questions = questions;
    if (before !== state) {
      this.changed(job);
      job.note = before === "queued" && state === "done" ? UNSEEN_START : undefined;
      job.updatedAt = new Date(this.now()).toISOString();
      if (state === "working" || state === "asking") {
        // A question in the middle, or records unreadable for a while, do not start it anew.
        if (!["working", "asking", "unknown"].includes(before)) job.since = job.updatedAt;
        job.since ??= job.updatedAt;
      } else if (!ENDS.has(state)) delete job.since;
      // Going on is what an answer or a message is for; saying so again adds nothing.
      const spoken =
        ["message", "answered"].includes(job.steps.at(-1)?.what ?? "") &&
        job.steps.some((step) => step.what === "working");
      if (state !== "starting" && state !== "asking" && !(state === "working" && spoken))
        this.step(job, state, error);
    }
    for (const question of questions ?? [])
      if (!asked.has(question.id)) this.step(job, "asking", question.parts[0]?.question);
    if (!ENDS.has(state)) {
      // Under way, here or because someone went on with it there: its next end is news again.
      job.open = true;
      delete job.told;
      delete job.unsure;
    } else if (job.unsure) {
      const { messageIds } = job.unsure;
      const arrived = messageId === undefined ? -1 : messageIds.indexOf(messageId);
      if (arrived >= 0) {
        delete job.told;
        // One sent after it may yet turn out to be there.
        job.unsure.messageIds = messageIds.slice(arrived + 1);
        if (!job.unsure.messageIds.length) delete job.unsure;
        if (before === state && state !== "starting") {
          this.changed(job);
          job.updatedAt = new Date(this.now()).toISOString();
          this.step(job, state, error);
        }
      } else if (this.now() - Date.parse(job.unsure.at) > DELIVER_MS) {
        // It never got there, so the end that was told still stands.
        delete job.unsure;
        if (job.told === state && FINAL.has(state)) job.open = false;
      }
    }
  }

  private end(job: Job, state: "gone" | "undelivered" | "unpaired", error?: string): void {
    this.changed(job);
    job.state = state;
    job.updatedAt = new Date(this.now()).toISOString();
    delete job.message;
    delete job.unsure;
    job.position = undefined;
    job.questions = undefined;
    job.note = undefined;
    job.error = error;
    this.step(job, state, error);
  }

  /** The brain has heard that the job stands like this; nothing more is due until that changes. */
  private heard(job: Job, state: JobState, questions: string[]): void {
    job.toldQuestions = [...new Set([...job.toldQuestions, ...questions])];
    if (!ENDS.has(state) || job.state !== state) return;
    job.told = state;
    if (FINAL.has(state) && !job.unsure) job.open = false;
  }

  private turn(job: Job): number {
    return this.turns.get(job.id) ?? 0;
  }

  private changed(job: Job): void {
    this.turns.set(job.id, this.turn(job) + 1);
  }

  /** Ask for one job on the brain's behalf; answers already on their way about it no longer count. */
  private async request(job: Job, path: string, body?: object): Promise<NodeJobAnswer> {
    this.changed(job);
    try {
      return await this.nodes.jobRequest(job.computer, `/${job.id}${path}`, body);
    } catch (error) {
      if (!(error instanceof LinkError)) throw error;
      const unsure = error instanceof NodeUnsureError && body !== undefined;
      throw new RequestInputError(unsure ? `${error.message}，不确定它有没有收到` : error.message, {
        cause: error
      });
    } finally {
      this.changed(job);
    }
  }

  list(): JobView[] {
    return this.jobs.map((job) => this.view(job)).reverse();
  }

  /** Send work to a project on an online computer. */
  async dispatch(input: Record<string, unknown>): Promise<JobView> {
    const message = text(input.message, "要做的事");
    const title = text(input.title, "标题").replace(/\s+/g, " ").slice(0, 100);
    const node = await this.nodes.find(text(input.computer, "电脑"));
    if (!node) throw new RequestInputError("没有这台电脑，用 list_nodes 看有哪些");
    if (!node.online) throw new RequestInputError(`${node.name} 不在线，现在不能派活`);
    if (!node.projects) throw new RequestInputError(node.problem ?? "这台电脑没有给出项目列表");
    const project = node.projects.find(({ id }) => id === input.project);
    if (!project) throw new RequestInputError(`${node.name} 上没有打开这个项目，用 list_nodes 看有哪些`);
    const at = new Date(this.now()).toISOString();
    const job: Job = {
      id: randomUUID(),
      computer: node.id,
      computerName: node.name,
      project: project.id,
      projectName: project.name,
      title,
      message: `${message}\n\n${terms(message, input.merge === true)}`,
      createdAt: at,
      updatedAt: at,
      state: "sending",
      open: true,
      toldQuestions: [],
      steps: []
    };
    this.step(job, "sent");
    // It is on its way from here on, so a check that comes while it is written down does not send it as well.
    this.sentAt.set(job.id, this.now());
    this.jobs.push(job);
    // Written down first, so a job that got through is never one nobody knows of.
    await this.save();
    try {
      await this.deliver(job);
    } catch (error) {
      if (!(error instanceof LinkError)) throw error;
      if (!(error instanceof NodeUnsureError)) {
        this.jobs = this.jobs.filter((kept) => kept !== job);
        await this.save();
        throw new RequestInputError(error.message);
      }
    }
    await this.save();
    return this.view(job);
  }

  private async deliver(job: Job): Promise<void> {
    this.sentAt.set(job.id, this.now());
    const turn = this.turn(job);
    const { id, project, title, message } = job;
    const answer = await this.nodes.jobRequest(job.computer, "", { id, projectId: project, title, message });
    if (this.turn(job) === turn) this.apply(job, answer);
    // A list asked for before it arrived may still come without it.
    this.changed(job);
  }

  /** How one job stands now, with what Maestro last said there. */
  async read(id: string): Promise<JobView & { reply?: string }> {
    const job = this.required(id);
    if (job.state === "sending" || !this.nodes.online(job.computer)) return this.view(job);
    const answer = await this.request(job, "");
    this.apply(job, answer);
    this.heard(
      job,
      job.state,
      (job.questions ?? []).map((question) => question.id)
    );
    await this.save();
    return { ...this.view(job), ...(answer.reply === undefined ? {} : { reply: answer.reply }) };
  }

  /** What only a job that has arrived can be asked. */
  private arrived(id: string): Job {
    const job = this.required(id);
    if (job.state === "sending") throw new RequestInputError("这件活还没确认送到，等确认后再说");
    return job;
  }

  /** Go on with a job: add to what was asked, or say what comes next. */
  async message(id: string, input: Record<string, unknown>): Promise<JobView> {
    const job = this.arrived(id);
    const message = text(input.message, "消息");
    const before = this.unsure.get(id);
    const messageId = before?.message === message ? before.messageId : randomUUID();
    this.unsure.set(id, { message, messageId });
    let answer: NodeJobAnswer;
    try {
      answer = await this.request(job, "/message", { messageId, message });
    } catch (error) {
      if (error instanceof RequestInputError && error.cause instanceof NodeUnsureError) {
        // It may have arrived, so what comes of it is worth hearing.
        job.open = true;
        if (ENDS.has(job.state)) {
          const earlier = job.unsure?.messageIds.filter((each) => each !== messageId) ?? [];
          job.unsure = { messageIds: [...earlier, messageId], at: new Date(this.now()).toISOString() };
        }
        await this.save();
      } else this.unsure.delete(id);
      throw error;
    }
    this.unsure.delete(id);
    this.step(job, "message", message);
    return this.continued(job, answer);
  }

  async answer(id: string, input: Record<string, unknown>): Promise<JobView> {
    const job = this.arrived(id);
    const question = encodeURIComponent(text(input.question, "问题编号"));
    const { answers } = input;
    if (!Array.isArray(answers)) throw new RequestInputError("answers 须为数组，每个问题一项");
    const answer = await this.request(job, `/answer/${question}`, { answers });
    this.step(job, "answered", answers.filter((said) => typeof said === "string").join(" · "));
    return this.continued(job, answer);
  }

  /** What Maestro last said in a job, for the owner to read; the brain has not heard it by that. */
  async reply(id: string): Promise<string | undefined> {
    const job = this.required(id);
    if (job.state === "sending" || !this.nodes.online(job.computer)) return undefined;
    const reply = await this.lastReply(job);
    await this.save();
    return reply;
  }

  /** The brain set it going again, so its next end is news even if it has already come. */
  private async continued(job: Job, answer: NodeJobAnswer): Promise<JobView> {
    this.apply(job, answer);
    job.open = true;
    delete job.told;
    delete job.unsure;
    await this.save();
    return this.view(job);
  }

  async stop(id: string): Promise<JobView> {
    const job = this.arrived(id);
    this.apply(job, await this.request(job, "/stop", {}));
    // Whatever it ended as is her own doing; a follow-up taken out of line leaves the end before it.
    if (ENDS.has(job.state)) {
      job.told = job.state;
      job.open = false;
    }
    await this.save();
    return this.view(job);
  }

  /** Ask every online computer after its open jobs, then tell the brain what is new. */
  private async check(): Promise<void> {
    const open = this.jobs.filter((job) => job.open);
    await Promise.all(
      [...new Set(open.map((job) => job.computer))].map(async (computer) => {
        if (this.asking.has(computer)) return;
        this.asking.add(computer);
        try {
          await this.ask(computer, open.filter((job) => job.computer === computer).slice(0, ASKED_AT_ONCE));
        } catch (error) {
          // It went away while it was asked, or cannot say; it is asked again.
          if (!(error instanceof LinkError)) throw error;
        } finally {
          this.asking.delete(computer);
        }
      })
    );
    await this.report();
  }

  private async ask(computer: string, jobs: Job[]): Promise<void> {
    if (!this.nodes.known(computer)) {
      for (const job of jobs) {
        this.end(job, "unpaired");
        // The owner did this, so it is no news to them.
        this.heard(job, "unpaired", []);
      }
      await this.save();
      return;
    }
    if (!this.nodes.online(computer)) return;
    const turns = new Map(jobs.map((job) => [job, this.turn(job)]));
    const before = JSON.stringify(jobs);
    const answers = await this.nodes.jobs(
      computer,
      jobs.map((job) => job.id)
    );
    for (const job of jobs) {
      if (this.turn(job) !== turns.get(job)) continue;
      const answer = answers.get(job.id);
      if (answer) this.apply(job, answer);
      else if (job.state !== "sending") this.end(job, "gone");
      else if (this.now() - Date.parse(job.createdAt) > DELIVER_MS) this.end(job, "undelivered", job.error);
      if (job.message === undefined || this.now() - (this.sentAt.get(job.id) ?? 0) <= RESEND_MS) continue;
      try {
        await this.deliver(job);
      } catch (error) {
        if (!(error instanceof LinkError)) throw error;
        // Not there for the moment, or no telling: the next time may do.
        if (error instanceof NodeUnsureError || error instanceof NodeAwayError) job.error = error.message;
        else this.end(job, "undelivered", error.message);
      }
    }
    if (JSON.stringify(jobs) !== before) await this.save();
  }

  /** One message with everything the brain has not heard yet. */
  private async report(): Promise<void> {
    if (this.reporting || this.closed || this.now() < this.heldUntil) return;
    this.reporting = true;
    let sent = false;
    try {
      const news: { job: Job; turn: number; state: JobState; questions: string[]; text: string }[] = [];
      for (const job of this.jobs) {
        if (!job.open) continue;
        const ended = ENDS.has(job.state) && job.told !== job.state;
        const turn = this.turn(job);
        let reply: string | undefined;
        if (ended)
          try {
            reply = await this.lastReply(job);
          } catch (error) {
            if (!(error instanceof LinkError)) throw error;
            // Its computer went away, so this one waits; one that is there and cannot say is reported without.
            if (error instanceof NodeAwayError || !this.nodes.online(job.computer)) continue;
            reply = `(its reply could not be read: ${error.message}; read_jobs may give it later)`;
          }
        const questions = (job.questions ?? []).filter(({ id }) => !job.toldQuestions.includes(id));
        // It moved on while it was asked; the next check has the rest.
        if (this.turn(job) !== turn) continue;
        if (ended || questions.length)
          news.push({
            job,
            turn,
            state: job.state,
            questions: questions.map(({ id }) => id),
            text: reported(job, questions, reply)
          });
      }
      if (!news.length) return;
      this.brain.send(news.map((item) => item.text).join("\n"), { from: "node" }, [], (taken) => {
        this.reporting = false;
        if (!taken) {
          this.heldUntil = this.now() + this.holdMs;
          this.holdMs = Math.min(this.holdMs * 2, MAX_HOLD_MS);
          return;
        }
        this.holdMs = RESEND_MS;
        for (const { job, turn, state, questions } of news)
          // Changed since, it no longer stands as was reported.
          this.heard(job, this.turn(job) === turn ? state : "working", questions);
        this.save().catch((error: unknown) => console.error("[jobs] 没能记下已汇报的活：", error));
      });
      sent = true;
    } catch (error) {
      // No model is set up: the news waits.
      if (!(error instanceof RequestInputError)) throw error;
    } finally {
      if (!sent) this.reporting = false;
    }
  }

  private async lastReply(job: Job): Promise<string | undefined> {
    if (["gone", "undelivered", "unpaired", "unknown"].includes(job.state)) return undefined;
    const turn = this.turn(job);
    const answer = await this.nodes.jobRequest(job.computer, `/${job.id}`);
    if (this.turn(job) === turn) this.apply(job, answer);
    return answer.reply;
  }
}

/** One job in a report: what its computer said is quoted, and cannot end the quote early. */
function reported(job: Job, questions: NodeJobQuestion[], reply: string | undefined): string {
  const { id, computerName, projectName, title, state, error, note } = job;
  const attributes = Object.entries({ id, computer: computerName, project: projectName, title, state, error })
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}="${xmlAttribute(String(value))}"`)
    .join(" ");
  const said =
    reply !== undefined && reply.length > REPORTED_CHARS
      ? `${reply.slice(0, REPORTED_CHARS)}\n(cut short; read_jobs gives the rest)`
      : reply;
  const body = [
    ...(note ? [`(${note})`] : []),
    ...questions.map((question) => JSON.stringify(question)),
    ...(said ? [said] : [])
  ]
    .join("\n")
    .replace(/<\/job/gi, "<\\/job");
  return `<job ${attributes}>${body ? `\n${body}\n` : ""}</job>`;
}
