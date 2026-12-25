import { icon } from "./icons.js";
import { ui } from "./language.js";
import { escapeHtml as esc } from "./html.js";

/** Keep the active row, keyboard focus and scroll position on list-only changes. */
export function selectListRow(list, row, attribute = "aria-current") {
  const previous = list.querySelector(`[${attribute}="true"]`);
  if (previous === row) return;
  previous?.setAttribute(attribute, "false");
  row.setAttribute(attribute, "true");
}

/** The search box above a list; `attribute` is how its page finds the input. */
export function searchField(label, attribute, value = "") {
  const text = esc(ui(label));
  return `<label class="search-field">${icon("search")}<input type="search" ${attribute} aria-label="${text}" placeholder="${text}" value="${esc(value)}" autocomplete="off" spellcheck="false"></label>`;
}

/** What a list says when it has no rows. A page with nothing in it yet adds a symbol. */
export const emptyRow = (text, symbol = "", tag = "li") =>
  `<${tag} class="list-empty">${symbol ? icon(symbol) : ""}${esc(text)}</${tag}>`;

export function modelMatches(model, term) {
  return [model.id, model.name].some((name) => name?.toLowerCase().includes(term));
}
