import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { agentModelRow, DEFAULT_TOOLS, LOCAL_TOOLS, runLabel } from "./agent-model-view.js";
import { agentAvatar, ROLE_NAMES } from "../agent-names.js";

const PERMISSION_LABEL = { write: "可写", read: "只读" };

export const agentLabel = (agent) => (agent.builtin ? ROLE_NAMES[agent.name] : agent.name);

export const agentMark = (agent, size = "") => {
  const name = agent?.name || "?";
  return `<span class="agent-portrait ${size}">${agentAvatar(name)}</span>`;
};

/** An icon-only action in the Agent detail; its name is its label and tooltip. */
const detailAction = (data, glyph, label, danger = false) =>
  `<button class="settings-icon-button detail-action${danger ? " is-danger" : ""}" type="button" ${data} aria-label="${esc(label)}" title="${esc(label)}">${icon(glyph)}</button>`;

/** Local programs always bring their own file and shell tools. The remaining choices are Formicand tools. */
export function agentAccessMarkup({ draft, locked, options, model }) {
  if (draft.builtin && draft.name === "main") return "";
  const fixed = locked || draft.builtin;
  const local = model.source?.program;
  const tools =
    draft.builtin && local
      ? (draft.localTools ?? LOCAL_TOOLS)
      : (draft.tools ?? DEFAULT_TOOLS[draft.permission]);
  const allowed = new Set(options?.tools[draft.permission] ?? []);
  const choices = local ? LOCAL_TOOLS : draft.builtin ? tools : (options?.tools.write ?? []);
  const permission = model.permission;
  const runtime = local
    ? `<label class="agent-run-choice">${icon("shield-check")}
    <select aria-label="${ui("运行权限")}" data-agent-run-permission${locked ? " disabled" : ""}>
      ${permission ? "" : `<option value="" selected disabled>${runLabel()}</option>`}
      ${["auto", "full"].map((value) => `<option value="${value}"${value === permission ? " selected" : ""}>${runLabel(value)}</option>`).join("")}
    </select>${icon("chevron-down")}</label>`
    : "";
  return ui`<div class="mcp-field">
          <span class="mcp-field-label">权限</span><span></span>
          <div class="agent-access">
            <div class="agent-permissions" role="radiogroup" aria-label="权限">
              ${["write", "read"]
                .map(
                  (permission) =>
                    `<label class="agent-permission"><input type="radio" name="agent-permission" value="${permission}" data-agent-permission${draft.permission === permission ? " checked" : ""}${fixed ? " disabled" : ""}>${icon(permission === "write" ? "pencil" : "eye")}<span>${esc(ui(PERMISSION_LABEL[permission]))}</span></label>`
                )
                .join("")}
            </div>${runtime}
          </div>
        </div>
        <div class="mcp-field">
          <span class="mcp-field-label">工具</span><span></span>
          ${local ? `<p class="agent-tools-text">${esc(ui`读写文件和运行命令用 ${model.source.name} 自带的工具，另外可以加：`)}</p>` : ""}
          <div class="agent-tools" data-agent-tools="${local ? "local" : "api"}">
            ${choices
              .map((tool) => {
                const off = !allowed.has(tool);
                return `<label class="agent-tool${off ? " is-off" : ""}" data-view-key="${esc(tool)}"><input type="checkbox" value="${esc(tool)}" data-agent-tool${tools.includes(tool) && !off ? " checked" : ""}${off || locked || (draft.builtin && !local) ? " disabled" : ""}>${icon(off ? "ban" : "check")}<span>${esc(tool)}</span></label>`;
              })
              .join("")}
          </div>
        </div>`;
}

function chips(list, kind, disabled) {
  return list
    .map(
      (name) =>
        `<span class="agent-chip">${icon(kind === "skill" ? "book-open" : "plug")}<span>${esc(name)}</span>${disabled ? "" : `<button type="button" data-agent-remove-${kind}="${esc(name)}" aria-label="${esc(ui`移除 ${name}`)}">${icon("close")}</button>`}</span>`
    )
    .join("");
}

/** The 添加 button: a native select under a chip-shaped label, so keyboard and screen readers keep the list. */
function addButton(kind, label, choices) {
  const empty = !choices;
  return `<label class="agent-add"${empty ? ` title="${esc(ui("没有可添加的了"))}"` : ""}>${icon("plus")}<span>${esc(ui("添加"))}</span><select data-agent-add-${kind} aria-label="${esc(label)}"${empty ? " disabled" : ""}><option value="">${esc(ui("添加"))}</option>${choices}</select></label>`;
}

export function agentEditorMarkup({
  agent,
  draft,
  locked,
  options: availableOptions,
  inheritHint,
  model,
  modelHint
}) {
  const main = draft.builtin && draft.name === "main";
  const options = availableOptions ?? { tools: { write: [], read: [] }, skills: [], mcp: [] };
  const skillChoices = options.skills.filter((name) => !(draft.skills ?? []).includes(name));
  const mcpList = draft.mcp === "all" ? [] : (draft.mcp ?? []);
  const mcpChoices = options.mcp.filter((server) => !mcpList.includes(server.name));
  const disabled = locked ? " disabled" : "";
  const hint = (field) => {
    const text = inheritHint(field);
    return text ? `<small>${esc(text)}</small>` : "<span></span>";
  };
  const skillField = ui`<div class="mcp-field">
          <span class="mcp-field-label">技能</span>${hint("skills")}
          <div class="agent-pick">
          <div class="settings-segmented" role="radiogroup" aria-label="技能" data-agent-skill-mode>
            <button type="button" role="radio" data-agent-skill-mode-value="all" aria-checked="${!draft.skills}"${disabled}>全部</button>
            <button type="button" role="radio" data-agent-skill-mode-value="some" aria-checked="${Boolean(draft.skills)}"${disabled}>指定</button>
          </div>
          ${
            draft.skills
              ? `<div class="agent-chips">${chips(draft.skills, "skill", locked)}${locked ? "" : addButton("skill", ui("添加技能"), skillChoices.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join(""))}</div>`
              : ""
          }
          </div>
        </div>`;
  const mcpChips = `<div class="agent-chips">${chips(mcpList, "mcp", locked)}${locked ? "" : addButton("mcp", ui("添加 MCP 服务"), mcpChoices.map((server) => `<option value="${esc(server.name)}">${esc(server.name)}${server.enabled ? "" : esc(ui("（已停用）"))}</option>`).join(""))}</div>`;
  const mcpField = main
    ? ui`<div class="mcp-field">
          <span class="mcp-field-label">MCP</span>${hint("mcp")}
          <div class="agent-pick">
          <div class="settings-segmented" role="radiogroup" aria-label="MCP 服务" data-agent-mcp-mode>
            <button type="button" role="radio" data-agent-mcp-mode-value="all" aria-checked="${draft.mcp === "all"}"${disabled}>全部</button>
            <button type="button" role="radio" data-agent-mcp-mode-value="some" aria-checked="${draft.mcp !== "all"}"${disabled}>指定</button>
          </div>
          ${draft.mcp === "all" ? "" : mcpChips}
          </div>
        </div>`
    : ui`<div class="mcp-field">
          <span class="mcp-field-label">MCP</span>${draft.builtin ? hint("mcp") : "<span></span>"}
          ${mcpChips}
        </div>`;
  const identity = draft.builtin
    ? ""
    : ui`<div class="mcp-field agent-definition">
          <label for="agent-name">名称</label><span></span>
          <input id="agent-name" data-agent-field="name" value="${esc(draft.name)}" autocomplete="off" spellcheck="false"${disabled}>
        </div>
        <div class="mcp-field agent-definition">
          <label for="agent-description">给 Maestro 的使用说明</label><span></span>
          <textarea id="agent-description" data-agent-field="description" rows="1"${disabled}>${esc(draft.description)}</textarea>
        </div>`;
  return ui`<form class="agent-form${agent ? " is-existing" : ""}${draft.builtin ? " is-builtin" : ""}" data-agent-form>
        <h3 class="settings-group-title agent-resources">权限与资源</h3>
        ${identity}
        ${agentModelRow(model, { locked, hint: modelHint })}
        ${main ? "" : `<div class="agent-definition agent-access-fields">${agentAccessMarkup({ draft, locked, options, model })}</div>`}
        ${skillField}
        ${mcpField}
    <div class="mcp-field agent-instruction">
      <label for="agent-prompt">附加提示词</label>${draft.builtin ? hint("prompt") : "<span></span>"}
      <textarea id="agent-prompt" class="agent-prompt" data-agent-field="prompt" rows="4" placeholder="${esc(draft.builtin ? ui("接在内置提示词之后，例如：提交信息用中文写；改动前先跑一遍现有测试。") : "")}"${disabled}>${esc(draft.prompt)}</textarea>
    </div>
    ${
      locked
        ? ""
        : ui`<div class="agent-form-foot">
      <button class="app-button is-secondary" type="button" data-agent-cancel>取消</button>
      <button class="app-button is-primary" type="submit" data-agent-save>保存</button>
    </div>`
    }
  </form>`;
}

export function agentDetailHeader({ agent, draft, scope, project, locked }) {
  const source = agent?.source ?? scope;
  const sourceLabel =
    source === "builtin"
      ? ui("内置")
      : source === "project"
        ? ui`项目 · ${project?.projectName ?? ""}`
        : ui("全局");
  const sourceIcon = source === "project" ? "folder" : "globe";
  const canToggle = agent && !agent.builtin && !locked;
  const description = draft?.builtin
    ? draft.name === "executor"
      ? ui("在独立目录里写代码并验证。")
      : ui(draft.description || "")
    : draft?.description;
  const location = agent?.builtin
    ? ""
    : agent?.displayPath
      ? `<span class="agent-path" title="${esc(agent.path)}">${esc(agent.displayPath)}</span>`
      : `<span class="skill-tag has-icon">${icon(sourceIcon)}${esc(sourceLabel)}</span>`;
  const head = ui`<div class="skill-detail-head${agent?.builtin ? " is-builtin" : ""}">
        ${agentMark(agent ? { ...agent, definition: draft } : { source: scope, name: draft.name || "?" }, "is-large")}
        <span class="skill-detail-title"><h2>${esc(agent ? agentLabel(agent) : ui("新建 Agent"))}</h2>${agent && description ? `<span class="agent-summary" title="${esc(description)}">${esc(description)}</span>` : ""}${location}</span>
        <span class="settings-group-spacer"></span>
        ${canToggle ? `<button type="button" class="ui-switch" role="switch" data-agent-enabled aria-checked="${agent.definition.enabled !== false}" aria-label="${esc(ui("启用"))}"></button>` : ""}
        ${agent?.builtin && scope === "project" ? `<button class="app-button is-secondary" type="button" data-agent-reset><span>${ui("全部跟随全局")}</span></button>` : ""}
        ${agent?.definition && agent.name !== "main" && !(agent.builtin && scope === "project") ? detailAction("data-agent-copy", "copy", ui("复制")) : ""}
        ${agent && agent.source === scope && agent.source !== "builtin" ? detailAction("data-agent-delete", "trash", ui("删除"), true) : ""}
      </div>`;
  // The model row has live, actionable program diagnostics, including after a draft changes model.
  const problems = agent?.problems.filter((message) => message !== agent.localProblem);
  const notes = [
    agent?.error
      ? `<p class="skill-warning">${icon("triangle-alert")}<span>${esc(ui`定义有误：${agent.error}`)}</span></p>`
      : "",
    problems?.length
      ? `<p class="skill-warning">${icon("triangle-alert")}<span>${esc(ui`引用失效：${problems.join("；")}`)}</span></p>`
      : "",
    agent?.shadowedBy
      ? `<p class="skill-warning">${icon("info")}<span>${esc(ui`此项目用的是项目里的同名 Agent：${agent.shadowedBy}`)}</span></p>`
      : "",
    agent && agent.source === "global" && scope === "project"
      ? `<p class="agent-hint">${esc(ui("全局 Agent 在「全局」页编辑"))}</p>`
      : ""
  ].join("");
  return head + notes;
}
