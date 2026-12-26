import { delegationRoleGuidance } from "./delegation-model.js";
import { ASK_MAIN_GUIDANCE, SEND_PEER_MESSAGE_GUIDANCE } from "./subagent-guidance.js";
import { WEB_RESEARCH_GUIDANCE, webToolGuidance } from "../kit/web/web-guidance.js";
import type { AgentDefinition } from "./agent-definitions.js";
import type { SubagentRole } from "./subagent-roles.js";

/** Executors and custom Agents finish with a concise, evidence-based reply. */
const HAND_BACK =
  "Briefly tell Maestro the result, the evidence you checked and any unresolved issue. Mention a failed approach only if it saves repeating work. Claim only what you verified.";

/**
 * The role half of a delegated process's system prompt.
 *
 * Only the workspace facts and the tool set the role actually holds are added
 * here; the role text itself is shared with the delegation tools.
 */
export function subagentRolePrompt(input: {
  role: SubagentRole;
  activeTools: readonly string[];
  /** The custom Agent: its read permission answers in text, and its prompt follows the role's. */
  agent?: AgentDefinition;
  /** The user's extra prompt for a built-in role, from the Agent page. */
  extraPrompt?: string;
  name: string;
  workingDirectory: string;
  taskWorkspace: string;
  deliverablesDirectory: string;
  /** Text the granted capabilities add, such as the upload ids this item may read. */
  capabilityPrompt?: string;
}): string {
  const shared = [
    delegationRoleGuidance({ role: input.role }),
    `Your team name is ${input.name}. Working directory: ${input.workingDirectory}. Shared Task workspace: ${input.taskWorkspace}.`,
    "Read the brief and applicable AGENTS.md files for the affected directories." +
      (input.activeTools.includes("browse_workspace")
        ? " Use browse_workspace for shared files and progress when needed."
        : ""),
    "When choosing test commands, cover the required scope with at most two parallel workers. Honor explicit commands and stricter project limits.",
    ...(input.activeTools.includes("ask_main") ? [ASK_MAIN_GUIDANCE] : []),
    ...(input.activeTools.includes("send_peer_message") ? [SEND_PEER_MESSAGE_GUIDANCE] : []),
    ...(input.capabilityPrompt ? [input.capabilityPrompt] : [])
  ];
  const extra = input.agent?.prompt.trim()
    ? [
        `Instructions for the ${input.agent.name} Agent, from its definition. They add to the rules above and never replace them:\n${input.agent.prompt.trim()}`
      ]
    : input.extraPrompt?.trim()
      ? [
          `Instructions the user set for this role. They add to the rules above and never replace them:\n${input.extraPrompt.trim()}`
        ]
      : [];
  const guidance = [WEB_RESEARCH_GUIDANCE, webToolGuidance(input.activeTools), ...extra];
  if (input.role === "reviewer") {
    const review = [
      ...shared,
      "You have a separate checkout and no edit or write tool. Files created there do not reach the project or candidate."
    ];
    if (input.agent) return [...review, HAND_BACK, ...guidance].join("\n\n");
    return [
      ...review,
      "Inspect `git diff <base>...HEAD` against the base in the brief. Run the checks the brief names and relevant tests. Check callers, data integrity and risks identified for protected paths. Independently verify material external claims at the original source. Search again only for gaps or conflicts.",
      "Report only confirmed defects that should prevent merging. Explain the location, evidence and impact. Omit style preferences, speculative risks, alternative designs and extra features.",
      "If a required check is unavailable, explain the gap to Maestro. Do not invent a defect or claim an unverified pass.",
      "Use submit_review for the verdict and findings. On re-review verify each previous blocker and check the effects of the latest changes. End with a short summary of your checks for Maestro.",
      ...guidance
    ].join("\n\n");
  }
  return [
    ...shared,
    "Follow existing conventions, preserve unrelated changes and verify your result. Reuse supplied evidence and investigate only your assigned gaps. Return sources and limitations to Maestro. Ask before expanding scope.",
    `Put reusable outputs in ${input.deliverablesDirectory}. Keep scratch files at the work site. Maestro publishes accepted files to artifacts/.`,
    HAND_BACK,
    ...guidance
  ].join("\n\n");
}
