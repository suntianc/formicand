import { conflict } from "./development-errors.js";
import { reviewPlanInput, type DevelopmentReview } from "../domain/development-review.js";
import { developmentIdentifier, type DevelopmentRecord } from "../domain/project-development.js";
import {
  hasRegistryProblems,
  problemsSince,
  REGISTRY_FILE,
  registryProblems
} from "../domain/project-documents.js";
import { independentReviewReason, parseReviewRules } from "../domain/review-rules.js";
import type { ProjectDataGateway } from "../workspace/project-data-service.js";
import {
  gitPaths,
  gitProbe,
  documentsAdded,
  documentsAt,
  fileAt
} from "../workspace/development-workspace.js";
import type { createDevelopmentWorkspaceService } from "./development-workspace-service.js";

export function createDevelopmentReviewStartService({
  gateway,
  currentCandidate,
  inspectWorkspace,
  openDevelopment,
  inDevelopment,
  requiredMergeConfig
}: {
  gateway: () => Promise<ProjectDataGateway>;
  currentCandidate: ReturnType<typeof createDevelopmentWorkspaceService>["currentCandidate"];
  inspectWorkspace: ReturnType<typeof createDevelopmentWorkspaceService>["inspectWorkspace"];
  openDevelopment: ReturnType<typeof createDevelopmentWorkspaceService>["openDevelopment"];
  inDevelopment: ReturnType<typeof createDevelopmentWorkspaceService>["inDevelopment"];
  requiredMergeConfig: ReturnType<typeof createDevelopmentWorkspaceService>["requiredMergeConfig"];
}) {
  async function setReviewPlan(projectId: string, input: Record<string, unknown>, expectedCommit?: string) {
    const developmentId = developmentIdentifier(input.developmentId, "开发记录 ID");
    const record = await openDevelopment(projectId, developmentId);
    const current = await inspectWorkspace(record);
    if (expectedCommit !== undefined && current.commit !== expectedCommit)
      throw conflict("自查期间候选版本有变化，请重新验证", "self_check_stale");
    // A self check belongs to the integration version it actually ran on. The
    // program records that version here, so a later commit cannot inherit it.
    const plan = reviewPlanInput({
      ...input,
      candidate: {
        commit: current.commit,
        tree: current.tree,
        branch: current.branch,
        workspace: current.workspace
      }
    });
    if (plan.channel === "self" && plan.checks.length === 0)
      throw conflict("没有独立 Reviewer 时须至少记录一项相关验证", "review_checks_missing");
    // The checks claim this committed version. An uncommitted checkout would
    // let a later clean state inherit verification that never ran on it.
    if (plan.channel === "self" && current.changes)
      throw conflict("自检须对应已提交的干净现场；先提交或清理再记录", "review_candidate_dirty");
    if (plan.channel === "self") {
      // A review already opened for this development stands: the self channel
      // records a decision made before review, not a way to erase one.
      const existing = await (await gateway()).queryReviews(projectId, developmentId);
      if (existing.length)
        throw conflict("该需求已有候选审查，不能改为无独立审查的通道", "review_channel_downgrade");
      const reason = await selfCheckRefusal(projectId, record, current.commit);
      if (reason)
        throw conflict(
          `这次改动须独立审查，不能只靠自查：${reason}。改用 freeze_candidate 送独立审查`,
          "independent_review_required"
        );
    }
    return (await gateway()).setReviewPlan(projectId, developmentId, plan);
  }

  /**
   * Why this change may not rest on Main's own checks. The rules are read at
   * the development's baseline, so the change cannot loosen its own; the files
   * are the ones it changed since the target branch, so target commits merged
   * into the checkout do not count as its own. A target that lives in another
   * repository is not visible here; the baseline stands in for it.
   */
  async function selfCheckRefusal(projectId: string, record: DevelopmentRecord, commit: string) {
    const directory = record.workspace!.directory;
    const { targetBranch } = await requiredMergeConfig(projectId);
    const target = await gitProbe(directory, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${targetBranch}`
    ]);
    const rules = parseReviewRules(await fileAt(directory, record.baseline.commit, REGISTRY_FILE));
    const changed = await gitPaths(directory, [
      "diff",
      "--name-only",
      "--no-renames",
      `${target ?? record.baseline.commit}...${commit}`,
      "--"
    ]);
    return independentReviewReason(rules, changed);
  }

  function startReview(projectId: string, input: Record<string, unknown>) {
    return inDevelopment(projectId, input, (record) => startReviewNow(projectId, record, input));
  }

  async function startReviewNow(
    projectId: string,
    record: DevelopmentRecord,
    input: Record<string, unknown>
  ): Promise<DevelopmentReview> {
    const developmentId = record.developmentId;
    const service = await gateway();
    const candidate = await currentCandidate(record);
    let changedPaths: string[] = [];
    const reviews = await service.queryReviews(projectId, developmentId);
    const previous = reviews.at(-1);
    if (
      input.previousReviewId !== undefined &&
      developmentIdentifier(input.previousReviewId, "上一次审查 ID") !== previous?.reviewId
    )
      throw conflict("复审须接续最新的审查", "review_previous_mismatch");
    if (previous?.state === "in_review") throw conflict("上一次审查还没有结束", "review_previous_open");
    await requireRegistry(record, candidate.commit);
    const protectedPaths = await selfCheckRefusal(projectId, record, candidate.commit);
    await service.setReviewPlan(projectId, developmentId, {
      channel: "independent",
      basis: "独立审查",
      checks: [],
      candidate
    });
    if (previous) {
      changedPaths = (
        await gitPaths(record.workspace!.directory, [
          "diff",
          "--name-only",
          `${previous.candidate.commit}..${candidate.commit}`,
          "--"
        ])
      ).slice(0, 200);
    }
    return service.createReview(projectId, developmentId, {
      protectedPaths,
      candidate,
      ...(previous
        ? {
            previousReviewId: previous.reviewId,
            previousCandidateCommit: previous.candidate.commit,
            changedPaths
          }
        : {})
    });
  }

  async function requireRegistry(record: DevelopmentRecord, candidate: string): Promise<void> {
    const directory = record.workspace!.directory;
    const base = record.workspace!.baseCommit;
    const registry = await fileAt(directory, candidate, REGISTRY_FILE);
    const documents = await documentsAt(directory, candidate);
    const before = registryProblems(
      await fileAt(directory, base, REGISTRY_FILE),
      await documentsAt(directory, base),
      []
    );
    if (before.missing && registryProblems(registry, [], []).missing) return;
    // Building the table checks all of it; otherwise only what this requirement brought.
    const problems = before.missing
      ? registryProblems(registry, documents, documents)
      : problemsSince(
          registryProblems(registry, documents, await documentsAdded(directory, base, candidate)),
          before
        );
    if (!hasRegistryProblems(problems)) return;
    const fix = "修好后再冻结候选";
    if (problems.missing)
      throw conflict(
        `这个项目还没有文档登记表：加载 tidy-docs 技能，在 ${REGISTRY_FILE} 里建“文档”表，把现有文档逐一登记，只登记、不删改；${fix}`,
        "documents_registry_missing"
      );
    const parts = [
      problems.malformed.length ? `格式不对：${problems.malformed.join("；")}` : "",
      problems.unregistered.length ? `没有登记：${problems.unregistered.join("、")}` : "",
      problems.stale.length ? `指向的文档已不存在：${problems.stale.join("、")}` : "",
      problems.duplicates.length ? `同类同领域只许一份：${problems.duplicates.join("；")}` : ""
    ].filter(Boolean);
    throw conflict(
      `文档登记表不符（规则见 tidy-docs 技能）：${parts.join("。")}。过程文档（计划、进度、交接）删掉，正式文档登记或并进同类同领域的那份；${fix}`,
      "documents_unregistered"
    );
  }

  return { setReviewPlan, startReview, selfCheckRefusal };
}
