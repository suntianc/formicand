import { isAbsolute, resolve } from "node:path";
import { containsFilePath } from "../../kit/file-path.js";
import { isRecord } from "../../kit/is-record.js";
import { resolveFileTarget } from "../../tools/file-path.js";
import { writeTargets } from "../../tools/protected-call.js";
import type { LocalRun } from "../runner.js";
import type { CodexConfig } from "./config.js";

type Frame = Record<string, unknown>;
const decision = (accept: boolean) => ({ decision: accept ? "accept" : "decline" });

function shell(command: string) {
  const wrapper =
    /^(?:\S*[/\\])?(?:zsh|bash|sh|dash|fish|pwsh|powershell)(?:\.exe)?\s+-(?:[il]*c|Command)\s+(['"])([\s\S]*)\1$/i.exec(
      command.trim()
    );
  return wrapper ? wrapper[2].replaceAll("'\\''", "'") : command;
}

/** Grants are for this call/turn only. A server may ask about a patch by id
 * without repeating the paths in its approval request. Never approve a guess. */
export function approvals({ controls, tools }: LocalRun, config: CodexConfig) {
  const cwd = config.thread.cwd;
  async function allowed(
    name: string,
    input: { command: string } | { path: string },
    id: string,
    base = cwd
  ) {
    if (name !== "bash" && name !== "powershell" && !config.edit) {
      await controls.denyFileTool(name, input, id);
      return false;
    }
    if (config.full) return true;
    if (await controls.deny(name, input, id, base)) return false;
    for (const target of writeTargets(name, input)) {
      if (target.unresolved && !isAbsolute(target.path)) {
        await controls.refuse(name, id, {
          path: target.path,
          pattern: "unresolved target",
          reason: "Cannot verify the write location after a directory change."
        });
        return false;
      }
      const place = await resolveFileTarget(resolve(base, target.directory ?? "", target.path));
      if (!config.roots.some((root) => containsFilePath(root, place))) {
        await controls.refuse(name, id, {
          path: target.path,
          pattern: "workspace",
          reason: "Write outside the work area."
        });
        return false;
      }
    }
    return true;
  }

  async function patch(changes: unknown, id: string) {
    if (!Array.isArray(changes) || !changes.length) return false;
    for (const change of changes) {
      if (!isRecord(change) || typeof change.path !== "string" || !change.path || !isRecord(change.kind))
        return false;
      const { type, move_path: move } = change.kind;
      if (type !== "update" && type !== "add" && type !== "delete") return false;
      if (!(await allowed(type === "add" ? "write" : "edit", { path: change.path }, id))) return false;
      if (
        move != null &&
        (typeof move !== "string" || !move || !(await allowed("write", { path: move }, id)))
      )
        return false;
    }
    return true;
  }

  async function extra(profile: unknown, id: string) {
    if (!isRecord(profile) || Object.keys(profile).some((key) => key !== "network" && key !== "fileSystem"))
      return false;
    const fs = profile.fileSystem;
    if (fs == null) return true;
    if (!isRecord(fs)) return false;
    const writes: unknown[] = [];
    if (fs.write != null) {
      if (!Array.isArray(fs.write)) return false;
      writes.push(...fs.write);
    }
    if (fs.entries != null) {
      if (!Array.isArray(fs.entries)) return false;
      for (const entry of fs.entries) {
        if (!isRecord(entry)) return false;
        if (entry.access === "read" || entry.access === "deny") continue;
        if (entry.access !== "write" || !isRecord(entry.path) || entry.path.type !== "path") return false;
        writes.push(entry.path.path);
      }
    }
    for (const path of writes) {
      if (typeof path !== "string" || !isAbsolute(path) || !(await allowed("write", { path }, id)))
        return false;
      // Do not give a broad parent grant over a specifically protected child.
      if (!config.full && controls.readOnlyPaths.some((child) => containsFilePath(path, child))) return false;
    }
    return true;
  }

  return async (method: string, p: Frame, item?: Frame) => {
    if (method === "item/tool/requestUserInput") return { answers: {} };
    if (method === "mcpServer/elicitation/request") return { action: "decline", content: null, _meta: null };
    const id = p.itemId;
    const known = typeof id === "string" && !!id;
    if (method === "item/permissions/requestApproval") {
      const accept = known && (await extra(p.permissions, id));
      return { permissions: accept ? p.permissions : {}, scope: "turn" };
    }
    if (method === "item/fileChange/requestApproval")
      return decision(known && (await patch(item?.changes ?? p.changes, id)));
    if (method === "item/commandExecution/requestApproval") {
      const command = p.command ?? item?.command;
      const base = p.cwd ?? item?.cwd ?? cwd;
      if (
        !known ||
        typeof command !== "string" ||
        !command.trim() ||
        typeof base !== "string" ||
        !isAbsolute(base)
      )
        return decision(false);
      if (Array.isArray(p.availableDecisions) && !p.availableDecisions.includes("accept"))
        return decision(false);
      if (p.additionalPermissions != null && !(await extra(p.additionalPermissions, id)))
        return decision(false);
      const name = /\b(?:pwsh|powershell)(?:\.exe)?\s/i.test(command) ? "powershell" : "bash";
      const enabled = tools.allowed.includes("bash") || tools.allowed.includes("powershell");
      return decision(enabled && (await allowed(name, { command: shell(command) }, id, base)));
    }
  };
}
