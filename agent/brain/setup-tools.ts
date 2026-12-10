import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute, resolve } from "node:path";
import { Type } from "typebox";
import { controlAddress, controlRequest } from "../../src/kit/link/local.js";

const WAITING =
  "The owner sees this proposal in their chat, shown by the program rather than by you, and answers it there. " +
  "Nothing changes until they approve. Their answer reaches you as a message; until then do not ask them to confirm, and do not propose it again.";

/**
 * Tools that change what the brain has installed. Each only files a proposal
 * with the service, which shows it to the owner and applies it when they
 * approve; the brain hears the answer as a message from them.
 */
export function registerSetupTools(pi: ExtensionAPI, home: string, work: string) {
  const address = controlAddress(home);
  const propose = async (body: Record<string, unknown>) => {
    const proposal = (await controlRequest(address, "/proposals", "POST", body)) as { id: string };
    const result = { proposal: proposal.id, status: "waiting for the owner", note: WAITING };
    return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
  };
  pi.registerTool({
    name: "install_skill",
    label: "Install Skill",
    description:
      "Propose installing skills for the owner from a local folder holding SKILL.md folders. To install from a Git repository or an archive, first download it into your working folder with your shell, then propose that folder. The folder is copied when you propose it, so what the owner approves is what gets installed. Installing a skill of the same name replaces it.",
    parameters: Type.Object({
      folder: Type.String({ description: "The folder, absolute or relative to your working folder." })
    }),
    execute: (_id, params) =>
      propose({
        kind: "install_skill",
        folder: isAbsolute(params.folder) ? params.folder : resolve(work, params.folder)
      })
  });
  pi.registerTool({
    name: "remove_skill",
    label: "Remove Skill",
    description: "Propose removing an installed skill, by its name in the skill list.",
    parameters: Type.Object({ name: Type.String({ description: "The skill's name." }) }),
    execute: (_id, params) => propose({ kind: "remove_skill", name: params.name })
  });
  pi.registerTool({
    name: "add_mcp_server",
    label: "Add MCP Server",
    description:
      "Propose adding an MCP server, in the mcpServers entry format: {command, args, env, cwd} for a local command, or {url, headers} for a remote server. " +
      "Write every secret (API key, token) as {{secret:LABEL}} inside the string that needs it; the owner types it in the chat, out of your sight, and it is stored apart from the entry. " +
      "Adding a server of the same name replaces it. Once approved it connects whenever you start, and its tools are found with tool_search.",
    parameters: Type.Object({
      name: Type.String({ description: "Letters, digits, _ and -." }),
      config: Type.Record(Type.String(), Type.Unknown(), { description: "The mcpServers entry." })
    }),
    execute: (_id, params) => propose({ kind: "add_mcp_server", name: params.name, config: params.config })
  });
  pi.registerTool({
    name: "remove_mcp_server",
    label: "Remove MCP Server",
    description: "Propose removing an MCP server, with the secrets stored for it.",
    parameters: Type.Object({ name: Type.String({ description: "The server's name." }) }),
    execute: (_id, params) => propose({ kind: "remove_mcp_server", name: params.name })
  });
}
