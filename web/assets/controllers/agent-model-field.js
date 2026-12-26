import { ROLE_NAMES } from "../agent-names.js";
import { ui } from "../ui/language.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { agentModelInfo, agentModelLabel, agentWarning } from "./agent-model-view.js";
import { apiSources, findModel, modelEffort } from "./model-sources.js";
import { createModelPopover } from "./model-popover.js";

const parentRole = (draft) =>
  draft.builtin ? "main" : draft.permission === "read" ? "reviewer" : "executor";

/** Inheritance is a reference, not a copy of the currently resolved profile. */
function inheritedChoice(view, draft, builtinOf, previewGlobal = false) {
  const project = draft.builtin && view.scope === "project";
  const role = parentRole(draft);
  const parent = project ? builtinOf(draft.name)?.builtin.global : builtinOf(role)?.builtin.effective;
  const label = project
    ? ui("跟随全局")
    : draft.builtin && draft.name === "main"
      ? ui("第一个可用模型")
      : ui`沿用 ${ROLE_NAMES[role]}`;
  const selected =
    !draft.model &&
    (project
      ? draft.profileId === parent?.profileId && draft.thinking === parent?.thinkingLevel
      : !draft.profileId);
  if (!draft.builtin && !parent)
    return { label, selected, model: view.rolesFailed ? ui("角色读取失败") : ui("正在读取…") };
  if (draft.builtin && draft.name === "main" && (!project || !parent?.profileId)) {
    // With no saved binding, the launch environment can select a later model.
    // When clearing a binding, /api/models still describes the old bound model.
    const current = !parent?.profileId && findModel(view.sources, view.main);
    if (current) {
      // The resolved level includes any saved role override until the draft is saved.
      const reset = parent?.thinkingLevel && !draft.thinking;
      return {
        label,
        selected,
        ...view.main,
        thinkingLevel: project
          ? (parent?.thinkingLevel ?? view.main.thinkingLevel)
          : reset
            ? current.defaultEffort
            : view.main.thinkingLevel
      };
    }
    const first = view.sources[0]?.models[0];
    return { label, selected, profileId: first?.profileId, model: first?.id };
  }
  // A delegated role without a binding uses this project's Maestro. The hint
  // beside an override still describes what the same role uses globally.
  const main = builtinOf("main")?.builtin[previewGlobal ? "global" : "effective"];
  const profileId =
    parent?.profileId ?? (draft.builtin && draft.name === "main" ? undefined : main?.profileId);
  return {
    label,
    selected,
    profileId,
    ...(!profileId ? { model: view.main.model, providerId: view.main.providerId } : {}),
    thinkingLevel:
      parent?.thinkingLevel ??
      (!parent?.profileId ? (main?.thinkingLevel ?? view.main.thinkingLevel) : undefined)
  };
}

export function createAgentModelField({
  id = "agent-model-menu",
  view,
  builtinOf,
  programs,
  recent,
  button,
  edit,
  api,
  onPaint,
  onChoose
}) {
  let sequence = 0;
  let loading = false;

  function acceptModels(models) {
    view.modelsFailed = !models;
    if (models) {
      view.sources = apiSources(models);
      view.main = {
        model: models.current,
        providerId: models.mainProviderId,
        thinkingLevel: models.reasoningEffort
      };
    }
  }

  async function refresh() {
    const current = ++sequence;
    loading = true;
    if (!view.sources.length) popover.render();
    // eslint-disable-next-line no-restricted-syntax -- Keep cached choices on read failure and offer a retry for an empty catalog.
    const models = await api("/api/models").catch(() => null);
    if (current !== sequence) return;
    loading = false;
    acceptModels(models);
    paint();
    popover.render();
  }
  const local = () => !view.draft.builtin || view.draft.name !== "main";
  const sources = () => (local() ? [...programs.current(), ...view.sources] : view.sources);
  const entry = (profileId) => profileId && findModel(sources(), { profileId });
  const inherited = () => inheritedChoice(view, view.draft, builtinOf);

  // The draft holds effective settings for the field-by-field comparison on save.
  // A different model needs its own default in the draft to override a global effort.
  function projectDefaultEffort() {
    const draft = view.draft;
    if (!draft.builtin || view.scope !== "project") return;
    const global = builtinOf(draft.name)?.builtin.global;
    if (!global?.thinkingLevel) return;
    if (draft.profileId === global.profileId) return global.thinkingLevel;
    return modelEffort(entry(draft.profileId)) ?? undefined;
  }

  function parentSettings(draft) {
    return draft.builtin
      ? view.scope === "project"
        ? builtinOf(draft.name)?.builtin.global
        : undefined
      : builtinOf(parentRole(draft))?.builtin.effective;
  }

  function choices(draft, parent) {
    const catalog = sources();
    // An environment-only connection has no profile to replace a local binding.
    // A bare model id would still dispatch to the parent's local program.
    if ((draft.builtin && view.scope !== "project") || (parent && !parent.profileId?.startsWith("local:")))
      return catalog;
    return catalog.map((source) => {
      if (source.program || source.models.every((model) => model.profileId)) return source;
      return {
        ...source,
        models: source.models.filter((model) => model.profileId),
        emptyMessage: ui("请先在设置 · 模型中添加 API 供应商")
      };
    });
  }

  function effectiveChoice(draft, inherit, parent) {
    if (inherit.selected || (!draft.profileId && (draft.builtin || !parent))) return inherit;
    // An older file or a proposal may specify a bare model on the role's connection.
    if (!draft.profileId && draft.model && parent?.profileId)
      return { ...draft, profileId: parent.profileId };
    return draft;
  }

  function state() {
    const draft = view.draft;
    const inherit = inherited();
    const parent = parentSettings(draft);
    // A project can override just the effort while still using the inherited model.
    const model = effectiveChoice(draft, inherit, parent);
    const selection = {
      profileId: model.profileId,
      providerId: model.providerId,
      model: model.model,
      inheritsEffort: draft.builtin && draft.inheritsEffort,
      fallback: draft.builtin ? undefined : parent?.thinkingLevel,
      thinkingLevel: draft.thinking === projectDefaultEffort() ? undefined : draft.thinking
    };
    const catalog = choices(draft, parent);
    // Even with local programs available, keep the API's loading/error state
    // reachable while the very first provider list is unavailable.
    if (local() && !view.sources.length && (loading || view.modelsFailed)) {
      catalog.push({ key: "api", name: ui("当前连接"), models: [] });
    }
    return {
      sources: catalog,
      inherit,
      selection,
      allowOff: true,
      defaultModel: findModel(catalog, view.main),
      loading,
      retry: view.modelsFailed ? refresh : undefined
    };
  }

  function info(draft = view.draft) {
    const inherit = inheritedChoice(view, draft, builtinOf);
    const parent = parentSettings(draft);
    const selection = effectiveChoice(draft, inherit, parent);
    const result = agentModelInfo(
      [...programs.current(), ...view.sources],
      {
        ...selection,
        thinkingLevel:
          draft.thinking ?? selection.thinkingLevel ?? (!draft.builtin ? parent?.thinkingLevel : undefined)
      },
      programs
    );
    return {
      ...result,
      reference: inherit.selected ? inherit.label : undefined,
      permission:
        draft.runPermission ?? (draft.builtin ? parent?.runPermission : undefined) ?? result.permission
    };
  }

  function paint() {
    const node = button();
    if (!node || !view.draft) return;
    const current = info();
    reconcileMarkup(node, agentModelLabel(current));
    const warning = node.parentElement.querySelector(".agent-model-warning");
    warning.hidden = !current.warning;
    reconcileMarkup(warning, agentWarning(current, node.disabled));
    onPaint?.(current);
  }

  function choose({ entry, thinkingLevel, inherited, levelOnly }) {
    edit?.();
    const draft = view.draft;
    if (!levelOnly) {
      draft.profileId = entry?.profileId;
      draft.model = draft.builtin || entry?.source.program ? undefined : entry?.id;
      if (inherited && draft.builtin && view.scope === "project")
        draft.profileId = builtinOf(draft.name).builtin.global?.profileId;
    }
    draft.thinking = thinkingLevel ?? projectDefaultEffort();
    if (draft.builtin) draft.inheritsEffort = !thinkingLevel;
    onChoose?.(draft);
    paint();
  }

  const popover = createModelPopover({
    id,
    recent,
    programs,
    view: state,
    choose,
    onClose() {
      sequence++;
      loading = false;
    }
  });

  function toggle(trigger) {
    if (!trigger || trigger.disabled) return;
    popover.toggle(trigger);
    if (!popover.isOpen) return;
    void refresh();
    if (local()) programs.changed();
  }
  return {
    acceptModels,
    entry,
    info,
    inheritedModel: () =>
      agentModelInfo(sources(), inheritedChoice(view, view.draft, builtinOf, true), programs),
    follow() {
      choose({ inherited: true });
    },
    update() {
      paint();
      popover.render();
    },
    close: () => popover.close(false),
    toggle,
    resolve(action) {
      const program = info().source?.program;
      if (action === "login" && program) void programs.login(program);
      else if (action === "refresh" && program) void programs.refresh(program);
      else toggle(button());
    }
  };
}
