import { searchField } from "../ui/list-view.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { createConfirm } from "../ui/confirm-dialog.js";
import { reconcileMarkup, reconcileParts } from "../ui/reconcile.js";
import { escapeHtml as esc } from "../ui/html.js";
import { sourceLogo } from "./model-sources.js";
import { DEFAULT_TOOLS, LOCAL_TOOLS } from "./agent-model-view.js";
import {
  agentAccessMarkup,
  agentDetailHeader,
  agentEditorMarkup,
  agentLabel
} from "./agent-settings-editor.js";
import { agentListMarkup } from "./agent-settings-list.js";
import { LEVEL_LABELS } from "./model-picker.js";
import { createAgentModelField } from "./agent-model-field.js";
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
 * permission and API tools; the rest is saved with the host's role settings, and
 * a project can override each field. A running work item keeps what it was
 * dispatched with, so an edit only affects later ones.
 */
const PAGE_SIZE = 10;
const NEW = "\0new";
const ROLE_SUMMARY = { main: "统筹与交付", executor: "执行与验证", reviewer: "独立审查" };

function agentDescription(agent) {
  const description = agent.definition?.description ?? "";
  return agent.builtin ? ui(description) : description;
}

/** What each built-in setting is called in "本项目单独设置了…". */
const FIELD_LABEL = {
  profileId: "模型",
  runPermission: "运行权限",
  localTools: "工具",
  thinkingLevel: "推理强度",
  skills: "技能",
  mcp: "MCP",
  prompt: "附加提示词"
};
export function createAgentSettings({
  panel,
  api,
  programs,
  recent,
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
    sources: [],
    main: {},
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
  // While a write is in flight a parallel list read can still return the old binding.
  let posting;
  const draftKey = () => JSON.stringify([backend, scopeQuery(view), view.selected]);

  const confirm = createConfirm();
  const target = () => scopeTarget(view);
  const post = (path, json) => api(path, { method: "POST", json });

  panel.innerHTML = ui`<div class="skill-head">
      <h1 class="settings-page-title">Agent</h1>
      <button type="button" class="agent-directory-toggle" data-agent-directory aria-label="管理 Agent" aria-expanded="false" aria-controls="agent-catalog">${icon("chevrons-up-down")}<span>管理 Agent</span></button>
      ${scopeSwitchMarkup("agent", "global", "全局")}
      <span class="settings-group-spacer"></span>
      ${askMain ? `<button class="app-button is-secondary" type="button" data-agent-ask aria-label="${ui("让 Maestro 帮我写")}">${icon("sparkles")}<span>${ui("让 Maestro 帮我写")}</span></button>` : ""}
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
    modelField.close();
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
    Object.assign(view, { data: { agents: [] }, options: undefined, sources: [], main: {} });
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
        api("/api/models").catch(() => null)
      ]);
      if (seq !== requestSeq || backend !== identity()) return;
      view.data = data;
      view.options = options;
      modelField.acceptModels(models);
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
      } else if (view.selected !== NEW && !touched && posting?.key !== draftKey()) dropDraft();
    } catch (error) {
      if (seq !== requestSeq || backend !== identity()) return;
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
  const modelField = createAgentModelField({
    view,
    builtinOf,
    programs,
    recent,
    button: () => $("[data-agent-model]"),
    edit: editDraft,
    api,
    onPaint(model) {
      const hint = $("[data-agent-model-summary]");
      if (hint) reconcileMarkup(hint, modelSummary(selectedAgent()));
      const fields = $(".agent-access-fields");
      if (fields) {
        const locked = !editable(selectedAgent());
        reconcileMarkup(
          fields,
          agentAccessMarkup({ draft: view.draft, options: view.options, locked, model })
        );
        // User interaction detaches the live checked state from the attribute on reused inputs.
        for (const input of fields.querySelectorAll("[data-agent-tool], [data-agent-permission]")) {
          if (input.checked !== input.defaultChecked) input.checked = input.defaultChecked;
        }
        const run = fields.querySelector("[data-agent-run-permission]");
        if (run) run.value = model.permission ?? "";
      }
      renderList();
    }
  });
  const levelLabel = (level) => (level ? ui(LEVEL_LABELS[level] || level) : "");

  /** A built-in's global settings with defaults applied, to compare a project draft against. */
  function globalValue(agent) {
    const saved = agent.builtin.global ?? {};
    const defaults = agent.builtin.defaults;
    return {
      profileId: saved.profileId,
      runPermission: saved.runPermission,
      localTools: saved.localTools ?? LOCAL_TOOLS,
      thinking: saved.thinkingLevel,
      skills: saved.skills ?? defaults.skills,
      mcp: saved.mcp ?? defaults.mcp,
      prompt: saved.prompt ?? ""
    };
  }
  /** The draft's built-in fields in the same shape. */
  const draftValue = (draft) => ({
    profileId: draft.profileId,
    runPermission: draft.runPermission,
    localTools: draft.localTools ?? LOCAL_TOOLS,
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
      const fields = Object.keys(agent.builtin.settings).filter(
        (field) => field !== "thinkingLevel" || !agent.builtin.settings.profileId
      );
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
    if (!view.loading && view.selected !== NEW && !all.some((row) => keyOf(row.agent) === view.selected)) {
      dropDraft();
      view.selected = shown[0] ? keyOf(shown[0].agent) : "";
    }
    const list = $("[data-agent-list]");
    const content = agentListMarkup(shown, {
      scope: view.scope,
      agents: view.data.agents,
      selected: view.selected,
      keyOf,
      summary,
      emptyText,
      modelIcon(agent) {
        if (!agent.definition) return "";
        const saved = agent.builtin
          ? {
              builtin: true,
              name: agent.name,
              profileId: agent.builtin.effective.profileId,
              thinking: agent.builtin.effective.thinkingLevel
            }
          : { ...agent.definition, profileId: agent.definition.profile };
        const { source, name } = modelField.info(
          keyOf(agent) === view.selected && view.draft ? view.draft : saved
        );
        return source
          ? `<span class="agent-source" title="${esc([source.name, name].filter(Boolean).join(" · "))}">${sourceLogo(source, 15, name)}</span>`
          : "";
      }
    });
    // The selection animation owns a temporary layer before the list items.
    reconcileParts(list, [content], list.querySelector(":scope > li"));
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
        localTools: effective.localTools,
        // Keep the explicit override separate from the program's changing default.
        runPermission: agent.builtin.settings.runPermission ?? agent.builtin.global?.runPermission,
        profileId: effective.profileId,
        thinking: effective.thinkingLevel,
        // A project can have its own profile and still run at the host's level.
        inheritsEffort: view.scope === "project" && !agent.builtin.settings.thinkingLevel,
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

  /** On the project page, where a built-in field's value comes from. */
  function inheritHint(agent, field) {
    if (!agent?.builtin || view.scope !== "project") return "";
    const global = globalValue(agent);
    const value = draftValue(view.draft);
    return same(value[field], global[field]) ? ui("跟随全局") : "";
  }

  function modelSummary(agent) {
    if (!agent?.builtin || view.scope !== "project") return "";
    const global = globalValue(agent);
    const { profileId, thinking } = view.draft;
    if (profileId === global.profileId && thinking === global.thinking)
      return `<small data-agent-model-hint>${ui("跟随全局")}</small>`;
    const { source, name, level } = modelField.inheritedModel();
    const value = [name || ui("未选择"), levelLabel(level)].filter(Boolean).join(" · ");
    return `<small data-agent-model-hint>${ui("全局：")}${source ? sourceLogo(source, 13, name) : ""}<span title="${esc(value)}">${esc(value)}</span></small>
      <button type="button" data-agent-follow-model>${icon("undo")}${ui("跟随全局")}</button>`;
  }

  // Maestro uses only API providers. Reading its settings must not launch any CLI probes.
  let active = false;
  let unwatch;
  function watchPrograms(draft) {
    if (active && draft && !(draft.builtin && draft.name === "main")) {
      unwatch ??= programs.watch(() => modelField.update());
    } else {
      unwatch?.();
      unwatch = undefined;
    }
  }

  function renderDetail() {
    modelField.close();
    const detail = $("[data-agent-detail]");
    const agent = view.selected === NEW ? undefined : selectedAgent();
    if (!agent && view.selected !== NEW) {
      if (!view.loading) showCatalog(true);
      watchPrograms();
      detail.innerHTML = "";
      return;
    }
    if (!view.draft && agent?.definition) {
      if (posting?.key === draftKey()) view.draft = posting.draft;
      else startDraft(agent);
    }
    const draft = view.draft;
    watchPrograms(draft);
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
            inheritHint: (field) => inheritHint(agent, field),
            model: modelField.info(),
            modelHint: `<span data-agent-model-summary>${modelSummary(agent)}</span>`
          })
        : "");
    syncWriteButtons();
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

  /** Only the control being edited writes to the draft. In particular a local view never
   * replaces the API-only choices with its three visible checkboxes. */
  function editDraft(event) {
    touched = true;
    const draft = view.draft;
    const control = event?.target;
    if (!control || !draft) return;
    if (control.matches("[data-agent-field]")) draft[control.dataset.agentField] = control.value;
    if (control.matches("[data-agent-run-permission]")) draft.runPermission = control.value;
    if (control.matches("[data-agent-permission]")) draft.permission = control.value;
    if (control.matches("[data-agent-tool]")) {
      const field = draft.builtin ? "localTools" : "tools";
      const chosen = new Set(draft[field] ?? (draft.builtin ? LOCAL_TOOLS : DEFAULT_TOOLS[draft.permission]));
      if (control.checked) chosen.add(control.value);
      else chosen.delete(control.value);
      draft[field] = (draft.builtin ? LOCAL_TOOLS : view.options.tools.write).filter((name) =>
        chosen.has(name)
      );
    }
  }

  /** What a built-in's draft saves: on the project page, only the fields that differ from the global value. */
  function builtinSettings(agent, draft) {
    const value = draftValue(draft);
    const base =
      view.scope === "project"
        ? globalValue(agent)
        : {
            profileId: undefined,
            localTools: LOCAL_TOOLS,
            thinking: undefined,
            skills: agent.builtin.defaults.skills,
            mcp: agent.builtin.defaults.mcp,
            prompt: ""
          };
    const settings = {};
    if (value.runPermission && value.runPermission !== base.runPermission)
      settings.runPermission = value.runPermission;
    if (!same(value.localTools, base.localTools)) settings.localTools = value.localTools;
    if (value.profileId && value.profileId !== base.profileId) settings.profileId = value.profileId;
    if (value.thinking && value.thinking !== base.thinking) settings.thinkingLevel = value.thinking;
    if (!same(value.skills, base.skills)) settings.skills = value.skills;
    if (!same(value.mcp, base.mcp)) settings.mcp = value.mcp;
    if (value.prompt !== base.prompt) settings.prompt = value.prompt;
    return settings;
  }

  // These actions replace (or delete) a whole definition. A second write must
  // wait for the first, including after a redraw. Fields remain editable.
  function syncWriteButtons() {
    for (const button of panel.querySelectorAll(
      "[data-agent-save], [data-agent-delete], [data-agent-enabled]"
    ))
      button.disabled = view.saving;
    const reset = $("[data-agent-reset]");
    if (reset) reset.disabled = view.saving || !Object.keys(selectedAgent()?.builtin?.settings ?? {}).length;
  }

  /**
   * Send the draft. What is edited or opened before the answer stays as it is; the
   * rest is read again from what was saved, or kept as unsaved when that failed.
   */
  async function send(path, json, saved, { keepEdits = false } = {}) {
    if (view.saving) return;
    const { draft } = view;
    const unsaved = touched;
    const origin = backend;
    view.saving = true;
    posting = { key: draftKey(), draft };
    if (!keepEdits) touched = false;
    syncWriteButtons();
    try {
      await post(path, json);
      posting = undefined;
      if (origin !== identity()) return;
      saved(draft);
      await load();
    } catch (error) {
      if (origin !== identity()) return;
      if (view.draft === draft) touched ||= unsaved;
      showToast(error?.message || ui("保存未完成"));
    } finally {
      posting = undefined;
      view.saving = false;
      syncWriteButtons();
    }
  }

  const saveBuiltin = (agent, settings, done) =>
    send("/api/agents/builtin", { target: target(), name: agent.name, settings }, () => {
      showToast(done);
      onBuiltinSaved();
    });

  async function save() {
    if (view.saving || !view.draft || !editable(selectedAgent())) return;
    const agent = view.selected === NEW ? undefined : selectedAgent();
    const draft = view.draft;
    if (agent?.builtin) return saveBuiltin(agent, builtinSettings(agent, draft), ui("已保存"));
    const allowed = new Set(view.options?.tools[draft.permission] ?? []);
    const definition = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      permission: draft.permission,
      ...(draft.profileId ? { profile: draft.profileId } : {}),
      ...(draft.runPermission ? { runPermission: draft.runPermission } : {}),
      ...(draft.model ? { model: draft.model } : {}),
      ...(draft.thinking ? { thinking: draft.thinking } : {}),
      ...(draft.tools ? { tools: draft.tools.filter((tool) => allowed.has(tool)) } : {}),
      ...(draft.skills ? { skills: draft.skills } : {}),
      ...(draft.mcp?.length ? { mcp: draft.mcp } : {}),
      ...(draft.enabled === false ? { enabled: false } : {}),
      prompt: draft.prompt
    };
    const selected = draftKey();
    await send(
      "/api/agents/save",
      { target: target(), definition, ...(agent ? { previousName: agent.name } : {}) },
      (sent) => {
        showToast(ui("已保存"));
        // Another new Agent may have been started since; that one is not saved.
        if (draftKey() === selected && view.draft === sent)
          view.selected = `${view.scope}:${definition.name}`;
      }
    );
  }

  async function remove(agent) {
    const selected = draftKey();
    const agreed = await confirm.ask({
      title: ui`删除 ${agent.name}？`,
      copy: ui`将删除文件 ${agent.path}，无法撤销。正在运行的工作项不受影响，之后再派给它会报错。`,
      okLabel: ui("删除")
    });
    if (!agreed || draftKey() !== selected) return;
    await send("/api/agents/delete", { target: target(), name: agent.name }, () => {
      showToast(ui("已删除"));
      // Another one may have been opened since.
      if (draftKey() === selected) {
        view.selected = "";
        dropDraft();
      }
    });
  }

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
    if (view.selected === row.dataset.agentSelect) return;
    view.selected = row.dataset.agentSelect;
    dropDraft();
    renderDetail();
    renderList();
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
        if (view.draft.localTools) {
          view.draft.tools = DEFAULT_TOOLS[view.draft.permission].filter(
            (tool) => !LOCAL_TOOLS.includes(tool) || view.draft.localTools.includes(tool)
          );
          delete view.draft.localTools;
        }
        if (view.draft.mcp === "all") view.draft.mcp = [];
        // A copy names the model the built-in used, so it keeps running there.
        const entry = modelField.entry(view.draft.profileId);
        if (entry && !entry.source.program) view.draft.model = entry.id;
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
      const enabled = agent.definition.enabled === false;
      await send(
        "/api/agents/enabled",
        { target: target(), name: agent.name, enabled },
        (draft) => {
          // Saving unsent edits later must not undo this switch.
          draft.enabled = enabled;
        },
        { keepEdits: true }
      );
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
    if (event.target.closest("[data-agent-follow-model]")) {
      modelField.follow();
      $("[data-agent-model]").focus({ preventScroll: true });
      return;
    }
    const action = event.target.closest("[data-agent-resolve]");
    if (action) return modelField.resolve(action.dataset.agentResolve);
    const picker = event.target.closest("[data-agent-model]");
    if (picker && !picker.disabled) {
      modelField.toggle(picker);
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
  detail.addEventListener("keydown", (event) => {
    if (
      event.target.matches("[data-agent-model]") &&
      !event.isComposing &&
      ["ArrowDown", "ArrowUp"].includes(event.key)
    ) {
      event.preventDefault();
      modelField.toggle(event.target);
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
    if (event.target.matches("[data-agent-permission]")) {
      editDraft(event);
      modelField.update();
    }
  });
  detail.addEventListener("submit", (event) => {
    event.preventDefault();
    void save();
  });

  $("[data-agent-ask]")?.addEventListener("click", () => askMain());

  onSection("agents", () => {
    // Coming back starts from what is saved; only a new Agent's draft waits.
    if (view.selected !== NEW && !view.saving) dropDraft();
    active = true;
    void load();
    return () => {
      active = false;
      watchPrograms();
      modelField.close();
      requestSeq++;
    };
  });

  return {
    refresh: load,
    openDirectory() {
      follow();
      showCatalog(true);
      if (view.selected === NEW) return;
      Object.assign(view, { scope: "global", query: "", page: 1 });
      $("[data-agent-search]").value = "";
    },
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
