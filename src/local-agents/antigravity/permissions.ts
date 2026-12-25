// Native permission shapes and interaction IDs adapted from T3 Code
// 450315e7 AntigravityProtocol.ts (MIT). No persistent grants or UI prompts.
import type { RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isRecord } from "../../kit/is-record.js";
import { gitWorkspace } from "../git.js";
import { shell, writeApproval } from "../guard.js";
import type { LocalRun } from "../runner.js";
import { cancelled, type Frame } from "./protocol.js";
import { agyTool, filePath, mergeCall } from "./tool-calls.js";

export async function agyPermissions(input: LocalRun) {
  const { tools, controls, launch } = input;
  const cwd = await realpath(input.cwd);
  const edit = tools.allowed.includes("edit") || tools.allowed.includes("write");
  const full = launch.runPermission === "full" && edit;
  const metadata = edit ? (await gitWorkspace(cwd, "Antigravity")).metadata : [];
  const roots =
    edit || tools.names.includes("submit_review")
      ? [cwd, await realpath(input.deliverablesDirectory), ...metadata]
      : [];
  const allowed = writeApproval(controls, cwd, { edit, full, roots });
  const commands = tools.allowed.includes("bash") || tools.allowed.includes("powershell");

  const truncated = "\n\n[Command truncated]";
  async function checkCommand(name: string, command: string | undefined, base: unknown, id: string) {
    const directory = base === undefined ? cwd : filePath(base);
    if (!command || command.endsWith(truncated) || !directory || !isAbsolute(directory) || !commands)
      return false;
    return allowed(name, { command: shell(command) }, id, directory);
  }

  async function approve(id: string, call: Frame, previous?: Frame) {
    const { name, command, files, cwd: base, mcp } = agyTool(call);
    const old = previous && agyTool(previous);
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
    if (old && !old.mcp && (old.name === "edit" || old.name === "write")) {
      if (mcp || (name !== "edit" && name !== "write")) return false;
      for (const path of old.files) if (!files.includes(path)) files.push(path);
    }
    if (mcp) return true;
    if (name === "bash" || name === "powershell") {
      if (command?.endsWith(truncated)) {
        const prefix = command.slice(0, -truncated.length);
        return !!prefix && !!old?.command?.startsWith(prefix) && checkCommand(name, old.command, base, id);
      }
      return checkCommand(name, command, base, id);
    }
    if (name === "write" || name === "edit") {
      if (!files.length || files.includes(undefined)) {
        await controls.refuse(name, id, {
          path: "",
          pattern: "unresolved target",
          reason: "Missing write target."
        });
        return false;
      }
      for (const path of files) if (!path || !(await allowed(name, { path }, id))) return false;
      return true;
    }
    if (name === "ask_user" || name === "ask_user_question" || name === "request_user_input") return false;
    if (name === "tool") return false;
    return true;
  }

  async function answer(
    params: Frame,
    previous?: Frame
  ): Promise<{ result: RequestPermissionResponse; pending?: Frame }> {
    const { options, toolCall, subject } = params;
    if (!Array.isArray(options) || !isRecord(toolCall)) return { result: cancelled };
    const id = toolCall.toolCallId;
    if (typeof id !== "string" || !id || id.startsWith("interaction_")) return { result: cancelled };
    const call = mergeCall(previous, toolCall);
    let accept = await approve(id, call, previous);
    if (isRecord(subject) && subject.type === "command") {
      const permitted =
        typeof subject.cwd === "string" &&
        typeof subject.command === "string" &&
        (await checkCommand("bash", subject.command, subject.cwd, id));
      accept = permitted && (accept || agyTool(call).name === "tool");
    }
    const option = options
      .filter(isRecord)
      .find((item) => item.kind === (accept ? "allow_once" : "reject_once"));
    if (typeof option?.optionId !== "string" || !option.optionId) return { result: cancelled };
    return {
      result: { outcome: { outcome: "selected", optionId: option.optionId } },
      pending: accept && (call.status === "pending" || call.status === "in_progress") ? call : undefined
    };
  }
  return { full, answer };
}
