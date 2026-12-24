import { ui } from "./ui/language.js";
import { describeCommand } from "./tool-command.js";
import { explainToolFailure, technicalText, unpackToolResult } from "./tool-diagnostics.js";
import { toolLifecycle } from "./tool-lifecycle.js";
import { toolExecutionFailed } from "./tool-result.js";

const titles = {
  computer_status: ui("查看电脑操作状态"),
  computer_observe: ui("观察授权窗口"),
  computer_act: ui("操作授权窗口"),
  call_subagent: ui("委派任务"),
  get_task_status: ui("查看任务状态"),
  get_subagent_status: ui("查看团队进度"),
  wait_for_subagents: ui("等待协作结果"),
  send_subagent_message: ui("补充任务说明"),
  cancel_subagent: ui("取消协作任务"),
  finish_task: ui("确认任务完成"),
  askhuman: ui("询问你的意见"),
  clear_context: ui("整理工作上下文"),
  enable_tools: ui("启用所需工具"),
  manage_agent: ui("管理 Agent"),
  project_read: ui("查询项目记录"),
  project_preview: ui("准备临时工作树"),
  project_create: ui("登记功能"),
  project_admin: ui("维护项目台账"),
  project_development: ui("处理项目开发"),
  grant_capabilities: ui("授权执行能力"),
  sleep_until: ui("等待新的进展"),
  browse_workspace: ui("查看任务文件"),
  read_attachment: ui("读取附件"),
  read: ui("读取文件"),
  read_file: ui("读取文件"),
  write: ui("写入文件"),
  write_file: ui("写入文件"),
  edit: ui("编辑文件"),
  apply_patch: ui("修改文件"),
  bash: ui("运行命令"),
  exec_command: ui("运行命令"),
  run_tests: ui("运行测试"),
  start_job: ui("启动后台任务"),
  check_job: ui("查看后台任务"),
  kill_job: ui("结束后台任务"),
  grep: ui("搜索文件内容"),
  search: ui("搜索资料"),
  search_files: ui("搜索文件内容"),
  find: ui("查找文件"),
  ls: ui("查看文件列表"),
  list_files: ui("查看文件列表"),
  web_search: ui("搜索资料"),
  web_fetch: ui("读取网页"),
  fetch: ui("读取网页"),
  publish_artifact: ui("发布产出物"),
  load_skill: ui("读取操作指南"),
  ui_reference: ui("查阅交互组件")
};
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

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
const commands = new Set(["bash", "exec_command", "run_tests", "start_job"]);
const searches = new Set(["grep", "search", "search_files", "web_search", "find"]);
const parse = (value) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
    // eslint-disable-next-line no-restricted-syntax -- 工具参数可能是任意非 JSON 字符串，解析失败时按原值处理
  } catch {
    return value;
  }
};
const concise = (value, limit = 150) => {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  const characters = Array.from(text);
  return characters.length > limit ? `${characters.slice(0, Math.max(0, limit - 1)).join("")}…` : text;
};
const firstString = (...values) => values.find((value) => typeof value === "string" && value.trim()) || "";

export function friendlyToolName(name) {
  if (Object.hasOwn(titles, name)) return titles[name];
  const identity = concise(name, 100);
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
  if (syntax) return syntax[1];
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
    ].includes(reason) ||
    /^(?:缺少 Python 模块：[\p{L}\p{N}_.-]+|命令退出码 \d+|命令执行超时（[\d.]+ 秒）)$/u.test(reason)
  )
    return reason;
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
      args.name,
      args.resourceId,
      args.jobId,
      args.agentId,
      args.callId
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
  return {
    agentId: firstString(data.agentId, entry?.agentId) || undefined,
    name: firstString(args.agentName, args.name, data.name, data.agentName, entry?.name) || ui("子助手"),
    role: (entry?.role || args.role) === "reviewer" ? ui("审查") : ui("执行"),
    task: concise(firstString(args.task, entry?.task), 120)
  };
}

function directPreview(draft, includeDetails) {
  const checks = Array.isArray(draft.checks) ? draft.checks.filter(record) : [];
  const files = Array.isArray(draft.files) ? draft.files.filter((file) => typeof file === "string") : [];
  const passed = checks.length ? checks.every((c) => c.exitCode === 0) : draft.checksPassed;
  const summary = passed === true ? ui("自查通过") : passed === false ? ui("自查失败") : ui("未提供验证结果");
  const subject = files.length
    ? files.slice(0, 2).join(" · ") + (draft.fileCount > 2 ? " …" : "")
    : ui("没有改动");
  const sections = includeDetails
    ? [
        { label: ui("工作目录"), text: draft.directory },
        {
          label: ui("验证结果"),
          text: checks
            .map((c) => [c.exitCode === 0 ? "✓" : "✗", c.name, c.command, c.output].filter(Boolean).join(" "))
            .join("\n")
        },
        { label: ui("需要独立审查"), text: draft.reviewReason },
        { label: ui("改动文件"), text: files.join("\n") },
        { label: ui("改动预览"), text: draft.patch, diff: true },
        { label: ui("预览已截断"), text: draft.truncated ? ui("完整改动保留在工作目录中") : "" }
      ].filter((section) => typeof section.text === "string" && section.text)
    : [];
  return { subject, summary, sections };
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
  const result = unpackToolResult(call.rawResult ?? call.result, { includeTechnical: includeDetails });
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
    status === "completed" && direct && Array.isArray(direct.files)
      ? directPreview(direct, includeDetails)
      : undefined;
  const criteriaRecord =
    name === "project_development" && status === "completed" ? savedCriteria(args, result.data) : undefined;
  const directTitle = preview
    ? ui("改动预览")
    : direct
      ? ui("准备临时工作树")
      : name === "project_development" && args.action === "promote_direct"
        ? ui("转入正式开发")
        : undefined;
  const title =
    directTitle ||
    (name === "run_tests" ? friendlyToolName(name) : description?.title || friendlyToolName(name));
  let subject = description ? toolPathLabel(description.subject, options) : argumentSubject(args, options);
  let summary = description?.summary || "";
  if (summary.startsWith("范围：")) summary = ui`范围：${toolPathLabel(summary.slice(3), options)}`;
  summary = concise(summary);
  if (name === "call_subagent") {
    subject =
      firstString(args.agentName, args.name, result.data.name, result.data.agentName) || ui("协作任务");
    summary = concise(args.task);
  } else if (searches.has(name) || (name === "browse_workspace" && args.mode === "search")) {
    const query = concise(firstString(args.query, args.pattern));
    if (query && query !== subject) summary = query;
  }
  if (name === "browse_workspace" && args.mode === "search") subject ||= ui("任务文件");
  if (name === "wait_for_subagents" && !subject) subject = ui("已委派的任务");
  if (name === "computer_act" && record(args.action))
    subject =
      {
        activate: ui("激活窗口"),
        click: ui("点击窗口"),
        type: ui("输入文字"),
        key: ui("发送按键"),
        scroll: ui("滚动窗口")
      }[args.action.type] || ui("授权窗口");
  const failureReason =
    status === "failed" ? failurePreview(explainToolFailure(result, { failed: true, command })) : "";
  const asyncWork = name === "start_job" || (name === "call_subagent" && result.data.accepted === true);
  const durationMs = asyncWork
    ? undefined
    : lifecycle && ["running", "waiting", "recorded"].includes(lifecycle.status)
      ? undefined
      : measuredDuration(call, options);
  const durationLabel = durationText(durationMs);
  const detailSections =
    preview?.sections ??
    (includeDetails
      ? [
          { label: ui("参数"), text: technicalText(arguments_) },
          { label: ui("返回结果"), text: result.technicalText }
        ].filter((section) => section.text)
      : []);
  return {
    title,
    ...(question ? { question } : {}),
    ...(criteriaRecord ? { criteriaRecord } : {}),
    ...(preview ? { directPreview: true } : {}),
    subject: concise(preview?.subject ?? subject),
    summary: preview?.summary ?? summary,
    status,
    statusLabel,
    resultSummary: preview ? "" : resultSummary(name, result.data, completed, status !== "completed"),
    failureReason,
    durationMs,
    durationLabel,
    details: detailSections.map((section) => `${section.label}\n${section.text}`).join("\n\n"),
    detailSections,
    ...(name === "call_subagent" ? { agent: delegatedAgent(args, result.data, options.detail) } : {})
  };
}
