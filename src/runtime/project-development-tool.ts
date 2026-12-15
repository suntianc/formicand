import {
  createProjectDevelopmentClient,
  type ProjectDevelopmentClient,
  type ProjectDevelopmentClientError
} from "./project-development-client.js";
import { pitfallsHint } from "./project-pitfalls.js";

export interface ProjectDevelopmentToolOptions {
  dashboardUrl: string;
  taskId: string;
  token?: string;
}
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
  "freeze_candidate",
  "attach_reviewer",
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
      "Open an isolated Direct preview or develop a ledger requirement in its checkout. Freeze a candidate for independent review and request a checked merge. get with full=true includes reviews, merges and delivery. The project and Task come from this conversation.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS] },
        draftId: {
          type: "string",
          description:
            "direct: omit to continue, new for independent work, list to inspect, or an existing draft ID to switch."
        },
        title: STRING,
        requirementId: STRING,
        developmentId: STRING,
        full: { type: "boolean" },
        goal: STRING,
        completionCriteria: STRINGS,
        continues: STRING,
        expectedRevision: { type: "integer" },
        reason: STRING,
        selfCheck: { type: "boolean" },
        basis: STRING,
        checks: { type: "array", items: CHECK },
        previousReviewId: STRING,
        reviewId: STRING,
        callId: STRING,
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
    async execute(input: Record<string, unknown>): Promise<Record<string, unknown>> {
      const request = bridge();
      const raw = await run(request, input);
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

  async function run(
    request: ProjectDevelopmentClient,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const action = typeof input.action === "string" ? input.action : "";
    if (action === "direct") return request({ action, draftId: input.draftId, title: input.title });
    if (action === "preview_direct") return request({ action, draftId: input.draftId, checks: input.checks });
    if (action === "promote_direct")
      return request({
        action,
        draftId: input.draftId,
        requirementId: input.requirementId,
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
        ...(input.completionCriteria === undefined ? {} : { completionCriteria: input.completionCriteria })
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
        note: "The target branch may have moved while this was paused: merge its new commits into the checkout and rerun the checks before continuing."
      };
    }

    const review = request.reviews;
    if (action === "freeze_candidate")
      return review({
        action: "start",
        developmentId: input.developmentId,
        previousReviewId: input.previousReviewId
      });
    if (action === "attach_reviewer")
      return review({ action: "attach_reviewer", reviewId: input.reviewId, callId: input.callId });
    if (action === "complete_review")
      return review({
        action: "complete",
        reviewId: input.reviewId,
        verdict: input.verdict,
        summary: input.summary
      });

    const merges = request.merges;
    if (action === "request_merge") {
      if (input.selfCheck === true && input.checks !== undefined)
        throw new Error("selfCheck 使用 mergeChecks，由执行后端记录结果，不再传 checks");
      if (input.checks !== undefined)
        await review({
          action: "plan",
          developmentId: input.developmentId,
          channel: "self",
          basis: input.basis ?? "Maestro ran these checks on the committed candidate.",
          checks: input.checks
        });
      return merges({
        action: "request",
        developmentId: input.developmentId,
        ...(input.selfCheck === true ? { selfCheck: true } : {}),
        ...(input.mergeChecks === undefined ? {} : { checks: input.mergeChecks }),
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
  let created: Record<string, unknown>;
  try {
    created = await request({
      action: "create",
      requirementId: input.requirementId,
      goal: input.goal,
      completionCriteria: input.completionCriteria,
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
      "unintegratedWorkspaces",
      "status",
      "revision",
      "reason"
    ]),
    ...(workspace
      ? { workspace: pick(workspace, ["workspaceId", "state", "directory", "branch", "error"]) }
      : {})
  };
}

function briefFinding(value: Row): Row {
  const detail = typeof value.detail === "string" ? value.detail : "";
  return {
    ...pick(value, ["findingId", "title", "blocking", "basis", "location"]),
    ...(detail ? { detail: detail.length > DETAIL_LIMIT ? `${detail.slice(0, DETAIL_LIMIT)}…` : detail } : {})
  };
}

export function briefReview(value: Row): Row {
  const candidate = value.candidate as Row | undefined;
  const reviewer = value.reviewer as Row | undefined;
  const verdict = value.verdict as Row | undefined;
  const conclusion = reviewer?.conclusion as Row | undefined;
  return {
    ...pick(value, ["reviewId", "developmentId", "protectedPaths", "state", "previousReviewId", "drift"]),
    ...(candidate ? { commit: candidate.commit } : {}),
    ...(reviewer
      ? { reviewer: { callId: reviewer.callId, ...(conclusion ? { verdict: conclusion.verdict } : {}) } }
      : {}),
    ...(verdict ? { verdict: pick(verdict, ["summary"]) } : {}),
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
  for (const key of ["development", "review", "merge", "plan", "qualification", "view"]) {
    const value = result[key] as { developmentId?: unknown } | null | undefined;
    if (value && typeof value.developmentId === "string") return value.developmentId;
  }
  return undefined;
}
