// Tool names, read ranges, MCP envelopes and detached calls adapted from
// Paseo 41b6cfdc tool-calls.ts and provider.ts (Apache-2.0, Copyright (c)
// 2025-present Mohamed Boudra), path/command aliases and child relay IDs
// from T3 Code 450315e7 AntigravityProtocol.ts (MIT).
import { fileURLToPath } from "node:url";
import { isRecord } from "../../kit/is-record.js";
import { antigravityShell } from "../../platform/local-program-command.js";
import type { Frame } from "./protocol.js";

export function firstText(data: Frame, ...keys: string[]) {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value;
  }
}

export function filePath(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return;
  if (/^file:/i.test(value)) {
    try {
      const path = fileURLToPath(value);
      return path.includes("\0") ? undefined : path;
    } catch (error) {
      if (error instanceof TypeError || error instanceof URIError) return;
      throw error;
    }
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[/\\]/i.test(value)) return;
  return value;
}
function paths(input: Frame, call: Frame) {
  const values: unknown[] = [];
  for (const key of [
    "TargetFile",
    "target_file",
    "AbsolutePath",
    "absolute_path",
    "Path",
    "path",
    "file_path",
    "File",
    "DirectoryPath",
    "Directory",
    "SearchPath",
    "SearchDirectory",
    "search_path",
    "directory_path",
    "SourcePath",
    "DestinationPath",
    "NewPath",
    "newPath",
    "new_path",
    "oldPath",
    "old_path",
    "source",
    "destination",
    "move_path"
  ])
    if (input[key] != null) values.push(input[key]);
  for (const key of ["Paths", "SearchPaths", "SearchDirectories", "paths"]) {
    const paths = input[key];
    if (Array.isArray(paths)) values.push(...paths);
  }
  if (Array.isArray(call.locations))
    for (const item of call.locations) values.push(isRecord(item) ? item.path : null);
  if (Array.isArray(call.content))
    for (const item of call.content) if (isRecord(item) && item.type === "diff") values.push(item.path);
  return [...new Set(values.map(filePath))];
}

const names = new Map([
  ["read_file", "read"],
  ["view_file", "read"],
  ["client_view_file", "read"],
  ["view_file_outline", "read"],
  ["run_command", "bash"],
  ["execute_command", "bash"],
  ["edit_file", "edit"],
  ["replace_file_content", "edit"],
  ["multi_replace_file_content", "edit"],
  ["apply_patch", "edit"],
  ["move_file", "edit"],
  ["delete_file", "edit"],
  ["create_file", "write"],
  ["write_to_file", "write"],
  ["write_file", "write"],
  ["grep_search", "grep"],
  ["search_files", "grep"],
  ["find_by_name", "find"],
  ["list_dir", "ls"],
  ["list_directory", "ls"],
  ["search_web", "search"],
  ["read_url_content", "visit"],
  ["view_content_chunk", "visit"]
]);
const nativeTools = new Set([...names.keys(), ...names.values(), "powershell"]);

function callName(call: Frame) {
  const title = firstText(call, "name", "title")?.trim();
  const name = title
    ?.replace(/^(?:Run(?:ning)? |MCP Tool )/i, "")
    .replace(/\?$/, "")
    .trim();
  if (name && /^[\w.-]+$/.test(name)) return name;
  return;
}

export function agyTool(call: Frame) {
  const input = isRecord(call.rawInput) ? call.rawInput : isRecord(call.args) ? call.args : {};
  const native = callName(call);
  const mcp =
    native === "call_mcp_tool" ||
    native?.startsWith("mcp_") === true ||
    (isRecord(call._meta) && call._meta.is_mcp_tool_call === true) ||
    (typeof call.title === "string" && call.title.startsWith("MCP Tool "));
  const output = isRecord(call.rawOutput) ? call.rawOutput : {};
  const command =
    firstText(input, "CommandLine", "command_line", "commandLine", "command") ??
    firstText(output, "commandLine", "command_line") ??
    firstText(call, "command");
  const cwd =
    input.Cwd ??
    input.WorkingDirectory ??
    input.working_dir ??
    input.workingDir ??
    input.cwd ??
    output.cwd ??
    call.cwd;
  const files = paths(input, call);
  const path = files[0];
  const kind = call.kind;
  const mapped = names.get(native ?? "") ?? native;
  let name = mapped ?? "tool";
  let args: Frame = {};
  if (mcp) {
    const tool = firstText(input, "ToolName");
    if (tool) name = input.ServerName === "formicand" ? tool : "mcp_" + String(input.ServerName) + "_" + tool;
    else name = name.replace(/^mcp_formicand_/, "");
    const original = isRecord(input.Arguments) ? input.Arguments : input;
    args = Object.fromEntries(Object.entries(original).filter(([k]) => k !== "toolSummary"));
  } else if (kind === "execute" || name === "bash" || name === "powershell" || command) {
    if (native !== "schedule" && name !== "powershell") name = antigravityShell(command ?? "");
    args = { command, cwd };
  } else if (
    ["edit", "delete", "move", "write"].includes(String(kind)) ||
    name === "edit" ||
    name === "write"
  ) {
    name = name === "write" || kind === "write" ? "write" : "edit";
    args = { path, ...(files.length > 1 ? { paths: files } : {}) };
  } else if (name === "read" || (kind === "read" && !mapped)) {
    name = "read";
    const start = input.StartLine,
      end = input.EndLine;
    args = {
      path,
      ...(typeof start === "number" && start > 0
        ? { offset: start, limit: typeof end === "number" && end >= start ? end - start + 1 : undefined }
        : {})
    };
  } else if (name === "visit" || kind === "fetch") {
    name = "visit";
    args = { url: firstText(input, "Url", "URL", "url") };
  } else if (name === "search" || name === "grep" || name === "find" || kind === "search") {
    if (!native) name = "grep";
    args = { path, query: firstText(input, "query", "Query", "Pattern", "pattern") };
  } else if (name === "ls") args = { path };
  else if (name === "update_steps") args = { steps: input.steps };
  else args = { action: input.Action, role: input.Role };
  const subagent =
    !mcp &&
    (native === "invoke_subagent" ||
      native === "start_subagent" ||
      (native === "swarm" && String(input.Action ?? input.action).toLowerCase() === "add"));
  const detached =
    !mcp &&
    (((name === "bash" || name === "powershell") && input.IsDaemon === true) ||
      (native === "schedule" && !!firstText(input, "CronExpression")));
  return {
    name,
    native,
    input,
    // A broad ACP kind can help display a nameless tool, but must not
    // turn a new tool (or an ungranted search) into a granted read.
    known:
      !!native &&
      nativeTools.has(native) &&
      (mapped === name || (mapped === "bash" && name === "powershell")),
    args,
    command,
    cwd,
    files,
    mcp,
    subagent,
    detached
  };
}

export function agyOutput(call: Frame) {
  const raw = call.rawOutput;
  const output = isRecord(raw) ? raw : {};
  const exit = output.exit_code ?? output.exitCode;
  const failed =
    call.status === "failed" ||
    call.status === "cancelled" ||
    output.isError === true ||
    (typeof exit === "number" && exit !== 0);
  const content = Array.isArray(call.content)
    ? call.content
        .flatMap((item) => {
          if (!isRecord(item)) return [];
          const block = isRecord(item.content) ? item.content : item;
          return typeof block.text === "string" ? [block.text] : [];
        })
        .join("\n")
    : "";
  const text =
    typeof raw === "string"
      ? raw
      : (firstText(output, "output", "combinedOutput", "combined_output", "stdout", "text") ?? content);
  return { text, failed, exit: typeof exit === "number" ? exit : undefined };
}

export function mergeCall(previous: Frame | undefined, next: Frame): Frame {
  const before = previous?.rawInput;
  const after = next.rawInput ?? next.args;
  const input = isRecord(before) && isRecord(after) ? { ...before, ...after } : (after ?? before);
  return { ...previous, ...next, rawInput: input };
}
