import { COMPLETION_CRITERIA_LIMIT, COMPLETION_CRITERION_LENGTH } from "../domain/project-development.js";
import { isRecord } from "../kit/is-record.js";
import { imageParts } from "../kit/tool-image.js";

const TOOL_ARGS_INLINE_LIMIT = 512;
const TOOL_RESULT_INLINE_LIMIT = 512;
const TOOL_PARTIAL_INLINE_LIMIT = 1024;
const DETAIL_TEXT_LIMIT = 1_500_000;

const SHORT_ARG_KEYS = [
  "action",
  "path",
  "filePath",
  "file_path",
  "filename",
  "file",
  "sourcePath",
  "mode",
  "role",
  "operation",
  "request",
  "q",
  "description",
  "reason",
  "topic",
  "agentName",
  "name",
  "resourceId",
  "jobId",
  "agentId",
  "callId",
  "url"
] as const;

const LIFECYCLE_DETAIL_KEYS = new Set([
  "callId",
  "accepted",
  "name",
  "agentName",
  "delivered",
  "requestId",
  "status",
  "jobId",
  "logPath",
  "parked",
  "wakeAt",
  "reason",
  "completed",
  "errorCode",
  "dispatchStatus"
]);

function clipText(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length > limit ? `${chars.slice(0, Math.max(0, limit - 1)).join("")}…` : value;
}

function safeJsonSize(value: unknown): number {
  try {
    const serialized = JSON.stringify(value) as string | undefined;
    return typeof serialized === "string" ? serialized.length : 0;
    // eslint-disable-next-line no-restricted-syntax -- 异常对象（循环引用、BigInt）无法 JSON 序列化时按超限处理以走安全摘要路径
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function containsBinaryPart(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const content = value.content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) =>
      isRecord(part) &&
      (part.type === "image" || part.type === "audio") &&
      typeof part.data === "string" &&
      part.data.length > 0
  );
}

function extractTextContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .filter(
        (part): part is { type: "text"; text: string } =>
          isRecord(part) && part.type === "text" && typeof part.text === "string"
      )
      .map((part) => part.text)
      .join("\n");
  }
  if (isRecord(value)) {
    const details = isRecord(value.details) ? value.details : undefined;
    const archived = isRecord(details?.archivedOutput) ? details.archivedOutput : undefined;
    if (archived && "content" in archived) return extractTextContent(archived.content);
    if ("content" in value) return extractTextContent(value.content);
  }
  return "";
}

function clipErrorExcerpt(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 1200) return trimmed;
  return `${trimmed.slice(0, 600)}\n…\n${trimmed.slice(-600)}`;
}

/**
 * Keep small tool arguments inline; summarize bulky write/edit/patch/heredoc
 * payloads to just the subject/routing fields needed for L1/L2 display.
 */
export function summarizeToolArgs(args: unknown): { args: unknown; omitted: boolean } {
  if (args === undefined || args === null) return { args, omitted: false };
  if (safeJsonSize(args) <= TOOL_ARGS_INLINE_LIMIT) return { args, omitted: false };
  if (typeof args === "string") return { args: clipText(args, 240), omitted: true };
  if (!isRecord(args)) return { args: {}, omitted: true };
  const compact: Record<string, unknown> = {};
  for (const key of SHORT_ARG_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) compact[key] = clipText(value, 240);
  }
  if (typeof args.command === "string") compact.command = clipText(args.command, 400);
  for (const key of ["query", "pattern"] as const) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) compact[key] = clipText(value, 200);
  }
  for (const key of ["task", "question", "summary", "message"] as const) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) compact[key] = clipText(value, 240);
  }
  if (isRecord(args.action) && typeof args.action.type === "string") {
    compact.action = { type: clipText(args.action.type, 80) };
  }
  // A saved criteria change stays under its reply after a reload, so a
  // development record call keeps its identity and the criteria it sent.
  for (const key of ["developmentId", "requirementId"] as const) {
    const value = args[key];
    if (typeof value === "string" && value.length <= 160) compact[key] = value;
  }
  if (Number.isSafeInteger(args.expectedRevision)) compact.expectedRevision = args.expectedRevision;
  if (withinCriteriaLimits(args.completionCriteria)) compact.completionCriteria = args.completionCriteria;
  return { args: compact, omitted: true };
}

/** Larger criteria are refused by the record, so their call has no receipt to keep. */
function withinCriteriaLimits(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= COMPLETION_CRITERIA_LIMIT &&
    value.every((item) => typeof item === "string" && item.trim().length <= COMPLETION_CRITERION_LENGTH)
  );
}

function collectSummaryDetails(result: unknown): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  const absorb = (source: Record<string, unknown>, allowExtraScalars: boolean) => {
    for (const [key, value] of Object.entries(source)) {
      if (key === "archivedOutput" || value === undefined || value === null || value === "") continue;
      if (key === "pending" || key === "callbackPending") {
        if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
          summary[key] = value;
        }
        continue;
      }
      // A saved criteria change belongs to the reply that made it. Keep
      // just its identity, never the checkout, baseline or full tool output.
      if (key === "development" && allowExtraScalars && isRecord(value)) {
        const { developmentId, requirementId, requirementTitle, revision } = value;
        if (
          typeof developmentId === "string" &&
          developmentId.length <= 160 &&
          typeof requirementId === "string" &&
          requirementId.length <= 160 &&
          typeof requirementTitle === "string" &&
          typeof revision === "number" &&
          Number.isSafeInteger(revision)
        ) {
          summary.development = {
            developmentId,
            requirementId,
            requirementTitle: clipText(requirementTitle, 160),
            revision
          };
        }
        continue;
      }
      if (key === "direct" && allowExtraScalars && isRecord(value) && Array.isArray(value.files)) {
        const checks = Array.isArray(value.checks) ? value.checks.filter(isRecord) : [];
        summary.direct = {
          files: value.files
            .slice(0, 2)
            .filter((file): file is string => typeof file === "string")
            .map((file) => clipText(file, 120)),
          fileCount: typeof value.fileCount === "number" ? value.fileCount : value.files.length,
          ...(checks.length ? { checksPassed: checks.every((check) => check.exitCode === 0) } : {})
        };
        continue;
      }
      if (key === "error") {
        if (typeof value === "string") summary.error = clipText(value, 300);
        else if (isRecord(value) && typeof value.message === "string")
          summary.error = { message: clipText(value.message, 300) };
        continue;
      }
      if (LIFECYCLE_DETAIL_KEYS.has(key)) {
        if (typeof value === "boolean" || typeof value === "number") summary[key] = value;
        else if (typeof value === "string") summary[key] = clipText(value, 256);
        continue;
      }
      if (!allowExtraScalars) continue;
      if (typeof value === "boolean" || typeof value === "number") summary[key] = value;
      else if (typeof value === "string" && value.length <= 256) summary[key] = value;
    }
  };
  if (!isRecord(result)) return summary;
  // Parse compact JSON text content when tools return lifecycle metadata in content[].text.
  const rawText = extractTextContent(result.content).trim();
  if (rawText.startsWith("{") && rawText.length <= 16_384) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (isRecord(parsed)) absorb(parsed, false);
      // eslint-disable-next-line no-restricted-syntax -- 工具文本输出不保证是合法 JSON，解析失败按普通文本跳过
    } catch {
      /* ignore non-JSON text */
    }
  }
  if (isRecord(result.details)) absorb(result.details, true);
  return summary;
}

/**
 * Keep small tool results inline; replace large outputs, archived outputs and
 * binary payloads with lifecycle metadata (and a compact error excerpt on failure).
 */
export function summarizeToolResult(
  result: unknown,
  isError: boolean
): { result: unknown; omitted: boolean } {
  if (result === undefined || result === null) return { result, omitted: false };
  const hasArchived = Boolean(
    isRecord(result) && isRecord(result.details) && "archivedOutput" in result.details
  );
  const hasBinary = containsBinaryPart(result);
  if (!hasArchived && !hasBinary && safeJsonSize(result) <= TOOL_RESULT_INLINE_LIMIT) {
    return { result, omitted: false };
  }
  const details = collectSummaryDetails(result);
  const compact: Record<string, unknown> = {};
  if (isError) {
    const excerpt = clipErrorExcerpt(extractTextContent(result));
    if (excerpt) compact.content = [{ type: "text", text: excerpt }];
  }
  if (Object.keys(details).length) compact.details = details;
  return { result: compact, omitted: true };
}

/** A title can show a count without retaining the rows in the transcript.
 * Keep it separate from the arguments and result, including on a second projection. */
export function toolDisplaySummary(event: Record<string, unknown>): {
  toolSummary?: Record<string, unknown>;
} {
  if (event.toolSummary !== undefined) return {};
  const name = event.toolName ?? event.name;
  const args = event.args ?? event.arguments;
  const result = unwrapArchivedOutput(event.result);
  const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
  const summary: Record<string, unknown> = {};
  const pictures = imageParts(result).length;
  const images = Array.isArray(details?.images) ? details.images : undefined;
  if (pictures || (name === "list_images" && images)) summary.images = pictures || images?.length;
  if (name === "read_image" || name === "read_images" || name === "crop_image") {
    const first = images?.[0] ?? details;
    if (isRecord(first) && typeof first.path === "string")
      summary.imageName = clipText(first.path.split(/[\\/]/).at(-1) ?? "", 150);
  }
  if (name === "read" || name === "read_file" || name === "write" || name === "write_file") {
    const text =
      name === "read" || name === "read_file"
        ? extractTextContent(result)
        : isRecord(args) && (args.content ?? args.text);
    if (typeof text === "string" && text) {
      summary.lines = (text.match(/\r\n?|\n/g)?.length ?? 0) + (/[\n\r]$/.test(text) ? 0 : 1);
    }
  } else if (name === "edit" || name === "apply_patch") {
    const patch = details?.patch ?? details?.diff ?? (isRecord(args) && args.patch);
    if (typeof patch === "string") {
      summary.added = patch.match(/^\+(?!\+\+ )/gm)?.length ?? 0;
      summary.removed = patch.match(/^-(?!-- )/gm)?.length ?? 0;
    }
  } else if (name === "read_attachment" && isRecord(details?.file) && typeof details.file.name === "string") {
    summary.filename = clipText(details.file.name, 160);
  } else if (name === "ls" || name === "list_files" || name === "find" || name === "browse_workspace") {
    const entries = details?.entries ?? details?.files;
    if (Array.isArray(entries)) summary.items = entries.length;
    else if (name !== "browse_workspace") {
      const text = extractTextContent(result).trim();
      if (text) summary.items = (text.match(/\n/g)?.length ?? 0) + 1;
    }
  }
  if (
    name === "grep" ||
    name === "search_files" ||
    (name === "browse_workspace" && details?.mode === "search")
  ) {
    const files = new Set<string>();
    let total = 0;
    if (Array.isArray(details?.matches)) {
      for (const item of details.matches) {
        if (!isRecord(item) || typeof item.path !== "string") continue;
        files.add(item.path);
        total++;
      }
    } else {
      for (const match of extractTextContent(result).matchAll(/^(.+?):\d+:/gm)) {
        files.add(match[1]);
        total++;
      }
    }
    if (total) {
      summary.hits = total;
      summary.files = files.size;
    }
  }
  if (name === "session_notes" && isRecord(args) && typeof args.text === "string")
    summary.noteTitle = clipText(args.text.split("\n", 1)[0], 140);
  if (details) Object.assign(summary, activityTitle(name, details));
  if (!("items" in summary) && isRecord(result)) {
    const value = result.structuredContent ?? details;
    const arrays: unknown[] = Array.isArray(value)
      ? [value]
      : isRecord(value)
        ? Object.values(value).filter(Array.isArray)
        : [];
    if (arrays.length === 1 && Array.isArray(arrays[0]) && isRecord(arrays[0][0]))
      summary.items = arrays[0].length;
  }
  return Object.keys(summary).length ? { toolSummary: summary } : {};
}

/** Counts and short names for omitted results. Never send entire lists, briefs,
 * observations or a second copy of an agent's project data with a title. */
function activityTitle(name: unknown, data: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const label = (key: string, value: unknown) => {
    if (typeof value === "string" && value) result[key] = clipText(value, 150);
  };
  if (name === "search" || name === "web_search") {
    const sources = data.sources ?? data.results;
    if (Array.isArray(sources)) result.sources = sources.length;
  } else if (name === "get_subagent_status" && isRecord(data.summary)) {
    const summary = data.summary;
    result.progress = Object.fromEntries(
      ["queued", "running", "succeeded", "failed", "timedOut", "cancelled"].flatMap((key) =>
        Number.isSafeInteger(summary[key]) ? [[key, summary[key]]] : []
      )
    );
  } else if (name === "wait_for_subagents" && Array.isArray(data.calls) && Array.isArray(data.pending)) {
    const [id] = data.pending;
    const agent = data.calls.find((item: unknown) => isRecord(item) && item.callId === id);
    if (isRecord(agent)) label("pendingName", agent.name);
  } else if (name === "get_task_status" && isRecord(data.task)) {
    label("taskStatus", data.task.status);
  } else if (
    name === "project_read" ||
    name === "project_ledger" ||
    name === "project_create" ||
    name === "project_admin"
  ) {
    if (isRecord(data.lookup) && Array.isArray(data.lookup.candidates))
      result.candidates = data.lookup.candidates.length;
    const requirement = isRecord(data.context) ? data.context.requirement : data.requirement;
    if (isRecord(requirement)) label("requirementTitle", requirement.title);
  } else if (name === "manage_agent" && Array.isArray(data.agents)) result.agents = data.agents.length;
  else if (name === "memory" && isRecord(data.memory))
    label("memoryTitle", data.memory.description ?? data.memory.name);
  else if (name === "clear_context" && isRecord(data.context)) {
    const { used, capacity } = data.context;
    if (typeof used === "number" && typeof capacity === "number") result.context = { used, capacity };
  } else if (name === "enable_tools" && isRecord(data.groups)) {
    result.enabledGroups = Object.fromEntries(
      Object.entries(data.groups)
        .slice(0, 32)
        .flatMap(([key, state]) =>
          key.length <= 48 && isRecord(state) ? [[key, { enabled: state.enabled === true }]] : []
        )
    );
  } else if (name === "list_nodes" && Array.isArray(data.nodes)) {
    result.online = data.nodes.filter((node: unknown) => isRecord(node) && node.online === true).length;
  } else if (name === "read_jobs" && Array.isArray(data.jobs)) {
    result.jobsRunning = data.jobs.filter(
      (job: unknown) =>
        isRecord(job) &&
        typeof job.state === "string" &&
        ["running", "working", "queued", "sending", "starting"].includes(job.state)
    ).length;
  } else if (name === "cua_script" && Array.isArray(data.calls)) {
    result.steps = data.calls.length;
    result.failedAt = data.calls.findIndex((item: unknown) => isRecord(item) && item.status === "failed") + 1;
  } else if (typeof name === "string" && name.startsWith("computer_")) {
    if (Array.isArray(data.windows)) result.windows = data.windows.length;
    const observed = isRecord(data.observation) ? data.observation : data;
    const target =
      observed.target ?? (isRecord(data.session) ? data.session.target : undefined) ?? data.currentTarget;
    if (isRecord(target))
      result.target = {
        application: typeof target.application === "string" ? clipText(target.application, 80) : "",
        title: typeof target.title === "string" ? clipText(target.title, 150) : ""
      };
  } else if (typeof name === "string" && name.startsWith("browser_")) {
    if (Array.isArray(data.pages)) result.pages = data.pages.length;
    const page = data.page ?? data.observation ?? data;
    if (isRecord(page)) label("pageTitle", page.title ?? page.url);
  }
  return result;
}

/** Keep live streaming tool progress bounded without dropping recent output. */
export function summarizeToolPartialResult(partialResult: unknown): {
  partialResult: unknown;
  omitted: boolean;
} {
  if (partialResult === undefined || partialResult === null) return { partialResult, omitted: false };
  const hasBinary = containsBinaryPart(partialResult);
  if (!hasBinary && safeJsonSize(partialResult) <= TOOL_PARTIAL_INLINE_LIMIT) {
    return { partialResult, omitted: false };
  }
  const text = extractTextContent(partialResult).trim();
  const tail = text.length > 800 ? `…\n${text.slice(-800)}` : text;
  return {
    partialResult: tail ? { content: [{ type: "text", text: tail }] } : {},
    omitted: true
  };
}

/** Unwrap archivedOutput so on-demand L3 detail shows the full user-facing output. */
export function unwrapArchivedOutput(result: unknown): unknown {
  if (!isRecord(result) || !isRecord(result.details)) return result;
  const archived = result.details.archivedOutput;
  if (!isRecord(archived)) return result;
  const { archivedOutput: _archived, ...details } = result.details;
  const { structuredContent: _structured, details: _details, ...rest } = result;
  return {
    ...rest,
    content: archived.content,
    ...(archived.structuredContent === undefined ? {} : { structuredContent: archived.structuredContent }),
    ...(Object.keys(details).length ? { details } : {})
  };
}

function sanitizeDetailValue(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.length <= DETAIL_TEXT_LIMIT) return value;
    return `${value.slice(0, DETAIL_TEXT_LIMIT)}\n…（内容过长，共 ${value.length} 字符，已截断）`;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeDetailValue(item));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "data" && (value.type === "image" || value.type === "audio") && typeof entry === "string") {
      out[key] = `[${value.type === "image" ? "图片" : "音频"}二进制内容，${entry.length} 个编码字符]`;
    } else {
      out[key] = sanitizeDetailValue(entry);
    }
  }
  return out;
}

export interface ToolCallDetail {
  runId?: string;
  toolCallId: string;
  toolName?: string;
  arguments?: unknown;
  result?: unknown;
  isError: boolean;
  completed: boolean;
}

/** Reconstruct one tool call's full arguments and output from durable runtime records. */
export function extractToolCallDetail(
  records: Array<Record<string, unknown>>,
  callId: string
): ToolCallDetail | undefined {
  let found = false;
  let runId: string | undefined;
  let toolName: string | undefined;
  let args: unknown;
  let result: unknown;
  let partialResult: unknown;
  let isError = false;
  let completed = false;

  for (const record of records) {
    const payload = record.type === "runtime_event" && isRecord(record.payload) ? record.payload : record;
    const type = payload.type;
    const recordRunId = typeof record.runId === "string" ? record.runId : undefined;
    if (type === "message_update" && isRecord(payload.assistantMessageEvent)) {
      const { type: kind, toolCall } = payload.assistantMessageEvent;
      if (kind === "toolcall_end" && isRecord(toolCall) && toolCall.id === callId) {
        found = true;
        if (recordRunId) runId = recordRunId;
        if (typeof toolCall.name === "string") toolName = toolCall.name;
        if (toolCall.arguments !== undefined) args = toolCall.arguments;
      }
      continue;
    }
    if (type === "message_end" || type === "turn_end") {
      const message = isRecord(payload.message) ? payload.message : undefined;
      if (message?.role === "assistant" && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (isRecord(part) && part.type === "toolCall" && part.id === callId) {
            found = true;
            if (recordRunId) runId = recordRunId;
            if (typeof part.name === "string") toolName = part.name;
            if (part.arguments !== undefined) args = part.arguments;
          }
        }
      }
      continue;
    }
    if (
      (type === "tool_execution_start" ||
        type === "tool_execution_update" ||
        type === "tool_execution_end") &&
      payload.toolCallId === callId
    ) {
      found = true;
      if (recordRunId) runId = recordRunId;
      if (typeof payload.toolName === "string") toolName = payload.toolName;
      if (payload.args !== undefined) args = payload.args;
      if (type === "tool_execution_update" && payload.partialResult !== undefined) {
        partialResult = payload.partialResult;
      }
      if (type === "tool_execution_end") {
        result = unwrapArchivedOutput(payload.result);
        isError = payload.isError === true;
        completed = true;
      }
    }
  }
  if (!found) return undefined;
  return {
    ...(runId ? { runId } : {}),
    toolCallId: callId,
    ...(toolName ? { toolName } : {}),
    ...(args !== undefined ? { arguments: sanitizeDetailValue(args) } : {}),
    ...(completed
      ? result !== undefined
        ? { result: sanitizeDetailValue(result) }
        : {}
      : partialResult !== undefined
        ? { result: sanitizeDetailValue(partialResult) }
        : {}),
    isError,
    completed
  };
}
