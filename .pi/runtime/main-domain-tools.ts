import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCoordinationTools } from "./tools/coordination.ts";
import { registerAgentTools } from "./tools/agents.ts";
import { registerSkillTools } from "./tools/skill-tools.ts";
import { registerMcpTools } from "./tools/mcp-tools.ts";
import { registerJobsTools } from "./tools/jobs.ts";
import { registerProjectTools } from "./tools/project-ledger.ts";
import { registerMemoryTool } from "./tools/memory.ts";
import { registerWorkspaceTools } from "./tools/workspace.ts";
import { registerComputerTools } from "./tools/computer-use.ts";
import { registerBrowserHandoff } from "./tools/browser-handoff.ts";
import { registerBrowserTools } from "./tools/browser-use.ts";
import { createCuaDispatcher } from "./tools/cua-dispatch.ts";
import { registerCuaScriptTools } from "./tools/cua-script.ts";
import { registerWebSearchTools } from "../../dist/src/kit/web/web-search-tools.js";
import { registerImageTools } from "./tools/images.ts";
import type { FormicandToolContext } from "./extension.ts";
export function registerMainDomainTools(pi: ExtensionAPI, toolContext: FormicandToolContext) {
  const { taskId, taskWorkspace } = toolContext;
  registerCoordinationTools(pi, toolContext);
  registerAgentTools(pi, toolContext);
  const setupTools = [...registerSkillTools(pi, toolContext), ...registerMcpTools(pi, toolContext)];
  const setupGroups: Record<string, { description: string; tools: readonly string[] }> = setupTools.length
    ? {
        setup: {
          description:
            "Install or remove skills and add or remove MCP servers the user asks for, after they confirm.",
          tools: setupTools
        }
      }
    : {};
  registerJobsTools(pi, toolContext);
  const projectGroups = registerProjectTools(pi, toolContext);
  const memoryTool = registerMemoryTool(pi, toolContext);
  registerWorkspaceTools(pi, toolContext);
  const cuaBridge = createCuaDispatcher(pi);
  registerImageTools(cuaBridge.capturePi, toolContext);
  // Read at every call: the search setting can change between turns.
  registerWebSearchTools(
    pi,
    () => toolContext.web,
    "Built-in web search is off. A suitable MCP tool may still be available."
  );
  let browserTools: ReturnType<typeof registerBrowserTools> | undefined;
  registerComputerTools(cuaBridge.capturePi, taskId, taskWorkspace, (active) =>
    browserTools?.setHandoffCursorSuppressed(active)
  );
  const handoffGroups = registerBrowserHandoff(cuaBridge.capturePi, toolContext);
  browserTools = registerBrowserTools(cuaBridge.capturePi, toolContext);
  // Pi emits agent_end before an automatic retry. Keep the connection and its page IDs
  // until the turn settles, including on cancellation or exhausted retries.
  pi.on("agent_settled", async () => {
    await browserTools.releaseHandoff();
  });
  const cuaScripts = registerCuaScriptTools(cuaBridge.capturePi, cuaBridge.dispatch);
  return {
    memoryTool,
    toolGroups: { ...handoffGroups, ...setupGroups, ...projectGroups },
    browserTools,
    cuaScripts
  };
}
