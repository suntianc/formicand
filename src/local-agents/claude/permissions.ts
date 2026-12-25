import type { McpServerConfig, Options } from "@anthropic-ai/claude-agent-sdk";
import { isRecord } from "../../kit/is-record.js";
import { isHttpServer } from "../../kit/mcp/mcp-config.js";
import { claudeShellTools } from "../../platform/local-program-executable.js";
import type { LocalControls } from "../controls.js";
import { LocalFailure, type LocalLaunch } from "../launch.js";
import type { LocalTools } from "../tools.js";

const native = new Map([
  ["Read", "read"],
  ["Write", "write"],
  ["Edit", "edit"],
  ["MultiEdit", "edit"],
  ["NotebookEdit", "edit"],
  ["Bash", "bash"],
  ["PowerShell", "powershell"],
  ["Glob", "find"],
  ["Grep", "grep"],
  ["LS", "ls"],
  ["WebSearch", "search"],
  ["WebFetch", "visit"]
]);
export function toolName(name: string) {
  return native.get(name) ?? name.replace(/^mcp__formicand__/, "");
}

const unavailable = [
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "Agent",
  "Task",
  "TeamCreate",
  "SendMessage",
  "EnterWorktree",
  "ExitWorktree"
];

const credential = /(?:^|[\s?&_-])(?:(?:api[_-]?)?key|token|password|secret|authorization)(?:$|[\s=:])/i;

function claudeServers(tools: LocalTools) {
  const servers = new Map<string, McpServerConfig>();
  servers.set("formicand", {
    type: "http",
    url: tools.url,
    headers: tools.headers,
    timeout: tools.timeout,
    alwaysLoad: true
  });
  for (const { name, config } of tools.servers) {
    if (name.toLowerCase() === "formicand")
      throw new LocalFailure("MCP 服务名 formicand 已由本机工具占用，请修改服务名。");
    if (
      config.exposure === "hidden" &&
      !Object.values(config.toolExposure ?? {}).some((value) => value !== "hidden")
    )
      continue;
    const common = {
      timeout: config.timeout ? config.timeout * 1000 : undefined,
      alwaysLoad: config.exposure === "direct"
    };
    if (isHttpServer(config)) {
      const url = new URL(config.url);
      if (url.username || url.password || [...url.searchParams.keys()].some((key) => credential.test(key)))
        throw new LocalFailure("请将 MCP 服务 " + name + " 地址中的密钥改为请求头。");
      servers.set(name, { type: "http", url: config.url, headers: config.headers, ...common });
    } else {
      // initialize keeps config off Claude's argv, but a stdio server still starts its own command.
      if (
        config.args?.some(
          (arg) =>
            credential.test(arg) ||
            Object.entries(config.env ?? {}).some(
              ([key, value]) => credential.test(key) && value.length >= 4 && arg.includes(value)
            )
        )
      )
        throw new LocalFailure("请将 MCP 服务 " + name + " 命令行中的密钥改为环境变量。");
      servers.set(name, {
        type: "stdio",
        command: config.command,
        args: config.args,
        env: config.env,
        ...common
      });
    }
  }
  return Object.fromEntries(servers);
}

function hiddenTool(tools: LocalTools, name: string) {
  for (const server of tools.servers) {
    const prefix = "mcp__" + server.name + "__";
    if (name.startsWith(prefix)) {
      return (server.config.toolExposure?.[name.slice(prefix.length)] ?? server.config.exposure) === "hidden";
    }
  }
  return false;
}

/** canUseTool is skipped for tools pre-approved by a local allow rule. PreToolUse
 * runs first in both modes, including when a paused runner has full permissions. */
export function claudePermissions(launch: LocalLaunch, tools: LocalTools, controls: LocalControls): Options {
  const auto = launch.runPermission === "auto";
  const base = ["Read", "Edit", "MultiEdit", "NotebookEdit", "Write", "Grep", "Glob", "LS"].filter((name) =>
    tools.allowed.includes(toolName(name))
  );
  if (tools.allowed.includes("bash")) base.push(...claudeShellTools, "TaskOutput", "TaskStop");
  if (launch.inheritUserConfig) base.push("Skill");
  base.push("ToolSearch");
  const excluded = [...unavailable, ...[...native.keys()].filter((name) => !base.includes(name))];
  for (const { name, config } of tools.servers) {
    for (const [tool, exposure] of Object.entries(config.toolExposure ?? {}))
      if (exposure === "hidden") excluded.push("mcp__" + name + "__" + tool);
  }

  async function check(name: string, raw: unknown, id?: string, cwd?: string) {
    await controls.beforeTool();
    if (name === "AskUserQuestion") return "Use mcp__formicand__ask_main with a question and assumption.";
    const input = name === "NotebookEdit" && isRecord(raw) ? { ...raw, file_path: raw.notebook_path } : raw;
    const mapped = toolName(name);
    if (excluded.includes(name) && (mapped === "edit" || mapped === "write"))
      return controls.denyFileTool(mapped, input, id);
    if (excluded.includes(name) || hiddenTool(tools, name))
      return "This tool is unavailable for this delegated role.";
    if (!auto) return;
    return controls.deny(mapped, input, id, cwd);
  }

  return {
    tools: base,
    disallowedTools: excluded,
    mcpServers: claudeServers(tools),
    mcpServersDelivery: "initialize",
    strictMcpConfig: !launch.inheritUserConfig,
    settingSources: launch.inheritUserConfig ? ["user", "project", "local"] : [],
    ...(launch.inheritUserConfig
      ? {}
      : { skills: [], settings: { attribution: { commit: "", pr: "", sessionUrl: false } } }),
    hooks: {
      PreToolUse: [
        {
          timeout: 24 * 60 * 60,
          hooks: [
            async (input, id) => {
              if (input.hook_event_name !== "PreToolUse") return {};
              const reason = await check(
                input.tool_name,
                input.tool_input,
                id ?? input.tool_use_id,
                input.cwd
              ).catch((error: unknown) => {
                console.error(
                  "[formicand] Claude 工具检查失败",
                  error instanceof Error ? error.name : "Error"
                );
                return "Formicand could not verify this tool call.";
              });
              return reason
                ? {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: "deny",
                      permissionDecisionReason: reason
                    }
                  }
                : {};
            }
          ]
        }
      ]
    },
    ...(auto
      ? {
          permissionMode: "default",
          canUseTool: async (name, input, options) => {
            const message = await check(name, input, options.toolUseID);
            return message ? { behavior: "deny", message } : { behavior: "allow", updatedInput: input };
          }
        }
      : {
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true
        })
  };
}
