import type { ToolCall } from "@earendil-works/pi-ai";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { containsFilePath } from "../file-path.js";

export const MARK_LIMIT = 12;
const PREVIEW_LIMIT = 24;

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
  // Pi accepts @-prefixed paths, home-relative paths and file URLs. Resolve
  // project paths locally, but never infer a past machine's home or drive.
  const name = path.replace(/^@/, "");
  const uri = /^file:\/\//i.test(name);
  const external = uri || /^~[\\/]/.test(name) || (!isAbsolute(name) && win32.isAbsolute(name));
  const full = resolve(cwd, name);
  const file =
    !external && containsFilePath(cwd, full)
      ? relative(cwd, full)
      : win32.basename(uri ? name.split(/[?#]/, 1)[0] : name);
  return file
    .split(sep)
    .join("/")
    .replace(/[\r\n\u2028\u2029]/g, " ")
    .slice(-120);
}

function decisionPreview(result: ReviewResult) {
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

/** Bound the whole reply, including long call IDs and escaped paths. Pi's
 * tool-result estimate is one token per four characters. */
export function previewResults(
  { candidates, cleanup }: ReturnType<typeof reviewResults>,
  context: { used?: number | null; capacity?: number; remaining?: number; beforeHandoff?: number },
  headroom: number
) {
  const budget = Math.min(1024, headroom, (context.beforeHandoff ?? context.remaining ?? Infinity) / 10);
  const limits = { ...cleanup, markLimit: MARK_LIMIT, shown: PREVIEW_LIMIT };
  let chars = 4 * Math.floor(budget) - JSON.stringify({ context, cleanup: limits, candidates: [] }).length;
  const shown = [];
  for (const item of candidates.slice(0, PREVIEW_LIMIT)) {
    const row = decisionPreview(item);
    chars -= JSON.stringify(row).length + (shown.length ? 1 : 0);
    if (chars < 0) break;
    shown.push(row);
  }
  return {
    context,
    cleanup: {
      ...limits,
      shown: shown.length,
      ...(candidates.length &&
        !shown.length && { guidance: "Leave cleanup to the runtime and continue your task." })
    },
    candidates: shown
  };
}
