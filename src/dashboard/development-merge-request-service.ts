import { verifyQuick, sameMergeTarget, type QuickVerification } from "./quick-verification.js";
import type { createDevelopmentReviewStartService } from "./development-review-start-service.js";
import { conflict } from "./development-errors.js";
import {
  mergeCheckCommands,
  ledgerUpdateInput,
  type DevelopmentMerge,
  type MergeAcceptance,
  type MergeLedgerUpdate
} from "../domain/development-merge.js";
import {
  developmentIdentifier,
  developmentNotActive,
  type DevelopmentRecord
} from "../domain/project-development.js";
import { ledgerHistoryText } from "../domain/project-ledger.js";
import { id } from "../domain/types.js";
import type { ProjectDataGateway } from "../workspace/project-data-service.js";
import { createDevelopmentMergeService } from "./project-development-merge-service.js";
import type { ProjectDevelopmentPorts } from "./project-development-service.js";
import type { createDevelopmentWorkspaceService } from "./development-workspace-service.js";
import type { createDevelopmentReadinessService } from "./development-readiness-service.js";

export function createDevelopmentMergeRequestService({
  gateway,
  currentCandidate,
  selfCheckRefusal,
  setReviewPlan,
  project,
  reviewDevelopment,
  requiredMergeConfig,
  deliveryQualification,
  recordedMergeChecks,
  ports,
  mergeService
}: {
  gateway: () => Promise<ProjectDataGateway>;
  currentCandidate: ReturnType<typeof createDevelopmentWorkspaceService>["currentCandidate"];
  setReviewPlan: ReturnType<typeof createDevelopmentReviewStartService>["setReviewPlan"];
  selfCheckRefusal: ReturnType<typeof createDevelopmentReviewStartService>["selfCheckRefusal"];
  project: ReturnType<typeof createDevelopmentWorkspaceService>["project"];
  reviewDevelopment: ReturnType<typeof createDevelopmentWorkspaceService>["reviewDevelopment"];
  requiredMergeConfig: ReturnType<typeof createDevelopmentWorkspaceService>["requiredMergeConfig"];
  deliveryQualification: ReturnType<typeof createDevelopmentReadinessService>["deliveryQualification"];
  recordedMergeChecks: ReturnType<typeof createDevelopmentReadinessService>["recordedMergeChecks"];
  ports: Pick<ProjectDevelopmentPorts, "backendId" | "developmentRoot">;
  mergeService: Pick<ReturnType<typeof createDevelopmentMergeService>, "applyMerges">;
}) {
  /** Use the short, validated requirement title, even for multi-page specifications. Preserve explicit business rules across retries. */
  async function requirementLedgerUpdate(
    projectId: string,
    record: DevelopmentRecord,
    value: unknown
  ): Promise<MergeLedgerUpdate> {
    const service = await gateway();
    const previous = [...(await service.queryMerges(projectId, record.developmentId))]
      .reverse()
      .find((merge) => merge.acceptance.ledger)?.acceptance.ledger;
    const fallback = previous ?? {
      summaryUnchanged: "本次未改写功能现状",
      history: ledgerHistoryText(
        (await service.getRequirement(projectId, record.requirementId)).title.replace(/\s+/g, " ")
      )
    };
    const update = ledgerUpdateInput(value, fallback);
    if (
      update.description !== undefined &&
      (await service.getRequirement(projectId, record.requirementId)).kind === "misc"
    )
      throw conflict(
        "杂项需求的功能描述是固定的；改用 ledger.descriptionUnchanged: true",
        "requirement_misc_fixed"
      );
    return update;
  }

  const verifying = new Set<string>();
  /** The caller may release the tool call as soon as execution begins. */
  async function requestMerge(
    projectId: string,
    input: Record<string, unknown>,
    started?: (developmentId: string, merge?: DevelopmentMerge, attempt?: string) => Promise<void>
  ): Promise<DevelopmentMerge> {
    await project(projectId);
    const developmentId = developmentIdentifier(input.developmentId, "开发记录 ID");
    // A merged development's checkout is removed once it is delivered, so a
    // retry gets the receipt it was delivered with instead of a candidate.
    const closed = await (await gateway()).getDevelopment(projectId, developmentId, ports.backendId);
    if (closed.status === "merged") {
      const delivered = [...(await (await gateway()).queryMerges(projectId, developmentId))]
        .reverse()
        .find((entry) => entry.state === "merged");
      if (delivered) return delivered;
    }
    // A closed development still answers a retry of its merged candidate below.
    const record = await reviewDevelopment(projectId, developmentId);
    const config = await requiredMergeConfig(projectId);
    const supplied = input.checks === undefined ? undefined : mergeCheckCommands(input.checks);
    const service = await gateway();
    let verification: QuickVerification | undefined;
    // A matching independent approval takes precedence even if the caller also requested self-check.
    const latest =
      input.selfCheck === true ? (await service.queryReviews(projectId, developmentId)).at(-1) : undefined;
    if (input.selfCheck === true && latest?.state !== "passed") {
      if (record.status !== "active" || config.executionBackendId !== ports.backendId)
        throw conflict("本机进行中的开发可用自动自查合入，其他情况请提交检查结果", "quick_check_unavailable");
      const candidate = await currentCandidate(record);
      const reason = await selfCheckRefusal(projectId, record, candidate.commit);
      if (reason || latest)
        throw conflict(
          "需要独立审查，请用 freeze_candidate 送审：" + (reason ?? "已有审查"),
          "independent_review_required"
        );
      const pending = (await service.queryMerges(projectId, developmentId)).find(
        (entry) => entry.state === "applying" || entry.state === "waiting"
      );
      if (pending) return pending;
      if (!supplied?.length) throw conflict("自查需要可执行的 mergeChecks", "merge_checks_missing");
      // Reject invalid input before releasing the tool call or executing commands.
      // Read the live qualification, prior attempts and ledger again before publication.
      await requirementLedgerUpdate(projectId, record, input.ledger);
      if (verifying.has(developmentId)) throw conflict("该候选正在自查，请等待结果", "quick_check_running");
      verifying.add(developmentId);
      try {
        const attempt = id("verify");
        await started?.(developmentId, undefined, attempt);
        verification = await verifyQuick(ports.developmentRoot, config, record, candidate, supplied, attempt);
      } finally {
        verifying.delete(developmentId);
      }
      if (!sameMergeTarget(config, await requiredMergeConfig(projectId)))
        throw conflict("自查期间合入配置已更改，请核对新目标", "merge_config_changed");
      await setReviewPlan(
        projectId,
        {
          developmentId,
          channel: "self",
          basis: verification.combined
            ? "执行后端在与候选内容相同的组合版本上运行了自查命令"
            : "目标已推进，执行后端单独验证了候选提交",
          checks: verification.checks
        },
        candidate.commit
      );
    }
    const qualification = await deliveryQualification(projectId, developmentId);
    if (
      !qualification.eligible ||
      !qualification.channel ||
      !qualification.candidate ||
      !qualification.approved
    )
      throw conflict(
        `交付资格还不满足：${qualification.reasons.join("、") || "未通过验收"}`,
        "merge_not_qualified"
      );
    const candidate = qualification.candidate;
    if (verification && verification.candidate.commit !== candidate.commit)
      throw conflict("自查后候选版本有变化，请重新验证", "self_check_stale");
    if (qualification.approved.commit !== candidate.commit || qualification.approved.tree !== candidate.tree)
      throw conflict("验收版本与当前候选不一致；请在当前版本验收后再申请合入", "merge_not_qualified");
    const ledger = await requirementLedgerUpdate(projectId, record, input.ledger);
    const checks = supplied ?? (await recordedMergeChecks(service, projectId, developmentId));
    if (!checks.length) throw conflict("合入须记录在组合版本上运行的检查命令", "merge_checks_missing");
    const acceptance: MergeAcceptance = {
      channel: qualification.channel,
      approvedCommit: qualification.approved.commit,
      approvedTree: qualification.approved.tree,
      ...(qualification.reviewId ? { reviewId: qualification.reviewId } : {}),
      ledger
    };
    const existing = await service.queryMerges(projectId, developmentId);
    const open = existing.find(
      (entry) =>
        (entry.state === "waiting" || entry.state === "applying") &&
        entry.candidate.commit === candidate.commit
    );
    if (open) return open;
    // A merged candidate is the same receipt on a retry; a new version needs its
    // own operation instead of inheriting the previous approval.
    const merged = [...existing]
      .reverse()
      .find((entry) => entry.state === "merged" && entry.candidate.commit === candidate.commit);
    if (merged) return merged;
    if (record.status !== "active") throw conflict(developmentNotActive(record.status), "development_closed");
    const created = await service.createMerge(projectId, developmentId, {
      candidate,
      acceptance,
      checks,
      requestedBy: ports.backendId,
      executionBackendId: config.executionBackendId,
      targetBranch: config.targetBranch
    });
    if (config.executionBackendId !== ports.backendId) return created;
    // The location that owns the target applies its own project queue; another
    // backend's request stays waiting until that location processes it.
    if (!verification) await started?.(developmentId, created);
    const merges = await mergeService.applyMerges(
      projectId,
      verification ? { mergeId: created.mergeId, verification } : undefined
    );
    return (
      merges.find((entry) => entry.mergeId === created.mergeId) ??
      service.getMerge(projectId, created.mergeId)
    );
  }

  return { requestMerge };
}
