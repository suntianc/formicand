import { escapeHtml as esc } from "../ui/html.js";
import { language, ui } from "../ui/language.js";
import { PROGRAMS, sourceLogo, modelLogo } from "./model-sources.js";
import { LEVEL_LABELS } from "./model-picker.js";

/** The conversation uses the same family mark as the picker. Unlaunched work has no mark. */
export function subagentModelIcon(agent, size = 13) {
  if (!agent?.model) return "";
  const source = Object.hasOwn(PROGRAMS, agent.program) ? { program: agent.program } : {};
  return `<span class="subagent-model is-icon" aria-hidden="true">${modelLogo({ source, id: agent.model, name: agent.modelName }, size)}</span>`;
}

/** Show the launch record even when the program has since been disabled, removed or rebound. */
export function subagentModel(agent) {
  const program = agent?.program;
  if (!Object.hasOwn(PROGRAMS, program) || !agent.model) return "";
  const name = PROGRAMS[program].name;
  const model = agent.modelName || agent.model;
  const label = [name, model, LEVEL_LABELS[agent.thinkingLevel]].filter(Boolean).join(" · ");
  return `<span class="subagent-model" title="${esc(label)}">${sourceLogo({ program }, 13)}<span><span class="sr-only">${esc(name)} </span>${esc(model)}</span></span>`;
}

// The backend returns this public message only for a refused local selection.
// Other tool failures retain their normal technical-detail treatment.
export function dispatchReason(message) {
  if (language !== "en") return message;
  const name = /\b(Claude|Codex|Antigravity)\b/.exec(message)?.[1];
  if (name) {
    if (message.includes("尚未登录")) return ui`请先登录 ${name}`;
    if (message.includes("已停用")) return ui`请在设置中启用 ${name}`;
    if (message.includes("找不到")) return ui`请安装或检查程序位置 ${name}`;
    if (message.includes("更新")) return ui`请更新程序 ${name}`;
    if (message.includes("已不再提供模型")) return ui`${name} 已下架该模型，请在设置中重新选择`;
    if (message.includes("额度已用完")) {
      const time = /预计 (.+) 恢复/.exec(message)?.[1];
      return time ? ui`${name} 额度已用完，预计恢复时间 ${time}` : ui`${name} 额度已用完，请稍后重新检测`;
    }
    if (message.includes("尚不支持")) return ui`${name} 暂不支持运行，请在设置中选择其他程序`;
  }
  if (message.includes("改派新任务")) return ui("无法续接，请改派新任务，把原任务的要点写进任务书。");
  return ui("本机程序不可用，请在设置中检查所选程序和模型");
}
