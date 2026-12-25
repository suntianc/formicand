import { estimateTokens, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { registerToolResultTrim } from "../../dist/src/kit/session/context-windows.js";
import { DIRECTORY_MARKER, type Checkout } from "../../dist/src/runtime/session-work.js";
import type { SessionContextUsage } from "../../dist/src/runtime/session-context-usage.js";
import { atomicWrite } from "../../dist/src/storage/atomic-file.js";

/** Results an agent still reads from: skills it loaded, answers it was given, the latest development record. */
const PROTECTED_TOOLS = new Set(["load_skill", "askhuman"]);

export function registerSessionContext(pi: ExtensionAPI, usagePath?: string, projectDirectory?: string) {
  const folding = registerToolResultTrim(pi, {
    directories(branch) {
      const directories = new Map<string, string>();
      let directory = projectDirectory;
      for (const entry of branch) {
        if (entry.type === "custom" && entry.customType === DIRECTORY_MARKER) {
          const data = entry.data as { current?: Checkout };
          directory = data.current?.directory ?? projectDirectory;
        }
        if (directory && entry.type === "message" && entry.message.role === "toolResult")
          directories.set(entry.id, directory);
      }
      return directories;
    },
    refetchable: [
      "browse_workspace",
      "get_task_status",
      "get_subagent_status",
      "read_attachment",
      "read_browser_page",
      "project_read"
    ],
    keep: (results, branch) => {
      const returned = new Set<string>();
      for (const entry of branch) {
        if (entry.type !== "custom_message" || entry.customType !== "formicand-callback") continue;
        const callback = entry.details as { callId?: string } | undefined;
        if (callback?.callId) returned.add(callback.callId);
      }
      const development = results.findLast(
        (message) => message.toolName === "project_development" || message.toolName === "project_preview"
      );
      return new Set(
        results.filter((message) => {
          if (message.toolName !== "call_subagent" || message.isError)
            return PROTECTED_TOOLS.has(message.toolName) || message === development;
          const dispatch = message.details as { callId?: string } | undefined;
          return !dispatch?.callId || !returned.has(dispatch.callId);
        })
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
