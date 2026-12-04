import { isDeepStrictEqual } from "node:util";
import { ProjectDataConflictError } from "../domain/project-ledger.js";
import { ticketIdentifier, type TicketSet, type TicketWrite } from "../domain/development-ticket.js";
import type { HumanRequest, TicketsProposal } from "../runtime/human.js";
import type { ProjectDevelopmentService } from "./project-development-service.js";

function hasDecision(set: TicketSet, id: string) {
  return set.tickets.some(
    (ticket) => ticket.confirmationId === id || ticket.changes.some((change) => change.decisionId === id)
  );
}

/** Commit the displayed decision before publishing the answer to a waiting or newly woken Main. */
export async function applyTicketAnswer(
  service: ProjectDevelopmentService,
  request: HumanRequest,
  answer: string
) {
  const card = request.proposal;
  if (card?.kind !== "tickets") return;
  if (answer !== request.options?.[0]) {
    // The authority may have committed a prior confirmation before saving its local answer failed.
    const set = await service.ticketsForTask(request.taskId, card.developmentId);
    if (hasDecision(set, request.requestId))
      throw new ProjectDataConflictError("这张卡的确认已生效，请重新提交确认以同步记录", set.revision);
    return;
  }
  // A card without the set revision is committed by the Pi tool that asked.
  if (card.expectedRevision === undefined) return;
  const { taskId, requestId: decisionId } = request;
  const at = (expectedRevision: number): TicketWrite =>
    card.action === "propose"
      ? { op: "confirm", expectedRevision, decisionId }
      : {
          op: "revise",
          expectedRevision,
          decisionId,
          ticketId: ticketIdentifier(card.tickets[0]?.ticketId),
          changes: card.changes,
          reason: card.reason,
          decision: answer
        };
  try {
    await service.writeTicketsForTask(taskId, card.developmentId, at(card.expectedRevision));
  } catch (error) {
    // Another ticket of the set moved on after the card was shown (one was
    // integrated, say). What the user approved still stands as displayed, so
    // the decision applies at the current revision; any other change refuses it.
    if (!(error instanceof ProjectDataConflictError)) throw error;
    const current = await service.ticketsForTask(taskId, card.developmentId);
    if (!stillAsShown(card, current)) throw error;
    await service.writeTicketsForTask(taskId, card.developmentId, at(current.revision));
  }
}

/** The tickets the card asks about are as it showed them. */
function stillAsShown(card: TicketsProposal, current: TicketSet): boolean {
  if (card.action === "propose")
    return isDeepStrictEqual(
      current.tickets.filter((ticket) => ticket.state === "draft"),
      card.tickets
    );
  const ticket = current.tickets.find((item) => item.ticketId === card.tickets[0]?.ticketId);
  return card.previous !== undefined && isDeepStrictEqual(ticket, card.previous);
}
