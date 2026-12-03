import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { id, now, type InboxMessage } from "../domain/types.js";
import { atomicWrite, syncDirectory } from "../storage/atomic-file.js";
import { withFileLock } from "../storage/file-lock.js";
import { InboxStore } from "./scheduler.js";
import type { AgentDefinition } from "./agent-definitions.js";
import type { McpServerConfig } from "./mcp-config.js";

/**
 * `unanswered` is a question the model stopped waiting for.
 *
 * It is distinct from `pending`, which means someone is still blocked on it, and
 * from `cancelled`, which means it no longer matters. The model has moved on
 * using its recommended option, but the person may still answer — so the UI
 * keeps offering it, and an answer still reaches Main through the durable path.
 * The completion gate treats only `pending` as outstanding work: leaving a
 * timed-out question pending meant the turn could never finish.
 */
export type HumanRequestStatus = "pending" | "answered" | "cancelled" | "unanswered";

/**
 * A change Main wants to make that the user approves as a whole: the page
 * shows the full definition and nothing is written until they confirm.
 */
export interface AgentProposal {
  kind: "agent";
  action: "create" | "update" | "disable" | "enable";
  scope: "global" | "project";
  /** The definition file the change writes. */
  path: string;
  /** `path` as shown to the user: relative in the project, `~/…` under home. */
  displayPath: string;
  definition: AgentDefinition;
}

/** Tickets Main wants frozen, or a change to a frozen ticket; see the project_development tool. */
export interface TicketsProposal {
  kind: "tickets";
  action: "propose" | "revise";
  developmentId: string;
  requirementTitle: string;
  tickets: Record<string, unknown>[];
  expectedRevision?: number;
  changes?: Record<string, unknown>;
  previous?: Record<string, unknown>;
  reason?: string;
}

/** Skills Main wants to install from a folder or a Git repository; see the install_skill tool. */
export interface SkillProposal {
  kind: "skill";
  /** The folder or repository as Main named it. */
  source: string;
  scope: "global" | "project";
  /** The folder the skills are copied into, as shown to the user. */
  displayDestination: string;
  skills: {
    name: string;
    description: string;
    /** Files under the skill's `scripts/`, which the Agent may run once it is installed. */
    scripts: string[];
    /** A skill of this name is installed there already and is replaced. */
    replaces: boolean;
  }[];
}

/** A skill Main wants taken off the skill list, or deleted; see the remove_skill tool. */
export interface SkillRemovalProposal {
  kind: "skill_removal";
  /** remove keeps the folder and can be undone in settings; delete removes the folder. */
  action: "remove" | "delete";
  scope: "global" | "project";
  name: string;
  description: string;
  /** The skill's folder as shown to the user. */
  displayPath: string;
}

/** An MCP server Main wants added; see the add_mcp_server tool. */
export interface McpProposal {
  kind: "mcp";
  name: string;
  /** The entry as it is saved, with each secret still a `{{secret:LABEL}}` placeholder. */
  config: McpServerConfig;
  /** The labels the user fills in on the card; the backend puts them in the entry it saves. */
  secrets: string[];
  /** Main's choice for a server whose connection test fails: not saving it, or saving it switched off. */
  onTestFailure: "discard" | "save_disabled";
}

/** An MCP server Main wants deleted; see the remove_mcp_server tool. */
export interface McpRemovalProposal {
  kind: "mcp_removal";
  name: string;
  /** The command it runs, or the origin it calls; never an argument, variable, header, path or query. */
  target: string;
  enabled: boolean;
}

/** What the backend did with a confirmed MCP server, recorded on the question for the waiting tool. */
export interface McpOutcome {
  saved: boolean;
  /** The same entry was in the configuration already, so it was neither tested nor written again. */
  existing?: boolean;
  enabled: boolean;
  state: string;
  tools: string[];
  error?: string;
}

export type HumanProposal =
  AgentProposal | TicketsProposal | SkillProposal | SkillRemovalProposal | McpProposal | McpRemovalProposal;

/** One question with its choices. */
export interface HumanQuestion {
  question: string;
  /** A few words naming the question on its step, when several are asked together. */
  label?: string;
  context?: string;
  options?: string[];
  /** Any number of `options` may be chosen, not just one. */
  multiple?: boolean;
  /**
   * Zero-based indexes into `options`: the choice the model would make itself,
   * one index unless `multiple`.
   *
   * It is what the model proceeds on when nobody answers in time, so it is a
   * commitment rather than a hint — and showing it lets the person accept the
   * obvious answer without reading every option.
   */
  recommended?: number[];
}

/**
 * A request holds its first question at the top level and, when the model asks
 * several at once, all of them in `questions`; one answer covers them all.
 */
export interface HumanRequest extends HumanQuestion {
  requestId: string;
  taskId: string;
  runId: string;
  questions?: HumanQuestion[];
  /** When the model stops waiting and proceeds on its recommendation. */
  expiresAt?: string;
  status: HumanRequestStatus;
  answer?: string;
  createdAt: string;
  answeredAt?: string;
  /** When it stopped waiting without an answer (`unanswered` or `cancelled`). */
  closedAt?: string;
  /** Records the replacement Run and the unresolved state to restore on edit rollback. */
  superseded?: { runId: string; status: "pending" | "unanswered" };
  /** What the backend did on confirming, when the change is applied there (an MCP server). */
  mcpOutcome?: McpOutcome;
  /** What the answer approves, when the question is a confirmation of a change. */
  proposal?: HumanProposal;
}

/**
 * Durable, deliberately small human-in-the-loop store. A request is a file so
 * a CLI, UI or another process can answer it without keeping the Main model
 * process alive. The answer is delivered through the ordinary Main Inbox by
 * the caller that owns the run.
 */
/**
 * Applies a confirmed change before the answer is recorded; what it returns is
 * recorded with the answer, so the tool waiting on it learns the result.
 */
export type BeforeAnswer = (
  request: HumanRequest,
  answer: string
) => Promise<void | { mcpOutcome?: McpOutcome }>;

export class HumanRequestStore {
  constructor(private readonly workspaceRoot: string) {}

  async create(
    input: HumanQuestion &
      Pick<HumanRequest, "taskId" | "runId" | "proposal" | "expiresAt"> & { questions?: HumanQuestion[] },
    requestId?: string
  ): Promise<HumanRequest> {
    const questions = (input.questions?.length ? input.questions : [input]).map(normalizeQuestion);
    if (questions.some((entry) => !entry.question)) throw new Error("human question must not be empty");
    const request: HumanRequest = {
      requestId: requestId ? safe(requestId) : id("human"),
      taskId: safe(input.taskId),
      runId: safe(input.runId),
      ...questions[0],
      ...(questions.length > 1 ? { questions } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.proposal ? { proposal: input.proposal } : {}),
      status: "pending",
      createdAt: now()
    };
    const path = this.path(request.taskId, request.requestId);
    await mkdir(join(this.workspaceRoot, request.taskId, "human", "requests"), { recursive: true });
    try {
      await writeFile(path, json(request), { flag: "wx" });
      return request;
    } catch (error) {
      if (!requestId || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await this.read(input.taskId, requestId);
      if (existing.question !== request.question || existing.runId !== request.runId)
        throw new Error("human request identity conflict");
      return existing;
    }
  }

  async read(taskId: string, requestId: string): Promise<HumanRequest> {
    return JSON.parse(await readFile(this.path(taskId, requestId), "utf8")) as HumanRequest;
  }

  /**
   * Requests recorded for a Task, oldest first.
   *
   * Launch and resume gates ask for `pending`: a pending question means the
   * Task is the user's until they answer it.
   */
  async list(taskId: string, status?: HumanRequestStatus): Promise<HumanRequest[]> {
    const directory = join(this.workspaceRoot, safe(taskId), "human", "requests");
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const requests: HumanRequest[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const request = await this.read(taskId, entry.name.slice(0, -5));
        if (!status || request.status === status) requests.push(request);
      } catch (error) {
        // A request removed since the listing, or written halfway, is skipped;
        // one that cannot be read must not hide a pending question.
        if (!(error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT"))
          throw error;
      }
    }
    return requests.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async answer(
    taskId: string,
    requestId: string,
    answer: string,
    beforeAnswer?: BeforeAnswer
  ): Promise<HumanRequest> {
    const path = this.path(taskId, requestId);
    return withFileLock(path, async () => {
      const request = await this.read(taskId, requestId);
      if (request.status === "answered") return request;
      if (request.status === "cancelled") throw new Error(`human request is cancelled: ${requestId}`);
      // `unanswered` is answerable: the model gave up waiting, the person did
      // not give up deciding.
      const next: HumanRequest = { ...request, status: "answered", answer: answer.trim(), answeredAt: now() };
      if (!next.answer) throw new Error("human answer must not be empty");
      const applied = await beforeAnswer?.(request, next.answer);
      if (applied?.mcpOutcome) next.mcpOutcome = applied.mcpOutcome;
      await atomicWrite(path, json(next));
      return next;
    });
  }

  /**
   * Block until the person answers, or the deadline passes.
   *
   * This is what makes `askhuman` an ordinary asynchronous tool: the answer
   * comes back as its tool result, so the transcript records a tool call and
   * its result instead of a fabricated user turn. It polls a file for the same
   * reason `SubagentQuestionStore.waitForAnswer` does — the answer arrives in
   * another process (the Dashboard), and nothing signals this one.
   *
   * The wait is deliberately short. A person may take days, and holding a Main
   * process and its context open for that is not viable, so a timeout is not a
   * failure: it hands the decision back to the model, which proceeds on the
   * recommended option and says so.
   */
  async waitForAnswer(
    taskId: string,
    requestId: string,
    options: { timeoutMs: number; pollMs?: number; isCancelled?: () => Promise<boolean> }
  ): Promise<{ status: "answered" | "timeout" | "cancelled"; request: HumanRequest }> {
    const pollMs = Math.max(50, options.pollMs ?? 250);
    const deadline = Date.now() + Math.max(0, options.timeoutMs);
    for (;;) {
      const request = await this.read(taskId, requestId);
      if (request.status === "answered") return { status: "answered", request };
      if (request.status === "cancelled") return { status: "cancelled", request };
      if (await options.isCancelled?.()) {
        const settled = await this.cancel(taskId, requestId);
        return settled.status === "answered"
          ? { status: "answered", request: settled }
          : { status: "cancelled", request: settled };
      }
      const remaining = deadline - Date.now();
      // Re-read once more before giving up: an answer landing inside the final
      // interval is a real answer, and reporting a timeout would discard it.
      if (remaining <= 0) {
        const settled = await this.read(taskId, requestId);
        return settled.status === "answered"
          ? { status: "answered", request: settled }
          : { status: settled.status === "cancelled" ? "cancelled" : "timeout", request: settled };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
    }
  }

  /**
   * Record that the model stopped waiting, without closing the question.
   *
   * A person answering late is still answering: `answer` accepts an unanswered
   * request exactly as it accepts a pending one.
   */
  async markUnanswered(taskId: string, requestId: string): Promise<HumanRequest> {
    const path = this.path(taskId, requestId);
    return withFileLock(path, async () => {
      const request = await this.read(taskId, requestId);
      if (request.status !== "pending") return request;
      const next: HumanRequest = { ...request, status: "unanswered", closedAt: now() };
      await atomicWrite(path, json(next));
      return next;
    });
  }

  async cancel(taskId: string, requestId: string): Promise<HumanRequest> {
    const path = this.path(taskId, requestId);
    return withFileLock(path, async () => {
      const request = await this.read(taskId, requestId);
      if (request.status !== "pending") return request;
      const next: HumanRequest = { ...request, status: "cancelled", closedAt: now() };
      await atomicWrite(path, json(next));
      return next;
    });
  }

  /**
   * Close a question a newer one replaces, whether or not it timed out: an
   * unanswered card stays answerable, so a replaced one must leave the page.
   */
  async withdraw(taskId: string, requestId: string): Promise<HumanRequest> {
    const path = this.path(taskId, requestId);
    return withFileLock(path, async () => {
      const request = await this.read(taskId, requestId);
      if (request.status !== "pending" && request.status !== "unanswered") return request;
      const next: HumanRequest = { ...request, status: "cancelled", closedAt: now() };
      await atomicWrite(path, json(next));
      return next;
    });
  }

  /** Questions in a replaced message's tail cannot accept decisions for the new branch. */
  async supersede(taskId: string, requestId: string, runId: string): Promise<void> {
    const path = this.path(taskId, requestId);
    await withFileLock(path, async () => {
      const request = await this.read(taskId, requestId);
      if (request.status !== "pending" && request.status !== "unanswered") return;
      await atomicWrite(
        path,
        json({ ...request, status: "cancelled", superseded: { runId, status: request.status } })
      );
    });
  }

  /** A rejected pre-spawn edit restores only questions retired by that edit. */
  async restoreSuperseded(taskId: string, requestId: string, runId: string): Promise<void> {
    const path = this.path(taskId, requestId);
    await withFileLock(path, async () => {
      const request = await this.read(taskId, requestId);
      if (request.status === "cancelled" && request.superseded?.runId === runId) {
        const { superseded, ...original } = request;
        await atomicWrite(path, json({ ...original, status: superseded.status }));
      }
      await syncDirectory(dirname(path));
    });
  }

  /** A retry after a lost HTTP response keeps the first answer and repairs a
   * missing Inbox write; enqueue never replaces an already consumed answer. */
  async submitAnswer(taskId: string, requestId: string, answer: string, beforeAnswer?: BeforeAnswer) {
    if (!answer.trim()) throw new Error("human answer must not be empty");
    const request = await this.answer(taskId, requestId, answer, beforeAnswer);
    // enqueue never replaces the consumed receipt a waiting tool may have
    // written between recording the answer and queuing this recovery copy.
    const message = await this.answerInbox(request).enqueue(answerMessage(request));
    return { request, message };
  }

  /**
   * Mark the durable copy of an answer as already delivered.
   *
   * An answer is written in two places on purpose: the request file, which a
   * blocked `askhuman` reads, and the Inbox, which is what reaches Main after a
   * restart. When the waiting tool got the answer itself, the Inbox copy is a
   * duplicate — left queued, it arrived as a second, unprompted instruction in
   * the next turn, telling Main to act on a decision it had already acted on.
   *
   * Consuming a message that was never queued, or was consumed already, is not
   * an error: both mean the same thing here.
   */
  async consumeAnswerMessage(taskId: string, requestId: string): Promise<void> {
    const request = await this.read(taskId, requestId);
    if (request.status !== "answered") return;
    const inbox = this.answerInbox(request);
    // A disk-only answer or failed Inbox write can reach the tool first.
    // Persist an already-consumed copy so a later submission repair cannot
    // turn the same accepted decision back into a new instruction.
    const queued = await inbox.enqueue(answerMessage(request, "consumed"));
    if (queued.state === "consumed") return;
    if (queued.state === "ready") await inbox.leaseMessage("main", queued.messageId);
    await inbox.consume(queued.messageId);
  }

  private answerInbox(request: HumanRequest): InboxStore {
    return new InboxStore(
      join(this.workspaceRoot, request.taskId, "runs", request.runId, "agents", "main", "inbox-store.json")
    );
  }

  private path(taskId: string, requestId: string): string {
    return join(this.workspaceRoot, safe(taskId), "human", "requests", `${safe(requestId)}.json`);
  }
}

/**
 * Blank options are dropped, and a recommendation is kept only where it points
 * at a real option, so the UI and the timeout path never guard against an
 * index that is not there.
 */
function normalizeQuestion(input: HumanQuestion): HumanQuestion {
  const choices = (input.options ?? [])
    .map((option, index) => ({ text: option.trim(), index }))
    .filter((option) => option.text);
  const recommended = [...new Set(input.recommended ?? [])]
    .map((index) => choices.findIndex((option) => option.index === index))
    .filter((index) => index >= 0)
    .slice(0, input.multiple ? undefined : 1);
  return {
    question: input.question.trim(),
    ...(input.label?.trim() ? { label: input.label.trim() } : {}),
    ...(input.context?.trim() ? { context: input.context.trim() } : {}),
    ...(choices.length ? { options: choices.map((option) => option.text) } : {}),
    ...(input.multiple && choices.length ? { multiple: true } : {}),
    ...(recommended.length ? { recommended } : {})
  };
}

/** What the model proceeds on for one question when nobody answers in time. */
export function recommendedAnswer(question: HumanQuestion): string | undefined {
  const chosen = (question.recommended ?? []).map((index) => question.options?.[index]).filter(Boolean);
  return chosen.length ? chosen.join("、") : undefined;
}

function answerMessage(request: HumanRequest, state: "ready" | "consumed" = "ready"): InboxMessage {
  return {
    messageId: `human-answer-${request.requestId}`,
    recipientAgentId: "main",
    kind: "human_command",
    eventId: `human-answer-event-${request.requestId}`,
    priority: 100,
    state,
    payload: {
      type: "human.answer",
      requestId: request.requestId,
      question: request.question,
      answer: request.answer,
      context: request.context,
      // What the backend did on confirming reaches Main even when the waiting tool gave up first.
      ...(request.mcpOutcome ? { mcpOutcome: request.mcpOutcome } : {})
    },
    createdAt: request.answeredAt ?? now()
  };
}

function safe(value: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error(`unsafe human request segment: ${value}`);
  return value;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
