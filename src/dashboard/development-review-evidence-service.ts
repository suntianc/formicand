import { conflict } from "./development-errors.js";
import { dirname, join, resolve } from "node:path";
import {
  parseReviewConclusion,
  type ReviewConclusion,
  type ReviewScope
} from "../runtime/subagent-review.js";
import {
  reviewVerdict,
  type DevelopmentReview,
  type ReviewCandidate,
  type ReviewFinding
} from "../domain/development-review.js";
import { developmentIdentifier } from "../domain/project-development.js";
import { id, now } from "../domain/types.js";
import type { ProjectDataGateway } from "../workspace/project-data-service.js";
import { git } from "../workspace/development-workspace.js";
import { releaseReviewSite } from "../workspace/review-site.js";
import type { ProjectDevelopmentPorts } from "./project-development-service.js";
import type { createDevelopmentWorkspaceService } from "./development-workspace-service.js";

export function createDevelopmentReviewEvidenceService({
  gateway,
  ports,
  requireCall
}: {
  gateway: () => Promise<ProjectDataGateway>;
  ports: Pick<ProjectDevelopmentPorts, "backendId" | "call">;
  requireCall: ReturnType<typeof createDevelopmentWorkspaceService>["requireCall"];
}) {
  interface ReviewSiteState {
    head: string;
    tree: string;
    changes: string;
  }

  /** Read the Reviewer checkout, or undefined while it is not prepared yet. */
  async function readReviewSite(workspace: string): Promise<ReviewSiteState | undefined> {
    try {
      const [head, tree, changes] = await Promise.all([
        git(workspace, ["rev-parse", "HEAD"]),
        git(workspace, ["rev-parse", "HEAD^{tree}"]),
        git(workspace, ["status", "--porcelain", "--untracked-files=no"])
      ]);
      return { head, tree, changes };
      // eslint-disable-next-line no-restricted-syntax -- 审查现场尚未准备或已被删除时 Git 读不到，返回 undefined 让调用方按“未准备”继续
    } catch {
      return undefined;
    }
  }

  /** The reviewed content is the candidate commit's tracked tree, not the Reviewer's evidence files. */
  function driftReason(site: ReviewSiteState, candidate: ReviewCandidate): string | undefined {
    if (site.head !== candidate.commit)
      return `审查现场已从候选 ${candidate.commit.slice(0, 8)} 移到 ${site.head.slice(0, 8)}`;
    if (site.tree !== candidate.tree) return `审查现场的受审内容已变化（树 ${site.tree.slice(0, 8)}）`;
    if (site.changes)
      return `审查现场有未提交的受控文件改动：${site.changes.split("\n").slice(0, 5).join("、")}`;
    return undefined;
  }

  async function markDrifted(projectId: string, review: DevelopmentReview, reason: string): Promise<void> {
    await (
      await gateway()
    ).updateReview(projectId, review.reviewId, {
      expectedRevision: review.revision,
      state: "drifted",
      drift: reason
    });
    // A drift ends this review's verdict; its checkout can no longer support
    // any conclusion about the candidate.
    await releaseReviewerSite(review);
  }
  async function reviewScopeOf(projectId: string, review: DevelopmentReview) {
    const service = await gateway();
    const record = await service.getDevelopment(projectId, review.developmentId, ports.backendId);
    const previous = review.previousReviewId
      ? await service.getReview(projectId, review.previousReviewId)
      : undefined;
    const toFix = previous?.findings.filter((f) => f.blocking) ?? [];
    const scope: ReviewScope = {
      criteria: record.completionCriteria.map((_, i) => `CC${i + 1}`),
      ...(previous
        ? {
            previous: toFix.map(({ findingId, title }) => ({ findingId, title })),
            changedPaths: review.changedPaths
          }
        : {})
    };
    const rereview = previous
      ? {
          previous: toFix.map(({ findingId, title, location, detail }) => ({
            findingId,
            title,
            location,
            detail
          })),
          changedPaths: review.changedPaths
        }
      : undefined;
    return { record, previous, scope, rereview };
  }
  async function importConclusion(
    projectId: string,
    review: DevelopmentReview,
    conclusion: ReviewConclusion
  ): Promise<DevelopmentReview> {
    const service = await gateway();
    const reviewer = review.reviewer!;
    const { parsed, previous } = await checkedConclusion(projectId, review, conclusion);
    const timestamp = now();
    const source = { role: "reviewer" as const, callId: reviewer.callId, agentId: reviewer.agentId };

    const answers = parsed.review.previousFindings ?? [];
    const carried: ReviewFinding[] = answers
      .filter((answer) => !answer.fixed)
      .map((answer) => {
        const before = previous!.findings.find((finding) => finding.findingId === answer.findingId)!;
        return {
          findingId: before.findingId,
          title: before.title,
          detail: answer.evidence,
          ...(before.location ? { location: before.location } : {}),
          blocking: true,
          ...(before.basis ? { basis: before.basis } : {}),
          candidateCommit: review.candidate.commit,
          checks: [],
          source,
          createdAt: timestamp,
          updatedAt: timestamp
        };
      });
    const found: ReviewFinding[] = parsed.review.findings.map((finding) => ({
      findingId: id("finding"),
      title: finding.title,
      detail: finding.evidence,
      location: finding.location,
      blocking: finding.blocking,
      ...(finding.basis ? { basis: finding.basis } : {}),
      candidateCommit: review.candidate.commit,
      checks: [],
      source,
      createdAt: timestamp,
      updatedAt: timestamp
    }));
    const result = await service.updateReview(projectId, review.reviewId, {
      state: parsed.review.verdict === "pass" ? "passed" : "failed",
      verdict: reviewVerdict({ summary: parsed.review.report || parsed.review.verdict }),
      expectedRevision: review.revision,
      reviewer: {
        ...reviewer,
        conclusion: {
          verdict: parsed.review.verdict,
          ...(parsed.review.previousFindings ? { previousFindings: parsed.review.previousFindings } : {}),
          at: timestamp
        }
      },
      findings: [...review.findings, ...carried, ...found]
    });
    await releaseReviewerSite(result);
    return result;
  }

  /** A conclusion checked against the review it belongs to; refused before anything is bound or written. */
  async function checkedConclusion(
    projectId: string,
    review: DevelopmentReview,
    conclusion: ReviewConclusion
  ) {
    const { scope, previous } = await reviewScopeOf(projectId, review);
    const parsed = parseReviewConclusion(conclusion, scope);
    if (!parsed.ok)
      throw conflict(
        `Reviewer 的结论不符合这次审查的规则：${parsed.errors.join("；")}。派一个新的 Reviewer 重新审查`,
        "review_conclusion_invalid"
      );
    return { parsed, previous };
  }

  /**
   * Release a Reviewer's checkout once its review is closed.
   *
   * The site is evidence only while the review is open: Main binds the review
   * and checks the candidate for drift after the Reviewer's process ends. When
   * the review reaches a verdict — passed, failed or drifted — that check has
   * already run and the recorded findings, checks are the facts
   * that outlive it. The worktree would otherwise accumulate one copy per
   * review for the life of the requirement.
   */
  async function releaseReviewerSite(review: DevelopmentReview): Promise<void> {
    const reviewer = review.reviewer;
    if (!reviewer?.workspace) return;
    await releaseSite(review, reviewer.workspace);
  }

  /**
   * Release every Reviewer checkout of a requirement that has just landed.
   *
   * A merged requirement is the end of its review cycle: the verdicts,
   * findings and delivery records are the durable facts, and the
   * checkouts would otherwise stay on disk for the life of the project.
   */
  async function releaseDevelopmentReviewSites(projectId: string, developmentId: string): Promise<void> {
    try {
      const service = await gateway();
      for (const review of await service.queryReviews(projectId, developmentId))
        await releaseReviewerSite(review);
      // eslint-disable-next-line no-restricted-syntax -- 合入后的现场清理是收尾簿记：交付与审查记录已经落盘，清理失败不能让合入结果失败
    } catch {
      /* bookkeeping only */
    }
  }

  async function releaseSite(review: DevelopmentReview, directory: string): Promise<void> {
    try {
      await releaseReviewSite({
        repository: review.candidate.workspace,
        commit: review.candidate.commit,
        directory
      });
      // eslint-disable-next-line no-restricted-syntax -- 清理审查现场是收尾簿记：审查结论已经落盘，清理失败不能让已完成的审查失败；残留现场下次清理或 git worktree prune 回收
    } catch {
      /* bookkeeping only */
    }
  }

  /**
   * Bind a finished Reviewer to the review and import its conclusion. The
   * conclusion is the one its process recorded; `settled` is that same record,
   * handed over by the backend's own settlement while the process record
   * still waits to be written.
   */
  async function attachReviewer(
    projectId: string,
    taskId: string | undefined,
    input: Record<string, unknown>,
    settled?: ReviewConclusion
  ): Promise<DevelopmentReview> {
    const service = await gateway();
    const reviewId = developmentIdentifier(input.reviewId, "审查 ID");
    const review = await service.getReview(projectId, reviewId);
    if (review.state !== "in_review")
      throw conflict(`审查已经是 ${review.state}，不能再绑定会话`, "review_closed");
    const fact = await requireCall(taskId, input.callId);
    if (fact.reviewId !== reviewId) throw conflict("工作项没有审查这份候选", "review_candidate_mismatch");
    if (fact.role !== "reviewer")
      throw conflict("该工作项不是 Reviewer，不能记为独立审查", "review_reviewer_role");
    if (fact.developmentId !== review.developmentId)
      throw conflict("审查工作项不属于这个需求的现场", "review_development_mismatch");
    if (fact.status === "failed" || fact.status === "cancelled")
      throw conflict(`审查工作项已 ${fact.status}，没有有效结论`, "review_reviewer_terminal");
    // A Reviewer is bound only once it has finished, together with its
    // conclusion: one that breaks the review's rules is never bound, so another
    // Reviewer can still take the review.
    if (fact.status !== "completed")
      throw conflict(
        `Reviewer ${fact.callId} 还没有结束（${fact.status}）；等它交回结论再绑定`,
        "review_reviewer_running"
      );
    if (!fact.workspace) throw conflict("审查工作项没有独立现场", "review_site_missing");
    const development = await service.getDevelopment(projectId, review.developmentId, ports.backendId);
    if (!development.workspace)
      throw conflict(
        "开发记录没有就绪的本机现场；先用同一需求的 create 接上这条开发记录",
        "review_workspace_not_ready"
      );
    // The Coordinator derives a work item's site beside its integration
    // checkout; any other directory is not that item's own site.
    const derived = join(dirname(development.workspace.directory), "work-items", fact.callId);
    if (resolve(fact.workspace) !== resolve(derived))
      throw conflict(`审查现场不是工作项 ${fact.callId} 自己的现场`, "review_site_mismatch");
    if (review.reviewer) {
      // A review belongs to the session that was bound first. The same call is
      // a safe retry; another Reviewer must use its own review record instead of
      // silently inheriting the findings and evidence already recorded here.
      if (review.reviewer.callId === fact.callId) return review;
      throw conflict(
        `审查已绑定 Reviewer ${review.reviewer.callId}；新的 Reviewer 须使用独立审查记录`,
        "review_reviewer_bound"
      );
    }
    const site = await readReviewSite(fact.workspace);
    if (!site) throw conflict("审查工作项现场不可读", "review_site_unavailable");
    const reason = driftReason(site, review.candidate);
    if (reason) {
      // The review cannot bind this checkout, so it is not evidence for any
      // verdict: record the drift first, then release the site.
      await markDrifted(projectId, review, reason);
      await releaseSite(review, derived);
      throw conflict(reason, "review_drifted");
    }
    const conclusion = settled ?? fact.review;
    const reviewer = {
      role: "reviewer" as const,
      taskId: taskId!,
      callId: fact.callId,
      agentId: fact.agentId,
      workspace: derived
    };
    if (conclusion) return importConclusion(projectId, { ...review, reviewer }, conclusion);
    if (!fact.customAgent) throw conflict("内置审查员须提交 submit_review", "review_conclusion_missing");
    return service.updateReview(projectId, reviewId, { expectedRevision: review.revision, reviewer });
  }

  async function completeReview(
    projectId: string,
    input: Record<string, unknown>
  ): Promise<DevelopmentReview> {
    const service = await gateway();
    const reviewId = developmentIdentifier(input.reviewId, "审查 ID");
    const review = await service.getReview(projectId, reviewId);
    if (review.state !== "in_review") throw conflict("审查已经结束", "review_closed");
    if (!review.reviewer) throw conflict("还没有绑定独立审查会话", "review_reviewer_missing");
    const reviewer = review.reviewer;
    const fact = await requireCall(reviewer.taskId, reviewer.callId);
    if (!fact.customAgent || fact.review || reviewer.conclusion)
      throw conflict("仅自定义审查员的文字答复可手动登记", "review_custom_only");
    const verdict = reviewVerdict({ summary: input.summary });
    if (input.verdict !== "passed" && input.verdict !== "failed")
      throw conflict("审查结论须为 passed / failed", "review_verdict_invalid");
    const site = await readReviewSite(reviewer.workspace);
    if (!site) {
      const reason = `审查现场 ${reviewer.workspace} 不可读`;
      await markDrifted(projectId, review, reason);
      throw conflict(reason, "review_drifted");
    }
    const reason = driftReason(site, review.candidate);
    if (reason) {
      await markDrifted(projectId, review, reason);
      throw conflict(reason, "review_drifted");
    }
    const completed = await service.updateReview(projectId, reviewId, {
      expectedRevision: review.revision,
      state: input.verdict === "passed" ? "passed" : "failed",
      verdict
    });
    await releaseReviewerSite(completed);
    return completed;
  }

  return {
    reviewScopeOf,
    releaseDevelopmentReviewSites,
    attachReviewer,
    completeReview
  };
}
