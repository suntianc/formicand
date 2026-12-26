import { ROLE_NAMES } from "../agent-names.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { LEVEL_LABELS } from "./model-picker.js";
import { createModelPopover } from "./model-popover.js";
import { apiSources, findModel, modelEffort, modelLabel, PROGRAMS, sourceLogo } from "./model-sources.js";

const target = { scope: "global" };
const agentsPath = "/api/agents?scope=global";
const roles = [
  ["main", ROLE_NAMES.main, ui("主对话，拆解和派活，只能用 API 供应商")],
  ["executor", ROLE_NAMES.executor, ui("写代码")],
  ["reviewer", ROLE_NAMES.reviewer, ui("审查改动")],
  ["utility", ui("辅助模型"), ui("标题、润色和换窗摘要，只能用 API 供应商")]
];
const isCustom = (key) => key.startsWith("global:");
const roleOf = (data, name) => data.modelRoles?.roles?.find((role) => role.role === name);
const definitions = (data) =>
  new Map(
    (data.agents ?? [])
      .filter((agent) => agent.source === "global" && agent.definition && !agent.readonly)
      .map((agent) => [`global:${agent.name}`, agent.definition])
  );

function customChoice(definition) {
  return { profileId: definition.profile, model: definition.model, thinkingLevel: definition.thinking };
}

/** Change only the binding. Both Agent endpoints replace the whole record. */
async function persist(request, key, choice) {
  const { profileId, model, thinkingLevel } = choice;
  if (key === "utility") {
    const saved = await request("POST", { profileId: profileId ?? "" }, "/api/model-settings/utility");
    if ((profileId ?? null) !== saved.utilityModel) throw new Error(ui("保存未完成"));
    return { profileId: saved.utilityModel };
  }
  if (isCustom(key)) {
    const latest = definitions(await request("GET", undefined, agentsPath)).get(key);
    if (!latest) throw new Error(ui("Agent 不存在或已变化，请刷新后重试"));
    const definition = { ...latest, profile: profileId, model, thinking: thinkingLevel };
    const saved = await request(
      "POST",
      { target, definition, previousName: latest.name },
      "/api/agents/save"
    );
    return customChoice(saved.definition);
  }
  const role = roleOf(await request("GET"), key);
  if (!role) throw new Error(ui("模型设置无法读取"));
  const settings = { ...role.host, profileId, thinkingLevel };
  const saved = await request("POST", { target, name: key, settings }, "/api/agents/builtin");
  if (saved.name !== key) throw new Error(ui("保存未完成"));
  return { profileId, thinkingLevel };
}

export function createModelDefaults({
  detail,
  request,
  identity,
  programs,
  recent,
  manageAgents,
  showToast,
  onSaved,
  visible
}) {
  let snapshot;
  let api = [];
  let agents;
  let agentError;
  let agentRead = 0;
  let revision = 0;
  let active;
  let picker;
  let pending = new Map();
  const saved = new Map();
  const binding = (key) => pending.get(key)?.choice ?? saved.get(key) ?? {};

  function setProviders(providers) {
    api = apiSources({
      providers: providers.filter(({ enabled, configured }) => enabled === true && configured === true)
    });
  }
  function accept(data, before) {
    snapshot = data;
    if (before !== revision) return;
    for (const [key] of roles) {
      const choice = key === "utility" ? { profileId: data.utilityModel } : roleOf(data, key)?.host;
      saved.set(key, choice ?? {});
    }
  }
  async function refreshAgents() {
    const read = ++agentRead;
    try {
      const data = await request("GET", undefined, agentsPath);
      if (read !== agentRead) return;
      agentError = "";
      agents = definitions(data);
      for (const [key, definition] of agents) saved.set(key, customChoice(definition));
    } catch (error) {
      if (read !== agentRead) return;
      agentError = error.message || ui("Agent 列表读取失败");
    }
    render();
  }

  function inherited(key) {
    const { profileId, model } = binding(key);
    const selected = !profileId && !model;
    if (key === "utility") return { label: ui("跟随会话模型"), selected };
    const main = binding("main");
    const first = api[0]?.models[0];
    const connection = snapshot.configured && !snapshot.providers?.length ? snapshot.model : undefined;
    if (key === "main")
      return {
        label: connection || ui("第一个可用模型"),
        selected,
        profileId: first?.profileId,
        model: first?.id
      };
    const role = isCustom(key) ? (agents.get(key)?.permission === "read" ? "reviewer" : "executor") : "main";
    const parent = binding(role);
    return {
      label: ui`沿用 ${ROLE_NAMES[role]}`,
      selected,
      profileId: parent.profileId || main.profileId || first?.profileId,
      model: connection,
      thinkingLevel: parent.thinkingLevel ?? (!parent.profileId ? main.thinkingLevel : undefined)
    };
  }

  function pickerState() {
    const key = active;
    const choice = binding(key);
    const inherit = inherited(key);
    const local = key !== "main" && key !== "utility";
    const sources = local ? [...programs.current(), ...api] : api;
    return {
      sources,
      inherit,
      selection: { ...choice, inheritsEffort: !choice.thinkingLevel },
      defaultModel: findModel(sources, {
        profileId: binding("main").profileId ?? api[0]?.models[0]?.profileId
      }),
      allowOff: true,
      effort: key !== "utility",
      rememberOnSave: true
    };
  }

  function row(key, label, note, sources) {
    const choice = binding(key);
    const inherit = inherited(key);
    const display = modelLabel(sources, choice);
    // Keep the saved identity even after a model is hidden or a program is disabled.
    const program = Object.keys(PROGRAMS).find((id) => choice.profileId?.startsWith(`local:${id}#`));
    const known =
      program &&
      programs
        .list()
        .find((item) => item.program === program)
        ?.models?.find((model) => model.profileId === choice.profileId);
    const source = display.source ?? (program ? { program, ...PROGRAMS[program] } : undefined);
    const name = inherit.selected ? inherit.label : known?.name || display.name;
    const level =
      key !== "utility" &&
      (inherit.selected ? choice.thinkingLevel : (display.level ?? known?.defaultEffort));
    const title = [name, LEVEL_LABELS[level], !inherit.selected && source?.name].filter(Boolean).join(" · ");
    const disabled =
      !isCustom(key) &&
      ((key !== "utility" && !roleOf(snapshot, key)) ||
        ((snapshot.managedByEnvironment || !snapshot.providers?.length) &&
          (key === "main" || key === "utility")));
    const open = active === key && picker?.isOpen;
    return `<div class="model-default-setting" data-view-key="${esc(key)}">
      <div class="model-setting-label"><span>${esc(label)}</span><small title="${esc(note)}">${esc(note)}</small></div>
      <button type="button" class="provider-default${inherit.selected ? " is-inherited" : ""}" data-role-model="${esc(key)}"
        aria-label="${esc(label + " · " + title)}" title="${esc(title)}" aria-haspopup="dialog" aria-expanded="${!!open}" aria-controls="default-model-menu"${disabled ? " disabled" : ""}>
        ${source && !inherit.selected ? sourceLogo(source, 16, choice.model || name) : ""}<span>${esc(name)}</span>
        ${level ? `<small>${esc(LEVEL_LABELS[level])}</small>` : ""}${icon("chevron-down")}
      </button>
    </div>`;
  }

  function render(updatePicker = true) {
    if (!visible() || !snapshot) return;
    if (active && isCustom(active) && !agents?.has(active)) picker.close(false);
    const sources = [...programs.current(), ...api];
    const custom = agents
      ? [...agents]
          .map(([key, definition]) => row(key, definition.name, definition.description, sources))
          .join("")
      : "";
    const status = agentError
      ? `<p class="model-list-message" role="alert">${esc(agentError)} <button type="button" class="settings-link" data-retry-agents>${ui("重试")}</button></p>`
      : !agents
        ? '<formicand-spinner class="ui-spinner"></formicand-spinner>'
        : !agents.size
          ? `<p class="model-list-message">${ui("还没有自定义 Agent")}</p>`
          : "";
    reconcileMarkup(
      detail,
      `<div class="provider-defaults" data-view-key="defaults">
      <h2>${ui("默认模型")}</h2>
      ${roles.map(([key, name, note]) => row(key, name, note, sources)).join("")}
      <div class="model-agent-heading"><h3>${ui("自定义 Agent")}</h3>
      <button type="button" data-manage-agents>${ui("在 Agent 页管理")}${icon("chevron-right")}</button></div>
      ${custom}${status}
    </div>`
    );
    if (updatePicker) picker?.render();
  }

  // Serialize changes to each binding, coalescing slider moves. A later choice
  // stays visible while its predecessor completes, even across a section change.
  async function save(key, change) {
    const backend = identity();
    const queue = pending;
    const sending = queue.has(key);
    queue.set(key, change);
    // The popover renders the new choice when this event returns.
    render(false);
    if (sending) return;
    while (queue.has(key)) {
      const next = queue.get(key);
      try {
        const result = await persist(request, key, next.choice);
        if (queue !== pending || backend !== identity()) return;
        if (isCustom(key)) agentRead++;
        else revision++;
        saved.set(key, result);
        if (next.entry && key !== "utility" && queue.get(key) === next) {
          const level = modelEffort(next.entry, result.thinkingLevel);
          recent.remember(next.entry, level === "off" && !result.thinkingLevel ? null : level);
        }
        if (key === "main") onSaved?.();
      } catch (error) {
        if (queue !== pending || backend !== identity()) return;
        showToast(error.message || ui("保存未完成"));
      }
      if (queue.get(key) === next) queue.delete(key);
      render();
    }
  }

  function toggle(button) {
    picker ??= createModelPopover({
      id: "default-model-menu",
      programs,
      recent,
      view: pickerState,
      onClose() {
        active = undefined;
      },
      choose({ entry, thinkingLevel, levelOnly, inherited }) {
        const choice = levelOnly
          ? { ...binding(active) }
          : {
              profileId: entry?.profileId,
              model: isCustom(active) && !entry?.source.program ? entry?.id : undefined
            };
        choice.thinkingLevel = thinkingLevel ?? undefined;
        void save(active, { choice, entry: inherited ? undefined : entry });
      }
    });
    if (active === button.dataset.roleModel && picker.isOpen) return picker.close();
    picker.close(false);
    active = button.dataset.roleModel;
    picker.toggle(button, { align: "end", gap: 6 });
  }

  detail.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229 || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
    const button = event.target.closest("[data-role-model]");
    if (!button) return;
    event.preventDefault();
    toggle(button);
  });
  detail.addEventListener("click", (event) => {
    const button = event.target.closest("[data-role-model]");
    if (button) toggle(button);
    if (event.target.closest("[data-retry-agents]")) void refreshAgents();
    if (event.target.closest("[data-manage-agents]")) manageAgents();
  });

  return {
    accept,
    setProviders,
    refreshAgents,
    render,
    revision: () => revision,
    close: () => picker?.close(false),
    reset() {
      picker?.close(false);
      pending = new Map();
      saved.clear();
      agents = snapshot = agentError = undefined;
      api = [];
      revision++;
      agentRead++;
    }
  };
}
