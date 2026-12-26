import { toolLabel } from "../../scripts/browser-handoff/extension/tool-labels.js";
import { agentDisplayName } from "./agent-names.js";
import { language, ui } from "./ui/language.js";
import { describeCommand } from "./tool-command.js";
import { commands, firstString, toolContent, fallbackContent, english } from "./tool-content.js";
import { explainToolFailure, technicalText, unpackToolResult, record, parse } from "./tool-diagnostics.js";
import { collaborationContent } from "./tool-collaboration.js";
import { developmentTitle, recordContent } from "./tool-records.js";
import { withToolPictures } from "./tool-pictures.js";
import { controlContent } from "./tool-control.js";
import { searchContent } from "./tool-search.js";
import { toolLifecycle } from "./tool-lifecycle.js";
import { toolExecutionFailed } from "./tool-result.js";

// The receipt carries the revision and title. Successful writes keep the
// criteria in their arguments, so no live requirement read can rewrite history.
function savedCriteria(args, data) {
  const dev = data.development;
  if (
    !record(dev) ||
    !dev.developmentId ||
    !Number.isInteger(dev.revision) ||
    typeof dev.requirementTitle !== "string" ||
    !Array.isArray(args.completionCriteria) ||
    !args.completionCriteria.length ||
    !args.completionCriteria.every((item) => typeof item === "string" && item.trim())
  )
    return;
  const changed = args.action === "update";
  if (changed) {
    if (dev.developmentId !== args.developmentId || dev.revision !== args.expectedRevision + 1) return;
  } else if (
    args.action !== "create" ||
    data.continued ||
    dev.requirementId !== args.requirementId ||
    dev.revision !== 1
  )
    return;
  return {
    id: dev.developmentId,
    title: dev.requirementTitle,
    revision: dev.revision,
    criteria: args.completionCriteria,
    changed
  };
}
const searches = new Set(["grep", "search", "search_files", "web_search", "find"]);
const concise = (value, limit = 150) => {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  const characters = Array.from(text);
  return characters.length > limit ? `${characters.slice(0, Math.max(0, limit - 1)).join("")}…` : text;
};
export function friendlyToolName(name) {
  const title = toolLabel(name, language);
  if (title) return title;
  const identity = concise(name, 100);
  const mcp = /^mcp__(.+?)__(.+)$/.exec(identity);
  if (mcp) return mcp[1] + " · " + mcp[2];
  return identity ? ui`调用 ${identity}` : ui("准备调用工具");
}

export function toolPathLabel(path, options = {}) {
  if (typeof path !== "string") return "";
  const normalized = path.replace(/\\/g, "/");
  const root = String(options.workspaceRoot || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (root) {
    for (const prefix of [options.taskId ? `${root}/${options.taskId}/` : "", `${root}/`]) {
      if (prefix && normalized.startsWith(prefix)) return normalized.slice(prefix.length);
    }
  }
  if (/^(?:\/|[A-Za-z]:\/)/.test(normalized)) {
    const parts = normalized.split("/").filter(Boolean);
    return parts.length ? `…/${parts.slice(-2).join("/")}` : ui("根目录");
  }
  return path;
}

function failurePreview(reason) {
  const syntax = /^(Python (?:第 \d+ 行)?语法错误)(?:：.*)?$/.exec(reason);
  if (syntax) {
    const line = syntax[1].match(/\d+/)?.[0];
    return english ? "Python syntax error" + (line ? " on line " + line : "") : syntax[1];
  }
  if (
    [
      ui("Node.js 脚本或模块不存在"),
      ui("找不到可执行命令"),
      ui("无法启动命令（ENOENT）"),
      ui("文件或目录不存在"),
      ui("文件不存在"),
      ui("没有访问权限"),
      ui("命令执行超时"),
      ui("连接超时")
    ].includes(ui(reason)) ||
    /^(?:缺少 Python 模块：[\p{L}\p{N}_.-]+|命令退出码 \d+|命令执行超时（[\d.]+ 秒）)$/u.test(reason)
  )
    return english
      ? ui(reason)
          .replace("缺少 Python 模块：", "Missing Python module: ")
          .replace("命令退出码 ", "Exit code ")
      : reason;
  return ui("执行未成功，展开查看详情");
}

function argumentSubject(args, options, limit = 150) {
  const path = firstString(
    args.path,
    args.filePath,
    args.file_path,
    args.filename,
    args.file,
    args.sourcePath
  );
  if (path) return concise(toolPathLabel(path, options), limit);
  if (typeof args.command === "string") return concise(describeCommand(args).subject, limit);
  return concise(
    firstString(
      args.query,
      args.pattern,
      args.task,
      args.question,
      args.questions?.[0]?.question,
      args.summary,
      args.message,
      args.url,
      args.name
    ),
    limit
  );
}

/** Legacy callers still receive a string. Show meaningful task objects rather
 * than execution budgets or a raw key=value dump in the compact preview. */
export function toolArgumentSummary(value, limit = 150) {
  const parsed = parse(value);
  if (record(parsed)) return argumentSubject(parsed, {}, limit);
  if (Array.isArray(parsed))
    return concise(parsed.filter((entry) => typeof entry === "string").join(" · "), limit);
  const raw = typeof parsed === "string" ? parsed.trim() : "";
  return raw.startsWith("{") || raw.startsWith("[") ? "" : concise(raw, limit);
}

const timestamp = (value) =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : typeof value === "string" && value
      ? Date.parse(value)
      : NaN;
function measuredDuration(call, options) {
  for (const value of [call.durationMs, options.durationMs])
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  const start = timestamp(call.startedAt ?? options.startedAt);
  const end = timestamp(call.endedAt ?? options.endedAt);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined;
}
function durationText(duration) {
  if (duration === undefined) return "";
  if (duration < 1000) return ui`${Math.round(duration)} 毫秒`;
  if (duration < 60_000) return ui`${(duration / 1000).toFixed(1)} 秒`;
  return ui`${Math.floor(duration / 60_000)} 分 ${Math.floor((duration % 60_000) / 1000)} 秒`;
}

function resultSummary(name, data, completed, failed) {
  if (!completed || failed) return "";
  if (commands.has(name))
    return name === "start_job" && data.jobId ? ui("后台任务已启动") : ui("命令执行完成");
  return "";
}

/** Who a delegation went to and how it is doing, from the run's progress. */
function delegatedAgent(args, data, detail = {}) {
  const callId = data.callId;
  const entry = callId
    ? [...(detail.progress?.agents || []), ...(detail.coordination?.calls || [])].find(
        (agent) => agent.callId === callId
      )
    : undefined;
  const launch = entry?.model
    ? entry
    : callId &&
      detail.events?.findLast((event) => event.type === "call.model_selected" && event.callId === callId)
        ?.payload?.modelSelection;
  const agentId = firstString(data.agentId, entry?.agentId) || undefined;
  return {
    agentId,
    callId: firstString(callId),
    runId: firstString(data.runId),
    name:
      firstString(data.name, entry?.name, data.agentName) ||
      (agentId ? agentDisplayName(agentId) : firstString(args.agentName, args.name) || ui("子助手")),
    role: (entry?.role || data.role || args.role) === "reviewer" ? ui("审查") : ui("执行"),
    ...(launch?.model
      ? {
          program: launch.program,
          model: firstString(launch.model),
          modelName: firstString(launch.modelName),
          thinkingLevel: launch.thinkingLevel
        }
      : {}),
    task: concise(firstString(args.task, entry?.task), 120)
  };
}

function directPreview(draft) {
  const checks = Array.isArray(draft.checks) ? draft.checks.filter(record) : [];
  const files = Array.isArray(draft.files) ? draft.files.filter((file) => typeof file === "string") : [];
  const passed = checks.length ? checks.every((c) => c.exitCode === 0) : draft.checksPassed;
  const summary = passed === true ? ui("自查通过") : passed === false ? ui("自查失败") : ui("未提供验证结果");
  const subject = files.length
    ? files.slice(0, 2).join(" · ") + (draft.fileCount > 2 ? " …" : "")
    : ui("没有改动");
  return { subject, summary };
}

/** Every returned field is plain text and must be escaped before HTML
 * insertion. No file/credential/network access occurs. A script's name never
 * proves its intended output exists. Optional timing requires actual evidence. */
export function presentToolCall(call = {}, options = {}) {
  const includeDetails = options.includeDetails !== false;
  const name = firstString(call.name, call.toolName);
  const arguments_ = call.arguments ?? call.args ?? "";
  const parsed = parse(arguments_);
  const args = record(parsed) ? parsed : {};
  const result = unpackToolResult(call.rawResult ?? call.result);
  const question =
    result.data.requestId && result.data.status === "pending"
      ? options.detail?.humanRequests?.find(
          (entry) =>
            entry.requestId === result.data.requestId &&
            entry.delivery === "inbox" &&
            (name === "askhuman" || entry.proposal)
        )
      : undefined;
  const command = commands.has(name);
  const completed = call.completed === true || options.completed === true;
  const failed = call.failed === true || toolExecutionFailed({ isError: call.isError, result: result.raw });
  const waiting =
    result.raw?.details?.completed === false || (name === "finish_task" && result.data.completed === false);
  const stopped = !completed && options.active === false;
  const lifecycle =
    !failed && !waiting
      ? toolLifecycle(name, args, result.data, { completed, active: options.active, detail: options.detail })
      : undefined;
  const status =
    lifecycle?.status ||
    (waiting ? "waiting" : failed ? "failed" : stopped ? "interrupted" : completed ? "completed" : "running");
  const statusLabel =
    lifecycle?.statusLabel ||
    (waiting
      ? ui("等待中")
      : failed
        ? ui("调用失败")
        : stopped
          ? ui("已停止")
          : completed
            ? ui("调用完成")
            : call.statusLabel || ui("调用中"));
  const description = command && typeof args.command === "string" ? describeCommand(args) : undefined;
  const direct =
    (name === "project_development" || name === "project_preview") && record(result.data.direct)
      ? result.data.direct
      : undefined;
  const preview =
    status === "completed" && direct && Array.isArray(direct.files) ? directPreview(direct) : undefined;
  const criteriaRecord =
    name === "project_development" && status === "completed" ? savedCriteria(args, result.data) : undefined;
  const actionTitle = preview
    ? ui("改动预览")
    : name === "project_development" || name === "project_preview"
      ? developmentTitle(args.action)
      : undefined;
  const title =
    actionTitle ||
    (name === "run_tests" ? friendlyToolName(name) : description?.title || friendlyToolName(name));
  let subject = description ? toolPathLabel(description.subject, options) : argumentSubject(args, options);
  let summary = description?.summary || "";
  if (summary.startsWith("范围：")) summary = ui`范围：${toolPathLabel(summary.slice(3), options)}`;
  summary = concise(summary);
  if (name === "call_subagent") {
    subject =
      firstString(result.data.name, result.data.agentName, args.agentName, args.name) || ui("协作任务");
    summary = concise(args.task);
  } else if (searches.has(name) || (name === "browse_workspace" && args.mode === "search")) {
    const query = concise(firstString(args.query, args.pattern));
    if (query && query !== subject) summary = query;
  }
  if (name === "browse_workspace" && args.mode === "search") subject ||= ui("任务文件");
  if (name === "wait_for_subagents" && !subject) subject = ui("已委派的任务");
  if (name === "computer_act" && record(args.action)) {
    const action = {
      activate: ui("激活窗口"),
      click: ui("点击窗口"),
      type: ui("输入文字"),
      key: ui("发送按键"),
      scroll: ui("滚动窗口")
    };
    subject = Object.hasOwn(action, args.action.type) ? action[args.action.type] : ui("授权窗口");
  }
  const failureReason =
    status === "failed" ? failurePreview(explainToolFailure(result, { failed: true, command })) : "";
  const asyncWork = name === "start_job" || (name === "call_subagent" && result.data.accepted === true);
  const durationMs = asyncWork
    ? undefined
    : name !== "wait_for_subagents" &&
        lifecycle &&
        ["running", "waiting", "recorded"].includes(lifecycle.status)
      ? undefined
      : measuredDuration(call, options);
  const durationLabel = durationText(durationMs);
  const context = {
    name,
    args,
    result,
    subject,
    completed,
    failed: status === "failed",
    detail: options.detail,
    hint: call.toolSummary,
    source: call.source,
    taskId: options.taskId,
    callId: call.id,
    runId: call.runId,
    status,
    statusLabel: ui(statusLabel),
    omitted: call.detailOmitted,
    preview,
    includeDetails
  };
  const content = withToolPictures(
    context,
    searchContent(context) ??
      collaborationContent(context) ??
      recordContent(context) ??
      controlContent(context) ??
      toolContent(context) ??
      fallbackContent(context)
  );
  const sections = content.sections.filter(Boolean);
  if (includeDetails && call.toolSummary?.clipped && !content.clipNotice) {
    sections.push({ kind: "note", text: ui("内容已截断") });
  }
  const hasDetails = Boolean(content.hasDetails || sections.length || (call.detailOmitted && !content.flat));
  // Do not serialize either envelope until the reader asks for the original record.
  return {
    title: content.title || (content.useToolName ? friendlyToolName(name) : ui(title)),
    ...(question ? { question } : {}),
    ...(criteriaRecord ? { criteriaRecord } : {}),
    ...(preview ? { directPreview: true } : {}),
    subject: concise(content.subject ?? subject),
    summary: concise(
      command ? [summary, content.summary].filter(Boolean).join(" · ") : content.summary || summary
    ),
    status,
    statusLabel: ui(statusLabel),
    resultSummary: preview ? "" : resultSummary(name, result.data, completed, status !== "completed"),
    failureReason: content.failureReason ?? failureReason,
    ...(name === "call_subagent" &&
    failed &&
    result.data.errorCode === "local_program_unavailable" &&
    result.data.accepted === false &&
    typeof result.data.error === "string"
      ? { dispatchError: result.data.error }
      : {}),
    durationMs,
    durationLabel,
    hasDetails,
    detailSections: includeDetails ? sections : [],
    get rawSections() {
      return includeDetails
        ? [
            { label: ui("参数"), text: technicalText(arguments_) },
            { label: ui("返回结果"), text: technicalText(result.raw) }
          ].filter((section) => section.text)
        : [];
    },
    ...(name === "call_subagent" ? { agent: delegatedAgent(args, result.data, options.detail) } : {})
  };
}
