import { $, button, icon, node, t } from "./sidebar-ui.js";

let anchor;
const menu = $("menu");
export function dismiss() {
  if (anchor) anchor.setAttribute("aria-expanded", "false");
  menu.hidden = true;
  anchor = undefined;
}
document.addEventListener("pointerdown", (e) => {
  if (!menu.hidden && !menu.contains(e.target) && !anchor?.contains(e.target)) dismiss();
});
document.addEventListener("keydown", (e) => {
  if (menu.hidden) return;
  if (e.key === "Escape") {
    anchor?.focus();
    dismiss();
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const items = [...menu.querySelectorAll("button")];
    const index = items.indexOf(document.activeElement);
    items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  }
});
window.addEventListener("resize", dismiss);
export function show(anchorButton, items) {
  if (anchorButton === anchor) return dismiss();
  dismiss();
  anchor = anchorButton;
  anchor.setAttribute("aria-expanded", "true");
  menu.replaceChildren(
    ...items.map((item) => {
      if (typeof item === "string") return node("div", "menu-heading", item);
      const [title, fn, checked] = item;
      const row = button(title, () => {
        dismiss();
        fn();
      });
      row.replaceChildren(node("span", "truncate", title));
      if (checked !== undefined) row.setAttribute("aria-pressed", String(checked));
      if (checked) row.append(icon("check"));
      return row;
    })
  );
  menu.hidden = false;
  const rect = anchor.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, rect.left)) + "px";
  menu.style.top =
    Math.max(
      8,
      Math.min(
        innerHeight - menu.offsetHeight - 8,
        rect.top > innerHeight / 2 ? rect.top - menu.offsetHeight - 7 : rect.bottom + 6
      )
    ) + "px";
  menu.querySelector('[aria-pressed="true"],button')?.focus({ preventScroll: true });
}
export function modelPicker() {
  let models = [],
    selected,
    current,
    effort,
    explicit = false;
  const level = (key) => (t("level_" + key) === "level_" + key ? key : t("level_" + key));
  function paint() {
    const label =
      (selected?.name || selected?.id || t("default_model")) + (effort ? " · " + level(effort) : "");
    $("model-name").textContent = label;
    $("model").title = label;
    $("model").querySelector("img")?.remove();
    if (/^(gpt[-.]|o[1-9])|openai/i.test(selected?.id ?? "")) {
      const logo = node("img");
      logo.src = "openai.svg";
      logo.alt = "";
      $("model").prepend(logo);
    }
  }
  function open() {
    const items = [t("models")];
    for (const model of models) {
      items.push([
        (model.name || model.id) + (model.provider ? " · " + model.provider : ""),
        () => {
          selected = model;
          effort = model.reasoningEffort;
          explicit = true;
          paint();
        },
        selected === model
      ]);
    }
    if (!models.length) items.push([t("default_model"), () => {}, true]);
    if (selected?.levels?.length) {
      items.push(t("effort"));
      for (const value of selected.levels)
        items.push([
          level(value),
          () => {
            effort = value;
            explicit = true;
            paint();
          },
          value === effort
        ]);
    }
    show($("model"), items);
  }
  $("model").onclick = open;
  function apply() {
    if (explicit || !current) return;
    const { id, profileId, thinkingLevel } = current;
    selected =
      (profileId && models.find((m) => m.profileId === profileId)) ||
      (profileId && models.find((m) => m.id === id && m.profileId?.split("#")[0] === profileId)) ||
      (!profileId && models.find((m) => m.id === id)) ||
      (id ? { id, profileId } : undefined);
    effort = thinkingLevel ?? selected?.reasoningEffort;
    paint();
  }
  paint();
  return {
    reset() {
      models = [];
      explicit = false;
      current = undefined;
      selected = undefined;
      effort = undefined;
      paint();
    },
    load(data) {
      models = (data.providers ?? []).flatMap((p) => p.models.map((m) => ({ ...m, provider: p.name })));
      if (!models.length)
        models = (data.models ?? []).map((id) => ({ id, levels: data.levels?.[id]?.levels }));
      if (!current?.profileId && (!current?.id || current.id === data.current))
        current = {
          id: data.current,
          profileId: data.connectionProfileId,
          thinkingLevel: current?.thinkingLevel ?? data.reasoningEffort
        };
      apply();
    },
    use(id, profileId, thinkingLevel) {
      if (explicit || !id || (!profileId && !thinkingLevel && current?.id === id)) return;
      current = { id, profileId, thinkingLevel };
      apply();
    },
    accepted() {
      explicit = false;
    },
    values() {
      return explicit ? { model: selected?.id, profileId: selected?.profileId, thinkingLevel: effort } : {};
    }
  };
}
