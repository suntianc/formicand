import { searchField, selectListRow } from "../ui/list-view.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createConfirm } from "../ui/confirm-dialog.js";
import { agentDetailHeader, agentEditorMarkup, agentLabel } from "./agent-settings-editor.js";
import { agentListMarkup } from "./agent-settings-list.js";
import { LEVEL_LABELS } from "./model-picker.js";
import { providerLogo } from "./model-provider-display.js";
import { createAgentModelMenu } from "./agent-model-menu.js";
import {
  createSettingsDirectory,
  pagerMarkup,
  projectBarMarkup,
  scopeQuery,
  scopeSwitchMarkup,
  scopeTarget,
  trustMarkup
} from "./settings-directory.js";

/**
 * Settings → Agent.
 *
 * Two scopes like Skills: the global list (the built-in Main, Executor and
 * Reviewer, then `~/.formicand/agents`) and one project's list (the built-ins
 * again, `.formicand/agents` once the user trusts that project, then the global
 * Agents that project can also use). The detail pane is the editor: what Main
 * reads to choose the Agent, its permission, model and effort, tools, skills,
 * MCP servers and extra prompt. A built-in keeps its name, description,
 * permission and tools; the rest is saved with the host's role settings, and
 * a project can override each field. A running work item keeps what it was
 * dispatched with, so an edit only affects later ones.
 */
const PAGE_SIZE = 10;
const NEW = "\0new";
const LEVELS = ["off", "low", "medium", "high", "xhigh", "max"];
const ROLE_SUMMARY = { main: "统筹与交付", executor: "执行与验证", reviewer: "独立审查" };

function agentDescription(agent) {
  const description = agent.definition?.description ?? "";
  return agent.builtin ? ui(description) : description;
}

/** What each built-in setting is called in "本项目单独设置了…". */
const FIELD_LABEL = {
  profileId: "模型",
  thinkingLevel: "推理强度",
  skills: "技能",
  mcp: "MCP",
  prompt: "附加提示词"
};
export function createAgentSettings({
  panel,
  api,
  identity = () => "",
  projects = () => [],
  onSection,
  showToast = () => {},
  onBuiltinSaved = () => {},
  askMain
}) {
  const view = {
    scope: "global",
    projectId: "",
    query: "",
    page: 1,
    selected: "",
    loading: false,
    error: "",
    data: { agents: [] },
    options: undefined,
    models: [],
    /** The definition being edited: a copy of the selected one, or a new draft. */
    draft: undefined,
    /** A definition handed over from a proposal in the conversation, opened once the list loads. */
    pending: undefined,
    saving: false
  };
  let requestSeq = 0;
  /** Whether the draft holds anything that is not saved yet, and so outlasts a reload of the list. */
  let touched = false;
  function dropDraft() {
    view.draft = undefined;
    touched = false;
  }
  let backend = identity();

  const confirm = createConfirm();
  const target = () => scopeTarget(view);
  const post = (path, json) => api(path, { method: "POST", json });

  panel.innerHTML = ui`<div class="skill-head">
      <h1 class="settings-page-title">Agent</h1>
      <button type="button" class="agent-directory-toggle" data-agent-directory aria-expanded="false" aria-controls="agent-catalog">${icon("chevrons-up-down")}<span>管理 Agent</span></button>
      ${scopeSwitchMarkup("agent", "global", "全局")}
      <span class="settings-group-spacer"></span>
      ${askMain ? `<button class="app-button is-secondary" type="button" data-agent-ask>${icon("sparkles")}<span>${ui("让 Maestro 帮我写")}</span></button>` : ""}
      <button class="app-button is-primary skill-add" type="button" data-agent-new>${icon("plus")}<span>新建</span></button>
    </div>
    <p class="agent-intro">定义子助手的权限与可访问范围</p>
    <div class="skill-body">
      <div class="skill-list-pane" id="agent-catalog">
        ${projectBarMarkup("agent", trustMarkup("agent"))}
        ${searchField("搜索 Agent", "data-agent-search")}
        <ul class="skill-list" data-agent-list aria-label="Agent 列表"></ul>
        ${pagerMarkup("agent")}
      </div>
      <div class="skill-detail agent-detail" data-agent-detail aria-live="polite"></div>
    </div>`;

  const $ = (selector) => panel.querySelector(selector);

  function showCatalog(open) {
    panel.classList.toggle("is-browsing", open);
    $("[data-agent-directory]").setAttribute("aria-expanded", String(open));
  }
  $("[data-agent-directory]").addEventListener("click", () => {
    showCatalog(!panel.classList.contains("is-browsing"));
  });

  /* ---------------------------------------------------------------- data */

  /** On another computer nothing chosen or typed on the last one applies, and no dialog asks about it. */
  function follow() {
    const now = identity();
    if (!now || now === backend) return;
    backend = now;
    confirm.close();
    Object.assign(view, { scope: "global", projectId: "", query: "", page: 1, selected: "" });
    Object.assign(view, { data: { agents: [] }, options: undefined, models: [] });
    view.pending = undefined;
    dropDraft();
    $("[data-agent-search]").value = "";
  }

  async function load() {
    follow();
    const seq = ++requestSeq;
    if (view.scope === "project" && !view.projectId) {
      view.data = { agents: [] };
      view.error = "";
      render();
      return;
    }
    view.loading = true;
    render();
    try {
      const [data, options, models] = await Promise.all([
        api(`/api/agents?${scopeQuery(view)}`),
        api(`/api/agents/options?${scopeQuery(view)}`),
        // eslint-disable-next-line no-restricted-syntax -- 模型列表读不到时只少了可选模型，编辑页仍可用「沿用」
        api("/api/models").catch(() => ({ providers: [] }))
      ]);
      if (seq !== requestSeq) return;
      view.data = data;
      view.options = options;
      view.models = (models.providers || []).flatMap((provider) =>
        provider.models.map((model) => ({
          provider,
          profile: model.profileId,
          model: model.id,
          name: model.name || model.id,
          levels: model.levels
        }))
      );
      view.error = "";
      if (view.pending) {
        view.selected = view.pending.key;
        const definition = view.pending.definition;
        view.draft = {
          ...definition,
          ...(definition.profile ? { profileId: definition.profile } : {}),
          mcp: [...(definition.mcp ?? [])]
        };
        view.pending = undefined;
        touched = true;
      } else if (view.selected !== NEW && !touched) dropDraft();
    } catch (error) {
      if (seq !== requestSeq) return;
      view.data = { agents: [] };
      view.error = error?.message || ui("Agent 列表读取失败");
    } finally {
      if (seq === requestSeq) {
        view.loading = false;
        render();
      }
    }
  }

  const keyOf = (agent) => `${agent.source}:${agent.name}`;
  const selectedAgent = () => view.data.agents.find((agent) => keyOf(agent) === view.selected);
  const builtinOf = (role) =>
    view.data.agents.find((agent) => agent.source === "builtin" && agent.name === role);
  const modelEntry = (profileId) => view.models.find((entry) => entry.profile === profileId);
  const levelLabel = (level) => (level ? ui(LEVEL_LABELS[level] || level) : "");

  /** A built-in's global settings with defaults applied, to compare a project draft against. */
  function globalValue(agent) {
    const saved = agent.builtin.global ?? {};
    const defaults = agent.builtin.defaults;
    return {
      profileId: saved.profileId,
      thinking: saved.thinkingLevel,
      skills: saved.skills ?? defaults.skills,
      mcp: saved.mcp ?? defaults.mcp,
      prompt: saved.prompt ?? ""
    };
  }
  /** The draft's built-in fields in the same shape. */
  const draftValue = (draft) => ({
    profileId: draft.profileId,
    thinking: draft.thinking,
    skills: draft.skills ?? "all",
    mcp: draft.mcp,
    prompt: draft.prompt.trim()
  });
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

  /** The rows in display order, each with the group it is shown under. */
  function rows() {
    const query = view.query.trim().toLowerCase();
    const groups =
      view.scope === "global"
        ? [
            ["builtin", ui("内置")],
            ["global", ui("全局")]
          ]
        : [
            ["builtin", ui("内置")],
            ["project", ui`项目 · ${view.data.project?.projectName ?? ""}`],
            ["global", ui("全局")]
          ];
    return groups.flatMap(([source, title]) =>
      view.data.agents
        .filter(
          (agent) =>
            agent.source === source &&
            (!query ||
              agentLabel(agent).toLowerCase().includes(query) ||
              agent.name.toLowerCase().includes(query) ||
              (agent.builtin && summary(agent).toLowerCase().includes(query)) ||
              agentDescription(agent).toLowerCase().includes(query))
        )
        .map((agent) => ({ agent, group: { source, title } }))
    );
  }

  /** The line under a name: what it is for, unless something about it needs saying first. */
  function summary(agent) {
    if (agent.error) return ui("定义有误");
    if (agent.shadowedBy) return ui("被项目版本覆盖");
    const definition = agent.definition;
    if (definition.enabled === false) return ui("已停用");
    if (agent.builtin && view.scope === "project") {
      const fields = Object.keys(agent.builtin.settings);
      return fields.length
        ? ui`本项目单独设置了${fields.map((field) => ui(FIELD_LABEL[field])).join(ui("、"))}`
        : ui("跟随全局");
    }
    return agent.builtin ? ui(ROLE_SUMMARY[agent.name]) : agentDescription(agent);
  }

  /* ---------------------------------------------------------------- render */

  function emptyText() {
    if (view.loading) return ui("正在读取…");
    if (view.error) return view.error;
    if (view.scope === "project") {
      if (!projects().length) return ui("先添加一个项目");
      if (view.data.project && view.data.project.trust !== "trusted")
        return ui("信任这个项目后，才会读取它的 .formicand/agents");
    }
    return view.query ? ui("没有匹配的 Agent") : ui("还没有 Agent");
  }

  function renderList() {
    const all = rows();
    const shown = directory.turnPage(all, PAGE_SIZE);
    if (!view.loading && view.selected !== NEW && !all.some((row) => keyOf(row.agent) === view.selected))
      view.selected = shown[0] ? keyOf(shown[0].agent) : "";
    $("[data-agent-list]").innerHTML = agentListMarkup(shown, {
      scope: view.scope,
      agents: view.data.agents,
      selected: view.selected,
      keyOf,
      summary,
      emptyText
    });
  }

  /**
   * Whether the selected entry's settings can be edited here: a built-in on
   * either page (its fixed fields stay locked), a file Agent only on its own page.
   */
  function editable(agent) {
    if (!agent) return view.selected === NEW;
    if (agent.builtin) return true;
    if (!agent.definition) return false;
    return agent.source === view.scope;
  }

  function startDraft(agent) {
    touched = false;
    if (agent?.builtin) {
      const effective = agent.builtin.effective;
      view.draft = {
        ...agent.definition,
        builtin: true,
        tools: undefined,
        profileId: effective.profileId,
        thinking: effective.thinkingLevel,
        skills: effective.skills === "all" ? undefined : [...effective.skills],
        mcp: effective.mcp === "all" ? "all" : [...effective.mcp],
        prompt: effective.prompt
      };
      return;
    }
    const definition = agent?.definition;
    view.draft = definition
      ? {
          ...definition,
          ...(definition.profile ? { profileId: definition.profile } : {}),
          tools: definition.tools ? [...definition.tools] : undefined,
          skills: definition.skills ? [...definition.skills] : undefined,
          mcp: definition.mcp ? [...definition.mcp] : []
        }
      : { name: "", description: "", permission: "write", prompt: "", mcp: [] };
  }

  /** The model field's button: the chosen model with its provider's mark, or what applies without one. */
  function modelButtonLabel(draft) {
    const entry = draft.profileId && modelEntry(draft.profileId);
    if (entry)
      return `${providerLogo(entry.provider, 22, entry.model)}<span class="role-picker-text"><span>${esc(entry.name)}</span><small>${esc(entry.provider.name)}</small></span>`;
    if (draft.model) return `<span class="role-picker-text"><span>${esc(draft.model)}</span></span>`;
    return `<span class="role-picker-text is-empty"><span>${esc(modelFallback(draft))}</span></span>`;
  }

  /** What runs when no model is chosen. */
  function modelFallback(draft) {
    if (draft.builtin) {
      if (view.scope === "project") return ui("跟随全局");
      return draft.name === "main" ? ui("第一个可用模型") : ui("沿用 Maestro 的模型");
    }
    const role = draft.permission === "read" ? "reviewer" : "executor";
    const name = modelEntry(builtinOf(role)?.builtin?.effective.profileId)?.name;
    return name ? ui`沿用 ${role} 的模型（${name}）` : ui`沿用 ${role} 的模型`;
  }

  /** The levels the chosen model accepts; without one, every level. */
  function effortLevels(draft) {
    const role = draft.builtin ? undefined : draft.permission === "read" ? "reviewer" : "executor";
    const profileId = draft.profileId ?? (role && builtinOf(role)?.builtin?.effective.profileId);
    return modelEntry(profileId)?.levels ?? LEVELS;
  }

  /** On the project page, where a built-in field's value comes from. */
  function inheritHint(agent, field) {
    if (!agent?.builtin || view.scope !== "project") return "";
    const global = globalValue(agent);
    const value = draftValue(view.draft);
    const keys = field === "model" ? ["profileId", "thinking"] : [field];
    if (keys.every((key) => same(value[key], global[key]))) return ui("跟随全局");
    if (field === "model")
      return ui`全局：${[modelEntry(global.profileId)?.name ?? ui("未选择"), levelLabel(global.thinking)].filter(Boolean).join(" · ")}`;
    return "";
  }

  function renderDetail() {
    const detail = $("[data-agent-detail]");
    const agent = view.selected === NEW ? undefined : selectedAgent();
    if (!agent && view.selected !== NEW) {
      if (!view.loading) showCatalog(true);
      detail.innerHTML = "";
      return;
    }
    if (!view.draft && agent?.definition) startDraft(agent);
    const draft = view.draft;
    const locked = !editable(agent);
    const header = agentDetailHeader({ agent, draft, scope: view.scope, project: view.data.project, locked });
    detail.innerHTML =
      header +
      (draft
        ? agentEditorMarkup({
            agent,
            draft,
            locked,
            options: view.options,
            saving: view.saving,
            inheritHint: (field) => inheritHint(agent, field),
            levels: effortLevels(draft),
            modelLabel: modelButtonLabel(draft),
            levelLabel
          })
        : "");
  }

  function render() {
    $(".agent-intro").textContent =
      view.scope === "project"
        ? ui`项目 · ${view.data.project?.projectName ?? ""}`
        : ui("定义子助手的权限与可访问范围");
    directory.paintScope();
    $("[data-agent-new]").disabled = view.scope === "project" && view.data.project?.trust !== "trusted";
    directory.paintProject(view.data.project);
    renderList();
    renderDetail();
  }

  /* ---------------------------------------------------------------- editing */

  /** Read the form back into the draft on every edit, so a re-render at any time keeps it. */
  function editDraft() {
    touched = true;
    const form = $("[data-agent-form]");
    if (!form || !view.draft) return;
    // Disabled identity fields show localized labels, not the role keys in the draft.
    for (const field of form.querySelectorAll("[data-agent-field]:enabled"))
      view.draft[field.dataset.agentField] = field.value;
    const permission = form.querySelector("[data-agent-permission]:checked");
    if (permission) view.draft.permission = permission.value;
    if (!view.draft.builtin)
      view.draft.tools = [...form.querySelectorAll("[data-agent-tool]:checked")].map((box) => box.value);
    const effort = form.querySelector("[data-agent-effort]")?.value;
    if (effort) view.draft.thinking = effort;
    else delete view.draft.thinking;
  }

  /** What a built-in's draft saves: on the project page, only the fields that differ from the global value. */
  function builtinSettings(agent, draft) {
    const value = draftValue(draft);
    const base =
      view.scope === "project"
        ? globalValue(agent)
        : {
            profileId: undefined,
            thinking: undefined,
            skills: agent.builtin.defaults.skills,
            mcp: agent.builtin.defaults.mcp,
            prompt: ""
          };
    const settings = {};
    if (value.profileId && value.profileId !== base.profileId) settings.profileId = value.profileId;
    if (value.thinking && value.thinking !== base.thinking) settings.thinkingLevel = value.thinking;
    if (!same(value.skills, base.skills)) settings.skills = value.skills;
    if (!same(value.mcp, base.mcp)) settings.mcp = value.mcp;
    if (value.prompt !== base.prompt) settings.prompt = value.prompt;
    return settings;
  }

  /**
   * Send the draft. What is edited or opened before the answer stays as it is; the
   * rest is read again from what was saved, or kept as unsaved when that failed.
   */
  async function send(path, json, saved) {
    const { draft } = view;
    const unsaved = touched;
    view.saving = true;
    touched = false;
    render();
    try {
      await post(path, json);
      saved(draft);
      await load();
    } catch (error) {
      if (view.draft === draft) touched ||= unsaved;
      showToast(error?.message || ui("保存未完成"));
    } finally {
      view.saving = false;
      render();
    }
  }

  const saveBuiltin = (agent, settings, done) =>
    send("/api/agents/builtin", { target: target(), name: agent.name, settings }, () => {
      showToast(done);
      onBuiltinSaved();
    });

  async function save() {
    const agent = view.selected === NEW ? undefined : selectedAgent();
    const draft = view.draft;
    if (agent?.builtin) return saveBuiltin(agent, builtinSettings(agent, draft), ui("已保存"));
    const allowed = new Set(view.options?.tools[draft.permission] ?? []);
    const definition = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      permission: draft.permission,
      ...(draft.profileId ? { profile: draft.profileId } : {}),
      ...(draft.model ? { model: draft.model } : {}),
      ...(draft.thinking ? { thinking: draft.thinking } : {}),
      tools: (draft.tools ?? []).filter((tool) => allowed.has(tool)),
      ...(draft.skills ? { skills: draft.skills } : {}),
      ...(draft.mcp?.length ? { mcp: draft.mcp } : {}),
      ...(draft.enabled === false ? { enabled: false } : {}),
      prompt: draft.prompt
    };
    const { selected } = view;
    await send(
      "/api/agents/save",
      { target: target(), definition, ...(agent ? { previousName: agent.name } : {}) },
      (sent) => {
        showToast(ui("已保存"));
        // Another new Agent may have been started since; that one is not saved.
        if (view.selected === selected && (agent || view.draft === sent))
          view.selected = `${view.scope}:${definition.name}`;
      }
    );
  }

  async function remove(agent) {
    const agreed = await confirm.ask({
      title: ui`删除 ${agent.name}？`,
      copy: ui`将删除文件 ${agent.path}，无法撤销。正在运行的工作项不受影响，之后再派给它会报错。`,
      okLabel: ui("删除")
    });
    if (!agreed) return;
    try {
      await post("/api/agents/delete", { target: target(), name: agent.name });
      showToast(ui("已删除"));
      // Another one may have been opened since.
      if (view.selected === keyOf(agent)) {
        view.selected = "";
        dropDraft();
      }
      await load();
    } catch (error) {
      showToast(error?.message || ui("操作未完成"));
    }
  }

  /* ---------------------------------------------------------------- model menu */

  const modelMenu = createAgentModelMenu({
    currentDraft: () => view.draft,
    models: () => view.models,
    modelFallback,
    focusTrigger: () => $("[data-agent-model]")?.focus(),
    onPick: (profile) => {
      editDraft();
      const entry = modelEntry(profile);
      if (entry) {
        view.draft.profileId = entry.profile;
        if (view.draft.builtin) delete view.draft.model;
        else view.draft.model = entry.model;
      } else {
        delete view.draft.profileId;
        delete view.draft.model;
      }
      // A level the new model does not take falls back to the default.
      if (view.draft.thinking && !effortLevels(view.draft).includes(view.draft.thinking))
        delete view.draft.thinking;
      render();
    }
  });

  /* ---------------------------------------------------------------- wiring */

  const directory = createSettingsDirectory({
    key: "agent",
    panel,
    view,
    projects,
    render,
    onTurn() {
      dropDraft();
      view.data = { agents: [] };
      void load();
    },
    async setTrust(trust) {
      try {
        await post("/api/agents/trust", { projectId: view.projectId, trust });
        await load();
      } catch (error) {
        showToast(error?.message || ui("操作未完成"));
      }
    }
  });
  $("[data-agent-list]").addEventListener("click", (event) => {
    const row = event.target.closest("[data-agent-select]");
    if (!row) return;
    view.selected = row.dataset.agentSelect;
    dropDraft();
    selectListRow(event.currentTarget, row);
    renderDetail();
  });
  $("[data-agent-new]").addEventListener("click", () => {
    showCatalog(true);
    view.selected = NEW;
    startDraft();
    render();
    $("#agent-name")?.focus();
  });

  const detail = $("[data-agent-detail]");
  detail.addEventListener("click", async (event) => {
    const agent = selectedAgent();
    if (event.target.closest("[data-agent-copy]") && agent?.definition) {
      showCatalog(true);
      startDraft(agent);
      view.draft.name = `${agent.name}-copy`;
      delete view.draft.enabled;
      if (agent.builtin) {
        view.draft.description = agentDescription(agent);
        delete view.draft.builtin;
        view.draft.tools = undefined;
        if (view.draft.mcp === "all") view.draft.mcp = [];
        // A copy names the model the built-in used, so it keeps running there.
        const entry = modelEntry(view.draft.profileId);
        if (entry) view.draft.model = entry.model;
        else delete view.draft.profileId;
      }
      view.selected = NEW;
      render();
      $("#agent-name")?.focus();
      return;
    }
    if (event.target.closest("[data-agent-delete]") && agent) {
      await remove(agent);
      return;
    }
    if (event.target.closest("[data-agent-enabled]") && agent) {
      const { draft } = view;
      const enabled = agent.definition.enabled === false;
      try {
        await post("/api/agents/enabled", { target: target(), name: agent.name, enabled });
        // Unsaved edits stay, and saving them later does not undo the switch.
        draft.enabled = enabled;
        await load();
      } catch (error) {
        showToast(error?.message || ui("操作未完成"));
      }
      return;
    }
    if (event.target.closest("[data-agent-cancel]")) {
      if (view.selected === NEW) view.selected = "";
      dropDraft();
      render();
      return;
    }
    if (event.target.closest("[data-agent-reset]") && agent?.builtin) {
      await saveBuiltin(agent, {}, ui("已改为跟随全局"));
      return;
    }
    const picker = event.target.closest("[data-agent-model]");
    if (picker && !picker.disabled) {
      modelMenu.toggle(picker);
      return;
    }
    const mcpMode = event.target.closest("[data-agent-mcp-mode-value]");
    if (mcpMode && view.draft) {
      editDraft();
      view.draft.mcp =
        mcpMode.dataset.agentMcpModeValue === "all" ? "all" : view.draft.mcp === "all" ? [] : view.draft.mcp;
      render();
      return;
    }
    const mode = event.target.closest("[data-agent-skill-mode-value]");
    if (mode && view.draft) {
      editDraft();
      view.draft.skills = mode.dataset.agentSkillModeValue === "some" ? (view.draft.skills ?? []) : undefined;
      render();
      return;
    }
    for (const kind of ["skill", "mcp"]) {
      const remove = event.target.closest(`[data-agent-remove-${kind}]`);
      if (remove && view.draft) {
        editDraft();
        const key = kind === "skill" ? "skills" : "mcp";
        view.draft[key] = (view.draft[key] === "all" ? [] : view.draft[key]).filter(
          (name) => name !== remove.getAttribute(`data-agent-remove-${kind}`)
        );
        render();
        return;
      }
    }
  });
  detail.addEventListener("input", editDraft);
  detail.addEventListener("change", (event) => {
    if (!view.draft) return;
    const add = event.target.closest("[data-agent-add-skill], [data-agent-add-mcp]");
    if (add && add.value) {
      editDraft();
      const key = add.matches("[data-agent-add-skill]") ? "skills" : "mcp";
      const list = view.draft[key] === "all" ? [] : (view.draft[key] ?? []);
      view.draft[key] = [...list, add.value];
      render();
      return;
    }
    if (event.target.matches("[data-agent-effort]")) {
      editDraft();
      render();
      return;
    }
    if (event.target.matches("[data-agent-permission]")) {
      editDraft();
      const allowed = new Set(view.options?.tools[view.draft.permission] ?? []);
      view.draft.tools = (view.draft.tools ?? []).filter((tool) => allowed.has(tool));
      render();
    }
  });
  detail.addEventListener("submit", (event) => {
    event.preventDefault();
    void save();
  });

  $("[data-agent-ask]")?.addEventListener("click", () => askMain());

  onSection("agents", () => {
    // Coming back starts from what is saved; only a new Agent's draft waits.
    if (view.selected !== NEW) dropDraft();
    void load();
  });

  return {
    refresh: load,
    /** Open a definition Main proposed, to finish it here instead of in the conversation. */
    openProposal(proposal) {
      follow();
      showCatalog(true);
      view.scope = proposal.scope;
      if (proposal.scope === "project") {
        const project = projects().find((entry) => proposal.path.startsWith(`${entry.projectDirectory}/`));
        if (project) view.projectId = project.projectId;
      }
      view.page = 1;
      view.query = "";
      view.pending = {
        key: proposal.action === "create" ? NEW : `${proposal.scope}:${proposal.definition.name}`,
        definition: proposal.definition
      };
    }
  };
}
