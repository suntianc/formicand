import { join, resolve } from "node:path";
import { agentDisplayName } from "./agent-identity.js";
import { agentDefinitionSchema, type AgentDefinition } from "./agent-definitions.js";
import { parseBuiltinAgentSettings, type BuiltinAgentSettings } from "./role-models.js";
import { parseCapabilityGrants } from "./capability-provider.js";
import { processSkillLocations, resolveSkillCatalog } from "./skill-registry.js";
import type { SubagentRole } from "./subagent-roles.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Agent process is missing ${name}`);
  return value;
}

/** The custom Agent this process runs as, fixed by the backend when the item was dispatched. */
function customAgent(): AgentDefinition | undefined {
  const raw = process.env.FORMICAND_AGENT_DEFINITION;
  if (!raw) return undefined;
  return agentDefinitionSchema.parse(JSON.parse(raw));
}

/** A built-in Executor's or Reviewer's settings, fixed by the backend when the item was dispatched. */
function builtinAgent(): BuiltinAgentSettings | undefined {
  const raw = process.env.FORMICAND_BUILTIN_AGENT;
  if (!raw) return undefined;
  return parseBuiltinAgentSettings(JSON.parse(raw));
}

/** The backend fixes this assignment once. Both Pi and local programs read the same facts. */
export function subagentContext(role: SubagentRole) {
  const workspaceRoot = required("FORMICAND_WORKSPACE");
  const taskId = required("FORMICAND_TASK_ID");
  const runId = required("FORMICAND_RUN_ID");
  const callId = required("FORMICAND_SUBAGENT_CALL_ID");
  const agentId = required("FORMICAND_AGENT_ID");
  const token = required("FORMICAND_SUBAGENT_TOKEN");
  const resultPath = required("FORMICAND_SUBAGENT_RESULT");
  const taskWorkspace = join(workspaceRoot, taskId);
  const workingDirectory = resolve(process.cwd());
  const name = agentDisplayName(agentId);
  const deliverablesDirectory = join(taskWorkspace, "agents", "subagents", agentId, "deliverables");
  const agent = customAgent();
  const builtin = agent ? undefined : builtinAgent();
  // Only the servers the definition or the role's setting names; they connect when the session starts.
  const servers = agent ? (agent.mcp ?? []) : (builtin?.mcp ?? []);
  const skillFilter = agent ? agent.skills : builtin?.skills === "all" ? undefined : builtin?.skills;

  const harnessRoot = resolve(process.env.FORMICAND_HARNESS_ROOT ?? process.cwd());
  // Project skills are read from the user's project, whose trust decision is
  // recorded there, not from this process's isolated checkout.
  // A definition that lists skills sees only those; one that lists none sees all.
  const skillCatalogNow = async () =>
    (
      await resolveSkillCatalog(
        await processSkillLocations(
          harnessRoot,
          process.env.FORMICAND_LOCAL_PROJECT ?? process.env.FORMICAND_PROJECT_DIR ?? workingDirectory
        )
      )
    ).filter((skill) => !skillFilter || skillFilter.includes(skill.name));
  const grants = parseCapabilityGrants(process.env.FORMICAND_AGENT_GRANTS);
  if (grants.some((grant) => grant.provider !== "attachments"))
    throw new Error(
      `Delegated agent received an unsupported capability grant: ${grants.map((grant) => grant.provider).join(", ")}`
    );

  return {
    role,
    workspaceRoot,
    taskId,
    runId,
    callId,
    agentId,
    token,
    resultPath,
    taskWorkspace,
    workingDirectory,
    name,
    deliverablesDirectory,
    agent,
    builtin,
    servers,
    harnessRoot,
    skillCatalogNow,
    grants
  };
}

export type SubagentContext = ReturnType<typeof subagentContext>;
