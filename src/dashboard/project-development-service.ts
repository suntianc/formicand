import {
  createDirectWorkspaceService,
  directDirectory,
  directoryExists,
  transferPending
} from "./direct-workspace-service.js";
import { briefReview } from "../runtime/project-development-tool.js";
import { recordCheck, recoverChecks } from "./check-recovery.js";
import { createDevelopmentRecordAccess } from "./development-record-access.js";
import { createDevelopmentAuthorityService } from "./development-authority-service.js";
import { conflict } from "./development-errors.js";
import type { SubagentWorkItem } from "../runtime/progress.js";
import type { WindowDevelopment } from "../runtime/session-handoff.js";
import { type ReviewConclusion } from "../runtime/subagent-review.js";
import { reviewBrief } from "../domain/development-ticket.js";
import type {
  DevelopmentCreate,
  DevelopmentUpdate,
  ProjectDataRuntime
} from "../workspace/project-data-service.js";
import { createDevelopmentMergeService } from "./project-development-merge-service.js";
import { createDevelopmentWorkspaceService } from "./development-workspace-service.js";

import { createDevelopmentReviewEvidenceService } from "./development-review-evidence-service.js";
import { createDevelopmentTicketService } from "./development-ticket-service.js";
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
  continuationFrom?: string;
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
    ensureWorkspace,
    reviewDevelopment,
    openDevelopment,
    inspectWorkspace,
    currentCandidate,
    requireCall,
    inDevelopment,
    integrating
  } = createDevelopmentWorkspaceService({ gateway, ports });

  const {
    reviewScopeOf,
    releaseDevelopmentReviewSites,
    attachReviewer,
    recordFinding,
    ruleFinding,
    recordRework,
    completeReview
  } = createDevelopmentReviewEvidenceService({ gateway, ports, requireCall });

  const {
    ticketRoute,
    fromIntegration,
    syncTarget,
    requireTicket,
    inspectDirectory,
    lastIntegration,
    ticketChangedPaths,
    integrateTicket,
    integrateTicketInBackground,
    ticketForDispatch,
    ticketStarted,
    startTicket
  } = createDevelopmentTicketService({
    gateway,
    inDevelopment,
    integrating,
    inspectWorkspace,
    taskProject,
    requiredMergeConfig,
    ports
  });

  const { changeApproach, setReviewPlan, startReview, selfCheckRefusal } =
    createDevelopmentReviewStartService({
      gateway,
      currentCandidate,
      lastIntegration,
      requireTicket,
      requireCall,
      inspectDirectory,
      inspectWorkspace,
      ticketChangedPaths,
      openDevelopment,
      inDevelopment,
      requiredMergeConfig,
      fromIntegration
    });

  const { deliveryQualification, nextStep, recordedMergeChecks, acceptanceReasons } =
    createDevelopmentReadinessService({
      reviewDevelopment,
      gateway,
      inspectWorkspace,
      ticketRoute,
      lastIntegration,
      fromIntegration,
      ports,
      requiredMergeConfig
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
    ticketRoute,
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
    ticketsForTask: taskRecords.tickets,
    writeTicketsForTask: taskRecords.writeTickets,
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

    /**
     * The candidate a Reviewer examines. Several tickets can be in review at
     * once, so a dispatch then names the review instead of getting the latest.
     */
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
      const { record, tickets, ticket, scope, rereview, mapping } = await reviewScopeOf(projectId, named);
      return {
        repository: directory,
        commit: named.candidate.commit,
        reviewId: named.reviewId,
        brief: reviewBrief({
          goal: record.goal,
          criteria: record.completionCriteria,
          tickets,
          ...(ticket ? { ticket } : {}),
          ...(mapping ? { mapping } : {}),
          ...(rereview ? { rereview } : {})
        }),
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

    directForTask: createDirectWorkspaceService(
      ports,
      requiredMergeConfig,
      (taskId, projectId, input, site) =>
        create(
          projectId,
          {
            requirementId: input.requirementId,
            request: input.request,
            goal: input.goal,
            completionCriteria: input.completionCriteria,
            route: "quick",
            continues: input.continues
          },
          taskId,
          site
        ),
      async (taskId, projectId, requirementId) => {
        if (typeof requirementId !== "string") return;
        const record = await (
          await gateway()
        ).findDevelopmentByRequirement(projectId, requirementId, ports.backendId);
        if (
          record?.taskId !== taskId ||
          record.route !== "quick" ||
          record.status !== "active" ||
          !transferPending(record)
        )
          return;
        return ensureWorkspace(projectId, record.developmentId);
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

    // ---- tickets ---------------------------------------------------------------

    /** Every development's tickets in one project, flat, for the overview's phase columns. */
    async ticketSummaries(projectId: string, developmentIds: string[]) {
      if (!developmentIds.length) return [];
      const rows = await (await gateway()).ticketSummaries(projectId, developmentIds);
      const byId = new Map<string, typeof rows>();
      for (const row of rows) {
        const group = byId.get(row.developmentId) ?? [];
        group.push(row);
        byId.set(row.developmentId, group);
      }
      return developmentIds.flatMap((id) => byId.get(id) ?? []);
    },

    async integrateTicket(projectId: string, input: Record<string, unknown>) {
      return integrateTicket(projectId, input);
    },

    async syncTarget(projectId: string, input: Record<string, unknown>) {
      return syncTarget(projectId, input);
    },

    async syncTargetForTask(taskId: string, input: Record<string, unknown>) {
      return syncTarget((await taskProject(taskId)).projectId, input);
    },

    /**
     * Main's integration: its tool call cannot wait for a project's checks, so
     * it returns once they start and Main is woken with their outcome.
     */
    async integrateTicketForTask(taskId: string, input: Record<string, unknown>) {
      const found = await taskProject(taskId);
      const notify = ports.notifyTask;
      if (!notify) return integrateTicket(found.projectId, input);
      return integrateTicketInBackground(found.projectId, input, async (result) => {
        const developmentId = String(result.developmentId ?? input.developmentId);
        const tickets = result.tickets as { revision?: number } | undefined;
        await notify(
          taskId,
          `ticket-integrated-${developmentId}-${result.ticketId}-${tickets?.revision ?? Date.now()}`,
          {
            type: "development.ticket_integrated",
            developmentId,
            ticketId: result.ticketId,
            integrated: result.integrated,
            ...(typeof result.detail === "string" ? { detail: result.detail } : {}),
            failedChecks: failedChecks(result.checks),
            next: await nextStep(found.projectId, developmentId)
          }
        );
      });
    },

    ticketForDispatch,
    ticketStarted,
    startTicketForTask: startTicket,

    async next(projectId: string, developmentId: string) {
      await project(projectId);
      return nextStep(projectId, developmentId);
    },

    async nextForTask(taskId: string, developmentId: string) {
      const found = await taskProject(taskId);
      return nextStep(found.projectId, developmentId);
    },

    async workingDirectoryForTask(projectId: string, taskId: string) {
      const direct = directDirectory(ports, projectId, taskId);
      if (await directoryExists(direct)) return { directory: direct };
      const records = await (await gateway()).queryDevelopments(projectId, ports.backendId);
      const current = records.find(
        (r) => r.taskId === taskId && r.status === "active" && r.workspace?.state === "ready"
      );
      return current ? { developmentId: current.developmentId, directory: current.workspace?.directory } : {};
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
      const { developmentId, route, goal, completionCriteria } = current;
      const tickets = await service.tickets(projectId, developmentId);
      const next = await nextStep(projectId, developmentId, { record: current, tickets });
      return {
        developmentId,
        route,
        goal,
        completionCriteria,
        next,
        tickets: tickets.tickets.map(({ ticketId, title, state }) => ({ ticketId, title, state }))
      };
    },

    // ---- review actions --------------------------------------------------------

    setReviewPlan,
    setReviewPlanForTask: forTask(setReviewPlan),

    async startReview(projectId: string, taskId: string | undefined, input: Record<string, unknown>) {
      return startReview(projectId, taskId, input);
    },

    async startReviewForTask(taskId: string, input: Record<string, unknown>) {
      const found = await taskProject(taskId);
      return startReview(found.projectId, taskId, input);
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
      input: { reviewId: string; callId: string; review: ReviewConclusion }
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

    recordFinding,
    recordFindingForTask: forTask(recordFinding),

    ruleFinding,
    ruleFindingForTask: forTask(ruleFinding),

    async recordRework(projectId: string, taskId: string | undefined, input: Record<string, unknown>) {
      return recordRework(projectId, taskId, input);
    },

    async recordReworkForTask(taskId: string, input: Record<string, unknown>) {
      const found = await taskProject(taskId);
      return recordRework(found.projectId, taskId, input);
    },

    changeApproach,
    changeApproachForTask: forTask(changeApproach),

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
        const request = requestMerge(found.projectId, input, async (developmentId, merge, attempt) => {
          if (attempt) {
            clear = await recordCheck(ports.developmentRoot, attempt, taskId, found.projectId, developmentId);
            checkId = attempt;
          }
          startedId = developmentId;
          resolve({ developmentId, ...(merge ? { merge } : {}), pending: true });
        });
        void request
          .then(
            async (merge) => {
              if (!startedId) return resolve({ merge });
              await notify(taskId, checkId ?? `merge-finished-${merge.mergeId}-${merge.revision}`, {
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
              await notify(taskId, checkId ?? `merge-interrupted-${startedId}-${Date.now()}`, {
                type: "development.merge_interrupted",
                developmentId: startedId,
                detail: error instanceof Error ? error.message : String(error),
                next: "Read the development before retrying. Fix the reported cause first."
              });
            }
          )
          .then(() => clear?.())
          .catch((error: unknown) => console.error("通知 Main 合入结果失败", error));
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
