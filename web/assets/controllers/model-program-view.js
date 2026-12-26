import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { language, ui } from "../ui/language.js";
import { LEVEL_LABELS } from "./model-picker.js";
import { quotaSummary, statusTitle } from "./model-popover-view.js";
import { modelLogo, PROGRAMS, sourceLogo } from "./model-sources.js";

const spinner = '<formicand-spinner class="ui-spinner" aria-hidden="true"></formicand-spinner>';
// Short labels adapted from T3 Code's codexPlanLabel (CodexProvider.ts, MIT).
const codexPlans = new Map([
  ["free", "Free"],
  ["go", "Go"],
  ["plus", "Plus"],
  ["pro", "Pro 200"],
  ["prolite", "Pro 100"],
  ["promax", "Pro 500"],
  ["self_serve_business_prolite", "Business Premium"],
  ["team", "Business"],
  ["self_serve_business_usage_based", "Business"],
  ["business", "Business"],
  ["ent26", "Enterprise"],
  ["enterprise_cbp_automation", "Enterprise"],
  ["enterprise_cbp_usage_based", "Enterprise"],
  ["enterprise", "Enterprise"],
  ["edu", "Edu"],
  ["edu_plus", "Edu"],
  ["edu_pro", "Edu"]
]);
function plan(item) {
  if (item.program === "codex") return codexPlans.get(item.plan?.toLowerCase());
  return item.plan?.replace(/^[a-z]/, (first) => first.toUpperCase());
}
function subscription(item) {
  const label = plan(item);
  if (!label) return "";
  return ui`${item.program === "codex" ? "ChatGPT " + label : label} 订阅`;
}
const loginButton = `<button type="button" class="app-button is-primary" data-program-login>${ui("打开终端登录")}</button>`;
const installLink = (program) =>
  `<a class="app-button is-secondary" target="_blank" rel="noopener noreferrer" href="${PROGRAMS[program].install}">${ui("查看安装方法")}</a>`;

export function programRows(reports) {
  return Object.keys(PROGRAMS).map((program) => {
    const item = reports.find((entry) => entry.program === program);
    const status = item?.status ?? "error";
    return {
      ...item,
      program,
      status,
      name: PROGRAMS[program].name,
      ready: status === "ready" && item.loggedIn === true,
      enabled: item?.settings?.enabled ?? status !== "disabled"
    };
  });
}

function stateLabel(item) {
  if (!item.enabled) return ui("已停用");
  if (item.ready) return plan(item) || ui("可用");
  return (
    {
      not_installed: ui("未安装"),
      not_logged_in: ui("需要登录"),
      unknown: ui("检测中"),
      outdated: ui("需要更新"),
      timeout: ui("检测超时"),
      disabled: ui("检测中")
    }[item.status] || ui("检测失败")
  );
}

export function programDirectory(rows, selected) {
  return rows
    .map((item) => {
      const { program, name, status, ready, enabled } = item;
      const muted = !enabled || status === "not_installed";
      const indicator =
        item.refreshing && status === "unknown"
          ? spinner
          : muted
            ? ""
            : `<span class="provider-dot ${ready ? "is-ok" : "is-warn"}"></span>`;
      const state = stateLabel(item);
      // A ready program needs no words here; its page names the plan. The mark comes last so every row lines up.
      const label = `<span class="${enabled && ready ? "sr-only" : "provider-item-meta"}">${esc(state)}</span>`;
      return `<button type="button" class="provider-item${muted ? " is-muted" : ""}" data-view-key="${program}" data-program-id="${program}" aria-current="${selected === program}" title="${esc(name + " · " + state)}">
      ${sourceLogo(item, 18)}<span class="provider-item-name">${name}</span>${label}${indicator}
    </button>`;
    })
    .join("");
}

export function setupPrograms(rows) {
  return rows
    .map((item) => {
      const { program, name, ready, enabled, status } = item;
      const install = enabled && (status === "not_installed" || status === "outdated");
      const command = PROGRAMS[program].login.split(" ")[0];
      const text = !enabled
        ? ui("已停用")
        : ready
          ? [ui("已登录"), subscription(item)].filter(Boolean).join(" ")
          : status === "not_installed"
            ? ui`没有找到 ${command}`
            : statusTitle(item);
      const action = install
        ? installLink(program)
        : enabled && status === "not_logged_in"
          ? loginButton
          : "";
      const state = action
        ? ""
        : `<span class="setup-program-state">${ready && enabled ? '<span class="provider-dot is-ok"></span>' : status === "unknown" ? spinner : ""}${ready && enabled ? ui("可用") : icon("chevron-right")}</span>`;
      return `<div class="setup-program" data-view-key="${program}" data-setup-program="${program}">
      <button type="button" data-open-program="${program}">${sourceLogo(item, 22)}<span class="model-setting-label"><span>${name}</span><small>${esc(text)}</small></span>${state}</button>
      ${action}
    </div>`;
    })
    .join("");
}

function resetLabel({ windowMinutes, resetsAt }) {
  if (!resetsAt || !Number.isFinite(Date.parse(resetsAt))) return "";
  const time = new Date(resetsAt);
  const clock = time.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const weekly = windowMinutes === 10080;
  const day = weekly ? time.toLocaleDateString(language, { weekday: "short" }) : "";
  const label = [day, clock].filter(Boolean).join(" ");
  return `<time datetime="${esc(resetsAt)}" title="${esc(time.toLocaleString(language))}">${esc(ui`${label} 重置`)}</time>`;
}

function quotaMarkup(item) {
  const limits = quotaSummary(item.limits);
  if (!limits.length) return "";
  return `<div class="program-limits">${limits
    .map((limit) => {
      const { label, percent, warning } = limit;
      return `<div class="program-limit">
      <div><span>${esc(label)}</span>${resetLabel(limit)}</div>
      <strong>${ui`已用 ${percent}%`}</strong>
      <span class="model-quota-track${warning ? " is-warning" : ""}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-label="${esc(label)}"><span style="width:${percent}%"></span></span>
    </div>`;
    })
    .join("")}</div>`;
}

function statusBanner(item) {
  const { status, program, refreshing } = item;
  const login = status === "not_logged_in";
  const install = status === "not_installed" || status === "outdated";
  const hint = login
    ? ui`在终端运行 ${PROGRAMS[program].login}，Formicand 不接触你的账号`
    : install && program === "antigravity"
      ? ui("需要 agy 1.5.1 或更高版本")
      : "";
  const title = login ? ui("登录后才能使用") : statusTitle(item);
  return `<div class="program-banner${login ? " is-login" : ""}" role="status">${icon(login ? "key-round" : "circle-alert")}
    <div class="model-setting-label"><span>${esc(title)}</span>${hint ? `<small>${esc(hint)}</small>` : ""}</div>
    <button type="button" data-program-refresh class="app-button is-secondary"${refreshing ? " disabled" : ""}>${refreshing ? ui("检测中") : ui("重新检测")}</button>
    ${login ? loginButton : install ? installLink(program) : ""}
  </div>`;
}

function toggle(field, label, checked, disabled = false) {
  return `<button type="button" role="switch" class="ui-switch" aria-label="${esc(label)}" aria-checked="${checked}" data-program-setting="${field}"${disabled ? " disabled" : ""}></button>`;
}
function select(attribute, label, options, selected) {
  return `<label class="program-choice"><select ${attribute} aria-label="${esc(label)}" data-value="${esc(selected)}" data-menu-align="end">
    ${options.map(([id, text]) => `<option value="${id}"${id === selected ? " selected" : ""}>${esc(text)}</option>`).join("")}
    </select></label>`;
}
function modelRows({ program, models = [], settings = {} }) {
  return models
    .map((model) => {
      const { id, levels = [] } = model;
      const name = model.name || id;
      const hidden = settings.hiddenModels?.includes(id) ?? model.hidden;
      const preferred = settings.modelEfforts?.[id];
      const level = levels.includes(preferred) ? preferred : model.defaultEffort;
      const options = levels.map((value) => [value, LEVEL_LABELS[value]]);
      if (!level || preferred) options.unshift(["", ui("自动")]);
      const effort =
        levels.length > 1
          ? select(`data-program-effort="${esc(id)}"`, name + " · " + ui("默认强度"), options, level || "")
          : `<small>${esc(LEVEL_LABELS[levels[0]])}</small>`;
      return `<div class="program-model${hidden ? " is-muted" : ""}" data-view-key="${esc(id)}" data-program-model="${esc(id)}">
      ${modelLogo({ source: { program }, id, name }, 16)}<span title="${esc(id)}">${esc(name)}</span>${id === "default" && name !== ui("默认（推荐）") ? `<small>${ui("默认")}</small>` : ""}
      <div class="program-effort">${effort}</div>${toggle("visible", ui`显示 ${name}`, !hidden)}
    </div>`;
    })
    .join("");
}

function preferences(item, infoOpen) {
  const { name, settings } = item;
  const permission = ui("默认权限");
  const inherit = ui`沿用本机 ${name} 的技能和 MCP`;
  const entrypoint = ui("以 Formicand 标识运行");
  const options = [
    ["auto", ui("自动处理")],
    ["full", ui("完全访问")]
  ];
  const allowed = item.ready && Boolean(item.plan);
  return `<div class="program-preferences">
    <div>${permission}${select("data-program-permission", permission, options, settings.runPermission ?? "auto")}</div>
    <div>${esc(inherit)}${toggle("inheritUserConfig", inherit, settings.inheritUserConfig !== false)}</div>
    ${
      item.program === "claude"
        ? `<div class="program-entrypoint">
      <div class="model-setting-label"><span>${entrypoint}</span>
        <small>${allowed ? ui("可能少扣 5 小时额度，官方尚未确认") : ui("用 API Key 登录时不生效")}</small></div>
      <button type="button" class="settings-icon-button" data-entrypoint-info aria-label="${entrypoint} · ${ui("说明")}" aria-expanded="${infoOpen}" aria-controls="program-entrypoint-info">${icon("info")}</button>
      ${toggle("formicandEntrypoint", entrypoint, allowed && settings.formicandEntrypoint === true, !allowed)}
    </div>`
        : ""
    }
  </div>`;
}

export function programMarkup(item, { menuOpen, infoOpen }) {
  const { name, program, settings, status, ready, enabled, refreshing } = item;
  const details = [
    ready && (subscription(item) || (program === "claude" ? "API Key" : ui("已登录"))),
    item.version && ui`版本 ${item.version}`
  ]
    .filter(Boolean)
    .join("  ·  ");
  const detecting = status === "unknown" || (status === "disabled" && enabled);
  const path = settings?.executablePath || item.executablePath || ui("自动检测");
  const hasModels = ready && item.models?.length;
  return `<div data-view-key="${program}" class="program-detail" data-program="${program}">
    <div class="provider-head">
      ${sourceLogo(item, 36)}
      <div class="provider-head-text"><h2>${name}</h2><span class="provider-head-state">${esc(details || stateLabel(item))}</span></div>
      <span class="settings-row-spacer"></span>${refreshing && !detecting ? spinner : ""}
      ${toggle("enabled", ui`启用 ${name}`, enabled, !settings)}
      <button type="button" class="settings-icon-button" data-program-more aria-haspopup="menu" aria-expanded="${menuOpen}" aria-label="${name} · ${ui("更多操作")}">${icon("more")}</button>
    </div>
    ${
      !enabled
        ? ""
        : detecting
          ? `<p role="status" class="model-list-message">${spinner}${ui("正在检测…")}</p>`
          : `
    ${ready ? quotaMarkup(item) : statusBanner(item)}
    <div class="program-models${ready ? "" : " is-unavailable"}">
      <div class="program-model-head"><h3>${ui("模型")}</h3>${hasModels ? `<small>${ui("默认强度")}</small><small>${ui("显示 ").trim()}</small>` : ""}</div>
      ${hasModels ? modelRows(item) : `<p class="model-list-message">${status === "not_logged_in" ? ui("登录后显示你的账号能用的模型") : ui("没有可用模型")}</p>`}
    </div>
    ${ready && settings ? preferences(item, infoOpen) : ""}`
    }
    <div class="program-location"><span>${ui("程序位置")}</span>
      <button type="button" title="${esc(path)}" data-program-location aria-label="${ui("更换程序位置")} · ${esc(path)}"${settings ? "" : " disabled"}><span>${esc(path)}</span>${icon("folder-open")}</button>
    </div>
  </div>`;
}
