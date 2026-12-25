import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { language, ui } from "../ui/language.js";
import { effortRailMarkup, LEVEL_LABELS } from "./model-picker.js";
import { modelLabel, PROGRAMS, sourceLogo } from "./model-sources.js";

export const RECENT = "recent";
export const groupName = (source) => (source.program ? ui("本机程序") : ui("API 供应商"));
export const levelLabel = (value) => LEVEL_LABELS[value] || ui("自动");

export function sourceRows(sources, key) {
  const rows = [{ key: RECENT, name: ui("最近用过") }, ...sources];
  return rows
    .map((source, index) => {
      const active = source.key === key;
      const group =
        index && (index === 1 || (!source.program && rows[index - 1].program))
          ? `<div role="presentation" class="model-source-group">${groupName(source)}</div>`
          : "";
      const missing = source.status === "not_installed";
      const warning = ["not_logged_in", "timeout", "outdated", "error"].includes(source.status);
      const label = warning
        ? statusTitle(source)
        : missing
          ? [source.name, ui("未安装")].join(" · ")
          : source.name;
      return `${group}<button type="button" class="model-source${missing ? " is-missing" : ""}" role="option" aria-selected="${active}" tabindex="${active ? 0 : -1}" data-source="${esc(source.key)}" data-view-key="${esc(source.key)}" aria-label="${esc(label)}" title="${esc(label)}">
      ${index ? sourceLogo(source, 15) : icon("history")}<span class="model-source-name">${esc(source.name)}</span>
      ${missing || warning ? '<span class="model-source-dot"></span>' : ""}
    </button>`;
    })
    .join("");
}

export function inheritRow(inherit, sources) {
  const { source, name, level } = modelLabel(sources, inherit);
  const actual = [name, LEVEL_LABELS[level]].filter(Boolean).join(" ");
  const label = esc([inherit.label, actual, source?.name].filter(Boolean).join(" · "));
  return `<button type="button" class="model-inherit" aria-pressed="${inherit.selected}" aria-label="${label}" title="${label}">
    ${icon("undo")}<span>${esc(inherit.label)}</span>
    ${source ? sourceLogo(source, 13, name) : ""}<small>${esc(actual)}</small>
    ${inherit.selected ? icon("check") : ""}</button>`;
}

export function effortContent(levels, level, chosen) {
  const effort = ui("推理强度");
  const reset = ui("恢复默认");
  // Off can be the composer's connection default without being a selectable stop.
  const unselected = level === "off" && !levels.includes(level);
  return `<div class="model-effort-label">${effort}
    <span class="effort-level-name">${esc(levelLabel(level))}</span>
    ${chosen ? `<button type="button" data-effort-reset aria-label="${reset}" title="${reset}">${icon("rotate-ccw")}</button>` : `<small>${ui("默认")}</small>`}
  </div>${effortRailMarkup({ levels, level, effort, levelLabel, esc, unselected })}`;
}

export function statusTitle(source) {
  const { name, status } = source;
  switch (status) {
    case "not_logged_in":
      return ui`${name} 还没登录`;
    case "not_installed":
      return ui`没有找到 ${name}`;
    case "outdated":
      return ui`${name} 需要更新`;
    case "timeout":
      return ui`${name} 检测超时`;
    case "unknown":
      return ui("正在检测…");
    default:
      return ui`${name} 检测失败`;
  }
}

export function programState(source) {
  const { program, status, refreshing } = source;
  const info = PROGRAMS[program];
  const install = status === "not_installed" || status === "outdated";
  const login = status === "not_logged_in";
  const hint = login
    ? ui`在终端运行 ${info.login}`
    : install && program === "antigravity"
      ? ui("需要 agy 1.5.1 或更高版本")
      : "";
  const primary = login
    ? `<button type="button" class="is-primary" data-program-login>${ui("打开终端登录")}</button>`
    : install
      ? `<a href="${info.install}" target="_blank" rel="noopener noreferrer" class="is-primary">${ui("查看安装方法")}</a>`
      : "";
  const spinner = '<formicand-spinner class="ui-spinner" aria-hidden="true"></formicand-spinner>';
  return `${status === "unknown" ? spinner : sourceLogo(source, 26)}
    <strong>${esc(statusTitle(source))}</strong>${hint ? `<span>${esc(hint)}</span>` : ""}
    ${status === "unknown" ? "" : `<div class="model-program-actions">${primary}<button type="button" data-program-refresh aria-disabled="${refreshing}">${refreshing ? spinner + ui("检测中") : ui("重新检测")}</button></div>`}`;
}

function quotaGroup(name) {
  if (name === "Gemini Models") return "Gemini";
  if (name === "Claude and GPT models") return ui("Claude 和 GPT");
  return name;
}

export function quotaSummary(limits = []) {
  return limits
    .filter(({ usedPercent }) => Number.isFinite(usedPercent))
    .map(({ group, name, usedPercent, windowMinutes, resetsAt }) => {
      const period = windowMinutes === 10080 ? ui("每周额度") : windowMinutes === 300 ? ui("5 小时额度") : "";
      const prefix = quotaGroup(group);
      const label = [prefix, name, period].filter(Boolean).join(" · ") || ui("额度");
      const caption =
        prefix && period && language === "en"
          ? prefix + (windowMinutes === 300 ? " · 5 hours" : " · Weekly")
          : label;
      const percent = Math.min(100, Math.max(0, Math.round(usedPercent * 10) / 10));
      return { label, caption, percent, resetsAt, windowMinutes, warning: usedPercent > 80 };
    });
}

export function quotaRows(limits = [], group) {
  const groups = Map.groupBy(limits, (row) => row.group);
  groups.delete(undefined);
  const visible = groups.size > 1 ? (groups.get(group) ?? []).slice(0, 2) : limits;
  const rows = quotaSummary(visible)
    .map(({ label, caption, percent, warning }) => {
      return `<div class="model-quota"><span title="${esc(label)}">${esc(caption)}</span>
      <span role="meter" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" class="model-quota-track${warning ? " is-warning" : ""}"><span style="width:${percent}%"></span></span>
      <span>${ui`已用 ${percent}%`}</span></div>`;
    })
    .join("");
  // Keep the first model in place when one group only reports a single window.
  const pad = visible.length === 1 && [...groups.values()].some((windows) => windows.length > 1);
  return pad ? rows + '<div class="model-quota" aria-hidden="true"></div>' : rows;
}
