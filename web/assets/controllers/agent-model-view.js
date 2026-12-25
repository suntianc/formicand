import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { LEVEL_LABELS } from "./model-picker.js";
import { quotaSummary, statusTitle } from "./model-popover-view.js";
import { modelLabel, PROGRAMS, sourceLogo } from "./model-sources.js";

export const LOCAL_TOOLS = ["browse_workspace", "search", "visit"];
export const DEFAULT_TOOLS = {
  write: ["read", "bash", "edit", "write", ...LOCAL_TOOLS],
  read: ["read", "bash", "grep", "find", "ls", ...LOCAL_TOOLS]
};
export const runLabel = (permission) =>
  permission === "full" ? ui("完全访问") : permission === "auto" ? ui("自动处理") : ui("跟随程序设置");

// A separate pool for one model family does not block the other models on that account.
function exhausted(item, model) {
  return item.limits?.find(({ id, usedPercent, resetsAt }) => {
    if (
      !Number.isFinite(usedPercent) ||
      usedPercent < 100 ||
      (resetsAt && Date.parse(resetsAt) <= Date.now())
    )
      return false;
    if (item.program === "claude") {
      if (id === "seven_day_opus" || id === "seven_day_sonnet")
        return model.toLowerCase().includes(id.slice(10));
      return ["five_hour", "seven_day", "usage"].includes(id);
    }
    return item.program !== "codex" || id?.startsWith("codex:");
  });
}

function warning(item, model, offered) {
  if (!item || item.status === "unknown") return;
  if (item.status === "disabled" || item.settings?.enabled === false)
    return { state: ui("已停用"), message: ui("启用程序后才能派活"), action: ui("换一个") };
  if (item.status === "not_logged_in")
    return { state: ui("需要登录"), message: ui("登录前不能派活给它"), action: ui("去登录"), login: true };
  if (item.status !== "ready" || item.loggedIn !== true) {
    const name = PROGRAMS[item.program].name;
    return {
      state: ui("不可用"),
      message: statusTitle({ ...item, name }),
      action: ui("重新检测"),
      retry: true
    };
  }
  if (!offered && item.models.length)
    return { state: ui("已下架"), message: ui("改选后才能派活"), action: ui("重新选") };
  const limit = exhausted(item, model);
  if (!limit) return;
  const [summary] = quotaSummary([limit]);
  const reset = Date.parse(limit.resetsAt);
  const time =
    Number.isFinite(reset) &&
    new Date(reset).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return {
    state: time ? ui`${time} 恢复` : ui("额度用完"),
    message: ui`${summary.label}已用完`,
    action: ui("换一个")
  };
}

/** Hidden models stay usable. Use the full signed-in report for availability and the filtered one for picking. */
export function agentModelInfo(sources, selection, programs) {
  const display = modelLabel(sources, selection);
  const program = Object.keys(PROGRAMS).find((id) => selection.profileId?.startsWith(`local:${id}#`));
  if (!program) return display;
  const model = selection.profileId.split("#")[1];
  const item = programs.list().find((row) => row.program === program);
  const offered = item?.models.find((entry) => entry.id === model);
  const mismatch = selection.model && selection.model !== model;
  return {
    source: display.source ?? { program, ...PROGRAMS[program] },
    name: mismatch
      ? selection.model
      : offered?.name || programs.displayName(selection.profileId) || display.name || model,
    level: display.level ?? offered?.defaultEffort,
    permission: item?.settings?.runPermission,
    warning: mismatch
      ? { state: ui("模型不匹配"), message: ui("与角色的本机模型不一致，请重新选择"), action: ui("重新选") }
      : warning(item, model, offered)
  };
}

export function agentModelLabel({ source, name, level, reference, warning }) {
  const title = [reference, name, LEVEL_LABELS[level], source?.name].filter(Boolean).join(" · ");
  const mark = source ? sourceLogo(source, 16, name) : "";
  const prefix = reference ? `<span class="model-reference">${esc(reference)}</span>` : "";
  const suffix = warning?.state ?? (!reference && source?.name);
  return `<span class="sr-only">${ui("模型")}</span><span class="role-picker-text" title="${esc(title)}">${prefix}${mark}<span class="agent-model-name">${esc(name || ui("未选择"))}</span>${level ? `<small class="agent-model-level">${esc(LEVEL_LABELS[level])}</small>` : ""}${suffix ? `<small class="agent-model-source">${esc(suffix)}</small>` : ""}${warning && source ? `<span class="sr-only">${esc(source.name)}</span>` : ""}</span>${icon("chevrons-up-down", "model-expand")}${icon("chevron-down", "model-overview-expand")}`;
}

export function agentWarning(info, locked) {
  const issue = info.warning;
  if (!issue) return "";
  const action = issue.login ? "login" : issue.retry ? "refresh" : "choose";
  return `${icon("triangle-alert")}<span>${esc(issue.message)}</span>${locked ? "" : `<button type="button" data-agent-resolve="${action}">${esc(issue.action)}</button>`}`;
}

export function agentModelRow(info, { locked, hint = "" } = {}) {
  const button = `<button type="button" class="role-picker agent-model-picker" data-agent-model aria-haspopup="dialog" aria-expanded="false"${locked ? " disabled" : ""}>${agentModelLabel(info)}</button>`;
  const label = `<span class="mcp-field-label">${ui("模型")}</span>`;
  return `<div class="mcp-field agent-model-row">${label}${hint}${button}
    <div class="agent-model-warning" role="status" ${info.warning ? "" : "hidden"}>${agentWarning(info, locked)}</div></div>`;
}
