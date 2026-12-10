import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml } from "../ui/html.js";

/**
 * Everything on a card came from the brain: control, direction and invisible
 * characters are shown as escapes, so a name cannot read as another or hide
 * part of a command.
 */
export function printable(text) {
  return String(text).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu,
    (character) => {
      if (character === "\n") return "\\n";
      const point = character.codePointAt(0);
      return point > 0xffff ? `\\u{${point.toString(16)}}` : `\\u${point.toString(16).padStart(4, "0")}`;
    }
  );
}
const esc = (value) => escapeHtml(printable(value));

function pairs(heading, values) {
  const entries = Object.entries(values ?? {});
  if (!entries.length) return "";
  return `<dt>${esc(heading)}</dt><dd><code>${entries.map(([name, value]) => `${esc(name)}=${esc(value)}`).join("<br>")}</code></dd>`;
}

function mcpDetail(config) {
  if (typeof config?.url === "string")
    return `<dl class="pa-proposal-facts"><dt>${ui("连接网址")}</dt><dd><code>${esc(config.url)}</code></dd>${pairs(ui("请求头"), config.headers)}${config.oauth ? `<dt>OAuth</dt><dd><code>${esc(JSON.stringify(config.oauth, null, 1))}</code></dd>` : ""}</dl>`;
  const command = [config.command, ...(config.args ?? [])]
    .map((part) => (/\s/.test(part) || part === "" ? JSON.stringify(part) : part))
    .join(" ");
  return `<dl class="pa-proposal-facts"><dt>${ui("每次大脑启动都会在本机运行")}</dt><dd><code>${esc(command)}</code></dd>${config.cwd ? `<dt>${ui("运行目录")}</dt><dd><code>${esc(config.cwd)}</code></dd>` : ""}${pairs(ui("环境变量"), config.env)}</dl>`;
}

function title(proposal) {
  if (proposal.kind === "install_skill") return ui("安装技能");
  if (proposal.kind === "remove_skill") return ui`移除技能 ${esc(proposal.name)}`;
  if (proposal.kind === "add_mcp_server")
    return proposal.replaces
      ? ui`替换 MCP 服务 ${esc(proposal.name)}`
      : ui`接入 MCP 服务 ${esc(proposal.name)}`;
  return ui`移除 MCP 服务 ${esc(proposal.name)}`;
}

function detail(proposal) {
  if (proposal.kind === "install_skill")
    return `${proposal.skills
      .map(
        (skill) =>
          `<div class="pa-proposal-skill"><strong>${esc(skill.name)}</strong>${skill.replaces ? `<span class="settings-chip is-warn">${ui("替换已装的同名技能")}</span>` : ""}<p>${esc(skill.description)}</p><dl class="pa-proposal-facts"><dt>${ui("文件")}</dt><dd>${esc(skill.files.join("、"))}${skill.moreFiles ? esc(ui`，另有 ${skill.moreFiles} 个`) : ""}</dd>${skill.scripts.length ? `<dt>${ui("大脑可能运行的脚本")}</dt><dd>${esc(skill.scripts.join("、"))}</dd>` : ""}</dl></div>`
      )
      .join("")}<p class="pa-proposal-source">${ui("来源")} <code>${esc(proposal.folder)}</code></p>`;
  if (proposal.kind === "remove_skill") return `<p>${esc(proposal.description)}</p>`;
  if (proposal.kind === "add_mcp_server")
    return `${mcpDetail(proposal.config)}${proposal.secrets
      .map(
        (label) =>
          `<label class="settings-field pa-proposal-secret">${esc(label)}<input type="password" autocomplete="off" data-pa-secret="${escapeHtml(label)}" aria-label="${esc(label)}"></label>`
      )
      .join("")}`;
  return `${proposal.config ? mcpDetail(proposal.config) : ""}<p class="pa-proposal-warn">${ui("它的密钥也会一起删除")}</p>`;
}

/**
 * A proposal as the owner sees it: written by the program from what the
 * Agent checked, so it shows what approving would do.
 */
export function proposalMarkup(proposal, { busy = false, error = "" } = {}) {
  const id = escapeHtml(proposal.id);
  const off = busy ? " disabled" : "";
  return `<form class="pa-proposal" data-pa-proposal="${id}" data-view-key="pa-proposal:${id}" aria-label="${escapeHtml(ui("待审批的申请"))}"><header class="pa-proposal-head"><span class="pa-proposal-chip">${icon("shield-check")}${ui("待审批")}</span><strong>${title(proposal)}</strong><span class="pa-proposal-id">#${id}</span></header><div class="pa-proposal-body">${detail(proposal)}</div><footer class="pa-proposal-actions"><p class="dialog-error" data-pa-proposal-error role="alert">${escapeHtml(error)}</p><button type="button" class="app-button is-secondary" data-pa-answer="decline"${off}>${ui("拒绝")}</button><button type="button" class="app-button is-primary" data-pa-answer="approve"${off}${busy ? ' aria-busy="true"' : ""}>${icon("check")}${ui("批准")}</button></footer></form>`;
}

/** The secrets an approval carries, or the first one left empty. */
export function proposalSecrets(card, proposal) {
  if (proposal.kind !== "add_mcp_server" || !proposal.secrets.length) return {};
  const values = {};
  for (const label of proposal.secrets) {
    const value = card.querySelector(`[data-pa-secret="${CSS.escape(label)}"]`)?.value.trim() ?? "";
    if (!value) return { missing: label };
    values[label] = value;
  }
  return { values };
}
