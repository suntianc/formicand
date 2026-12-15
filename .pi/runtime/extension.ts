import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSearchTools } from "./tools/file-search.ts";
import { registerSubagentAgent } from "./subagent-agent.ts";
import { registerSessionHistoryTools } from "./tools/session-history.ts";
import { registerMainExtension } from "./main-extension.ts";
import { withToolGuidance } from "./tool-guidance.ts";
export type { FormicandToolContext } from "./main-extension.ts";
/**
 * One extension entry for Main and delegated agent processes.
 *
 * A delegated process selects its role through the environment the backend
 * launched it with; it loads the same file, tools and lifecycle hooks rather
 * than a second extension that would drift from Main's.
 */
export default async function registerFormicandExtension(piApi: ExtensionAPI) {
  const pi = withToolGuidance(piApi);
  const role = process.env.FORMICAND_AGENT_ROLE;
  if (role === "executor" || role === "reviewer") {
    process.title = "Formicand Sub";
    registerSessionHistoryTools(pi);
    if (role === "reviewer") registerSearchTools(pi, process.cwd());
    await registerSubagentAgent(pi, role);
    return;
  }
  process.title = "Formicand Maestro";
  return registerMainExtension(pi);
}
