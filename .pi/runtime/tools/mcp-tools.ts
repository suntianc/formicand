import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { McpProposal } from "../../../dist/src/runtime/human.js";
import { parseMcpServer, sameMcpServerName } from "../../../dist/src/runtime/mcp-config.js";
import { mcpSecretLabels } from "../../../dist/src/runtime/mcp-secrets.js";
import { requestMainPromptRefresh } from "../../../dist/src/runtime/main-prompt-snapshot.js";
import type { FormicandToolContext } from "../extension.ts";
import { errorMessage, type RuntimeToolResult } from "../helpers.ts";
import { backendRequest } from "./backend-request.ts";
import { askHumanAndWait } from "./coordination.ts";

const CONFIRM = "确认添加";

function result(payload: Record<string, unknown>, isError = false): RuntimeToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: payload,
    ...(isError ? { isError: true } : {})
  };
}

/**
 * Main adding an MCP server the user asked for.
 *
 * The card shows the whole entry, the command it runs or the address it
 * calls, and asks the user for each secret Main left as a placeholder. On
 * confirming, the backend fills the secrets in, tests the server and saves it
 * or not as Main chose; Main learns the outcome, never a secret. The next turn
 * reads the settings again, so the server's tools follow without a reload.
 * Returns the tools it registered, none when no backend launched this Main.
 */
export function registerMcpTools(pi: ExtensionAPI, context: FormicandToolContext): string[] {
  const backend = backendRequest();
  if (!backend) return [];
  pi.registerTool({
    name: "add_mcp_server",
    label: "Add MCP Server",
    description:
      "Add an MCP server for the user, in the mcpServers entry format: {command, args, env, cwd} for a local command, or {url, headers} for a remote server. Write every secret (API key, token) as {{secret:LABEL}} inside the string that needs it; the user types it on the confirmation card and you never see it. Nothing is added unless the user confirms; the server is then tested. Its tools are available from the next turn.",
    parameters: Type.Object(
      {
        name: Type.String({ description: "Letters, digits, _ and -." }),
        config: Type.Record(Type.String(), Type.Unknown(), { description: "The mcpServers entry." }),
        onTestFailure: Type.Optional(
          Type.Union([Type.Literal("discard"), Type.Literal("save_disabled")], {
            description:
              "If the connection test fails: discard (default) or save it switched off for the user to fix in settings."
          })
        )
      },
      { additionalProperties: false }
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<RuntimeToolResult> {
      // Whether it is switched on follows from the test, not from the entry.
      const { enabled: _enabled, ...entry } = params.config;
      const parsed = parseMcpServer(params.name, entry);
      if ("error" in parsed) return result({ added: false, error: parsed.error }, true);
      try {
        const listed = (await backend("/api/mcp", undefined, signal)) as unknown as {
          servers: { name: string }[];
        };
        const clash = listed.servers.find((server) => sameMcpServerName(server.name, params.name));
        if (clash) return result({ added: false, error: `已经有同名服务：${clash.name}` }, true);
      } catch (error) {
        return result({ added: false, error: errorMessage(error) }, true);
      }
      const proposal: McpProposal = {
        kind: "mcp",
        name: params.name,
        config: parsed.config,
        secrets: mcpSecretLabels(parsed.config),
        onTestFailure: params.onTestFailure ?? "discard"
      };
      const { settled } = await askHumanAndWait(
        context,
        {
          question: `添加 MCP 服务：${params.name}`,
          options: [CONFIRM, "拒绝"],
          // A timeout proceeds on the recommended option: adding nothing.
          recommended: [1],
          proposal
        },
        signal,
        ctx
      );
      const answer = settled.status === "answered" ? (settled.request.answer ?? "").trim() : "";
      const outcome = settled.request.mcpOutcome;
      if (answer !== CONFIRM || !outcome)
        return result({
          added: false,
          status: settled.status,
          ...(answer && answer !== CONFIRM ? { answer } : {}),
          instruction: "用户没有确认，什么也没加。"
        });
      if (outcome.saved) await requestMainPromptRefresh(context.workspaceRoot, context.taskId);
      return result({
        added: outcome.saved,
        enabled: outcome.enabled,
        test: outcome.state,
        tools: outcome.tools,
        ...(outcome.error ? { error: outcome.error } : {}),
        note: !outcome.saved
          ? "连接测试失败，没有保存。"
          : !outcome.enabled
            ? "连接测试失败，已保存但停用；用户可以在「设置 → MCP」里修改后启用。"
            : outcome.state === "needs-auth"
              ? "已保存；用户要先在「设置 → MCP」里登录，下一轮起可用。"
              : "已保存，下一轮起可用。"
      });
    }
  });
  return ["add_mcp_server"];
}
