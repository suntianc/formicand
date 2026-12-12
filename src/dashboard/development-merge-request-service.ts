import { verifyQuick, sameMergeTarget, type QuickVerification } from "./quick-verification.js";
import type { createDevelopmentReviewStartService } from "./development-review-start-service.js";
import { conflict } from "./development-errors.js";
import {
  PITFALLS_DIRECTORY,
  mergeCheckCommands,
  ledgerUpdateInput,
  retroInput,
  retroSignals,
  retroSourceReference,
  type RetroImprovement,
  type RetroInput,
  type DevelopmentMerge,
  type MergeAcceptance,
  type MergeLedgerUpdate,
  type MergeRetro
} from "../domain/development-merge.js";
import { PITFALLS_INDEX_PAGE, pitfallProblems } from "../domain/pitfall-entries.js";
import {
  developmentIdentifier,
  developmentNotActive,
  type DevelopmentRecord
} from "../domain/project-development.js";
import { ledgerHistoryText } from "../domain/project-ledger.js";
import { id, now } from "../domain/types.js";
import type { ProjectDataGateway } from "../workspace/project-data-service.js";
import { changedPagesUnder, fileAt } from "../workspace/development-workspace.js";
import { createDevelopmentMergeService } from "./project-development-merge-service.js";
import type { ProjectDevelopmentPorts } from "./project-development-service.js";
import type { createDevelopmentWorkspaceService } from "./development-workspace-service.js";
import type { createDevelopmentReadinessService } from "./development-readiness-service.js";
import type { createDevelopmentTicketService } from "./development-ticket-service.js";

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
  ticketRoute,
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
  ticketRoute: ReturnType<typeof createDevelopmentTicketService>["ticketRoute"];
  ports: Pick<ProjectDevelopmentPorts, "backendId" | "developmentRoot">;
  mergeService: Pick<ReturnType<typeof createDevelopmentMergeService>, "applyMerges">;
}) {
  /** Record signals automatically. Validate any explicit pitfalls and backlog suggestions. */
  async function requirementRetro(
    projectId: string,
    record: DevelopmentRecord,
    value: unknown,
    /** The approved version and the candidate on top of it, when only the pitfalls changed in between. */
    pitfallsCommitted: { approved: string; candidate: string } | undefined
  ): Promise<{ retro: MergeRetro; improvements: RetroInput["improvements"] }> {
    const service = await gateway();
    const [reviews, merges] = await Promise.all([
      service.queryReviews(projectId, record.developmentId),
      service.queryMerges(projectId, record.developmentId)
    ]);
    const signals = retroSignals(reviews, merges);
    const given = retroInput(value);
    // Record failure counts for later analysis without making a retro a retry prerequisite.
    const earlier = [...merges]
      .reverse()
      .find((merge) => merge.acceptance.retro && !merge.acceptance.retro.auto)?.acceptance.retro;
    const retro: MergeRetro = given
      ? { outcome: given.outcome, summary: given.summary, signals, at: now() }
      : earlier
        ? { ...earlier, signals }
        : { outcome: "nothing", summary: "未提交复盘", signals, auto: true, at: now() };
    if (pitfallsCommitted && retro.outcome !== "pitfalls")
      throw conflict(
        `候选在验收版本之上改了 ${PITFALLS_DIRECTORY}；用 retro.pitfalls 说明写了哪些坑点`,
        "retro_mismatch"
      );
    if (!pitfallsCommitted && retro.outcome === "pitfalls")
      throw conflict(
        `retro.pitfalls 说写了坑点，但候选在验收版本之上没有只改 ${PITFALLS_DIRECTORY} 的提交`,
        "retro_mismatch"
      );
    if (pitfallsCommitted) {
      const directory = record.workspace!.directory;
      const problems = pitfallProblems(
        await changedPagesUnder(
          directory,
          pitfallsCommitted.approved,
          pitfallsCommitted.candidate,
          PITFALLS_DIRECTORY
        ),
        await fileAt(directory, pitfallsCommitted.candidate, `${PITFALLS_DIRECTORY}${PITFALLS_INDEX_PAGE}`)
      );
      if (problems.length)
        throw conflict(`坑点格式不符，改好后重新提交：${problems.join("；")}`, "pitfalls_malformed");
    }
    const improvements = given?.improvements ?? [];
    // An improvement a retro registered does not register further improvements:
    // its own retro keeps pitfalls only, so retros cannot feed each other.
    if (
      improvements.length &&
      (await service.getRequirement(projectId, record.requirementId)).source.reference?.startsWith(
        retroSourceReference("")
      )
    )
      throw conflict(
        "这个需求本身是复盘登记的环境改进，它的复盘不能再登记改进；去掉 retro.improvements",
        "retro_improvement_nested"
      );
    // Titles an earlier attempt of this requirement already registered stay registered once.
    const registered = new Set(
      merges.flatMap((merge) => merge.acceptance.retro?.improvements ?? []).map((item) => item.title)
    );
    return { retro, improvements: improvements.filter((item) => !registered.has(item.title)) };
  }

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

  /** Register a retro's environment improvements as ledger requirements. */
  async function registerImprovements(
    projectId: string,
    requirementId: string,
    improvements: RetroInput["improvements"]
  ): Promise<RetroImprovement[]> {
    const service = await gateway();
    const registered: RetroImprovement[] = [];
    for (const item of improvements) {
      const requirement = await service.createRequirement(projectId, {
        title: item.title,
        summary: item.content,
        source: { kind: "internal", reference: retroSourceReference(requirementId) }
      });
      registered.push({ requirementId: requirement.requirementId, title: requirement.title });
    }
    return registered;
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
    if (input.selfCheck === true) {
      if (
        record.route !== "quick" ||
        record.status !== "active" ||
        config.executionBackendId !== ports.backendId
      )
        throw conflict("仅本机 Quick 开发可用一轮自查合入，其他情况按原流程验收", "quick_check_unavailable");
      const candidate = await currentCandidate(record);
      const existing = await service.queryReviews(projectId, developmentId);
      const reason = await selfCheckRefusal(projectId, record, candidate.commit);
      if (reason || existing.length)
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
      await requirementRetro(projectId, record, input.retro, undefined);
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
    const extended = qualification.pitfallsAfterApproval === true;
    if (
      !extended &&
      (qualification.approved.commit !== candidate.commit || qualification.approved.tree !== candidate.tree)
    )
      throw conflict("验收版本与当前候选不一致；请在当前版本验收后再申请合入", "merge_not_qualified");
    const { retro, improvements } = await requirementRetro(
      projectId,
      record,
      input.retro,
      extended ? { approved: qualification.approved.commit, candidate: candidate.commit } : undefined
    );
    const ledger = await requirementLedgerUpdate(projectId, record, input.ledger);
    const checks = supplied ?? (await recordedMergeChecks(service, projectId, developmentId));
    if (!checks.length) throw conflict("合入须记录在组合版本上运行的检查命令", "merge_checks_missing");
    const acceptance: MergeAcceptance = {
      channel: qualification.channel,
      approvedCommit: qualification.approved.commit,
      approvedTree: qualification.approved.tree,
      ...(qualification.reviewId ? { reviewId: qualification.reviewId } : {}),
      ...(ticketRoute(record) ? { tickets: true as const } : {}),
      retro,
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
    // Registered only once the merge is about to be recorded, so a refused
    // request leaves no requirement behind.
    if (improvements.length)
      acceptance.retro = {
        ...retro,
        improvements: await registerImprovements(projectId, record.requirementId, improvements)
      };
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
