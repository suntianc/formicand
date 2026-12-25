import { Type } from "typebox";
import { subagentRolePrompt } from "../../dist/src/runtime/subagent-prompt.js";
export { subagentRolePrompt };
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { subagentContext } from "../../dist/src/runtime/subagent-context.js";
import { finishSubagent } from "../../dist/src/runtime/subagent-result.js";
import { JsonlEventStore } from "../../dist/src/storage/event-store.js";
import { createFormicandModel } from "../../dist/src/kit/model/model-profile.js";
import { pickSections, withSystemLayout } from "./system-prompt-layout.ts";
import { parseReviewScope, type ReviewConclusion } from "../../dist/src/runtime/subagent-review.js";
import {
  capabilityToolNames,
  subagentToolNames,
  type SubagentRole
} from "../../dist/src/runtime/subagent-roles.js";
import { capabilityProvider } from "../../dist/src/runtime/capability-provider.js";
import { skillCatalogPrompt } from "../../dist/src/kit/skills/skill-catalog.js";
import { piSkill } from "./skills.ts";
import { configuredWebTools } from "../../dist/src/runtime/web-search-config.js";
import { attachmentCapabilityProvider } from "../../dist/src/workspace/attachment-capabilities.js";
import { runtimeSettingsEnv } from "../../dist/src/runtime/runtime-settings.js";
import {
  configuredSubagentMaxTokens,
  configuredContextWindow,
  configuredModelApi,
  configuredSupportsImages,
  configuredSupportsPromptCacheKey,
  configuredSupportsReasoningEffort
} from "../../dist/src/kit/model/model-settings.js";
import { loadConfig } from "./helpers.ts";
import { registerFormicandProvider } from "./provider.ts";
import { registerContextWindows } from "./context-windows.ts";
import { registerSessionContext } from "./session-context.ts";
import { SESSION_HISTORY_TOOLS } from "./tools/session-history.ts";
import { registerSubagentInbox } from "./subagent-inbox.ts";
import { checkoutWriteRefusal, blockedToolCall, taskProtectedPaths } from "./protected-call.ts";
import { shellTools } from "../../dist/src/kit/shell-tools.js";
import { processKillRefusal } from "../../dist/src/kit/process-kill.js";
import { registerSubagentTools } from "./tools/subagent.ts";
import { registerLoadSkillTool } from "./tools/workspace.ts";
import { registerWebSearchTools } from "../../dist/src/kit/web/web-search-tools.js";
import { agentToolNames } from "../../dist/src/runtime/agent-definitions.js";
import { createMcpRegistration } from "./mcp.ts";
import { readSubagentPause } from "../../dist/src/runtime/subagent-pause.js";

/**
 * The delegated process half of the shared agent extension.
 *
 * A work item's conclusion is written by the process that produced it, before
 * that process exits: a backend that only watched an exit would have to guess.
 * The backend treats a missing record as a failure, so this record is the one
 * success signal for a delegated call. A Reviewer's record must additionally
 * carry a well-formed conclusion — the verdict is a structured fact, not prose
 * the backend would have to interpret.
 */

export type AgentRole = SubagentRole;

function textFrom(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : ""
    )
    .join("")
    .trim();
}

/** MCP tools come and go with their servers; the definition's list keeps whatever Pi activated for them. */
const MCP_TOOL = /^(mcp__|tool_search$|list_mcp_resources$|list_mcp_resource_templates$|read_mcp_resource$)/;

export async function registerSubagentAgent(pi: ExtensionAPI, role: AgentRole): Promise<void> {
  const context = subagentContext(role);
  const {
    workspaceRoot,
    taskId,
    runId,
    callId,
    agentId,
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
  } = context;
  let submittedReview: ReviewConclusion | undefined;
  if (servers === "all" || servers.length) {
    const problem = await createMcpRegistration(
      pi,
      undefined,
      servers === "all" ? undefined : servers
    ).sync();
    if (problem) console.error(problem);
  }
  // The same provider the Main process registers, with this agent's session and
  // limits; without it Pi has no stream to the configured connection.
  const config = loadConfig();
  const runtimeEnv = runtimeSettingsEnv(config);
  // A delegate starts with a fixed provider and may have fewer tools than Maestro.
  const web = configuredWebTools(config);
  const baseUrl = process.env.FORMICAND_API_BASE ?? config.baseUrl ?? config.apiBase ?? "";
  const apiKey = process.env.FORMICAND_API_KEY ?? config.apiKey;
  if (!baseUrl || !apiKey)
    throw new Error("Formicand model configuration is missing for the delegated agent process");
  const model = createFormicandModel({
    baseUrl,
    connectionId: process.env.FORMICAND_CONNECTION_ID,
    api: configuredModelApi(runtimeEnv),
    model: process.env.FORMICAND_MODEL ?? config.model ?? "glm-5.3",
    maxTokens: configuredSubagentMaxTokens(runtimeEnv),
    contextWindow: configuredContextWindow(runtimeEnv),
    supportsImages: configuredSupportsImages(runtimeEnv),
    supportsReasoningEffort: configuredSupportsReasoningEffort(runtimeEnv)
  });
  registerFormicandProvider(pi, {
    model,
    apiKey,
    sessionId: `formicand:${taskId}:${agentId}`,
    supportsPromptCacheKey: configuredSupportsPromptCacheKey(runtimeEnv)
  });

  // The same protected-path rule Main enforces, with this process's checkout as
  // the project root. A shell command is a write path too, so the shared guard
  // reads it rather than trusting that the Reviewer merely lacks write/edit.
  const guard = taskProtectedPaths(workingDirectory);
  const guardEvents = new JsonlEventStore(join(workspaceRoot, taskId, "runs", runId, "run_events.jsonl"));
  const appendGuardEvent = async (path: string, pattern: string, toolName: string): Promise<void> => {
    try {
      await guardEvents.append({
        eventId: `guard-${randomUUID()}`,
        type: "guard.write_refused",
        taskId,
        runId,
        agentId,
        occurredAt: new Date().toISOString(),
        payload: { path, pattern, toolName }
      });
      // eslint-disable-next-line no-restricted-syntax -- 拒绝写入已经通过 tool_call 返回给模型，诊断事件写入失败只少了事后记录
    } catch {
      /* diagnostics only */
    }
  };

  // The backend passes what this work item was granted. No grant means no
  // capability tool at all: an ungranted reader is not registered rather than
  // registered and made to refuse every id.
  // Capability registration is async (a grant is checked against this Task's
  // own upload records), so it happens at the start boundary, before Pi builds
  // the first request's tool table and system prompt.
  let capabilityPrompt: string | undefined;
  const rolePrompt = () =>
    subagentRolePrompt({
      role,
      activeTools: pi.getActiveTools(),
      ...(agent ? { agent } : {}),
      ...(builtin?.prompt ? { extraPrompt: builtin.prompt } : {}),
      name,
      workingDirectory,
      taskWorkspace,
      deliverablesDirectory,
      ...(capabilityPrompt ? { capabilityPrompt } : {})
    });

  // Pi 1.5 warms the prompt cache by default. A delegated process does not
  // adopt the capability either, so every refresh stops until the next real
  // request instead of sending an extra model call while the work item runs.
  pi.on("cache_warming_decision", () => ({ action: "stop" }));

  pi.on("tool_call", async (event) => {
    const refused =
      processKillRefusal(event.toolName, event.input) ??
      blockedToolCall(event.toolName, event.input, guard, workingDirectory) ??
      (process.env.FORMICAND_DIRECT_DRAFT
        ? await checkoutWriteRefusal(
            event.toolName,
            event.input,
            workingDirectory,
            true,
            process.env.FORMICAND_DIRECT_SOURCE
          )
        : undefined);
    if (!refused) return undefined;
    void appendGuardEvent(refused.path, refused.pattern, event.toolName);
    return { block: true, reason: refused.reason };
  });

  pi.on("session_start", async () => {
    // The role — not the extension entry — decides what this process may do.
    // The Reviewer has no write/edit tool; its shell runs inside its own
    // candidate checkout, so a later tool discovery cannot hand it a way to
    // change the Executor's checkout or the candidate commit.
    await mkdir(deliverablesDirectory, { recursive: true });
    if (grants.length) {
      const provided = await capabilityProvider(
        new Map([["attachments", attachmentCapabilityProvider(harnessRoot)]])
      )(grants, {
        taskId,
        runId,
        callId,
        agentId,
        workspaceRoot,
        workingDirectory,
        supportsImages: configuredSupportsImages(runtimeEnv)
      });
      capabilityPrompt = provided.prompt;
      for (const [toolName, tool] of provided.tools)
        pi.registerTool({
          name: toolName,
          label: toolName,
          description: tool.description ?? toolName,
          parameters: Type.Unsafe(tool.parameters ?? { type: "object", properties: {} }),
          async execute(_toolCallId, params, signal): Promise<AgentToolResult<unknown>> {
            return (await tool.execute(params, signal)) as AgentToolResult<unknown>;
          }
        });
    }
    pi.setActiveTools(
      agent
        ? [
            ...shellTools(agentToolNames(agent)),
            ...SESSION_HISTORY_TOOLS,
            "clear_context",
            ...capabilityToolNames(grants),
            ...pi.getActiveTools().filter((tool) => MCP_TOOL.test(tool))
          ]
        : [
            ...shellTools(subagentToolNames(role, grants)),
            ...SESSION_HISTORY_TOOLS,
            "clear_context",
            // The servers the role's setting names were the only ones registered.
            ...pi.getActiveTools().filter((tool) => MCP_TOOL.test(tool))
          ]
    );
  });

  // The role section states what this process is for, after the prompt it was launched with.
  pi.on("before_agent_start", async (event) => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 旧版 Pi 调用方可能只提供 systemPrompt，缺少结构化选项时走下面的回退分支
    if (event.systemPromptOptions) {
      const catalog = await skillCatalogNow();
      event.systemPromptOptions.skills = catalog.map(piSkill);
      // Pi's own section tells the model to read SKILL.md; every process loads skills with load_skill.
      event.systemPromptOptions.sections.skills = skillCatalogPrompt(catalog);
      event.systemPromptOptions.sections.subagent_role = rolePrompt();
      return;
    }
    return { systemPrompt: `${event.systemPrompt}\n\n<subagent_role>\n${rolePrompt()}\n</subagent_role>` };
  });

  // The prompt Formicand launched it with (.pi/prompts/formicand-subagent.md)
  // leads, then what is shared by every work item in this project, then this
  // item's role; the role names the working directory, so Pi's cwd is left out.
  pi.on("context_with_system", (event) => ({
    messages: withSystemLayout(event.messages, (current) =>
      pickSections(current, ["preamble", "project_context", "skills", "subagent_role"])
    )
  }));

  const folding = registerSessionContext(pi);
  registerContextWindows(pi, { workspaceRoot, taskId, runId, callId }, { folding });

  registerSubagentTools(pi, {
    role,
    customAgent: Boolean(agent),
    workspaceRoot,
    taskId,
    runId,
    callId,
    agentId,
    taskWorkspace,
    ...(role === "reviewer" && process.env.FORMICAND_REVIEW_SCOPE
      ? { reviewScope: parseReviewScope(process.env.FORMICAND_REVIEW_SCOPE) }
      : {}),
    submitReview: (review) => {
      submittedReview = review;
    }
  });

  // The same loader over the same catalog as Main: a published skill that tells
  // a Subagent to load itself returns the instructions, directory and bundled
  // script paths Main would get, and grants nothing beyond read-only loading.
  registerLoadSkillTool(pi, skillCatalogNow);
  registerWebSearchTools(pi, web);

  // Main's guidance and a peer's message reach this process through its own
  // durable Inbox; nothing about that channel is Main-specific.
  registerSubagentInbox(pi, { workspaceRoot, taskId, runId, agentId });

  // A paused Main holds its Subagents. The hold is read at the end of each
  // step, so the step in flight finishes and the next one waits here until
  // Main's next turn lifts the hold (or the process is stopped).
  pi.on("turn_end", async (_event, ctx) => {
    let held: string | undefined;
    while (!ctx.signal?.aborted) {
      // eslint-disable-next-line no-restricted-syntax -- 暂停记录读不到时按未暂停处理，子助手继续工作而不是卡住
      const pause = await readSubagentPause(workspaceRoot, taskId, runId).catch(() => undefined);
      if (!pause) break;
      if (!held) {
        held = new Date().toISOString();
        await recordHold("subagent.paused", { pausedAt: pause.pausedAt });
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (held) await recordHold("subagent.resumed", { heldSince: held });
  });
  const recordHold = async (type: string, payload: Record<string, unknown>): Promise<void> => {
    try {
      await guardEvents.append({
        eventId: `${type}-${randomUUID()}`,
        type,
        taskId,
        runId,
        agentId,
        callId,
        occurredAt: new Date().toISOString(),
        payload
      });
      // eslint-disable-next-line no-restricted-syntax -- 暂停的记录只是事后诊断，写不进去不影响暂停本身
    } catch {
      /* diagnostics only */
    }
  };

  // `agent_end` is the last hook Pi awaits before a --print host may dispose the
  // session, so the record is durable before the process can exit.
  pi.on("agent_end", async (event) => {
    const last = event.messages.findLast((message) => message.role === "assistant");
    const completed = Boolean(last && !["error", "aborted", "length"].includes(last.stopReason));
    const response = last && completed ? textFrom(last.content) : "";
    await finishSubagent(context, {
      tracePath: join(taskWorkspace, "sessions", agentId, "pi", callId),
      stopReason: last?.stopReason,
      response,
      review: submittedReview,
      error: completed
        ? undefined
        : (last?.errorMessage ?? `Subagent turn ended with stop reason ${last?.stopReason ?? "missing"}`)
    });
  });
}
