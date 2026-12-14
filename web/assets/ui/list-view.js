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

export function listSearch(label, value = "") {
  return `<label class="provider-search list-search">${icon("search")}<input type="search" data-list-search aria-label="${esc(ui(label))}" placeholder="${esc(ui(label))}" value="${esc(value)}"></label>`;
}

export function modelMatches(model, term) {
  return [model.id, model.name].some((name) => name?.toLowerCase().includes(term));
}
