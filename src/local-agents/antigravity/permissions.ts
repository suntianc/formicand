// Native permission shapes and interaction IDs adapted from T3 Code
// 450315e7 AntigravityProtocol.ts (MIT). No persistent grants or UI prompts.
import type { RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { containsFilePath } from "../../kit/file-path.js";
import { isRecord } from "../../kit/is-record.js";
import { sameMcpServerName } from "../../kit/mcp/mcp-config.js";
import { realPlace } from "../../kit/real-place.js";
import { antigravityShell } from "../../platform/local-program-command.js";
import { gitWorkspace } from "../git.js";
import { shell, writeApproval } from "../guard.js";
import type { LocalRun } from "../runner.js";
import type { AgyProfile } from "./profile.js";
import { cancelled, type Frame } from "./protocol.js";
import { agyTool, filePath, mergeCall } from "./tool-calls.js";

const writable = ({ tools }: LocalRun) => tools.allowed.includes("edit") || tools.allowed.includes("write");
export const agyFull = (input: LocalRun) => input.launch.runPermission === "full" && writable(input);

type Tool = ReturnType<typeof agyTool>;
export async function agyPermissions(input: LocalRun, profile: AgyProfile) {
  const { tools, controls } = input;
  const cwd = await realpath(input.cwd);
  const homes = new Set([profile.home, await realpath(profile.home)]);
  const edit = writable(input);
  const metadata = edit ? (await gitWorkspace(cwd, "Antigravity")).metadata : [];
  const roots =
    edit || tools.names.includes("submit_review")
      ? [cwd, await realpath(input.deliverablesDirectory), ...metadata]
      : [];
  const allowed = writeApproval(controls, cwd, { edit, full: profile.full, roots });
  const commands = tools.allowed.includes("bash") || tools.allowed.includes("powershell");

  function visible(server: string, tool: string) {
    if (!tool) return false;
    if (server === "formicand") return tools.names.includes(tool);
    const selected = tools.servers.find((s) => sameMcpServerName(s.name, server));
    if (selected) {
      const overrides = selected.config.toolExposure;
      return (
        (overrides && Object.hasOwn(overrides, tool) ? overrides[tool] : selected.config.exposure) !==
        "hidden"
      );
    }
    return profile.inherited.includes(server);
  }
  // Lazy calls carry a server/tool pair. Eager calls use a single name.
  // Match configured prefixes, since both parts can contain underscores.
  const servers = ["formicand", ...tools.servers.map((s) => s.name), ...profile.inherited].sort(
    (a, b) => b.length - a.length
  );
  function mcpAllowed({ native, input }: Tool) {
    if (native === "call_mcp_tool")
      return (
        typeof input.ServerName === "string" &&
        typeof input.ToolName === "string" &&
        visible(input.ServerName, input.ToolName)
      );
    if (!native?.startsWith("mcp_")) return false;
    for (const server of servers) {
      const prefix = "mcp_" + server + "_";
      if (native.startsWith(prefix)) return visible(server, native.slice(prefix.length));
    }
    return false;
  }
  const truncated = "\n\n[Command truncated]";
  async function checkCommand(name: string, command: string | undefined, base: unknown, id: string) {
    const directory = base === undefined ? cwd : filePath(base);
    if (!command || command.endsWith(truncated) || !directory || !isAbsolute(directory) || !commands)
      return false;
    return allowed(name, { command: shell(command) }, id, directory);
  }

  // PreToolUse and ACP always run this same check. Recheck even after an
  // allow: the permission frame may have additional paths or a new subject.
  async function approve(id: string, call: Frame, previous?: Frame) {
    const tool = agyTool(call);
    const { name, command, files, cwd: base, mcp, native } = tool;
    const old = previous && agyTool(previous);
    if (old?.mcp && (!mcp || !mcpAllowed(old))) return false;
    // A partial update can replace a full command with a short preview.
    if (old && !old.mcp && (old.name === "bash" || old.name === "powershell")) {
      if (mcp || (name !== "bash" && name !== "powershell")) return false;
      if (
        old.command &&
        (old.command !== command || old.cwd !== base) &&
        !(await checkCommand(old.name, old.command, old.cwd, id))
      )
        return false;
    }
    if (old && !old.mcp) {
      if ((old.name === "edit" || old.name === "write") && (mcp || (name !== "edit" && name !== "write")))
        return false;
      for (const path of old.files) if (!files.includes(path)) files.push(path);
    }
    if (mcp) return mcpAllowed(tool);
    // agy polls its own background commands with manage_task. This is not
    // a grant to launch another agent, schedule work or feed it new input.
    if (native === "manage_task")
      return commands && (tool.input.Action === "status" || tool.input.Action === "list");
    if (!tool.known) return false;
    if (name === "bash" || name === "powershell") {
      if (command?.endsWith(truncated)) {
        const prefix = command.slice(0, -truncated.length);
        return (
          !!prefix && !!old?.command?.startsWith(prefix) && checkCommand(old.name, old.command, base, id)
        );
      }
      return checkCommand(name, command, base, id);
    }
    const directory = base === undefined ? cwd : filePath(base);
    if (!directory || !isAbsolute(directory)) return false;
    if (name === "write" || name === "edit") {
      if (!files.length || files.includes(undefined)) {
        await controls.refuse(name, id, {
          path: "",
          pattern: "unresolved target",
          reason: "Missing write target."
        });
        return false;
      }
      if (!tools.allowed.includes(name)) {
        await controls.denyFileTool(name, { path: files[0] }, id);
        return false;
      }
      for (const path of files) if (!path || !(await allowed(name, { path }, id, directory))) return false;
      return true;
    }
    if (!tools.allowed.includes(name) || (await controls.deny(name, tool.input, id, directory))) return false;
    if (name === "read" && !files.length) return false;
    if (!files.length && (name === "ls" || name === "grep" || name === "find")) files.push(directory);
    for (const path of files) {
      if (!path) return false;
      const target = resolve(directory, path);
      // Resolve against the tool's cwd, but use the assigned project for
      // the install guard. A tool cannot change which project was assigned.
      for (const place of new Set([target, await realPlace(target)])) {
        if (await controls.deny(name, { path: place }, id, cwd)) return false;
        // Keep the temporary connection, login references and logs private.
        // agy reads local MCP tool descriptions as ordinary files.
        for (const home of homes)
          if (containsFilePath(home, place) && !containsFilePath(join(home, "antigravity-cli", "mcp"), place))
            return false;
      }
    }
    return true;
  }

  async function check(id: string, call: Frame, previous?: Frame, subject?: unknown) {
    if (profile.full) return true;
    if (controls.refusalReason(id)) return false;
    const accept = await approve(id, call, previous);
    if (!isRecord(subject) || subject.type !== "command") return accept;
    const permitted =
      typeof subject.cwd === "string" &&
      typeof subject.command === "string" &&
      (await checkCommand(antigravityShell(subject.command), subject.command, subject.cwd, id));
    // A command subject adds a check. It cannot turn an unknown or
    // ungranted tool into an approved shell call.
    return permitted && accept;
  }

  async function hook(id: string, call: Frame, previous?: Frame) {
    if (await check(id, call, previous)) return { decision: "allow" };
    return {
      decision: "deny",
      reason:
        controls.refusalReason(id) ??
        "Formicand does not allow this tool or target for this role. Continue the remaining work."
    };
  }
  async function answer(
    params: Frame,
    previous?: Frame
  ): Promise<{ result: RequestPermissionResponse; pending?: Frame; denied?: Frame }> {
    const { options, toolCall, subject } = params;
    if (!Array.isArray(options) || !isRecord(toolCall)) return { result: cancelled };
    const id = toolCall.toolCallId;
    if (typeof id !== "string" || !id || id.startsWith("interaction_")) return { result: cancelled };
    const call = mergeCall(previous, toolCall);
    const accept = await check(id, call, previous, subject);
    const option = options
      .filter(isRecord)
      .find((item) => item.kind === (accept ? "allow_once" : "reject_once"));
    if (typeof option?.optionId !== "string" || !option.optionId)
      return { result: cancelled, denied: accept ? undefined : call };
    return {
      result: { outcome: { outcome: "selected", optionId: option.optionId } },
      pending: accept && (call.status === "pending" || call.status === "in_progress") ? call : undefined,
      denied: accept ? undefined : call
    };
  }
  return { hook, answer };
}
export type AgyPermissions = Awaited<ReturnType<typeof agyPermissions>>;
