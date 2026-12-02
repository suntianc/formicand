import type { ProjectDataGateway } from "../workspace/project-data-service.js";
import type { TicketWrite } from "../domain/development-ticket.js";
import { developmentIdentifier } from "../domain/project-development.js";
import type { DevelopmentReadOptions } from "./project-development-service.js";

/** Project and Task identities resolve differently; both then use the same gateway operation. */
export function createDevelopmentRecordAccess(
  {
    gateway,
    backendId: backendIdDefault,
    replayBeforeRead
  }: {
    gateway: () => Promise<ProjectDataGateway>;
    backendId: string;
    replayBeforeRead: (projectId: string, options: DevelopmentReadOptions) => Promise<void>;
  },
  resolveProject: (id: string, options?: DevelopmentReadOptions) => Promise<string>
) {
  return {
    async list(id: string, backendId = backendIdDefault, options: DevelopmentReadOptions = {}) {
      const projectId = await resolveProject(id, options);
      await replayBeforeRead(projectId, options);
      return (await gateway()).queryDevelopments(projectId, backendId);
    },

    async get(
      id: string,
      developmentId: string,
      backendId = backendIdDefault,
      options: DevelopmentReadOptions = {}
    ) {
      const projectId = await resolveProject(id, options);
      await replayBeforeRead(projectId, options);
      return (await gateway()).getDevelopment(projectId, developmentId, backendId);
    },

    async find(
      id: string,
      requirementId: unknown,
      backendId = backendIdDefault,
      options: DevelopmentReadOptions = {}
    ) {
      const projectId = await resolveProject(id, options);
      await replayBeforeRead(projectId, options);
      return (await gateway()).findDevelopmentByRequirement(projectId, requirementId, backendId);
    },

    /** Delivery rows for a project or one development; a pending row is readable with its error. */
    async deliveries(id: string, developmentId?: unknown, options: DevelopmentReadOptions = {}) {
      const projectId = await resolveProject(id, options);
      await replayBeforeRead(projectId, options);
      return (await gateway()).queryDeliveries(
        projectId,
        developmentId === undefined ? undefined : developmentIdentifier(developmentId, "开发记录 ID")
      );
    },

    async getDelivery(id: string, deliveryId: string) {
      const projectId = await resolveProject(id);
      return (await gateway()).getDelivery(projectId, deliveryId);
    },

    /** Retry a pending delivery from its persisted receipt; safe to click repeatedly. */
    async retryDelivery(id: string, deliveryId: string) {
      const projectId = await resolveProject(id);
      return (await gateway()).retryDelivery(projectId, deliveryId);
    },

    async tickets(id: string, developmentId: string) {
      const projectId = await resolveProject(id);
      return (await gateway()).tickets(projectId, developmentId);
    },

    async writeTickets(id: string, developmentId: string, write: TicketWrite) {
      const projectId = await resolveProject(id);
      return (await gateway()).writeTickets(projectId, developmentId, write);
    },

    async reviewPlan(id: string, developmentId: string) {
      const projectId = await resolveProject(id);
      return (await gateway()).reviewPlan(projectId, developmentId);
    },

    async queryReviews(id: string, developmentId?: string) {
      const projectId = await resolveProject(id);
      return (await gateway()).queryReviews(projectId, developmentId);
    },

    async getReview(id: string, reviewId: string) {
      const projectId = await resolveProject(id);
      return (await gateway()).getReview(projectId, reviewId);
    },

    async queryMerges(id: string, developmentId?: string, options: DevelopmentReadOptions = {}) {
      const projectId = await resolveProject(id, options);
      await replayBeforeRead(projectId, options);
      return (await gateway()).queryMerges(projectId, developmentId);
    },

    async getMerge(id: string, mergeId: string) {
      const projectId = await resolveProject(id);
      return (await gateway()).getMerge(projectId, mergeId);
    }
  };
}
