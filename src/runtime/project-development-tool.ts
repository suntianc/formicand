import {
  createProjectDevelopmentClient,
  type ProjectDevelopmentClient,
  type ProjectDevelopmentClientError
} from "./project-development-client.js";
import { pitfallsHint } from "./project-pitfalls.js";

import type { TicketsProposal } from "./human.js";
export type TicketProposal = TicketsProposal & { expectedRevision: number };

export interface TicketConfirmation {
  confirmed: boolean;
  requestId?: string;
  /** answered or cancelled. */
  status: string;
  answer?: string;
}

export interface ProjectDevelopmentToolOptions {
  dashboardUrl: string;
  taskId: string;
  token?: string;
}

/** Shows the proposal to the user and waits; absent where no one can be asked. */
export type ConfirmTickets = (proposal: TicketProposal) => Promise<TicketConfirmation>;

const CHECK = {
  type: "object",
  properties: {
    name: { type: "string" },
    command: { type: "string" },
    exitCode: { type: "integer" },
    output: { type: "string" }
  },
  required: ["name", "exitCode"]
} as const;

const TICKET_FIELDS = {
  title: { type: "string" },
  scope: { type: "array", items: { type: "string" } },
  criteria: {
    type: "array",
    items: {
      type: "object",
      properties: { text: { type: "string" }, command: { type: "string" }, manual: { type: "string" } },
      required: ["text"]
    }
  },
  preserve: { type: "array", items: { type: "string" } },
  outOfScope: { type: "array", items: { type: "string" } },
  dependsOn: { type: "array", items: { type: "string" } }
} as const;

const ACTIONS = [
  "direct",
  "preview_direct",
  "promote_direct",
  "create",
  "get",
  "query",
  "update",
  "pause",
  "resume",
  "withdraw",
  "propose_tickets",
  "revise_ticket",
  "start_ticket",
  "integrate_ticket",
  "sync_target",
  "freeze_candidate",
  "attach_reviewer",
  "record_finding",
  "rule_findings",
  "record_rework",
  "change_approach",
  "complete_review",
  "request_merge",
  "apply_merge"
] as const;

/** The parameters each action takes are described in the requirement-delivery skill, not here. */
const STRING = { type: "string" } as const;
const STRINGS = { type: "array", items: STRING } as const;

/**
 * The Main tool over requirement development records and their reviews.
 *
 * Kept out of the Pi extension so the production path — this executor and its
 * real HTTP bridge — can be exercised without a model. The extension only
 * registers it.
 *
 * Its schema stays short because every request carries it: what each action
 * takes lives in the requirement-delivery skill, which Main loads only when it
 * develops a requirement, and the program checks every argument itself.
 */
export function createProjectDevelopmentTool(options: ProjectDevelopmentToolOptions) {
  // The bridge is built on first call. Registration must not depend on this
  // run's credential: a delegated subprocess keeps the Dashboard URL while the
  // run credential is removed, and a missing credential must disable only this
  // tool rather than abort every later registration in the extension.
  let client: ReturnType<typeof createProjectDevelopmentClient> | undefined;
  const bridge = () => (client ??= createProjectDevelopmentClient(options));
  return {
    name: "project_development",
    label: "Project Development",
    description:
      "For small or iterative edits, direct opens this conversation's isolated checkout without a requirement. preview_direct shows its diff with checks. For formal delivery, create or continue one with its isolated Git checkout, split tickets when needed, review a fixed candidate, merge it through the project's shared entry. Load requirement-delivery for formal work: promote_direct accepts create fields and transfers the draft to Quick. Results are brief; get with full=true returns the whole record with its tickets, reviews, merges and delivery. Each result's next field is the step the program expects. The project and Task come from this conversation.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS] },
        requirementId: STRING,
        developmentId: STRING,
        full: { type: "boolean" },
        request: STRING,
        goal: STRING,
        completionCriteria: STRINGS,
        route: { type: "string", enum: ["quick", "full"] },
        continues: STRING,
        expectedRevision: { type: "integer" },
        reason: STRING,
        technicalSplit: { type: "boolean" },
        selfCheck: { type: "boolean" },
        tickets: {
          type: "array",
          items: {
            type: "object",
            properties: { ticketId: STRING, ...TICKET_FIELDS },
            required: ["ticketId", "title", "criteria"]
          }
        },
        ticketId: STRING,
        changes: { type: "object", properties: TICKET_FIELDS },
        kind: { type: "string", enum: ["independent", "combined"] },
        basis: STRING,
        checks: { type: "array", items: CHECK },
        previousReviewId: STRING,
        authorCallId: STRING,
        mapping: {
          type: "array",
          items: {
            type: "object",
            properties: { requirement: STRING, evidence: STRING },
            required: ["requirement", "evidence"]
          }
        },
        reviewId: STRING,
        callId: STRING,
        title: STRING,
        detail: STRING,
        location: STRING,
        blocking: { type: "boolean" },
        findingBasis: STRING,
        rawFailure: STRING,
        rulings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              findingId: STRING,
              decision: { type: "string", enum: ["fix", "dismiss"] },
              category: { type: "string", enum: ["false_positive", "out_of_scope", "deferred", "other"] },
              basis: STRING
            },
            required: ["findingId", "decision", "basis"]
          }
        },
        findingIds: STRINGS,
        fromCallId: STRING,
        continuationCallId: STRING,
        approach: {
          type: "string",
          enum: ["fresh_executor", "revised_ticket", "new_plan", "deliver_partial"]
        },
        verdict: { type: "string", enum: ["passed", "failed"] },
        summary: STRING,
        mergeChecks: {
          type: "array",
          items: {
            type: "object",
            properties: { name: STRING, command: STRING },
            required: ["name", "command"]
          }
        },
        retro: {
          type: "object",
          properties: {
            pitfalls: STRING,
            nothing: STRING,
            improvements: {
              type: "array",
              items: {
                type: "object",
                properties: { title: STRING, content: STRING },
                required: ["title", "content"]
              }
            }
          }
        },
        ledger: {
          type: "object",
          properties: {
            summary: STRING,
            summaryUnchanged: STRING,
            history: STRING,
            description: STRING,
            descriptionUnchanged: { type: "boolean" }
          }
        }
      },
      required: ["action"],
      additionalProperties: false
    },
    async execute(
      input: Record<string, unknown>,
      confirm?: ConfirmTickets
    ): Promise<Record<string, unknown>> {
      const request = bridge();
      const raw = await run(request, input, confirm);
      // A full read is the whole record by request; everything else is the
      // part that changed, so the conversation does not carry each record
      // again with every step.
      const result = input.action === "get" && input.full === true ? raw : brief(raw);
      // The checks outlive this call. Their outcome, with the next step, comes
      // back as an Inbox event; the next step worked out now would be stale.
      if (raw.pending === true)
        return {
          ...result,
          note: "The checks are running in the background. Their result, with the next step, arrives as a message that wakes you, so do not repeat this call: do other work or park with sleep_until."
        };
      const developmentId = developmentOf(input, raw);
      if (!developmentId) return result;
      try {
        const { next } = await request({ action: "next", developmentId });
        return { ...result, next };
        // eslint-disable-next-line no-restricted-syntax -- the next step is a hint beside a result that already succeeded; failing to work it out must not turn that success into an error
      } catch {
        return result;
      }
    }
  };

  async function proposeTickets(
    request: ProjectDevelopmentClient,
    input: Record<string, unknown>,
    confirm: ConfirmTickets | undefined
  ) {
    const developmentId = input.developmentId;
    const { tickets: drafted } = await request({
      action: "write_tickets",
      op: "propose",
      ...(input.technicalSplit === true ? { technicalSplit: true } : {}),
      developmentId,
      tickets: input.tickets
    });
    const set = drafted as TicketSetView;
    const drafts = set.tickets.filter((ticket) => ticket.state === "draft");
    if (!drafts.length) return { confirmed: true, tickets: set };
    if (!confirm)
      return {
        confirmed: false,
        tickets: set,
        instruction: "The drafts are saved; only Main can ask the user to confirm them."
      };
    const { development } = await request({ action: "get", developmentId });
    const answer = await confirm({
      kind: "tickets",
      action: "propose",
      developmentId: String(developmentId),
      requirementTitle: titleOf(development),
      expectedRevision: set.revision,
      tickets: drafts
    });
    if (!answer.confirmed) return unconfirmed(answer, set, "The drafts stay unconfirmed.");
    const { tickets } = await request({
      action: "write_tickets",
      op: "confirm",
      decisionId: answer.requestId,
      developmentId,
      expectedRevision: set.revision
    });
    return { confirmed: true, tickets };
  }

  async function reviseTicket(
    request: ProjectDevelopmentClient,
    input: Record<string, unknown>,
    confirm: ConfirmTickets | undefined
  ) {
    const developmentId = input.developmentId;
    const { tickets: current } = await request({ action: "tickets", developmentId });
    const set = current as TicketSetView;
    const write = {
      action: "write_tickets",
      op: "revise",
      developmentId,
      ticketId: input.ticketId,
      changes: input.changes,
      reason: input.reason,
      expectedRevision: set.revision
    };
    const { tickets: preview } = await request({ ...write, dryRun: true });
    if ((preview as TicketSetView).revision === set.revision) return { confirmed: true, tickets: set };
    if (!confirm) throw new Error("A confirmed ticket changes only after the user confirms it on Main.");
    const { development } = await request({ action: "get", developmentId });
    const pick = (view: TicketSetView) => view.tickets.find((ticket) => ticket.ticketId === input.ticketId)!;
    const answer = await confirm({
      kind: "tickets",
      action: "revise",
      developmentId: String(developmentId),
      requirementTitle: titleOf(development),
      tickets: [pick(preview as TicketSetView)],
      previous: pick(set),
      expectedRevision: set.revision,
      changes: input.changes as Record<string, unknown>,
      reason: String(input.reason ?? "")
    });
    if (!answer.confirmed) return unconfirmed(answer, set, "The ticket is unchanged.");
    const { tickets } = await request({ ...write, decision: answer.answer, decisionId: answer.requestId });
    return { confirmed: true, tickets };
  }

  async function run(
    request: ProjectDevelopmentClient,
    input: Record<string, unknown>,
    confirm?: ConfirmTickets
  ): Promise<Record<string, unknown>> {
    const action = typeof input.action === "string" ? input.action : "";
    if (action === "direct") return request({ action });
    if (action === "preview_direct") return request({ action, checks: input.checks });
    if (action === "promote_direct")
      return request({
        action,
        requirementId: input.requirementId,
        request: input.request,
        goal: input.goal,
        completionCriteria: input.completionCriteria,
        continues: input.continues
      });
    if (action === "create") return create(request, input);
    if (action === "get")
      return input.full === true
        ? request.deliveries({ action: "view", developmentId: input.developmentId })
        : request({ action, developmentId: input.developmentId });
    if (action === "query") return request({ action });
    if (action === "update")
      return request({
        action,
        developmentId: input.developmentId,
        expectedRevision: input.expectedRevision,
        ...(input.goal === undefined ? {} : { goal: input.goal }),
        ...(input.completionCriteria === undefined ? {} : { completionCriteria: input.completionCriteria }),
        ...(input.route === undefined ? {} : { route: input.route })
      });
    if (action === "pause" || action === "withdraw")
      return request({
        action: "update",
        developmentId: input.developmentId,
        expectedRevision: input.expectedRevision,
        status: action === "pause" ? "paused" : "withdrawn",
        reason: input.reason
      });
    if (action === "resume") {
      const resumed = await request({
        action: "update",
        developmentId: input.developmentId,
        expectedRevision: input.expectedRevision,
        status: "active"
      });
      return {
        ...(await withWorkspace(request, resumed)),
        note: "The target branch may have moved while this was paused: merge its new commits into the checkout (sync_target on the full route) and rerun the checks before continuing."
      };
    }
    if (action === "propose_tickets") return proposeTickets(request, input, confirm);
    if (action === "revise_ticket") return reviseTicket(request, input, confirm);
    if (action === "sync_target") return request({ action, developmentId: input.developmentId });
    if (action === "start_ticket")
      return request({ action, developmentId: input.developmentId, ticketId: input.ticketId });
    if (action === "integrate_ticket")
      return request({
        action,
        developmentId: input.developmentId,
        ticketId: input.ticketId,
        ...(input.selfCheck === true ? { selfCheck: true } : {}),
        ...(input.mergeChecks === undefined ? {} : { checks: input.mergeChecks })
      });

    const review = request.reviews;
    if (action === "freeze_candidate") return freezeCandidate(review, input);
    if (action === "attach_reviewer")
      return review({ action: "attach_reviewer", reviewId: input.reviewId, callId: input.callId });
    if (action === "record_finding")
      return review({
        action: "record_finding",
        reviewId: input.reviewId,
        title: input.title,
        detail: input.detail,
        ...(input.location === undefined ? {} : { location: input.location }),
        blocking: input.blocking,
        ...(input.findingBasis === undefined ? {} : { basis: input.findingBasis }),
        ...(input.checks === undefined ? {} : { checks: input.checks }),
        ...(input.rawFailure === undefined ? {} : { rawFailure: input.rawFailure })
      });
    if (action === "rule_findings") return ruleFindings(review, input);
    if (action === "record_rework")
      return review({
        action: "record_rework",
        reviewId: input.reviewId,
        findingIds: input.findingIds,
        fromCallId: input.fromCallId,
        continuationCallId: input.continuationCallId
      });
    if (action === "change_approach")
      return review({
        action: "change_approach",
        reviewId: input.reviewId,
        approach: input.approach,
        basis: input.basis
      });
    if (action === "complete_review")
      return review({
        action: "complete",
        reviewId: input.reviewId,
        verdict: input.verdict,
        summary: input.summary,
        checks: input.checks
      });

    const merges = request.merges;
    if (action === "request_merge") {
      // Main's own checks go with the request: on the quick route they are
      // the review, recorded first so the program can refuse them when the
      // project's rules ask for an independent Reviewer.
      if (input.selfCheck === true && input.checks !== undefined)
        throw new Error("selfCheck 使用 mergeChecks，由执行后端记录结果，不再传 checks");
      if (input.checks !== undefined)
        await review({
          action: "plan",
          developmentId: input.developmentId,
          channel: "self",
          basis: input.basis ?? "Main ran these checks on the committed candidate.",
          checks: input.checks
        });
      return merges({
        action: "request",
        developmentId: input.developmentId,
        ...(input.selfCheck === true ? { selfCheck: true } : {}),
        ...(input.mergeChecks === undefined ? {} : { checks: input.mergeChecks }),
        ...(input.retro === undefined ? {} : { retro: input.retro }),
        ...(input.ledger === undefined ? {} : { ledger: input.ledger })
      });
    }
    if (action === "apply_merge") return merges({ action: "apply" });
    throw new Error(`未知的开发记录操作：${String(action)}`);
  }
}

/** A requirement keeps at most one open development: an existing one is continued, not duplicated. */
async function create(request: ProjectDevelopmentClient, input: Record<string, unknown>) {
  if (typeof input.requirementId === "string" && input.continues === undefined) {
    const found = await latestDevelopment(request, input.requirementId);
    const status = found?.status;
    if (found && (status === "active" || status === "paused"))
      return {
        ...(await withWorkspace(request, { development: found })),
        continued: true,
        note:
          status === "paused"
            ? "This requirement already has a paused development: resume it (with its revision) when the user wants it continued."
            : "This requirement already has an open development: continue it."
      };
    if (found && status === "withdrawn")
      return {
        development: found,
        note: "The latest development of this requirement was withdrawn. Tell the user why it was dropped; once they confirm this is the same work, create again with continues set to its developmentId."
      };
  }
  // The user's words are required so the program can learn them as an alias.
  if (typeof input.request !== "string" || !input.request.trim())
    throw new Error("create 需要 request：用户对这个功能的原话");
  let created: Record<string, unknown>;
  try {
    created = await request({
      action: "create",
      requirementId: input.requirementId,
      request: input.request,
      goal: input.goal,
      completionCriteria: input.completionCriteria,
      route: input.route ?? "quick",
      ...(input.continues === undefined ? {} : { continues: input.continues })
    });
  } catch (error) {
    // Another call opened it first; continue that one.
    const existing = (error as ProjectDevelopmentClientError).developmentId;
    if ((error as ProjectDevelopmentClientError).code !== "development_exists" || !existing) throw error;
    return {
      ...(await withWorkspace(request, await request({ action: "get", developmentId: existing }))),
      continued: true,
      note: "This requirement already has an open development: continue it."
    };
  }
  // Main is told once, when the requirement's checkout opens, to read its pitfalls.
  const directory = (created.development as { workspace?: { directory?: string } } | undefined)?.workspace
    ?.directory;
  const pitfalls = directory ? await pitfallsHint(directory) : undefined;
  // The development already exists; a failed read only loses the branch hint.
  const picked =
    typeof input.continues === "string"
      ? await pickedUp(request, input.continues).catch((error: unknown) => ({
          developmentId: input.continues,
          note: `Could not read the withdrawn development (${error instanceof Error ? error.message : String(error)}); start from the target branch.`
        }))
      : undefined;
  return { ...created, ...(pitfalls ? { pitfalls } : {}), ...(picked ? { continues: picked } : {}) };
}

/** The requirement's open development, or its latest one; none before its first. */
async function latestDevelopment(request: ProjectDevelopmentClient, requirementId: string) {
  try {
    const { development } = await request({ action: "find_by_requirement", requirementId });
    return development as { developmentId: string; status: string } & Record<string, unknown>;
  } catch (error) {
    if ((error as ProjectDevelopmentClientError).code === "not_found") return undefined;
    throw error;
  }
}

/** A development Main continues here gets its checkout on this machine first. */
async function withWorkspace(request: ProjectDevelopmentClient, result: Record<string, unknown>) {
  const development = result.development as
    { developmentId: string; status: string; workspace?: { state?: string } } | undefined;
  if (!development || development.workspace?.state === "ready") return result;
  if (development.status !== "active" && development.status !== "paused") return result;
  return request({ action: "ensure_workspace", developmentId: development.developmentId });
}

/**
 * Freeze a candidate for an independent Reviewer. On the quick route the
 * review starts by recording that channel; Main no longer records it as a
 * separate step.
 */
async function freezeCandidate(review: ProjectDevelopmentClient["reviews"], input: Record<string, unknown>) {
  const start = () =>
    review({
      action: "start",
      developmentId: input.developmentId,
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      ...(input.ticketId === undefined ? {} : { ticketId: input.ticketId }),
      ...(input.previousReviewId === undefined ? {} : { previousReviewId: input.previousReviewId }),
      ...(input.authorCallId === undefined ? {} : { authorCallId: input.authorCallId }),
      ...(input.mapping === undefined ? {} : { mapping: input.mapping })
    });
  try {
    return await start();
  } catch (error) {
    const code = (error as ProjectDevelopmentClientError).code;
    if (code !== "review_plan_missing" && code !== "review_channel_mismatch") throw error;
  }
  await review({
    action: "plan",
    developmentId: input.developmentId,
    channel: input.kind ?? "independent",
    basis: input.basis ?? "An independent Reviewer checks this candidate.",
    checks: input.checks ?? []
  });
  return start();
}

/** All of a review's rulings in one call; one that is refused stops the rest and says which stood. */
async function ruleFindings(review: ProjectDevelopmentClient["reviews"], input: Record<string, unknown>) {
  if (!Array.isArray(input.rulings) || !input.rulings.length)
    throw new Error("rule_findings 需要 rulings：每条发现一项 findingId、decision、basis");
  const rulings = input.rulings as Record<string, unknown>[];
  let result: Record<string, unknown> = {};
  for (const [index, ruling] of rulings.entries()) {
    try {
      result = await review({
        action: "rule_finding",
        reviewId: input.reviewId,
        findingId: ruling.findingId,
        decision: ruling.decision,
        ...(ruling.category === undefined ? {} : { category: ruling.category }),
        basis: ruling.basis
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const done = rulings.slice(0, index).map((item) => String(item.findingId));
      throw new Error(
        `${String(ruling.findingId)}：${message}${done.length ? `（之前的 ${done.join("、")} 已判，不要重复）` : ""}`,
        { cause: error }
      );
    }
  }
  return result;
}

/** The longest finding text a brief result carries; get with full=true has the rest. */
const DETAIL_LIMIT = 1500;

type Row = Record<string, unknown>;

function pick(value: Row, keys: string[]): Row {
  return Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
}

function briefDevelopment(value: Row): Row {
  const workspace = value.workspace as Row | undefined;
  return {
    ...pick(value, [
      "developmentId",
      "requirementId",
      "requirementTitle",
      "route",
      "status",
      "revision",
      "reason"
    ]),
    ...(workspace ? { workspace: pick(workspace, ["state", "directory", "branch", "error"]) } : {})
  };
}

function briefFinding(value: Row): Row {
  const ruling = value.ruling as Row | undefined;
  const detail = typeof value.detail === "string" ? value.detail : "";
  return {
    ...pick(value, ["findingId", "title", "blocking", "basis", "location", "state"]),
    // Main reads a finding to rule it; once ruled, its text is in the conversation already.
    ...(ruling
      ? { ruling: pick(ruling, ["decision", "category"]) }
      : detail
        ? { detail: detail.length > DETAIL_LIMIT ? `${detail.slice(0, DETAIL_LIMIT)}…` : detail }
        : {})
  };
}

export function briefReview(value: Row): Row {
  const candidate = value.candidate as Row | undefined;
  const reviewer = value.reviewer as Row | undefined;
  const verdict = value.verdict as Row | undefined;
  const conclusion = reviewer?.conclusion as Row | undefined;
  return {
    ...pick(value, ["reviewId", "developmentId", "kind", "state", "previousReviewId", "drift"]),
    ...(candidate ? { commit: candidate.commit } : {}),
    ...(reviewer
      ? { reviewer: { callId: reviewer.callId, ...(conclusion ? { verdict: conclusion.verdict } : {}) } }
      : {}),
    ...(verdict ? { verdict: pick(verdict, ["summary", "approach"]) } : {}),
    findings: ((value.findings as Row[] | undefined) ?? []).map(briefFinding)
  };
}

function briefMerge(value: Row): Row {
  const checks = (value.checks as Row[] | undefined) ?? [];
  const failed = checks.filter((check) => typeof check.exitCode === "number" && check.exitCode !== 0);
  return {
    ...pick(value, ["mergeId", "developmentId", "state", "targetBranch", "mergeCommit", "detail"]),
    ...((value.reasons as unknown[] | undefined)?.length ? { reasons: value.reasons } : {}),
    ...(failed.length ? { failedChecks: failed.map((check) => check.name) } : {})
  };
}

function briefTickets(value: Row): Row {
  return {
    ...pick(value, ["developmentId", "revision"]),
    tickets: ((value.tickets as Row[] | undefined) ?? []).map((ticket) =>
      pick(ticket, ["ticketId", "title", "state", "dependsOn", "reviewId"])
    )
  };
}

function briefPlan(value: Row): Row {
  return {
    ...pick(value, ["developmentId", "channel"]),
    checks: ((value.checks as Row[] | undefined) ?? []).length
  };
}

/**
 * What a call changed, without the record around it: a step does not need the
 * goal, criteria, baseline and every check echoed back again.
 */
function brief(result: Row): Row {
  const shapes: Record<string, (value: Row) => Row> = {
    development: briefDevelopment,
    review: briefReview,
    merge: briefMerge,
    tickets: briefTickets,
    plan: briefPlan
  };
  return Object.fromEntries(
    Object.entries(result).map(([key, value]) => {
      if (key === "developments" && Array.isArray(value))
        return [key, (value as Row[]).map(briefDevelopment)];
      const shape = shapes[key] as ((value: Row) => Row) | undefined;
      return shape && value && typeof value === "object" && !Array.isArray(value)
        ? [key, shape(value as Row)]
        : [key, value];
    })
  );
}

interface TicketSetView {
  developmentId: string;
  revision: number;
  tickets: (Record<string, unknown> & { ticketId: string; state: string })[];
}

function titleOf(development: unknown): string {
  const record = development as { requirementTitle?: string; goal?: string } | undefined;
  return record?.requirementTitle || record?.goal || "";
}

function unconfirmed(answer: TicketConfirmation, tickets: TicketSetView, unchanged: string) {
  return {
    confirmed: false,
    status: answer.status,
    ...(answer.answer ? { answer: answer.answer } : {}),
    tickets,
    instruction:
      answer.status === "answered"
        ? `${unchanged} If the answer asks for changes, apply them and call again; otherwise stop and tell the user.`
        : `${unchanged} The card was cancelled; work only on confirmed tickets as they stand.`
  };
}

/** What a new development picks up: the withdrawn one's reason and any branch still holding its work. */
async function pickedUp(request: ProjectDevelopmentClient, developmentId: string) {
  const { development } = (await request({ action: "get", developmentId })) as {
    development: { reason?: string; workspace?: { branch?: string; state?: string } };
  };
  // A withdrawn development's checkout and branch are deleted once nothing runs in them.
  const branch = development.workspace?.state === "removed" ? undefined : development.workspace?.branch;
  return {
    developmentId,
    ...(development.reason ? { reason: development.reason } : {}),
    note: branch
      ? `Branch ${branch} still holds the withdrawn work: merge in what the user still wants rather than writing it again.`
      : "The withdrawn work is no longer kept on this machine; start from the target branch."
  };
}

/** The development a call acted on, from its arguments or from what it returned. */
function developmentOf(input: Record<string, unknown>, result: Record<string, unknown>): string | undefined {
  if (typeof input.developmentId === "string" && input.developmentId) return input.developmentId;
  for (const key of ["development", "review", "merge", "tickets", "plan", "qualification", "view"]) {
    const value = result[key] as { developmentId?: unknown } | null | undefined;
    if (value && typeof value.developmentId === "string") return value.developmentId;
  }
  return undefined;
}
