import { type ReviewQualification } from "../domain/development-review.js";
import type { DevelopmentMerge, MergeCheck } from "../domain/development-merge.js";
import { developmentIdentifier, type DevelopmentRecord } from "../domain/project-development.js";
import type { ProjectDataGateway } from "../workspace/project-data-service.js";
import type { ProjectDevelopmentPorts } from "./project-development-service.js";
import type { createDevelopmentWorkspaceService } from "./development-workspace-service.js";

export function createDevelopmentReadinessService({
  reviewDevelopment,
  gateway,
  inspectWorkspace,
  ports
}: {
  reviewDevelopment: ReturnType<typeof createDevelopmentWorkspaceService>["reviewDevelopment"];
  gateway: () => Promise<ProjectDataGateway>;
  inspectWorkspace: ReturnType<typeof createDevelopmentWorkspaceService>["inspectWorkspace"];
  ports: Pick<ProjectDevelopmentPorts, "backendId">;
}) {
  async function deliveryQualification(
    projectId: string,
    developmentIdValue: unknown
  ): Promise<ReviewQualification> {
    const record = await reviewDevelopment(projectId, developmentIdValue);
    const service = await gateway();
    const developmentId = record.developmentId;
    const plan = await service.reviewPlan(projectId, developmentId);
    const reviews = await service.queryReviews(projectId, developmentId);
    const current = await inspectWorkspace(record);
    const qualification: ReviewQualification = {
      developmentId,
      eligible: false,
      ...(plan ? { channel: plan.channel } : {}),
      candidate: {
        commit: current.commit,
        tree: current.tree,
        branch: current.branch,
        workspace: current.workspace
      },
      independentReview: false,
      reasons: []
    };
    const reasons: string[] = [];
    const latest = reviews.at(-1);
    const carries = (approved: { commit: string; tree: string }) =>
      approved.commit === current.commit && approved.tree === current.tree;
    if (!plan) reasons.push("review_plan_missing");
    else if (plan.channel === "self") {
      const aligned = carries(plan.candidate);
      if (!aligned) reasons.push("self_check_stale");
      if (reviews.length > 0) reasons.push("review_started");
      if (plan.checks.length === 0) reasons.push("review_checks_missing");
      if (aligned && reviews.length === 0) qualification.approved = plan.candidate;
    } else {
      if (!latest) reasons.push("review_missing");
      else {
        qualification.reviewId = latest.reviewId;
        qualification.independentReview = Boolean(latest.reviewer);
        if (latest.state !== "passed" || !latest.reviewer) reasons.push(`review_${latest.state}`);
        else {
          qualification.approved = latest.candidate;
          if (!carries(latest.candidate)) reasons.push("candidate_changed");
        }
      }
    }
    if (current.changes) reasons.push("candidate_workspace_dirty");
    qualification.reasons = [...new Set(reasons)];
    qualification.eligible = qualification.reasons.length === 0;
    return qualification;
  }

  /** The next step for one development, worked out from its stored records. */
  async function nextStep(
    projectId: string,
    developmentIdValue: unknown,
    snapshot?: { record: DevelopmentRecord }
  ): Promise<string> {
    const developmentId = developmentIdentifier(developmentIdValue, "开发记录 ID");
    const service = await gateway();
    const record =
      snapshot?.record ?? (await service.getDevelopment(projectId, developmentId, ports.backendId));
    const workspaceReady = record.workspace?.state === "ready";
    const [reviews, merges, deliveries] = await Promise.all([
      service.queryReviews(projectId, developmentId),
      service.queryMerges(projectId, developmentId),
      service.queryDeliveries(projectId, developmentId)
    ]);
    const review = reviews.at(-1);
    const merge = merges.at(-1);
    if (merge?.state === "merged")
      return deliveries.at(-1)?.state === "synced"
        ? `Merged as ${merge.mergeCommit} and delivered.`
        : "Merged; the delivery record is syncing.";
    if (merge?.state === "waiting" || merge?.state === "applying")
      return `Merge ${merge.mergeId} is ${merge.state}. Its result will wake you.`;
    if (record.status === "paused") return `Paused (${record.reason}). Use resume to continue.`;
    if (record.status === "withdrawn")
      return `Withdrawn (${record.reason}). Use continues to pick it up again.`;
    if (!workspaceReady) return "Use create with this requirementId to prepare its checkout.";
    if (review?.state === "in_review")
      return review.reviewer
        ? "Record the custom Reviewer's prose with complete_review."
        : `Delegate role=reviewer with reviewId ${review.reviewId}.`;
    const qualification = await deliveryQualification(projectId, developmentId);
    const note = merge ? `Merge ${merge.mergeId} ended ${merge.state}: ${merge.detail ?? ""}. ` : "";
    if (qualification.eligible)
      return note + "The candidate qualifies: request_merge with mergeChecks including setup.";
    if (review)
      return (
        note +
        `Review ${review.reviewId}: ${review.state}. Check the findings, then freeze_candidate with previousReviewId for re-review.`
      );
    return (
      note +
      "Commit the change in the checkout. Use request_merge with selfCheck=true and mergeChecks, or freeze_candidate for independent review."
    );
  }

  /**
   * Checks the requester did not name fall back to the commands its self plan or
   * passed review actually ran, so the combined version is verified with the
   * same relevant checks rather than an empty list.
   */
  async function recordedMergeChecks(
    service: ProjectDataGateway,
    projectId: string,
    developmentId: string
  ): Promise<MergeCheck[]> {
    const plan = await service.reviewPlan(projectId, developmentId);
    const reviews = await service.queryReviews(projectId, developmentId);
    const commands = (checks: { name: string; command?: string }[]): MergeCheck[] =>
      checks
        .filter((check): check is { name: string; command: string } => Boolean(check.command))
        .map((check) => ({ name: check.name, command: check.command }));
    const fromPlan = commands(plan?.checks ?? []);
    if (fromPlan.length) return fromPlan;
    return commands(reviews.at(-1)?.verdict?.checks ?? []);
  }

  /**
   * Re-check the accepted version without reading the requester's checkout.
   *
   * The execution backend may be another host, so it verifies the shared facts
   * the request was qualified against: the same self-check version with no
   * review started, or the same passed review. A
   * later pass on a different candidate therefore does not approve this one.
   */
  async function acceptanceReasons(projectId: string, merge: DevelopmentMerge): Promise<string[]> {
    const service = await gateway();
    const plan = await service.reviewPlan(projectId, merge.developmentId);
    const reviews = await service.queryReviews(projectId, merge.developmentId);
    const reasons: string[] = [];
    const approved = { commit: merge.acceptance.approvedCommit, tree: merge.acceptance.approvedTree };
    if (merge.acceptance.channel === "self") {
      if (!plan || plan.channel !== "self") reasons.push("review_plan_missing");
      else {
        if (plan.candidate.commit !== approved.commit || plan.candidate.tree !== approved.tree)
          reasons.push("candidate_changed");
        if (!plan.checks.length) reasons.push("review_checks_missing");
      }
      if (reviews.length) reasons.push("review_started");
    } else {
      const review = reviews.at(-1);
      if (review?.reviewId !== merge.acceptance.reviewId) reasons.push("review_superseded");

      if (!review) reasons.push("review_missing");
      else {
        if (review.state !== "passed" || !review.reviewer) reasons.push(`review_${review.state}`);
        if (review.candidate.commit !== approved.commit || review.candidate.tree !== approved.tree)
          reasons.push("candidate_changed");
      }
    }
    if (approved.commit !== merge.candidate.commit || approved.tree !== merge.candidate.tree)
      reasons.push("candidate_changed");
    return [...new Set(reasons)];
  }

  return { deliveryQualification, nextStep, recordedMergeChecks, acceptanceReasons };
}
