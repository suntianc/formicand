import type { HumanRequest, ProposalOutcome } from "../runtime/human.js";
import { skillRevision } from "../runtime/skill-registry.js";
import type { DashboardRoutePorts } from "./routes.js";
import type { AgentScope } from "./agent-service.js";
import { HttpError } from "./http.js";

type Services = Pick<DashboardRoutePorts, "skills" | "agents" | "mcp">;

function changed(): never {
  throw new HttpError(409, "提案内容已变化，请让 Maestro 重新提出", "proposal_changed");
}

/**
 * Only new Inbox proposals are applied here. Earlier versions have a tool
 * holding its own approval. The request lock covers the check and the write.
 * Use the task's scope and the settings services, never a path from a reply.
 * Adding an MCP has a separate secret-bearing confirmation in mcp-answer.
 */
export async function applyProposalAnswer(
  services: Services,
  projectId: string,
  request: HumanRequest,
  answer: string
): Promise<ProposalOutcome | undefined> {
  const proposal = request.proposal;
  if (!proposal || request.delivery !== "inbox" || proposal.kind === "mcp") return;
  if (answer !== request.options?.[0]) return { applied: false };
  if (proposal.kind === "mcp_removal") {
    if (!services.mcp) throw new HttpError(503, "MCP 服务不可用");
    if (!proposal.revision) return changed();
    await services.mcp.remove(proposal.name, proposal.revision);
    return { applied: true };
  }
  if (proposal.scope === "project" && !projectId) return changed();
  const target: AgentScope =
    proposal.scope === "project" ? { scope: "project", projectId } : { scope: "global" };
  if (proposal.kind === "agent") {
    if (!services.agents) throw new HttpError(503, "Agent 服务不可用");
    const { definition, action } = proposal;
    if (action !== "disable" && definition.mcp?.length) {
      const servers = (await services.agents.options(target)).mcp;
      if (definition.mcp.some((name) => !servers.some((record) => record.name === name))) return changed();
    }
    await services.agents.save(
      target,
      definition,
      action === "create" ? undefined : definition.name,
      proposal
    );
    return { applied: true };
  }
  if (!services.skills) throw new HttpError(503, "技能服务不可用");
  if (proposal.kind === "skill") {
    if (!proposal.stagingId) return changed();
    const { installed } = await services.skills.install(
      proposal.stagingId,
      proposal.skills.map((entry) => entry.name),
      target,
      proposal.skills.some((entry) => entry.replaces)
    );
    return { applied: true, installed };
  }
  const listing = await services.skills.list(target);
  const skill = listing.skills.find(
    (entry) =>
      entry.name === proposal.name &&
      entry.directory === proposal.directory &&
      entry.displayPath === proposal.displayPath &&
      entry.description === proposal.description
  );
  if (!skill || !proposal.revision || (await skillRevision(skill.directory)) !== proposal.revision)
    return changed();
  if (proposal.action === "delete") await services.skills.delete(target, skill.directory);
  else await services.skills.remove(target, skill.directory);
  return { applied: true };
}
