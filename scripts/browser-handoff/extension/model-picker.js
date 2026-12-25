// The unpacked extension loads this file directly. The desktop bundles it with
// its own translations and icon renderer. Keep the picker independent of both hosts.
/**
 * The composer's model and reasoning control (#27). One button opens a
 * popover whose first page sets the reasoning effort on a rail of the
 * levels this model accepts, and whose second page picks the model. Choices
 * apply at once and the popover stays open; Esc or a click outside closes it.
 */

/** Pi's levels, low to high: the order the rail runs in. */
export const LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Offered when nothing says which levels a model accepts. */
export const DEFAULT_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"];

/** The accepted level nearest to `level`; a tie goes to the lower, cheaper one. */
export function nearestLevel(level, levels) {
  if (!level || levels.includes(level) || !levels.length) return level;
  const at = LEVEL_ORDER.indexOf(level);
  return levels.reduce((best, next) =>
    Math.abs(LEVEL_ORDER.indexOf(next) - at) < Math.abs(LEVEL_ORDER.indexOf(best) - at) ? next : best
  );
}

/** Both layouts use the same notches, pointer capture, keyboard controls and glide. */
export function effortRailMarkup({ levels, level, effort, levelLabel, esc, unselected = false }) {
  if (!levels.length) return "";
  const min = unselected ? -1 : 0;
  const at = Math.max(min, levels.indexOf(level));
  const label = levelLabel(level);
  return `<div class="effort-rail" role="slider" tabindex="0" aria-label="${esc(effort)}" aria-valuemin="${min}" aria-valuemax="${levels.length - 1}" aria-valuenow="${at}" aria-valuetext="${esc(label)}" style="--steps: ${levels.length}; --at: ${Math.max(0, at)}">
        <span class="effort-fill" aria-hidden="true"></span>
        ${levels.map((value, index) => `<span class="effort-notch${index < at ? " is-passed" : ""}" data-thinking-level="${esc(value)}" style="--i: ${index}" aria-hidden="true"></span>`).join("")}
        <span class="effort-knob" aria-hidden="true"></span>
      </div>`;
}

export function bindEffortRail(panel, { levels, levelLabel, chooseLevel }) {
  /** Where the pointer sits on the rail, in levels: 0 to the last, unrounded. */
  const positionAt = (box, count, clientX) => {
    // Both hosts inset the first and last stops by 15px, even on a thinner track.
    const share = (clientX - box.left - 15) / Math.max(1, box.width - 30);
    return Math.min(1, Math.max(0, share)) * (count - 1);
  };
  // While dragging the knob stays under the pointer; the choice is made when
  // the pointer lets go, at the nearest notch. The heading names that notch as it moves.
  const preview = (rail, choices, position) => {
    const index = Math.round(position);
    rail.style.setProperty("--at", String(Number(position.toFixed(4))));
    const name = panel.querySelector(".effort-level-name");
    if (name) name.textContent = levelLabel(choices[index]);
    rail
      .querySelectorAll(".effort-notch")
      .forEach((notch, at) => notch.classList.toggle("is-passed", at < index));
  };
  const commit = (index) => {
    const level = levels()[index];
    if (level) chooseLevel(level);
  };

  panel.addEventListener("pointerdown", (event) => {
    const rail = event.target.closest(".effort-rail");
    if (!rail || event.button !== 0) return;
    event.preventDefault();
    rail.focus();
    rail.setPointerCapture(event.pointerId);
    // A press glides to the notch under it; moving after that drags.
    const box = rail.getBoundingClientRect();
    const choices = levels();
    let position = positionAt(box, choices.length, event.clientX);
    preview(rail, choices, Math.round(position));
    const move = (next) => {
      rail.classList.add("is-dragging");
      position = positionAt(box, choices.length, next.clientX);
      preview(rail, choices, position);
    };
    const done = () => {
      rail.removeEventListener("pointermove", move);
      rail.classList.remove("is-dragging");
      commit(Math.round(position));
    };
    rail.addEventListener("pointermove", move);
    rail.addEventListener("lostpointercapture", done, { once: true });
  });

  panel.addEventListener("keydown", (event) => {
    const rail = event.target.closest(".effort-rail");
    if (!rail) return;
    const count = levels().length;
    const at = Number(rail.getAttribute("aria-valuenow"));
    const next = {
      ArrowLeft: at - 1,
      ArrowDown: at - 1,
      ArrowRight: at + 1,
      ArrowUp: at + 1,
      Home: 0,
      End: count - 1
    }[event.key];
    if (next === undefined) return;
    // The menu's own keys (on this same panel, added after this one) move between
    // items; on the rail they move the level, so the menu never sees them.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (at < 0 && next < 0) return;
    commit(Math.min(count - 1, Math.max(0, next)));
  });
}

/**
 * `view()` returns what to draw: { model, defaultModel, models, levels,
 * chosen (a level or null for the connection's default), fallback (the level
 * used when nothing is chosen), notice, modelsNote (a line under the model
 * list, such as that it is still being read) }.
 */
export function createPicker({ panel, view, chooseModel, chooseLevel, esc, icon, levelLabel, labels }) {
  let page = "effort";
  let query = "";

  // "Off" is not offered on the rail: a run either reasons at some level or
  // follows the connection's own setting.
  const railLevels = () => view().levels.filter((value) => value !== "off");

  const effortPage = () => {
    const { model, chosen, fallback, notice } = view();
    const levels = railLevels();
    const level = chosen || fallback;
    const label = levelLabel(level);
    const reset = labels.reset;
    const rail = effortRailMarkup({ levels, level, effort: labels.effort, levelLabel, esc });
    return `<div class="effort-head">
        <span class="effort-level"><span class="effort-level-name">${esc(label)}</span>${chosen ? "" : `<small>${esc(labels.default)}</small>`}</span>
        <button type="button" class="effort-reset" data-effort-reset aria-label="${esc(reset)}" title="${esc(reset)}"${chosen ? "" : " hidden"}>${icon("rotate-ccw")}</button>
        <button type="button" class="effort-model" data-picker-page="models" aria-label="${esc(labels.current(model))}"><span>${esc(model)}</span>${icon("chevron-right")}</button>
      </div>
      ${rail}${notice ? `<p class="effort-foot" role="status">${esc(notice)}</p>` : ""}`;
  };

  /**
   * Models grouped by provider. `groups` lists every usable provider with each
   * model's profile id; without it the Main connection's models form one group.
   */
  const modelsPage = () => {
    const { model, defaultModel, models, provider, groups, modelsNote, searchThreshold = 7 } = view();
    const sections = groups?.length
      ? groups
      : [
          {
            name: provider?.name,
            mark: provider?.mark,
            models: models.map((id) => ({ id, active: id === model, isDefault: id === defaultModel }))
          }
        ];
    const all = sections.flatMap((group) => group.models.map((entry) => ({ group, entry })));
    const term = query.trim().toLowerCase();
    const matches = term
      ? all.filter(({ group, entry }) =>
          `${group.name ?? ""} ${entry.alias || entry.name || ""} ${entry.id}`.toLowerCase().includes(term)
        )
      : all;
    const option = (group, entry) =>
      `<button type="button" class="model-option${entry.active ? " active" : ""}" data-model="${esc(entry.id)}"${entry.profileId ? ` data-profile="${esc(entry.profileId)}"` : ""} role="option" aria-selected="${entry.active}">${entry.mark ?? group.mark ?? ""}<span class="model-option-name">${esc(entry.name || entry.id)}</span>${entry.isDefault ? `<small>${esc(labels.default)}</small>` : ""}<span class="model-option-check">${entry.active ? icon("check") : ""}</span></button>`;
    const rows = matches
      .map(({ group, entry }, i) => {
        const heading =
          group.name && matches[i - 1]?.group !== group
            ? `<div class="picker-group" role="presentation">${esc(group.name)}</div>`
            : "";
        return heading + option(group, entry);
      })
      .join("");
    const results = `<div class="picker-models" role="listbox" aria-label="${esc(labels.choose)}">${rows}</div>
      ${!rows && term ? `<p class="picker-note" role="status">${esc(labels.empty)}</p>` : ""}`;
    const search =
      all.length > searchThreshold || query
        ? `<label class="picker-search">${icon("search")}<input type="search" aria-label="${esc(labels.search)}" placeholder="${esc(labels.placeholder)}" value="${esc(query)}" /></label>`
        : "";
    return {
      results,
      markup: `<div class="picker-head">
        <button type="button" class="picker-back" data-picker-page="effort" aria-label="${esc(labels.back)}">${icon("chevron-left")}</button>
        <span class="picker-title">${esc(labels.choose)}</span>
      </div>${search}<div class="picker-results">${results}</div>${modelsNote ? `<p class="picker-note" role="status">${esc(modelsNote)}</p>` : ""}`
    };
  };

  function render({ focus = false } = {}) {
    // A new level re-renders the page; the knob glides there from where it
    // was (a notch, or wherever a drag let go) instead of appearing at it.
    const before =
      panel.dataset.page === "effort" && page === "effort"
        ? panel.querySelector(".effort-rail")?.style.getPropertyValue("--at")
        : "";
    panel.dataset.page = page;
    if (page === "effort") {
      query = "";
      panel.innerHTML = effortPage();
    } else {
      const search = panel.querySelector(".picker-search input");
      const catalog = modelsPage();
      if (search && search === panel.ownerDocument.activeElement && !focus) {
        panel.querySelector(".picker-results").innerHTML = catalog.results;
        return;
      }
      panel.innerHTML = catalog.markup;
      panel.querySelector(".model-option.active")?.scrollIntoView?.({ block: "nearest" });
    }
    const rail = panel.querySelector(".effort-rail");
    const goal = rail?.style.getPropertyValue("--at");
    if (rail && before !== "" && before !== goal) {
      rail.style.setProperty("--at", before);
      rail.getBoundingClientRect();
      rail.style.setProperty("--at", goal);
    }
    if (!focus) return;
    const target =
      page === "effort"
        ? panel.querySelector(".effort-rail") || panel.querySelector(".effort-model")
        : panel.querySelector(".picker-search input") ||
          panel.querySelector(".model-option.active") ||
          panel.querySelector(".model-option") ||
          panel.querySelector(".picker-back");
    target?.focus();
  }

  bindEffortRail(panel, { levels: railLevels, levelLabel, chooseLevel });

  panel.addEventListener("input", (event) => {
    if (!event.target.matches(".picker-search input")) return;
    query = event.target.value;
    // Keep the input node alive for IME composition.
    panel.querySelector(".picker-results").innerHTML = modelsPage().results;
  });
  panel.addEventListener("click", (event) => {
    const target = event.target.closest("button");
    if (!target || !panel.contains(target)) return;
    if (target.dataset.pickerPage) {
      page = target.dataset.pickerPage;
      render({ focus: true });
    } else if (target.dataset.model) {
      chooseModel(target.dataset.model, target.dataset.profile || null);
      page = "effort";
      render({ focus: true });
    } else if (target.hasAttribute("data-effort-reset")) chooseLevel(null);
  });

  panel.addEventListener("keydown", (event) => {
    if (event.target.matches(".picker-search input")) {
      if (event.key === "Escape") return;
      event.stopImmediatePropagation();
      if (event.isComposing) return;
      if (["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) {
        event.preventDefault();
        const options = panel.querySelectorAll(".model-option");
        if (event.key === "Enter") options[0]?.click();
        else options[event.key === "ArrowUp" ? options.length - 1 : 0]?.focus();
      }
      return;
    }
    if (
      event.key === "ArrowLeft" &&
      panel.dataset.page === "models" &&
      !event.target.closest(".effort-rail")
    ) {
      event.preventDefault();
      page = "effort";
      render({ focus: true });
      return;
    }
  });

  return {
    render,
    open(start = "effort") {
      query = "";
      page = start;
      render({ focus: true });
    },
    get page() {
      return page;
    }
  };
}
