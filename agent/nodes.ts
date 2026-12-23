import { NODE_API } from "../src/kit/link/api.js";
import { linkRequest } from "../src/kit/link/http.js";
import { LinkError } from "../src/kit/link/link.js";
import type { Devices } from "./devices.js";
import type { LinkServer } from "./link-server.js";

/** A node answers within its own 10 seconds, even to say its backend did not. */
const NODE_ANSWER_MS = 15_000;

/** A project a node can be given work in. */
export interface NodeProject {
  id: string;
  name: string;
  directory: string;
}

/** How busy a computer is, in used percentages, and its system for the mark beside its name. */
export interface NodeResources {
  system: string;
  cpu: number;
  memory: number;
  disk: number;
  memoryBytes: number;
  diskBytes: number;
}

/** A paired computer as the brain sees it. */
export interface NodeView {
  id: string;
  name: string;
  online: boolean;
  /** When an offline computer was last connected. */
  lastSeenAt?: string;
  /** The Formicand version, when it is online and says so. */
  version?: string;
  projects?: NodeProject[];
  /** Why an online computer has no project list. */
  problem?: string;
}

/** Something Maestro asks about a job; its parts are answered together, one answer each. */
export interface NodeJobQuestion {
  id: string;
  /** Only the person at that computer may answer it. */
  ownerOnly?: true;
  parts: { question: string }[];
}

const JOB_STATES = [
  "queued",
  "starting",
  "working",
  "asking",
  "done",
  "failed",
  "stopped",
  "unknown"
] as const;

/** What a computer says of a job it was sent. */
export interface NodeJobAnswer {
  id: string;
  state: (typeof JOB_STATES)[number];
  title?: string;
  /** The conversation it is in there. */
  taskId?: string;
  /** Its place in line while that computer runs as many as it may. */
  position?: number;
  error?: string;
  /** The id of what was last said in it there. */
  messageId?: string;
  questions?: NodeJobQuestion[];
  /** What Maestro last said, where one job was asked for. */
  reply?: string;
}

/** The request went out and nothing clear came back, so it may have been carried out. */
export class NodeUnsureError extends LinkError {}

/** The node was not there to be asked: nothing reached it, and the same request may later. */
export class NodeAwayError extends LinkError {}

const isParts = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every(
    (part: unknown) =>
      typeof part === "object" &&
      part !== null &&
      typeof (part as { question?: unknown }).question === "string"
  );

function isJobAnswer(value: unknown): value is NodeJobAnswer {
  if (typeof value !== "object" || value === null) return false;
  const job = value as Record<string, unknown>;
  return (
    typeof job.id === "string" &&
    JOB_STATES.some((state) => state === job.state) &&
    ["title", "taskId", "error", "messageId", "reply"].every(
      (field) => job[field] === undefined || typeof job[field] === "string"
    ) &&
    (job.position === undefined || Number.isSafeInteger(job.position)) &&
    (job.questions === undefined ||
      (Array.isArray(job.questions) &&
        job.questions.every(
          (question: unknown) =>
            typeof question === "object" &&
            question !== null &&
            typeof (question as { id?: unknown }).id === "string" &&
            isParts((question as { parts?: unknown }).parts)
        )))
  );
}

function isProject(value: unknown): value is NodeProject {
  if (typeof value !== "object" || value === null) return false;
  const project = value as Record<string, unknown>;
  return ["id", "name", "directory"].every((field) => typeof project[field] === "string");
}

function isResources(value: object): value is NodeResources {
  const resources = value as Record<string, unknown>;
  return (
    typeof resources.system === "string" &&
    ["cpu", "memory", "disk", "memoryBytes", "diskBytes"].every((field) => Number.isFinite(resources[field]))
  );
}

/** The paired Formicands as nodes: which are online, and what the Agent asks them over their links. */
export class Nodes {
  constructor(
    private readonly devices: Devices,
    private readonly links: LinkServer,
    private readonly answerMs = NODE_ANSWER_MS
  ) {}

  /** Every paired computer; the ones online are asked for their projects now. */
  list(): Promise<NodeView[]> {
    return Promise.all(this.devices.list().map((device) => this.look(device)));
  }

  /** One paired computer, asked the same way. */
  async find(id: string): Promise<NodeView | undefined> {
    const device = this.devices.list().find((known) => known.id === id);
    return device && this.look(device);
  }

  /** Whether the computer is still paired. */
  known(id: string): boolean {
    return this.devices.list().some((device) => device.id === id);
  }

  online(id: string): boolean {
    return this.links.linkOf(id) !== undefined;
  }

  private async look({ id, name }: { id: string; name: string }): Promise<NodeView> {
    const reached = this.links.linkOf(id);
    if (!reached) return this.offline(id, name);
    const { version } = reached.hello;
    const view = { id, name, online: true, ...(version === undefined ? {} : { version }) };
    try {
      return { ...view, projects: await this.projects(id) };
    } catch (error) {
      if (!(error instanceof LinkError)) throw error;
      // Its link may have dropped while it was asked.
      return { ...(this.links.linkOf(id) ? view : this.offline(id, name)), problem: error.message };
    }
  }

  private offline(id: string, name: string): NodeView {
    const device = this.devices.list().find((known) => known.id === id);
    return { id, name, online: false, ...(device ? { lastSeenAt: device.lastSeenAt } : {}) };
  }

  private async projects(id: string): Promise<NodeProject[]> {
    const answer = await this.ask(id, "/node/projects");
    const { projects } = answer as { projects?: unknown };
    if (!Array.isArray(projects) || !projects.every(isProject))
      throw new LinkError("这台电脑给出的项目列表格式不对");
    return projects.map(({ id: project, name, directory }) => ({ id: project, name, directory }));
  }

  async resources(id: string): Promise<NodeResources> {
    const answer = await this.ask(id, "/node/resources");
    if (!isResources(answer)) throw new LinkError("这台电脑给出的资源占用格式不对");
    const { system, cpu, memory, disk, memoryBytes, diskBytes } = answer;
    return { system, cpu, memory, disk, memoryBytes, diskBytes };
  }

  /** How these jobs stand; one the computer does not have is left out. */
  async jobs(id: string, jobs: string[]): Promise<Map<string, NodeJobAnswer>> {
    const query = new URLSearchParams(jobs.map((job) => ["id", job]));
    const { jobs: answers } = (await this.ask(id, `/node/jobs?${query.toString()}`)) as { jobs?: unknown };
    if (!Array.isArray(answers) || !answers.every(isJobAnswer))
      throw new LinkError("这台电脑给出的活的状态格式不对");
    return new Map(answers.map((answer) => [answer.id, answer]));
  }

  /** Read one job, or with a body send it or something about it. */
  async jobRequest(id: string, path: string, body?: object): Promise<NodeJobAnswer> {
    const answer = await this.ask(id, `/node/jobs${path}`, body);
    if (!isJobAnswer(answer)) throw new NodeUnsureError("这台电脑给出的活的状态格式不对");
    return answer;
  }

  /**
   * One request to a node, a POST when it has a body. Every failure is a
   * `LinkError` that says what is wrong; one where the node may still have
   * done what was asked is a `NodeUnsureError`.
   */
  private async ask(id: string, path: string, body?: object): Promise<object> {
    const reached = this.links.linkOf(id);
    if (!reached) throw new NodeAwayError("这台电脑不在线");
    const { node } = reached.hello;
    if (node === undefined || node < NODE_API)
      throw new LinkError("这台电脑上的 Formicand 版本太旧，还不能接活，需要升级");
    if (node > NODE_API) throw new LinkError("这台电脑上的 Formicand 比 Queen 新，需要先升级 Queen");
    const signal = AbortSignal.timeout(this.answerMs);
    let answer: { status: number; text: string };
    try {
      answer = await linkRequest(reached.link, {
        path,
        signal,
        ...(body === undefined ? {} : { method: "POST", body })
      });
    } catch (error) {
      if (signal.aborted) {
        const late = new NodeUnsureError("这台电脑没有及时回应");
        // Nothing at all came or went in that time: it sleeps or is off the network, and is no longer online.
        if (reached.link.quietMs >= this.answerMs) reached.link.close(late);
        throw late;
      }
      throw new NodeUnsureError(
        error instanceof LinkError
          ? error.message
          : `没能问到这台电脑：${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(answer.text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (typeof value !== "object" || value === null)
      throw new NodeUnsureError(`这台电脑返回了无法识别的内容（${String(answer.status)}）`);
    if (answer.status !== 200) {
      const { error } = value as { error?: unknown };
      const said = typeof error === "string" ? error : `这台电脑返回 ${String(answer.status)}`;
      // 503 comes before anything is passed on; other failures of its own may come after.
      if (answer.status === 503) throw new NodeAwayError(said);
      throw answer.status >= 500 ? new NodeUnsureError(said) : new LinkError(said);
    }
    return value;
  }
}
