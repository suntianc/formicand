import { ProjectDataInvalidError } from "../domain/project-ledger.js";
import { directOrigin } from "../domain/project-development.js";
import {
  createDirectWorkspaceService,
  readDirect,
  directoryExists,
  transferPending
} from "./direct-workspace-service.js";
import { isRegisteredWorktree } from "../workspace/development-workspace.js";
import { directDrafts } from "./direct-draft-index.js";
import { briefReview } from "../runtime/project-development-tool.js";
import { recordCheck, recoverChecks } from "./check-recovery.js";
import { createDevelopmentRecordAccess } from "./development-record-access.js";
import { createDevelopmentAuthorityService } from "./development-authority-service.js";
import { conflict } from "./development-errors.js";
import type { SubagentWorkItem } from "../runtime/progress.js";
import type { WindowDevelopment } from "../runtime/session-handoff.js";
import { type ReviewConclusion } from "../runtime/subagent-review.js";
import type {
  DevelopmentCreate,
  DevelopmentUpdate,
  ProjectDataRuntime
} from "../workspace/project-data-service.js";
import { createDevelopmentMergeService } from "./project-development-merge-service.js";
import { createDevelopmentWorkspaceService } from "./development-workspace-service.js";

import { createDevelopmentReviewEvidenceService } from "./development-review-evidence-service.js";
import { createDevelopmentReviewStartService } from "./development-review-start-service.js";
import { createDevelopmentReadinessService } from "./development-readiness-service.js";
import { createDevelopmentMergeRequestService } from "./development-merge-request-service.js";
import { createDevelopmentDeliveryViewService } from "./development-delivery-view-service.js";
import { createDevelopmentSiteCleanup } from "./development-site-cleanup.js";

export interface DevelopmentProject {
  projectId: string;
  projectName: string;
  projectDirectory: string;
}

/**
 * How a development read may act on the host it reads.
 *
 * `readOnly` is the observation entry's contract: it watches nodes and never
 * works on them, so its reads answer from the stored records without replaying
 * this host's pending deliveries or binding its project directory. Reads this
 * host makes of a shared authority carry the marker too, so the authority does
 * not replay its own deliveries for them either. Work entry and Main tool reads
 * send no marker and still complete a pending delivery before they answer.
 */
export interface DevelopmentReadOptions {
  readOnly?: boolean;
}

/** One work item's durable facts, read from this host's queue rather than a model claim. */
export interface WorkItemCallFact {
  callId: string;
  agentId: string;
  role: "executor" | "reviewer";
  workspace?: string;
  developmentId?: string;
  status: string;
  reviewId?: string;
  customAgent?: boolean;
  /** A finished Reviewer's submitted conclusion. */
  review?: ReviewConclusion;
}

export interface ProjectDevelopmentPorts {
  runtime: Pick<ProjectDataRuntime, "service">;
  /** The serving backend: it owns the checkouts it prepares and can read them back. */
  backendId: string;
  /**
   * This process instance's start time. A merge claim records it, so a later
   * process of the same backend can tell an interrupted operation from one that
   * is still being applied by this instance.
   */
  startedAt?: string;
  /** Where isolated checkouts live, outside every user working copy. */
  developmentRoot: string;
  /** Where this host keeps the delivery facts it published but has not synced yet. */
  deliveryRoot?: string;
  /**
   * Test-only crash injection: `crash:<mergeId|*>@after-apply` kills the process
   * between the target update and its record, reproducing that recovery window.
   */
  mergeFaultInject?: string;
  project(projectId: string): Promise<DevelopmentProject | undefined>;
  taskProject(taskId: string): Promise<DevelopmentProject | undefined>;
  /** A call this Task's own durable queue recorded; never an identity the model supplied. */
  call?(taskId: string, callId: string): Promise<WorkItemCallFact | undefined>;
  /** Every work item this Task's queue recorded, to find a closed development's checkouts. */
  workItems?(taskId: string): Promise<SubagentWorkItem[]>;
  /**
   * Wake the Task's Main with news it is waiting for, such as checks that ran
   * after its call returned. `noticeId` makes a repeated notice a no-op.
   */
  notifyTask?(taskId: string, noticeId: string, payload: Record<string, unknown>): Promise<void>;
  /**
   * Record that a notice for this Task is on its way, so its Main does not
   * settle as finished before the notice lands. Resolves to the call that
   * retires the record once the notice is delivered.
   */
  oweTaskNotice?(taskId: string, key: string, subject: string): Promise<() => Promise<void>>;
}

/** The checks that failed, with the end of their output: what Main reads first. */
function failedChecks(checks: unknown): Record<string, unknown>[] {
  if (!Array.isArray(checks)) return [];
  return (checks as { name?: string; command?: string; exitCode?: number | null; output?: string }[])
    .filter((check) => check.exitCode !== 0)
    .map((check) => ({
      name: check.name,
      command: check.command,
      exitCode: check.exitCode,
      output: (check.output ?? "").slice(-2_000)
    }));
}

/**
 * The development-record service: shared goal, criteria, route and baseline,
 * plus this backend's isolated Git checkout.
 *
 * The shared record is written through the unified project-data gateway, so
 * SQLite and PostgreSQL behave the same; the repository check and the
 * `git worktree` are host facts and stay in this backend. A failed checkout is
 * recorded and returned rather than thrown away, so the requirement and the
 * workspace it names remain findable.
 */
export function createProjectDevelopmentService(ports: ProjectDevelopmentPorts) {
  const gateway = () => ports.runtime.service();

  const {
    project,
    taskProject,
    requiredMergeConfig,
    saveMergeConfig,
    create,
    ensureWorkspace: prepareWorkspace,
    reviewDevelopment,
    openDevelopment,
    inspectWorkspace,
    currentCandidate,
    requireCall,
    inDevelopment
  } = createDevelopmentWorkspaceService({ gateway, ports });

  async function ensureWorkspace(projectId: string, developmentId: string) {
    const record = await prepareWorkspace(projectId, developmentId);
    const source = record.workspace?.state === "ready" && directOrigin(record.workspace.workspaceId);
    if (source && record.taskId) await directDrafts(ports, projectId, record.taskId).retire(source);
    return record;
  }

  const { reviewScopeOf, releaseDevelopmentReviewSites, attachReviewer, completeReview } =
    createDevelopmentReviewEvidenceService({ gateway, ports, requireCall });

  const { setReviewPlan, startReview, selfCheckRefusal } = createDevelopmentReviewStartService({
    gateway,
    currentCandidate,
    inspectWorkspace,
    openDevelopment,
    inDevelopment,
    requiredMergeConfig
  });

  const { deliveryQualification, nextStep, recordedMergeChecks, acceptanceReasons } =
    createDevelopmentReadinessService({
      reviewDevelopment,
      gateway,
      inspectWorkspace,
      ports
    });

  const sites = createDevelopmentSiteCleanup({ gateway, ports });
  /** Closing a development never fails on its cleanup; the next pass retries it. */
  const cleanSites = (projectId: string) => {
    void sites.clean(projectId).catch((error: unknown) => {
      console.error(
        `[formicand] 项目 ${projectId} 的开发现场清理失败，下次合入、撤回或启动时重试：${error instanceof Error ? error.message : String(error)}`
      );
    });
  };

  const mergeService = createDevelopmentMergeService({
    backendId: ports.backendId,
    startedAt: ports.startedAt,
    developmentRoot: ports.developmentRoot,
    deliveryRoot: ports.deliveryRoot,
    mergeFaultInject: ports.mergeFaultInject,
    gateway,
    ensureProject: project,
    requiredMergeConfig,
    acceptanceReasons,
    releaseReviewSites: releaseDevelopmentReviewSites,
    delivered: cleanSites
  });

  const { requestMerge } = createDevelopmentMergeRequestService({
    currentCandidate,
    selfCheckRefusal,
    setReviewPlan,
    gateway,
    project,
    reviewDevelopment,
    requiredMergeConfig,
    deliveryQualification,
    recordedMergeChecks,
    ports,
    mergeService
  });

  const { deliveryView, deliveryPhases, deliveryPatch, deliveryFileLocation } =
    createDevelopmentDeliveryViewService({
      ports,
      mergeService,
      gateway,
      project,
      deliveryQualification
    });

  async function dispatchSite(taskId: string, developmentId: string) {
    const found = await taskProject(taskId);
    const record = await (await gateway()).getDevelopment(found.projectId, developmentId, ports.backendId);
    if (!record.workspace || record.workspace.state !== "ready")
      throw conflict("开发记录没有就绪的本机现场；先 ensure_workspace", "review_workspace_not_ready");
    const reviews = await (await gateway()).queryReviews(found.projectId, developmentId);
    const open = reviews.filter((review) => review.state === "in_review");
    return { projectId: found.projectId, directory: record.workspace.directory, open };
  }

  /** A withdrawn development's checkouts go right away; a paused one keeps them. */
  async function updateDevelopment(
    projectId: string,
    developmentId: string,
    input: DevelopmentUpdate,
    backendId = ports.backendId
  ) {
    const updated = await (await gateway()).updateDevelopment(projectId, developmentId, input, backendId);
    if (updated.status === "withdrawn") cleanSites(projectId);
    return updated;
  }

  function forTask<Args extends unknown[], Result>(
    operation: (projectId: string, ...args: Args) => Promise<Result>
  ) {
    return async (taskId: string, ...args: Args) => operation((await taskProject(taskId)).projectId, ...args);
  }
  const records = { gateway, backendId: ports.backendId, replayBeforeRead: mergeService.replayBeforeRead };
  const projectRecords = createDevelopmentRecordAccess(records, async (id, options) => {
    await project(id, options);
    return id;
  });
  const taskRecords = createDevelopmentRecordAccess(records, async (id) => (await taskProject(id)).projectId);
  return {
    ...projectRecords,
    listForTask: taskRecords.list,
    getForTask: taskRecords.get,
    findForTask: taskRecords.find,
    deliveriesForTask: taskRecords.deliveries,
    getDeliveryForTask: taskRecords.getDelivery,
    retryDeliveryForTask: taskRecords.retryDelivery,
    reviewPlanForTask: taskRecords.reviewPlan,
    queryReviewsForTask: taskRecords.queryReviews,
    getReviewForTask: taskRecords.getReview,
    queryMergesForTask: taskRecords.queryMerges,
    getMergeForTask: taskRecords.getMerge,
    ...createDevelopmentAuthorityService({ gateway, project, requiredMergeConfig }),
    async mergeConfig(projectId: string) {
      await project(projectId);
      return (await gateway()).mergeConfig(projectId);
    },

    setMergeConfig: saveMergeConfig,

    /**
     * What a delegated work item needs from one requirement.
     *
     * Only a ready checkout this backend owns can be forked. A Reviewer also
     * needs the candidate its review froze: reading the checkout's HEAD at
     * start instead would let a commit made after the freeze move the site
     * under the review.
     */
    async dispatchSiteForTask(taskId: string, developmentId: string) {
      const { directory, open } = await dispatchSite(taskId, developmentId);
      const frozen = open.at(-1);
      return {
        directory,
        ...(frozen ? { candidate: { repository: directory, commit: frozen.candidate.commit } } : {})
      };
    },

    async frozenCandidateForTask(taskId: string, developmentId: string, reviewId?: string) {
      const { directory, open, projectId } = await dispatchSite(taskId, developmentId);
      if (open.length > 1 && !reviewId)
        throw conflict(
          `有 ${open.length} 份候选在审查中（${open.map((review) => review.reviewId).join("、")}）；派 Reviewer 时用 reviewId 指明审查哪一份`,
          "review_ambiguous"
        );
      const named = reviewId ? open.find((review) => review.reviewId === reviewId) : open.at(0);
      if (reviewId && !named)
        throw conflict(`审查 ${reviewId} 不是这个需求里正在进行的审查`, "review_not_frozen");
      if (!named) return;
      const { record, scope, rereview } = await reviewScopeOf(projectId, named);
      const brief = [
        `Base: ${record.baseline.commit}. Candidate: ${named.candidate.commit}.`,
        `Requirement: ${record.goal}`,
        ...record.completionCriteria.map((text, index) => `CC${index + 1} ${text}`),
        ...(named.protectedPaths
          ? [`Protected paths and reasons from AGENTS.md: ${named.protectedPaths}`]
          : []),
        ...(rereview
          ? [
              `Previous findings: ${JSON.stringify(rereview.previous)}`,
              `Files changed since: ${JSON.stringify(rereview.changedPaths)}`
            ]
          : [])
      ].join("\n");
      return {
        repository: directory,
        commit: named.candidate.commit,
        reviewId: named.reviewId,
        brief,

        scope
      };
    },

    /** Retry by development, for a local fact that never reached the shared row. */
    async retryDevelopmentDelivery(projectId: string, developmentId: string) {
      return mergeService.retryDevelopmentDelivery(projectId, developmentId);
    },

    async retryDevelopmentDeliveryForTask(taskId: string, developmentId: string) {
      const found = await taskProject(taskId);
      return mergeService.retryDevelopmentDelivery(found.projectId, developmentId);
    },

    /** One pass over this host's persisted facts; failures stay pending. */
    resumeDeliveries() {
      return mergeService.resumePendingDeliveries();
    },

    /** Start the bounded retry responsibility for this process. */
    startDeliveryRecovery(intervalMs?: number) {
      void recoverChecks(ports).catch((error: unknown) =>
        console.error("[formicand] 扫描自查恢复记录失败", error)
      );
      mergeService.startDeliveryRecovery(intervalMs);
    },

    /** Stop this instance's retry task and let an in-flight pass finish. */
    stopDeliveryRecovery() {
      return mergeService.stopDeliveryRecovery();
    },

    deliveryView,
    deliveryViewForTask: forTask(deliveryView),

    async deliveryPhases(
      projectId: string,
      options: DevelopmentReadOptions = {},
      backendId = ports.backendId
    ) {
      return deliveryPhases(projectId, options, backendId);
    },

    deliveryPatch,
    deliveryPatchForTask: forTask(deliveryPatch),

    deliveryFileLocation,
    deliveryFileLocationForTask: forTask(deliveryFileLocation),

    async create(projectId: string, input: DevelopmentCreate) {
      return create(projectId, input);
    },

    // Hold the same selection lock as promotion through the durable enqueue.
    async withDirectDraft<T>(taskId: string, draftId: string, operation: (directory: string) => Promise<T>) {
      const { projectId } = await taskProject(taskId);
      return directDrafts(ports, projectId, taskId).withSelected(draftId, async (directory) => {
        const config = await requiredMergeConfig(projectId);
        if (
          !(await directoryExists(directory)) ||
          !(await isRegisteredWorktree(config.repository, directory))
        )
          throw conflict("Direct 工作树已变更。", "direct_drift");
        await readDirect(directory, directory, config.targetBranch);
        return operation(directory);
      });
    },
    directForTask: createDirectWorkspaceService(
      ports,
      requiredMergeConfig,
      (taskId, projectId, input, site) =>
        create(
          projectId,
          {
            requirementId: input.requirementId,
            goal: input.goal,
            completionCriteria: input.completionCriteria,
            continues: input.continues
          },
          taskId,
          site
        ),
      async (taskId, projectId, requirementId, draftId) => {
        if (typeof requirementId !== "string") return;
        const record = await (
          await gateway()
        ).findDevelopmentByRequirement(projectId, requirementId, ports.backendId);
        if (record?.taskId !== taskId || record.status !== "active" || !transferPending(record)) return;
        if ((directOrigin(record.workspace!.workspaceId) ?? "original") !== draftId) return;
        // directForTask already owns the selection lock and retires the source.
        return prepareWorkspace(projectId, record.developmentId);
      }
    ),
    async createForTask(taskId: string, input: DevelopmentCreate) {
      const found = await taskProject(taskId);
      return create(found.projectId, input, taskId);
    },

    update: updateDevelopment,

    async updateForTask(
      taskId: string,
      developmentId: string,
      input: DevelopmentUpdate,
      backendId = ports.backendId
    ) {
      const found = await taskProject(taskId);
      return updateDevelopment(found.projectId, developmentId, input, backendId);
    },

    /** Remove the checkouts of the projects' merged and withdrawn developments, in the background. */
    cleanDevelopmentSites(projectIds: string[]) {
      for (const projectId of projectIds) cleanSites(projectId);
    },

    /** Resolves once no cleanup pass is running. */
    developmentSitesIdle: sites.idle,

    /**
     * Continue an existing workspace: return it when it is still the recorded
     * checkout, otherwise prepare it again at the recorded baseline. A failure
     * is written to the record instead of replacing what was there.
     */
    ensureWorkspace,
    ensureWorkspaceForTask: forTask(ensureWorkspace),

    async next(projectId: string, developmentId: string) {
      await project(projectId);
      return nextStep(projectId, developmentId);
    },

    async nextForTask(taskId: string, developmentId: string) {
      const found = await taskProject(taskId);
      return nextStep(found.projectId, developmentId);
    },

    async workingDirectoryForTask(projectId: string, taskId: string, requested?: unknown) {
      if (
        requested !== undefined &&
        (typeof requested !== "string" || !/^(original|[a-f0-9]{16})$/.test(requested))
      )
        throw new ProjectDataInvalidError("Direct 草稿 ID 无效");
      const store = directDrafts(ports, projectId, taskId);
      const { drafts, selected } = await store.read();
      const source = requested ?? selected;
      const active = drafts.find((d) => d.draftId === source);
      if (active && active.draftId === selected && (await directoryExists(store.directory(active))))
        return { ...active, directory: store.directory(active), drafts };
      const records = await (await gateway()).queryDevelopments(projectId, ports.backendId);
      const current = records.find(
        (r) =>
          r.taskId === taskId &&
          r.status === "active" &&
          r.workspace?.state === "ready" &&
          (!source || directOrigin(r.workspace.workspaceId) === source)
      );
      if (!current?.workspace) return source ? { draftId: source, unavailable: true, drafts } : { drafts };
      if (source && active) await store.retire(source);
      return {
        developmentId: current.developmentId,
        originDraftId: directOrigin(current.workspace.workspaceId),
        directory: current.workspace.directory,
        drafts: drafts.filter((d) => d.draftId !== source)
      };
    },

    /** Whether a conversation still has a draft or a development that is neither merged nor withdrawn. */
    async openWorkForTask(taskId: string): Promise<boolean> {
      const { projectId } = await taskProject(taskId);
      if ((await directDrafts(ports, projectId, taskId).read()).drafts.length) return true;
      const records = await (await gateway()).queryDevelopments(projectId, ports.backendId);
      return records.some(
        (record) => record.taskId === taskId && ["active", "paused"].includes(record.status)
      );
    },

    async contextHandoffForTask(taskId: string): Promise<WindowDevelopment | undefined> {
      const { projectId } = await taskProject(taskId);
      const service = await gateway();
      const main = await service.findMainSessionByTask(projectId, ports.backendId, taskId);
      const records = await service.queryDevelopments(projectId, ports.backendId);
      const requirement = main?.session.currentRequirementId;
      const current = requirement
        ? records.find((record) => record.requirementId === requirement)
        : records.find((record) => record.taskId === taskId);
      if (!current) return;
      const { developmentId, goal, completionCriteria } = current;
      const next = await nextStep(projectId, developmentId, { record: current });
      return {
        developmentId,
        goal,
        completionCriteria,
        next
      };
    },

    // ---- review actions --------------------------------------------------------

    setReviewPlan,
    setReviewPlanForTask: forTask(setReviewPlan),

    async startReview(projectId: string, input: Record<string, unknown>) {
      return startReview(projectId, input);
    },

    async startReviewForTask(taskId: string, input: Record<string, unknown>) {
      const found = await taskProject(taskId);
      return startReview(found.projectId, input);
    },

    async attachReviewer(projectId: string, taskId: string | undefined, input: Record<string, unknown>) {
      return attachReviewer(projectId, taskId, input);
    },

    async attachReviewerForTask(taskId: string, input: Record<string, unknown>) {
      const found = await taskProject(taskId);
      return attachReviewer(found.projectId, taskId, input);
    },

    /**
     * Bind a finished Reviewer to the review it examined and import its
     * conclusion, as attach_reviewer would; the text tells Main what came in.
     */
    async importReviewerForTask(
      taskId: string,
      input: { reviewId: string; callId: string; review?: ReviewConclusion }
    ) {
      const found = await taskProject(taskId);
      const review = await attachReviewer(
        found.projectId,
        taskId,
        { reviewId: input.reviewId, callId: input.callId },
        input.review
      );
      const next = await nextStep(found.projectId, review.developmentId);
      return `[Formicand] The program imported this Reviewer's conclusion into review ${review.reviewId}; do not attach it again.\n${JSON.stringify(
        { review: briefReview(review as unknown as Record<string, unknown>), next }
      )}`;
    },

    completeReview,
    completeReviewForTask: forTask(completeReview),

    delivery: deliveryQualification,
    deliveryForTask: forTask(deliveryQualification),

    // ---- project merge actions -------------------------------------------------
    async requestMerge(projectId: string, input: Record<string, unknown>) {
      return requestMerge(projectId, input);
    },

    /** Main's merge request: like an integration, its outcome arrives as a notice. */
    async requestMergeForTask(taskId: string, input: Record<string, unknown>) {
      const found = await taskProject(taskId);
      const notify = ports.notifyTask;
      if (!notify) return { merge: await requestMerge(found.projectId, input) };
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        let startedId: string | undefined;
        let checkId: string | undefined;
        let clear: (() => Promise<void>) | undefined;
        let delivered: (() => Promise<void>) | undefined;
        const request = requestMerge(found.projectId, input, async (developmentId, merge, attempt) => {
          if (attempt) {
            clear = await recordCheck(ports.developmentRoot, attempt, taskId, found.projectId, developmentId);
            checkId = attempt;
          }
          // Before the tool returns: a turn that ends from here on must still
          // count the result as outstanding work.
          delivered = await ports
            .oweTaskNotice?.(
              taskId,
              attempt ?? `merge-${merge?.mergeId ?? developmentId}`,
              `合入 ${developmentId}`
            )
            // The record only keeps the Task waiting until the result lands. The
            // merge goes on without it; the guardian still wakes Main for the notice.
            .catch((error: unknown) => {
              console.error("记录待送达的合入通知失败", error);
              return undefined;
            });
          startedId = developmentId;
          resolve({ developmentId, ...(merge ? { merge } : {}), pending: true });
        });
        // The record is retired just before the notice is written: a turn that
        // settles in between finishes the Task, and the notice brings Main back
        // to it. Retiring it afterwards could leave the Task waiting for a
        // result Main has already read.
        const report = async (noticeId: string, payload: Record<string, unknown>) => {
          await delivered?.().catch((error: unknown) => console.error("清除待送达的合入通知记录失败", error));
          await notify(taskId, noticeId, payload);
        };
        void request
          .then(
            async (merge) => {
              if (!startedId) return resolve({ merge });
              await report(checkId ?? `merge-finished-${merge.mergeId}-${merge.revision}`, {
                type: "development.merge_finished",
                developmentId: merge.developmentId,
                mergeId: merge.mergeId,
                state: merge.state,
                ...(merge.detail ? { detail: merge.detail } : {}),
                ...(merge.reasons.length ? { reasons: merge.reasons } : {}),
                failedChecks: failedChecks(merge.checks),
                next: await nextStep(found.projectId, merge.developmentId)
              });
            },
            async (error: unknown) => {
              if (!startedId) return reject(error instanceof Error ? error : new Error(String(error)));
              await report(checkId ?? `merge-interrupted-${startedId}-${Date.now()}`, {
                type: "development.merge_interrupted",
                developmentId: startedId,
                detail: error instanceof Error ? error.message : String(error),
                next: "Read the development before retrying. Fix the reported cause first."
              });
            }
          )
          .then(() => clear?.())
          .catch((error: unknown) => console.error("通知 Maestro 合入结果失败", error))
          // A notice that failed before it was written will not arrive later either.
          .then(() => delivered?.())
          .catch((error: unknown) => console.error("清除待送达的合入通知记录失败", error));
      });
    },

    async applyMerges(projectId: string) {
      return mergeService.applyMerges(projectId);
    },

    async applyMergesForTask(taskId: string) {
      const found = await taskProject(taskId);
      return mergeService.applyMerges(found.projectId);
    }
  };
}

export type ProjectDevelopmentService = ReturnType<typeof createProjectDevelopmentService>;
