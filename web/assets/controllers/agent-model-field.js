import { ROLE_NAMES } from "../agent-names.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { LEVEL_LABELS } from "./model-picker.js";
import { apiSources, findModel, modelEffort, modelLabel, sourceLogo } from "./model-sources.js";
import { createModelPopover } from "./model-popover.js";

/** Inheritance is a reference, not a copy of the currently resolved profile. */
function inheritedChoice(view, draft, builtinOf) {
  const project = draft.builtin && view.scope === "project";
  const role = draft.builtin ? "main" : draft.permission === "read" ? "reviewer" : "executor";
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
  if (!project && draft.builtin && draft.name === "main") {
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
        thinkingLevel: reset ? current.defaultEffort : view.main.thinkingLevel
      };
    }
    const first = view.sources[0]?.models[0];
    return { label, selected, profileId: first?.profileId, model: first?.id };
  }
  const main = builtinOf("main")?.builtin.effective;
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

export function createAgentModelField({ view, builtinOf, programs, recent, button, edit, api, hint }) {
  let unwatch;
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

  function state() {
    const draft = view.draft;
    const inherit = inherited();
    // A project can override just the effort while still using the inherited model.
    const model = draft.builtin && !draft.profileId ? inherit : draft;
    const selection = {
      profileId: model.profileId,
      providerId: model.providerId,
      model: model.model,
      inheritsEffort: draft.builtin && draft.inheritsEffort,
      thinkingLevel: draft.thinking === projectDefaultEffort() ? undefined : draft.thinking
    };
    const catalog = sources();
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

  function label() {
    const { inherit, selection, sources } = state();
    const effective = inherit.selected ? inherit : selection;
    const { source, name, level } = modelLabel(sources, effective, selection.thinkingLevel);
    const value = [name, LEVEL_LABELS[level]].filter(Boolean).join(" ");
    const mark = source ? sourceLogo(source, 16, name) : "";
    const text = inherit.selected
      ? `<span class="model-reference">${esc(inherit.label)}</span>${mark}<small>${esc(value)}</small>`
      : `${mark}<span>${esc(name)}</span>${level ? `<small>${esc(LEVEL_LABELS[level])}</small>` : ""}<small class="agent-model-source">${esc(source?.name)}</small>`;
    return `<span class="sr-only">${ui("模型")}</span><span class="role-picker-text" title="${esc([value, source?.name].filter(Boolean).join(" · "))}">${text}</span>${icon("chevrons-up-down")}`;
  }
  function paint() {
    const node = button();
    if (!node || !view.draft) return;
    reconcileMarkup(node, label());
    const hintLabel = node.parentElement.querySelector("[data-agent-model-hint]");
    if (hintLabel) hintLabel.textContent = hint();
  }

  const popover = createModelPopover({
    id: "agent-model-menu",
    recent,
    programs,
    view: state,
    choose({ entry, thinkingLevel, inherited, levelOnly }) {
      edit();
      const draft = view.draft;
      if (!levelOnly) {
        draft.profileId = entry?.profileId;
        draft.model = draft.builtin || entry?.source.program ? undefined : entry?.id;
        if (inherited && draft.builtin && view.scope === "project")
          draft.profileId = builtinOf(draft.name).builtin.global?.profileId;
      }
      draft.thinking = thinkingLevel ?? projectDefaultEffort();
      if (draft.builtin) draft.inheritsEffort = !thinkingLevel;
      paint();
    },
    onClose() {
      sequence++;
      loading = false;
      unwatch?.();
      unwatch = undefined;
    }
  });
  return {
    acceptModels,
    entry,
    inheritedModel: () => modelLabel(sources(), inherited()),
    label,
    close: () => popover.close(false),
    toggle(trigger) {
      popover.toggle(trigger);
      if (!popover.isOpen) return;
      void refresh();
      if (local())
        unwatch = programs.watch(() => {
          paint();
          popover.render();
        });
    }
  };
}
