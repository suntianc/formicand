import { createPicker, DEFAULT_LEVELS, nearestLevel } from "./model-picker.js";
import { dismiss, toggle } from "./sidebar-menu.js";
import { $, icon, label, node, t } from "./sidebar-ui.js";

// The catalog contains user-supplied provider and model names.
function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}
function pickerIcon(name) {
  const svg = icon({ "chevron-left": "back", "chevron-right": "next", "rotate-ccw": "reset" }[name] || name);
  svg.classList.add("ui-icon");
  return svg.outerHTML;
}

// Two models on the same provider can have the same display name. Their IDs
// are unique, so show those in the picker while keeping the alias searchable.
function providerGroup({ name, models }) {
  const counts = new Map();
  for (const model of models) {
    const key = model.name || model.id;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    name,
    models: models.map((model) =>
      counts.get(model.name) > 1 ? { ...model, alias: model.name, name: model.id } : model
    )
  };
}

export function modelPicker() {
  const panel = $("model-menu");
  const trigger = $("model");
  let catalog = {},
    groups = [],
    models = [],
    selected,
    current,
    chosen,
    notice = "",
    explicit = false;
  const displayName = () => selected?.name || selected?.id || t("default_model");
  function levelLabel(key) {
    if (!key) return t("auto_effort");
    const name = t("level_" + key);
    return name === "level_" + key ? key : name;
  }
  const levels = () => selected?.levels ?? (selected ? DEFAULT_LEVELS : []);
  const isDefault = (model) =>
    catalog.connectionProfileId
      ? model.profileId === catalog.connectionProfileId
      : model.id === catalog.current;
  function fallback() {
    const connection = selected && isDefault(selected) && catalog.reasoningEffort;
    return nearestLevel(connection || selected?.reasoningEffort || catalog.reasoningEffort, levels());
  }
  function paint() {
    const effort = chosen ?? fallback();
    const name = $("model-name");
    name.replaceChildren(node("span", "truncate", displayName()));
    if (effort && effort !== "off") name.append(node("span", "model-effort", " · " + levelLabel(effort)));
    label(trigger, t("choose_model") + " · " + name.textContent);
    trigger.querySelector("img")?.remove();
    if (/^(gpt[-.]|o[1-9])|openai/i.test(selected?.id ?? "")) {
      const logo = node("img");
      logo.src = "openai.svg";
      logo.alt = "";
      trigger.prepend(logo);
    }
  }
  const picker = createPicker({
    panel,
    esc: escapeHtml,
    icon: pickerIcon,
    levelLabel,
    labels: {
      reset: t("reset_effort"),
      effort: t("effort"),
      default: t("default_effort"),
      current: (model) => t("choose_model") + ", " + model,
      choose: t("choose_model"),
      search: t("search_models"),
      placeholder: t("search_models"),
      empty: t("no_models"),
      back: t("back_effort")
    },
    view() {
      return {
        model: displayName(),
        chosen,
        fallback: fallback(),
        levels: levels(),
        notice,
        searchThreshold: 5,
        models: selected ? [selected.id] : [],
        groups: groups.map((group) => ({
          name: group.name,
          models: group.models.map((model) => ({
            id: model.id,
            name: model.name,
            alias: model.alias,
            profileId: model.profileId,
            active: model === selected,
            isDefault: isDefault(model)
          }))
        }))
      };
    },
    chooseModel(id, profileId) {
      const match = models.find((model) => model.id === id && (model.profileId ?? null) === profileId);
      if (!match) return;
      selected = match;
      const kept = nearestLevel(chosen, levels());
      notice = chosen && kept !== chosen ? t("effort_adjusted", levelLabel(chosen), levelLabel(kept)) : "";
      chosen = kept;
      explicit = true;
      paint();
    },
    chooseLevel(value) {
      chosen = value;
      explicit = true;
      notice = "";
      paint();
      picker.render({ focus: true });
    }
  });
  trigger.onclick = () => {
    if (!toggle(trigger, panel)) return;
    panel.style.setProperty("--anchor", innerHeight - trigger.getBoundingClientRect().top + 7 + "px");
    notice = "";
    picker.open();
  };
  function apply() {
    const target = explicit ? selected : current;
    if (!target) return;
    const { id, profileId, thinkingLevel } = target;
    selected =
      (profileId && models.find((m) => m.profileId === profileId)) ||
      (profileId && models.find((m) => m.id === id && m.profileId?.split("#")[0] === profileId)) ||
      (!profileId && models.find((m) => m.id === id)) ||
      (id ? { id, profileId } : undefined);
    chosen = nearestLevel(explicit ? chosen : thinkingLevel, levels());
    paint();
    if (!panel.hidden) picker.render();
  }
  paint();
  return {
    reset() {
      if (!panel.hidden) dismiss();
      catalog = {};
      groups = [];
      models = [];
      explicit = false;
      current = undefined;
      selected = undefined;
      chosen = undefined;
      paint();
    },
    load(data) {
      catalog = data;
      groups = (data.providers ?? [])
        .filter((p) => p.models.length)
        .sort((a, b) => Number(b.id === data.mainProviderId) - Number(a.id === data.mainProviderId))
        .map(providerGroup);
      if (!groups.length)
        groups = [
          {
            name: data.provider?.name,
            models: (data.models ?? []).map((id) => ({
              id,
              profileId: id === data.current ? data.connectionProfileId : undefined,
              levels: data.levels?.[id]?.levels
            }))
          }
        ];
      models = groups.flatMap((group) => group.models);
      if (!current?.profileId && (!current?.id || current.id === data.current))
        current = {
          id: data.current,
          profileId: data.connectionProfileId,
          thinkingLevel: current?.thinkingLevel
        };
      apply();
    },
    use(id, profileId, thinkingLevel) {
      if (explicit || !id) return;
      if (
        current?.id === id &&
        ((!profileId && !thinkingLevel) ||
          (current.profileId === profileId && current.thinkingLevel === thinkingLevel))
      )
        return;
      current = { id, profileId, thinkingLevel };
      apply();
    },
    accepted() {
      explicit = false;
    },
    values() {
      return explicit
        ? { model: selected?.id, profileId: selected?.profileId, thinkingLevel: chosen ?? fallback() }
        : {};
    }
  };
}
