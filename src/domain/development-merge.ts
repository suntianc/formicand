import {
  reviewCandidate,
  reviewChannel,
  type DevelopmentReview,
  type ReviewCandidate
} from "./development-review.js";
import { developmentBranch } from "./project-development.js";
import {
  ProjectDataInvalidError,
  ledgerDescription,
  ledgerHistoryText,
  ledgerIdentifier
} from "./project-ledger.js";
import { now } from "./types.js";

/**
 * One application to the project's shared merge entry.
 *
 * Every Main keeps its own development checkout, but the target branch has one
 * writer: the execution backend named by the merge configuration. A request is
 * a durable, project-scoped operation, so two backends can compete without
 * either using a per-requirement lock as the project's coordination. The state
 * is the durable identity a later process reconciles against real Git facts.
 */
export type MergeState =
  /** Queued for the configured target; not started yet. */
  | "waiting"
  /** The execution backend is updating the target (or was interrupted doing so). */
  | "applying"
  /** The target now contains this candidate; `mergeCommit` is the actual SHA. */
  | "merged"
  /** A real Git conflict left the target untouched. */
  | "conflict"
  /** The combined version failed its checks, the candidate moved, or acceptance no longer matches. */
  | "check_failed"
  /** The operation itself failed for a locatable reason; the target was not confirmed updated. */
  | "failed";

export const MERGE_STATES: readonly MergeState[] = [
  "waiting",
  "applying",
  "merged",
  "conflict",
  "check_failed",
  "failed"
];

/**
 * One check that ran (or will run) on the combined target-plus-candidate
 * version. `exitCode`/`output`/`at` are absent while the request is still
 * queued, so a reader can tell "not run yet" from "passed".
 */
export interface MergeCheck {
  name: string;
  command: string;
  exitCode?: number;
  output?: string;
  at?: string;
}

/**
 * What a merged operation hands to the ledger/board ticket.
 *
 * It is the same identity every time, so a retry can reconcile the receipt
 * instead of merging the candidate again.
 */
export interface MergeReceipt {
  mergeId: string;
  developmentId: string;
  requirementId: string;
  candidateCommit: string;
  mergedCommit: string;
  targetBranch: string;
  mergedAt: string;
}

/**
 * The accepted version a request brings to the shared entry.
 *
 * The requester qualifies its own checkout (or reads a passed review), and the
 * execution backend re-checks these shared facts instead of trusting a model
 * claim. The approved commit/tree are frozen with the request, so a later pass
 * on a different version cannot approve this candidate.
 */
export interface MergeAcceptance {
  channel: "self" | "independent" | "combined";
  approvedCommit: string;
  approvedTree: string;
  reviewId?: string;
  /** Approved as the version the program produced by bringing in every reviewed ticket. */
  tickets?: true;
  /** The requirement's retro, done once before its last merge. */
  retro?: MergeRetro;
  /** What the ledger says after this merge; written to the requirement only once it is delivered. */
  ledger?: MergeLedgerUpdate;
}

/**
 * The requirement's ledger after this development: its summary rewritten as the
 * feature now is, or why it stays; one history line; and a new description when
 * what the feature does, whom it serves or its scope changed.
 */
export interface MergeLedgerUpdate {
  summary?: string;
  /** Why the summary stays as it is; present exactly when `summary` is not. */
  summaryUnchanged?: string;
  history: string;
  /** Absent: the description stays. */
  description?: string;
}

const SUMMARY_MAX = 20000;
const UNCHANGED_MAX = 1000;

/** Main may supply just the rules that changed. Validate conflicts before applying defaults. */
export function ledgerUpdateInput(value: unknown, fallback: MergeLedgerUpdate): MergeLedgerUpdate {
  if (value === undefined || value === null) return storedLedgerUpdate({ ...fallback });
  if (typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError(
      "台账更新须为对象：{ summary 或 summaryUnchanged, history, description 或 descriptionUnchanged }"
    );
  const input = value as Record<string, unknown>;
  if (input.summary !== undefined && input.summaryUnchanged !== undefined)
    throw new ProjectDataInvalidError(
      "台账更新须且只能写一项：summary（新的现状）或 summaryUnchanged（现状为什么不变）"
    );
  if (input.description !== undefined && input.descriptionUnchanged !== undefined)
    throw new ProjectDataInvalidError(
      "台账更新只能写一项：description（新的功能描述）或 descriptionUnchanged"
    );
  if (input.descriptionUnchanged !== undefined && input.descriptionUnchanged !== true)
    throw new ProjectDataInvalidError(
      "功能有了大的变动（做的事、服务的人或范围变了）时写 description（新的功能描述），否则写 descriptionUnchanged: true"
    );
  return storedLedgerUpdate({
    ...(input.summary === undefined && input.summaryUnchanged === undefined
      ? { summary: fallback.summary, summaryUnchanged: fallback.summaryUnchanged }
      : {}),
    ...(input.description === undefined && input.descriptionUnchanged === undefined
      ? { description: fallback.description }
      : {}),
    history: fallback.history,
    ...input
  });
}

/** A stored ledger update, or Main's input once its choices are checked. */
function storedLedgerUpdate(input: Record<string, unknown>): MergeLedgerUpdate {
  return {
    ...(input.summary !== undefined
      ? { summary: bounded(input.summary, "新的现状", SUMMARY_MAX) }
      : { summaryUnchanged: bounded(input.summaryUnchanged, "现状不变的理由", UNCHANGED_MAX) }),
    history: ledgerHistoryText(input.history),
    ...(input.description === undefined ? {} : { description: ledgerDescription(input.description) })
  };
}

function mergeLedgerUpdate(value: unknown): MergeLedgerUpdate {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("合入的台账更新必须是对象");
  return storedLedgerUpdate(value as Record<string, unknown>);
}

/**
 * What in a requirement's records points at a trap worth a pitfall entry:
 * rework rounds, changes of approach, blocking findings let through and
 * merges that did not land. All zero means there is nothing to look back on.
 */
export interface RetroSignals {
  reworkRounds: number;
  changedApproach: number;
  dismissedBlocking: number;
  failedMerges: number;
}

/**
 * A requirement's retro. It exists to keep the repository's pitfalls: the
 * outcome is either the pitfall entries it added, merged or removed (in a
 * commit on top of the approved version that touches only `docs/pitfalls/`),
 * or nothing to record, with why.
 */
export interface MergeRetro {
  outcome: "pitfalls" | "nothing";
  summary: string;
  signals: RetroSignals;
  /**
   * Changes to the agents' environment (code structure, checks, tests,
   * instructions, tools) that would stop the trap better than a pitfall. Each
   * is registered as a ledger requirement whose source is `retro:<requirementId>`.
   */
  improvements?: RetroImprovement[];
  /** Recorded by the program when Main submitted no retrospective. */
  auto?: true;
  at: string;
}

/** One environment improvement a retro registered as a requirement. */
export interface RetroImprovement {
  requirementId: string;
  title: string;
}

/** The ledger source reference of a requirement a retro registered. */
export const retroSourceReference = (requirementId: string) => `retro:${requirementId}`;

/** A retro registers at most this many improvements. */
export const RETRO_IMPROVEMENTS_LIMIT = 5;

/** Where a project keeps its pitfalls; a retro's commit may touch nothing else. */
export const PITFALLS_DIRECTORY = "docs/pitfalls/";

export function retroSignals(reviews: DevelopmentReview[], merges: DevelopmentMerge[]): RetroSignals {
  const findings = reviews.flatMap((review) => review.findings);
  return {
    reworkRounds: reviews.reduce((sum, review) => sum + review.reworks.length, 0),
    changedApproach: reviews.filter((review) => review.verdict?.approach).length,
    dismissedBlocking: findings.filter(
      (finding) => finding.blocking && finding.ruling?.decision === "dismiss"
    ).length,
    failedMerges: merges.filter((merge) => ["conflict", "check_failed", "failed"].includes(merge.state))
      .length
  };
}

/** The retro Main hands in with request_merge. */
export interface RetroInput {
  outcome: MergeRetro["outcome"];
  summary: string;
  /** Environment improvements to register as requirements, not yet registered. */
  improvements: { title: string; content: string }[];
}

/** The retro Main hands in: the pitfalls it wrote or why there are none, and any environment improvements. */
export function retroInput(value: unknown): RetroInput | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("复盘须为对象：{ pitfalls } 或 { nothing }，可另带 improvements");
  const input = value as Record<string, unknown>;
  if ((input.pitfalls === undefined) === (input.nothing === undefined))
    throw new ProjectDataInvalidError(
      "复盘须且只能写一项：pitfalls（写了哪些坑点）或 nothing（为什么没有要记的）"
    );
  const improvements = input.improvements ?? [];
  if (!Array.isArray(improvements) || improvements.length > RETRO_IMPROVEMENTS_LIMIT)
    throw new ProjectDataInvalidError(`复盘的环境改进须为数组，最多 ${RETRO_IMPROVEMENTS_LIMIT} 条`);
  const parsed = improvements.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new ProjectDataInvalidError("每条环境改进须为 { title, content }");
    const { title, content } = item as Record<string, unknown>;
    return {
      title: bounded(title, "环境改进的标题", 200),
      content: bounded(content, "环境改进的内容", 4000)
    };
  });
  if (new Set(parsed.map((item) => item.title)).size !== parsed.length)
    throw new ProjectDataInvalidError("环境改进的标题不能重复");
  return {
    ...(input.pitfalls !== undefined
      ? { outcome: "pitfalls" as const, summary: bounded(input.pitfalls, "复盘的坑点说明", 2000) }
      : { outcome: "nothing" as const, summary: bounded(input.nothing, "复盘没有要记的理由", 2000) }),
    improvements: parsed
  };
}

function retroImprovements(value: unknown): RetroImprovement[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > RETRO_IMPROVEMENTS_LIMIT)
    throw new ProjectDataInvalidError("复盘登记的改进须为数组");
  return value.map((item: unknown) => {
    const { requirementId, title } = (item ?? {}) as Record<string, unknown>;
    return {
      requirementId: bounded(requirementId, "改进需求 ID", 200),
      title: bounded(title, "改进需求标题", 200)
    };
  });
}

function mergeRetro(value: unknown): MergeRetro {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("复盘记录必须是对象");
  const input = value as Record<string, unknown>;
  if (input.outcome !== "pitfalls" && input.outcome !== "nothing")
    throw new ProjectDataInvalidError("复盘结果须为 pitfalls / nothing");
  const signals = (input.signals ?? {}) as Record<string, unknown>;
  const count = (key: keyof RetroSignals) => {
    const number = Number(signals[key]);
    if (!Number.isInteger(number) || number < 0)
      throw new ProjectDataInvalidError(`复盘信号 ${key} 须为非负整数`);
    return number;
  };
  const improvements = retroImprovements(input.improvements);
  return {
    outcome: input.outcome,
    summary: bounded(input.summary, "复盘说明", 2000),
    signals: {
      reworkRounds: count("reworkRounds"),
      changedApproach: count("changedApproach"),
      dismissedBlocking: count("dismissedBlocking"),
      failedMerges: count("failedMerges")
    },
    ...(improvements?.length ? { improvements } : {}),
    ...(input.auto === true ? { auto: true as const } : {}),
    at: bounded(input.at, "复盘时间", 100)
  };
}

export interface DevelopmentMerge {
  projectId: string;
  mergeId: string;
  developmentId: string;
  requirementId: string;
  state: MergeState;
  revision: number;
  /** The backend whose Main applied for this merge. */
  requestedBy: string;
  /** The one backend the project configuration allows to update the target. */
  executionBackendId: string;
  targetBranch: string;
  candidate: ReviewCandidate;
  acceptance: MergeAcceptance;
  checks: MergeCheck[];
  /** Machine-readable refusal/failure reasons; `detail` carries the readable one. */
  reasons: string[];
  /** The target commit the candidate was merged onto. */
  combinedBase?: string;
  /** What the merge attempt expected the target to be before its compare-and-swap. */
  expectedTarget?: string;
  /** The commit written to the target branch, recorded before the ref moves. */
  mergeCommit?: string;
  detail?: string;
  /** The process instance that claimed an `applying` operation; a restart changes it. */
  ownerStartedAt?: string;
  /** Read-only handoff for delivery synchronization; present once merged. */
  receipt?: MergeReceipt;
  createdAt: string;
  updatedAt: string;
}

const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const COMMIT = /^[0-9a-f]{7,64}$/;

function bounded(value: unknown, label: string, max: number): string {
  if (typeof value !== "string") throw new ProjectDataInvalidError(`${label}必须是字符串`);
  const text = value.trim();
  if (!text || text.length > max || CONTROL.test(text))
    throw new ProjectDataInvalidError(`${label}须为 1–${max} 个可打印字符`);
  return text;
}

export function mergeState(value: unknown): MergeState {
  if (typeof value !== "string" || !MERGE_STATES.includes(value as MergeState))
    throw new ProjectDataInvalidError(`合入状态须为 ${MERGE_STATES.join(" / ")}`);
  return value as MergeState;
}

export function mergeCommit(value: unknown, label = "合入提交"): string {
  if (typeof value !== "string" || !COMMIT.test(value))
    throw new ProjectDataInvalidError(`${label}须为 7–64 位小写十六进制`);
  return value;
}

export function mergeTargetBranch(value: unknown): string {
  return developmentBranch(value, "合入目标分支");
}

export function mergeBackendId(value: unknown, label = "合入后端"): string {
  return ledgerIdentifier(value, label);
}

/** A check the requester asks the execution backend to run on the combined version. */
export function mergeCheckCommands(value: unknown): MergeCheck[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20)
    throw new ProjectDataInvalidError("合入检查须为不超过 20 条");
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new ProjectDataInvalidError("合入检查必须是对象");
    const input = item as Record<string, unknown>;
    if (input.exitCode !== undefined || input.output !== undefined)
      throw new ProjectDataInvalidError("合入检查在运行前只记录名称和命令");
    return {
      name: bounded(input.name, "合入检查名称", 200),
      command: bounded(input.command, "合入检查命令", 4000)
    };
  });
}

/** Stored check receipts; a reader sees the actual exit code and captured output. */
export function mergeCheckResults(value: unknown): MergeCheck[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20)
    throw new ProjectDataInvalidError("合入检查结果须为不超过 20 条");
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new ProjectDataInvalidError("合入检查结果必须是对象");
    const input = item as Record<string, unknown>;
    const exitCode = Number(input.exitCode);
    if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255)
      throw new ProjectDataInvalidError("合入检查结果的退出码须为 0–255 的整数");
    return {
      name: bounded(input.name, "合入检查名称", 200),
      command: bounded(input.command, "合入检查命令", 4000),
      exitCode,
      output: typeof input.output === "string" ? input.output.slice(0, 8000) : "",
      at: input.at === undefined ? now() : bounded(input.at, "合入检查时间", 100)
    };
  });
}

export function mergeReasons(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20)
    throw new ProjectDataInvalidError("合入原因须为不超过 20 条");
  return originalStrings(value, "合入原因", 200);
}

function originalStrings(value: unknown[], label: string, max: number): string[] {
  return value.map((entry) => bounded(entry, label, max));
}

export function mergeAcceptance(value: unknown): MergeAcceptance {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("合入验收记录必须是对象");
  const input = value as Record<string, unknown>;
  return {
    channel: reviewChannel(input.channel),
    approvedCommit: mergeCommit(input.approvedCommit, "验收提交"),
    approvedTree: mergeCommit(input.approvedTree, "验收树"),
    ...(input.reviewId === undefined ? {} : { reviewId: ledgerIdentifier(input.reviewId, "验收审查 ID") }),
    ...(input.tickets === true ? { tickets: true as const } : {}),
    ...(input.retro === undefined ? {} : { retro: mergeRetro(input.retro) }),
    ...(input.ledger === undefined ? {} : { ledger: mergeLedgerUpdate(input.ledger) })
  };
}

export interface MergeCreate {
  candidate: ReviewCandidate;
  acceptance: MergeAcceptance;
  checks: MergeCheck[];
  requestedBy: string;
  executionBackendId: string;
  targetBranch: string;
}

/** Validate the shared operation before the store assigns its id and timestamps. */
export function mergeCreate(value: Record<string, unknown>): MergeCreate {
  const checks = mergeCheckCommands(value.checks);
  if (!checks.length) throw new ProjectDataInvalidError("合入须记录在组合版本上运行的检查命令");
  return {
    candidate: reviewCandidate(value.candidate),
    acceptance: mergeAcceptance(value.acceptance),
    checks,
    requestedBy: mergeBackendId(value.requestedBy, "合入申请后端"),
    executionBackendId: mergeBackendId(value.executionBackendId, "合入执行后端"),
    targetBranch: mergeTargetBranch(value.targetBranch)
  };
}

export interface MergeClaim {
  expectedRevision: number;
  ownerStartedAt: string;
}

/** Claiming is a compare-and-set on the persisted state, not an in-memory lock. */
export function mergeClaim(value: Record<string, unknown>): MergeClaim {
  const expectedRevision = Number(value.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1)
    throw new ProjectDataInvalidError("合入领取须带上读取时的 revision");
  return {
    expectedRevision,
    ownerStartedAt: bounded(value.ownerStartedAt, "合入操作身份", 200)
  };
}

export interface MergeUpdate {
  expectedRevision: number;
  state?: MergeState;
  checks?: MergeCheck[];
  reasons?: string[];
  combinedBase?: string | null;
  expectedTarget?: string | null;
  mergeCommit?: string | null;
  detail?: string | null;
}

/**
 * Update an operation's own facts. `null` clears a staged value when a moved
 * target makes the previous attempt stale; `undefined` leaves it unchanged.
 */
export function mergeUpdate(value: Record<string, unknown>): MergeUpdate {
  const expectedRevision = Number(value.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1)
    throw new ProjectDataInvalidError("合入更新须带上读取时的 revision");
  const cleared = (entry: unknown, label: string): string | null | undefined => {
    if (entry === undefined) return undefined;
    if (entry === null) return null;
    return mergeCommit(entry, label);
  };
  return {
    expectedRevision,
    ...(value.state === undefined ? {} : { state: mergeState(value.state) }),
    ...(value.checks === undefined ? {} : { checks: mergeCheckResults(value.checks) }),
    ...(value.reasons === undefined ? {} : { reasons: mergeReasons(value.reasons) }),
    combinedBase: cleared(value.combinedBase, "组合版本基线"),
    expectedTarget: cleared(value.expectedTarget, "预期目标提交"),
    mergeCommit: cleared(value.mergeCommit, "合入提交"),
    ...(value.detail === undefined
      ? {}
      : { detail: value.detail === null ? null : bounded(value.detail, "合入说明", 4000) })
  };
}

/** The idempotent handoff #05 reconciles against the ledger and board. */
export function mergeReceipt(merge: DevelopmentMerge): MergeReceipt | undefined {
  if (merge.state !== "merged" || !merge.mergeCommit) return undefined;
  return {
    mergeId: merge.mergeId,
    developmentId: merge.developmentId,
    requirementId: merge.requirementId,
    candidateCommit: merge.candidate.commit,
    mergedCommit: merge.mergeCommit,
    targetBranch: merge.targetBranch,
    mergedAt: merge.updatedAt
  };
}
