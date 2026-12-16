import type { ToolCall } from "@earendil-works/pi-ai";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { containsFilePath } from "../file-path.js";

export interface ReviewResult {
  id: string;
  call: ToolCall;
  cwd: string;
  savings: number;
  turnsAgo: number;
  isError: boolean;
  marked: boolean;
  duplicate: boolean;
  refetchable: boolean;
  laterCalls: number;
  changed: boolean;
}

const shell = (call: ToolCall) => call.name === "bash" || call.name === "powershell";

/** Compare similarly sized results together. Let the model decide about
 * one-off commands and different versions before ordinary re-readable output. */
function decisionOrder(a: ReviewResult, b: ReviewResult) {
  const size = (item: ReviewResult) => Math.floor(Math.log2(item.savings));
  const evidence = (item: ReviewResult) => Number(shell(item.call) || item.changed);
  return size(b) - size(a) || evidence(b) - evidence(a) || b.savings - a.savings || b.turnsAgo - a.turnsAgo;
}

export function reviewResults(results: readonly ReviewResult[]) {
  let markedTokens = 0;
  let duplicateTokens = 0;
  const candidates: ReviewResult[] = [];
  for (const item of results) {
    if (item.marked) markedTokens += item.savings;
    else if (item.duplicate) duplicateTokens += item.savings;
    else if (item.savings >= 64 && !item.isError && (item.refetchable || shell(item.call))) {
      candidates.push(item);
    }
  }
  return {
    candidates: candidates.sort(decisionOrder),
    cleanup: { automatic: true, markedTokens, duplicateTokens, candidateCount: candidates.length }
  };
}

function commandPreview(call: ToolCall) {
  if (!shell(call)) return;
  const command = call.arguments.command;
  if (typeof command !== "string") return;
  const line = command.split(/[\r\n\v\f\u0085\u2028\u2029]/, 1)[0].trim();
  // A credential can contain spaces and delimiters. Never resume after it.
  const safe = line.replace(/(token|key|secret|password|bearer).*/i, "$1 [REDACTED]");
  return Array.from(safe).slice(0, 80).join("");
}

function filePreview({ call, cwd }: ReviewResult) {
  const path = call.arguments.path;
  if (call.name !== "read" || typeof path !== "string") return;
  const full = isAbsolute(path) ? path : resolve(cwd, path);
  const file = containsFilePath(cwd, full) ? relative(cwd, full) : basename(full);
  return file
    .split(sep)
    .join("/")
    .replace(/[\r\n\u2028\u2029]/g, " ")
    .slice(-120);
}

export function decisionPreview(result: ReviewResult) {
  const { id, call, savings, turnsAgo, laterCalls, changed } = result;
  const command = commandPreview(call);
  const file = filePreview(result);
  return {
    id,
    tool: call.name,
    call: call.id,
    ...(file ? { file } : {}),
    ...(command ? { command } : {}),
    turnsAgo,
    laterCalls,
    ...(changed && { contentChanged: true }),
    tokens: savings
  };
}
