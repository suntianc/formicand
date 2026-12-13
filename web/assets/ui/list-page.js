import { icon } from "./icons.js";
import { ui } from "./language.js";
import { escapeHtml as esc } from "./html.js";

export const LIST_PAGE_SIZE = 10;

/** The owner keeps the cursor and the selection independent of the visible slice. */
export function listPage(items, cursor, size = LIST_PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  cursor.page = Math.max(0, Math.min(pages - 1, cursor.page ?? 0));
  const start = cursor.page * size;
  const button = (next, label, arrow) =>
    `<button class="settings-icon-button" type="button" data-list-page="${next}" aria-label="${esc(ui(label))}" ${next < 0 || next >= pages ? "disabled" : ""}>${icon(arrow)}</button>`;
  const pager =
    pages > 1
      ? `<div class="list-page">
    <span>${ui("共")} ${items.length}</span>
    ${button(cursor.page - 1, "上一页", "chevron-left")}
    <span aria-live="polite">${cursor.page + 1} / ${pages}</span>
    ${button(cursor.page + 1, "下一页", "chevron-right")}
  </div>`
      : "";
  return { rows: items.slice(start, start + size), pager };
}

export function listSearch(label, value = "") {
  return `<label class="provider-search list-search">${icon("search")}<input type="search" data-list-search aria-label="${esc(ui(label))}" placeholder="${esc(ui(label))}" value="${esc(value)}"></label>`;
}

export function modelMatches(model, term) {
  return [model.id, model.name].some((name) => name?.toLowerCase().includes(term));
}
