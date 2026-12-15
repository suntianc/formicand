import { estimateTokens, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DIRECTORY_MARKER, TOPIC_MARKER } from "../../dist/src/runtime/session-work.js";
import { basename } from "node:path";
import { registerToolResultTrim } from "../../dist/src/kit/session/context-windows.js";
import type { SessionContextUsage } from "../../dist/src/runtime/session-context-usage.js";
import { atomicWrite } from "../../dist/src/storage/atomic-file.js";
import { loadConfig } from "./helpers.ts";

/** Results an agent still reads from: skills it loaded, answers it was given, the latest development record. */
const PROTECTED_TOOLS = new Set(["load_skill", "askhuman"]);

/** `enabled` is read at every turn's end; legacy configurations may still opt out of automatic pruning. */
export function registerSessionContext(
  pi: ExtensionAPI,
  usagePath?: string,
  enabled: () => boolean = () => loadConfig().contextTrim !== false
) {
  const folding = registerToolResultTrim(pi, {
    enabled,
    foldBoundary: (entry) =>
      entry.type === "custom" && [DIRECTORY_MARKER, TOPIC_MARKER].includes(entry.customType),
    refetchable: [
      "browse_workspace",
      "get_task_status",
      "get_subagent_status",
      "read_attachment",
      "project_read"
    ],
    keep: (results) => {
      const development = results.findLast(
        (message) => message.toolName === "project_development" || message.toolName === "project_preview"
      );
      return new Set(
        results.filter((message) => PROTECTED_TOOLS.has(message.toolName) || message === development)
      );
    }
  });
  if (usagePath) {
    const saveUsage = async (_event: unknown, ctx: ExtensionContext) => {
      const usage = ctx.getContextUsage();
      const file = ctx.sessionManager.getSessionFile();
      if (!usage || !file) return;
      const branch = ctx.sessionManager.getBranch();
      const snapshot: SessionContextUsage = {
        contextWindow: usage.contextWindow,
        // Pi reports unknown until the first reply in a new window. Use its
        // message estimator to show the size of the handoff in the meantime.
        tokens:
          usage.tokens ??
          ctx.sessionManager
            .buildSessionProjection()
            .messages.reduce((total, message) => total + estimateTokens(message), 0),
        sessionFile: basename(file),
        window: 1 + branch.filter((entry) => entry.type === "compaction").length
      };
      await atomicWrite(usagePath, JSON.stringify(snapshot), { mode: 0o600 });
    };
    pi.on("context", saveUsage);
    // Pi can compact on restart before the first request's context hook.
    // The title bar must already use the incoming model's capacity during the handoff.
    pi.on("session_before_compact", saveUsage);
    pi.on("session_compact", saveUsage);
    pi.on("agent_settled", saveUsage);
  }
  return folding;
}
