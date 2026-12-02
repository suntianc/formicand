import { conflict } from "./development-errors.js";
import { reviewCandidate } from "../domain/development-review.js";
import { mergeAcceptance, mergeCheckCommands } from "../domain/development-merge.js";
import { deliveryReceipt } from "../domain/development-delivery.js";
import { developmentIdentifier } from "../domain/project-development.js";
import type {
  DevelopmentCreate,
  MergeConfigInput,
  ProjectDataGateway
} from "../workspace/project-data-service.js";
import type { createDevelopmentWorkspaceService } from "./development-workspace-service.js";

export function createDevelopmentAuthorityService({
  gateway,
  project,
  requiredMergeConfig
}: {
  gateway: () => Promise<ProjectDataGateway>;
  project: ReturnType<typeof createDevelopmentWorkspaceService>["project"];
  requiredMergeConfig: ReturnType<typeof createDevelopmentWorkspaceService>["requiredMergeConfig"];
}) {
  return {
    /** Record the receipt a remote execution backend produced for a real merge. */
    async recordDelivery(projectId: string, receipt: unknown, backendId: string) {
      await project(projectId);
      const value = deliveryReceipt(receipt);
      const merge = await (await gateway()).getMerge(projectId, value.mergeId);
      if (merge.executionBackendId !== backendId)
        throw conflict(`合入操作归属后端 ${merge.executionBackendId}`, "delivery_owner_mismatch");
      return (await gateway()).syncDelivery(projectId, value);
    },

    async recordWorkspace(projectId: string, developmentId: string, workspace: unknown) {
      await project(projectId);
      return (await gateway()).recordDevelopmentWorkspace(projectId, developmentId, workspace);
    },

    /** Record a shared merge entry that the caller already validated on its own host. */
    async recordMergeConfig(projectId: string, input: MergeConfigInput, backendId: string) {
      // The data authority only checks the shared project; the execution owner
      // checked the repository path and branch where they actually exist.
      return (await gateway()).setMergeConfig(projectId, input, backendId);
    },

    /** Record a shared development fact without preparing any checkout here. */
    async record(projectId: string, input: DevelopmentCreate) {
      return (await gateway()).createDevelopment(projectId, input);
    },

    /**
     * Record the operation a remote backend qualified on its own host. The
     * authority stores the shared row from the configured entry; it never runs
     * Git or trusts a request body's repository or target.
     */
    async recordMerge(projectId: string, developmentId: unknown, input: unknown, backendId: string) {
      await project(projectId);
      const config = await requiredMergeConfig(projectId);
      const value =
        input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
      const checks = mergeCheckCommands(value.checks);
      if (!checks.length) throw conflict("合入须记录在组合版本上运行的检查命令", "merge_checks_missing");
      return (await gateway()).createMerge(projectId, developmentId, {
        candidate: reviewCandidate(value.candidate),
        acceptance: mergeAcceptance(value.acceptance),
        checks,
        requestedBy: backendId,
        executionBackendId: config.executionBackendId,
        targetBranch: config.targetBranch
      });
    },

    async recordMergeClaim(projectId: string, mergeId: unknown, input: unknown, backendId: string) {
      const id = developmentIdentifier(mergeId, "合入操作 ID");
      const merge = await (await gateway()).getMerge(projectId, id);
      if (merge.executionBackendId !== backendId)
        throw conflict(`合入操作归属后端 ${merge.executionBackendId}`, "merge_owner_mismatch");
      return (await gateway()).claimMerge(projectId, id, input);
    },

    async recordMergeUpdate(projectId: string, mergeId: unknown, input: unknown, backendId: string) {
      const id = developmentIdentifier(mergeId, "合入操作 ID");
      const merge = await (await gateway()).getMerge(projectId, id);
      if (merge.executionBackendId !== backendId)
        throw conflict(`合入操作归属后端 ${merge.executionBackendId}`, "merge_owner_mismatch");
      return (await gateway()).updateMerge(projectId, id, input);
    },

    /**
     * Record a fact the caller already validated on the host that owns the
     * checkout. The data authority stores reviews but never runs Git or reads
     * another host's work items.
     */
    async recordReviewPlan(projectId: string, developmentId: unknown, input: unknown) {
      await project(projectId);
      return (await gateway()).setReviewPlan(projectId, developmentId, input);
    },

    async recordReview(projectId: string, developmentId: unknown, input: unknown) {
      await project(projectId);
      return (await gateway()).createReview(projectId, developmentId, input);
    },

    async recordReviewUpdate(projectId: string, reviewId: unknown, input: unknown) {
      await project(projectId);
      return (await gateway()).updateReview(projectId, reviewId, input);
    }
  };
}
