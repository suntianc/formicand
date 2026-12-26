import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { LEVEL_LABELS } from "./model-picker.js";
import { modelLogo, sourceLogo } from "./model-sources.js";

const ROW = 36;
const HEADING = 28;
const PAD = 8;
const BUFFER = 4;

/** The listbox owns focus, so scrolling past a virtual row cannot detach the focused element. */
export function createModelResults(list, onPick) {
  const content = list.firstElementChild;
  let options = [];
  let cursor = 0;
  let selected;
  let defaultModel;
  let showSource;
  let frame;
  let rendered;
  const optionId = (index) => `${list.id}-${index}`;

  function row(index) {
    const { entry, level, heading, top } = options[index];
    const { source, id, name, profileId } = entry;
    const active = selected === entry;
    const tag = level ? LEVEL_LABELS[level] : !showSource && entry === defaultModel ? ui("默认") : "";
    const description = [name, tag, source.name].filter(Boolean).join(" · ");
    const label = name === id ? description : `${description} (${id})`;
    const group = heading
      ? `<div role="presentation" class="model-result-group" style="top:${top - HEADING - 1}px">${esc(heading)}</div>`
      : "";
    return `${group}<div id="${optionId(index)}" role="option" aria-label="${esc(label)}" title="${esc(label)}" aria-selected="${active}" aria-setsize="${options.length}" aria-posinset="${index + 1}"
      class="model-result${index === cursor ? " is-current" : ""}" style="top:${top}px" data-index="${index}" data-model="${esc(id)}"${profileId ? ` data-profile="${esc(profileId)}"` : ""} data-view-key="${esc(source.key + "/" + id)}">
      ${showSource ? sourceLogo(source, 15, id) : modelLogo(entry, 15)}<span class="model-result-name">${esc(name)}</span>${tag ? `<small>${esc(tag)}</small>` : ""}
      ${showSource ? `<small class="model-result-source">${esc(source.name)}</small>` : ""}
      ${active ? icon("check") : ""}</div>`;
  }

  function paint() {
    if (!options.length || list.hidden) return;
    const top = list.scrollTop;
    // At most two group headings precede a row. Include a buffer above and below the viewport.
    const start = Math.max(0, Math.floor(top / (ROW + 1)) - BUFFER - 2);
    const end = Math.min(options.length, Math.ceil((top + list.clientHeight) / (ROW + 1)) + BUFFER);
    if (rendered?.start === start && rendered.end === end && rendered.cursor === cursor) return;
    rendered = { start, end, cursor };
    let html = cursor < start ? row(cursor) : "";
    for (let i = start; i < end; i++) html += row(i);
    if (cursor >= end) html += row(cursor);
    reconcileMarkup(content, html);
    list.setAttribute("aria-activedescendant", optionId(cursor));
  }

  function reveal() {
    const item = options[cursor];
    if (!item) return;
    const bottom = item.top + ROW + PAD;
    if (!cursor) list.scrollTop = 0;
    else if (item.top < list.scrollTop + PAD) list.scrollTop = item.top - PAD;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }

  function focus(index = cursor) {
    if (!options.length) return;
    cursor = Math.min(options.length - 1, Math.max(0, index));
    reveal();
    paint();
    list.focus({ preventScroll: true });
  }

  list.addEventListener(
    "scroll",
    () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = undefined;
          paint();
        });
    },
    { passive: true }
  );
  // On a mouse press the browser focuses the list before the click. Do not
  // scroll the target out from under the pointer to reveal the old cursor.
  list.addEventListener("focus", () => {
    if (list.matches(":focus-visible")) reveal();
  });
  list.addEventListener("click", (event) => {
    const target = event.target.closest("[data-index]");
    if (!target) return;
    cursor = Number(target.dataset.index);
    list.focus({ preventScroll: true });
    onPick(options[cursor]);
  });
  list.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const page = Math.max(1, Math.floor(list.clientHeight / (ROW + 1)));
    const next = {
      ArrowUp: cursor - 1,
      ArrowDown: cursor + 1,
      PageUp: cursor - page,
      PageDown: cursor + page,
      Home: 0,
      End: options.length - 1
    }[event.key];
    if (next !== undefined) focus(next);
    else if (event.key === "Enter" || event.key === " ") onPick(options[cursor]);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });

  return {
    focus,
    reveal,
    chooseFirst() {
      if (options.length) onPick(options[0]);
    },
    update(rows, state) {
      const previous = options[cursor]?.entry;
      options = rows;
      selected = state.selected;
      defaultModel = state.defaultModel;
      showSource = state.showSource;
      let y = PAD;
      for (const item of rows) {
        if (item.heading) y += HEADING + 1;
        item.top = y;
        y += ROW + 1;
      }
      const found = rows.findIndex(({ entry }) =>
        state.reset
          ? entry === state.current
          : entry.source.key === previous?.source.key && entry.id === previous.id
      );
      cursor = state.searching && state.reset ? 0 : Math.max(0, found);
      content.style.height = `${y + PAD - 1}px`;
      list.hidden = !rows.length;
      if (state.reset) reveal();
      rendered = undefined;
      if (list.hidden) {
        list.removeAttribute("aria-activedescendant");
        content.replaceChildren();
      } else paint();
    }
  };
}
