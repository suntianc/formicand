import { ProjectDataInvalidError, ledgerIdentifier, ledgerProjectDirectory } from "./project-ledger.js";
import { now } from "./types.js";

export type ReviewChannel = "self" | "independent";
export type ReviewState = "in_review" | "passed" | "failed" | "drifted";
export const REVIEW_CHANNELS: readonly ReviewChannel[] = ["self", "independent"];
export const REVIEW_STATES: readonly ReviewState[] = ["in_review", "passed", "failed", "drifted"];
/** One recorded check: the command that ran, its exit code and its captured output. */
export interface ReviewCheck {
  name: string;
  command?: string;
  exitCode: number;
  output: string;
  at: string;
}

export interface ReviewFinding {
  findingId: string;
  title: string;
  detail: string;
  location?: string;
  /** Whether it blocks acceptance; a non-blocking one is a suggestion. */
  blocking: boolean;
  /** For a blocking finding: the criterion it violates, or a floor class. */
  basis?: string;
  /** The candidate that was under review when this was found. */
  candidateCommit: string;
  checks: ReviewCheck[];
  /** The verbatim failure the Reviewer produced, kept so it can be read again. */
  rawFailure?: string;
  /** Fixed at recording time, so a later rebind or history edit cannot move it. */
  source?: ReviewFindingSource;
  createdAt: string;
  updatedAt: string;
}

/** The independent session that actually produced one finding. */
export interface ReviewFindingSource {
  role: "reviewer";
  callId: string;
  agentId: string;
}

export interface ReviewCandidate {
  commit: string;
  tree: string;
  branch: string;
  workspace: string;
}

/** The independent session that examined the candidate; never the authoring Executor. */
export interface ReviewReviewer {
  role: "reviewer";
  taskId: string;
  callId: string;
  agentId: string;
  workspace: string;
  /** The conclusion it submitted, once the program imported it into this review. */
  conclusion?: ReviewerConclusion;
}

/** The conclusion the Reviewer submitted. */
export interface ReviewerConclusion {
  verdict: "pass" | "changes_requested";
  /** On a re-review: whether each finding of the previous round is fixed. */
  previousFindings?: { findingId: string; fixed: boolean; evidence: string }[];
  at: string;
}

export interface ReviewVerdict {
  summary: string;
  checks: ReviewCheck[];
  at: string;
}

export interface DevelopmentReview {
  projectId: string;
  reviewId: string;
  developmentId: string;
  state: ReviewState;
  revision: number;
  candidate: ReviewCandidate;
  previousReviewId?: string;
  previousCandidateCommit?: string;
  /** Files changed between the previous candidate and this one, for a re-review. */
  changedPaths: string[];
  protectedPaths?: string;
  reviewer?: ReviewReviewer;
  findings: ReviewFinding[];
  verdict?: ReviewVerdict;
  /** Why the reviewed content no longer matches the fixed candidate. */
  drift?: string;
  createdAt: string;
  updatedAt: string;
}

/** The route Main chose before review: a recorded decision, not a quota. */
export interface ReviewPlan {
  projectId: string;
  developmentId: string;
  channel: ReviewChannel;
  basis: string;
  /** The author's own verification, distinct from an independent Reviewer's checks. */
  checks: ReviewCheck[];
  /** The integration version these checks actually ran on. */
  candidate: ReviewCandidate;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * What #04 may read as delivery qualification.
 *
 * `channel: "self"` with its checks is a complete answer for a small change:
 * missing a Reviewer report is not by itself a reason to refuse it.
 */
export interface ReviewQualification {
  developmentId: string;
  eligible: boolean;
  channel?: ReviewChannel;
  /** The current integration version. */
  candidate?: ReviewCandidate;
  /** The candidate an independent review actually approved. */
  approved?: ReviewCandidate;
  reviewId?: string;
  independentReview: boolean;
  reasons: string[];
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

function optionalBounded(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  return bounded(value, label, max);
}

export function reviewChannel(value: unknown): ReviewChannel {
  if (typeof value !== "string" || !REVIEW_CHANNELS.includes(value as ReviewChannel))
    throw new ProjectDataInvalidError(`审查通道须为 ${REVIEW_CHANNELS.join(" / ")}`);
  return value as ReviewChannel;
}

export function reviewState(value: unknown): ReviewState {
  if (typeof value !== "string" || !REVIEW_STATES.includes(value as ReviewState))
    throw new ProjectDataInvalidError(`审查状态须为 ${REVIEW_STATES.join(" / ")}`);
  return value as ReviewState;
}

export function reviewCommit(value: unknown, label = "审查提交"): string {
  if (typeof value !== "string" || !COMMIT.test(value))
    throw new ProjectDataInvalidError(`${label}须为 7–64 位小写十六进制`);
  return value;
}

export function reviewCallId(value: unknown, label = "工作项 callId"): string {
  return ledgerIdentifier(value, label);
}

export function reviewBasis(value: unknown): string {
  return bounded(value, "审查依据", 2000);
}

export function reviewChecks(value: unknown, label = "检查记录"): ReviewCheck[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20)
    throw new ProjectDataInvalidError(`${label}须为不超过 20 条`);
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new ProjectDataInvalidError(`${label}必须是对象`);
    const input = item as Record<string, unknown>;
    const exitCode = Number(input.exitCode);
    if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255)
      throw new ProjectDataInvalidError(`${label}的退出码须为 0–255 的整数`);
    return {
      name: bounded(input.name, `${label}名称`, 200),
      ...(input.command === undefined ? {} : { command: bounded(input.command, `${label}命令`, 4000) }),
      exitCode,
      output: typeof input.output === "string" ? input.output.slice(0, 8000) : "",
      at: input.at === undefined ? now() : bounded(input.at, `${label}时间`, 100)
    };
  });
}

export function reviewPlanInput(value: unknown): {
  channel: ReviewChannel;
  basis: string;
  checks: ReviewCheck[];
  candidate: ReviewCandidate;
} {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("审查通道判断必须是对象");
  const input = value as Record<string, unknown>;
  return {
    channel: reviewChannel(input.channel),
    basis: bounded(input.basis, "审查通道依据", 2000),
    checks: reviewChecks(input.checks),
    candidate: reviewCandidate(input.candidate)
  };
}

export function reviewCandidate(value: unknown): ReviewCandidate {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("审查候选必须是对象");
  const input = value as Record<string, unknown>;
  return {
    commit: reviewCommit(input.commit, "候选提交"),
    tree: reviewCommit(input.tree, "候选树"),
    branch: bounded(input.branch, "候选分支", 200),
    workspace: ledgerProjectDirectory(input.workspace)
  };
}

export function reviewReviewer(value: unknown): ReviewReviewer {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("审查身份必须是对象");
  const input = value as Record<string, unknown>;
  if (input.role !== "reviewer") throw new ProjectDataInvalidError("审查身份角色须为 reviewer");
  return {
    role: "reviewer",
    taskId: ledgerIdentifier(input.taskId, "审查任务"),
    callId: reviewCallId(input.callId, "审查工作项 callId"),
    agentId: reviewCallId(input.agentId, "审查工作项身份"),
    workspace: ledgerProjectDirectory(input.workspace),
    ...(input.conclusion === undefined ? {} : { conclusion: reviewerConclusion(input.conclusion) })
  };
}

function reviewerConclusion(value: unknown): ReviewerConclusion {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("审查者结论必须是对象");
  const input = value as Record<string, unknown>;
  if (input.verdict !== "pass" && input.verdict !== "changes_requested")
    throw new ProjectDataInvalidError("审查者结论须为 pass / changes_requested");
  let previousFindings: ReviewerConclusion["previousFindings"];
  if (input.previousFindings !== undefined) {
    if (!Array.isArray(input.previousFindings) || input.previousFindings.length > 50)
      throw new ProjectDataInvalidError("上一轮发现的答复须为不超过 50 条");
    previousFindings = input.previousFindings.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        throw new ProjectDataInvalidError("上一轮发现的答复必须是对象");
      const answer = entry as Record<string, unknown>;
      if (typeof answer.fixed !== "boolean") throw new ProjectDataInvalidError("答复须写明是否修好");
      return {
        findingId: ledgerIdentifier(answer.findingId, "答复的发现 ID"),
        fixed: answer.fixed,
        evidence: bounded(answer.evidence, "答复证据", 4000)
      };
    });
  }
  return {
    verdict: input.verdict,
    ...(previousFindings ? { previousFindings } : {}),
    at: bounded(input.at, "审查者结论时间", 100)
  };
}

function reviewFindingSource(value: unknown): ReviewFindingSource {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("发现来源必须是对象");
  const input = value as Record<string, unknown>;
  if (input.role !== "reviewer") throw new ProjectDataInvalidError("发现来源角色须为 reviewer");
  return {
    role: "reviewer",
    callId: reviewCallId(input.callId, "发现来源 callId"),
    agentId: reviewCallId(input.agentId, "发现来源身份")
  };
}

export function reviewFinding(value: unknown): ReviewFinding {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("审查发现必须是对象");
  const input = value as Record<string, unknown>;
  return {
    findingId: ledgerIdentifier(input.findingId, "发现 ID"),
    title: bounded(input.title, "发现标题", 300),
    detail: bounded(input.detail, "发现说明", 4000),
    ...(optionalBounded(input.location, "发现位置", 1000)
      ? { location: optionalBounded(input.location, "发现位置", 1000)! }
      : {}),
    blocking: input.blocking !== false,
    ...(optionalBounded(input.basis, "发现依据", 40)
      ? { basis: optionalBounded(input.basis, "发现依据", 40)! }
      : {}),
    candidateCommit: reviewCommit(input.candidateCommit, "发现时候选提交"),
    checks: reviewChecks(input.checks, "发现检查记录"),
    ...(optionalBounded(input.rawFailure, "失败原件", 8000)
      ? { rawFailure: optionalBounded(input.rawFailure, "失败原件", 8000)! }
      : {}),
    ...(input.source === undefined ? {} : { source: reviewFindingSource(input.source) }),
    createdAt: bounded(input.createdAt, "发现创建时间", 100),
    updatedAt: bounded(input.updatedAt, "发现更新时间", 100)
  };
}
export function reviewVerdict(value: unknown): ReviewVerdict {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProjectDataInvalidError("审查结论必须是对象");
  const input = value as Record<string, unknown>;
  return {
    summary: bounded(input.summary, "审查结论", 2000),
    checks: reviewChecks(input.checks, "复审检查记录"),
    at: input.at === undefined ? now() : bounded(input.at, "结论时间", 100)
  };
}

/** Files changed between two candidates; kept bounded because it is a summary, not a diff. */
export function reviewChangedPaths(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 200)
    throw new ProjectDataInvalidError("复审改动文件须为不超过 200 条");
  return value.map((entry) => bounded(entry, "复审改动文件", 500));
}
export function reviewCreate(value: Record<string, unknown>): {
  developmentId: string;
  candidate: ReviewCandidate;
  previousReviewId?: string;
  previousCandidateCommit?: string;
  changedPaths: string[];
  protectedPaths?: string;
} {
  return {
    developmentId: ledgerIdentifier(value.developmentId, "开发记录 ID"),
    candidate: reviewCandidate(value.candidate),
    ...(value.previousReviewId === undefined
      ? {}
      : { previousReviewId: ledgerIdentifier(value.previousReviewId, "上一次审查 ID") }),
    ...(value.previousCandidateCommit === undefined
      ? {}
      : { previousCandidateCommit: reviewCommit(value.previousCandidateCommit, "上一次候选提交") }),
    changedPaths: reviewChangedPaths(value.changedPaths),
    ...(typeof value.protectedPaths === "string" ? { protectedPaths: value.protectedPaths } : {})
  };
}

export function reviewUpdate(value: Record<string, unknown>): {
  expectedRevision: number;
  state?: ReviewState;
  reviewer?: ReviewReviewer;
  findings?: ReviewFinding[];
  verdict?: ReviewVerdict;
  drift?: string;
} {
  const expectedRevision = Number(value.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1)
    throw new ProjectDataInvalidError("审查更新须带上读取时的 revision");
  let findings: ReviewFinding[] | undefined;
  if (value.findings !== undefined) {
    if (!Array.isArray(value.findings) || value.findings.length > 50)
      throw new ProjectDataInvalidError("审查发现须为不超过 50 条");
    findings = value.findings.map(reviewFinding);
  }
  return {
    expectedRevision,
    ...(value.state === undefined ? {} : { state: reviewState(value.state) }),
    ...(value.reviewer === undefined ? {} : { reviewer: reviewReviewer(value.reviewer) }),
    ...(findings ? { findings } : {}),
    ...(value.verdict === undefined ? {} : { verdict: reviewVerdict(value.verdict) }),
    ...(value.drift === undefined ? {} : { drift: bounded(value.drift, "漂移原因", 2000) })
  };
}
