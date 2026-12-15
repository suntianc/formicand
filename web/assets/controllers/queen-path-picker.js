import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { fileSymbol } from "../ui/attachment-cards.js";

/** Complete @ against the paired Queen's working folder. Local paths never enter a query. */
export function createQueenPathPicker({ form, input, client, enabled, add }) {
  const menu = document.createElement("div");
  menu.className = "att-paths";
  menu.id = "queen-attachment-paths";
  menu.hidden = true;
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", ui("Queen 工作目录"));
  form.append(menu);
  let timer, controller, start, end;
  // Retain the exact directory chosen from Queen. Its name can contain spaces and @.
  let selection;
  let rows = [];
  let current = 0;
  function close() {
    clearTimeout(timer);
    controller?.abort();
    controller = undefined;
    menu.hidden = true;
    menu.replaceChildren();
    rows = [];
    input.removeAttribute("aria-controls");
    input.removeAttribute("aria-activedescendant");
  }
  function highlight(index) {
    current = (index + rows.length) % rows.length;
    for (const [i, element] of [...menu.querySelectorAll('[role="option"]')].entries()) {
      element.setAttribute("aria-selected", String(i === current));
      if (i === current) {
        input.setAttribute("aria-activedescendant", element.id);
        element.scrollIntoView({ block: "nearest" });
      }
    }
  }
  async function search(query) {
    const request = new AbortController();
    controller = request;
    try {
      const { files } = await client.request("/brain/paths?" + new URLSearchParams({ q: query }), {
        signal: request.signal
      });
      if (request.signal.aborted || !files.length) return;
      rows = files;
      menu.innerHTML =
        `<div class="att-title">${esc(ui("Queen 工作目录"))}</div>` +
        rows
          .map(
            (file, i) =>
              `<div data-att-path="${i}" role="option" id="queen-attachment-${i}" title="${esc(file.path)}">${fileSymbol(file)}<span>${esc(file.name)}</span>${file.kind === "directory" ? `<button type="button" tabindex="-1" data-att-enter aria-label="${esc(ui`打开 ${file.name}`)}">${icon("chevron-right")}</button>` : ""}</div>`
          )
          .join("");
      menu.hidden = false;
      input.setAttribute("aria-controls", menu.id);
      highlight(0);
    } catch (error) {
      if (!request.signal.aborted) console.warn("Queen 文件列表读取失败", error);
    }
  }
  function changed() {
    close();
    if (!enabled() || input.selectionStart !== input.selectionEnd) return;
    const text = input.value.slice(0, input.selectionStart);
    let query;
    if (
      selection &&
      text.startsWith(selection.prefix) &&
      !/[\s@\\:]/u.test(text.slice(selection.prefix.length))
    ) {
      start = selection.start;
      query = text.slice(start + 1);
    } else {
      selection = undefined;
      const token = /(?:^|\s)@([^\s@\\:]{0,512})$/u.exec(text);
      if (!token) return;
      query = token[1];
      start = text.length - query.length - 1;
    }
    if (
      query.length > 512 ||
      /^(?:\/|~|\.\.?\/)/.test(query) ||
      query.split("/").some((part) => part === ".." || part === ".")
    )
      return;
    end = text.length;
    timer = setTimeout(() => void search(query), 130);
  }
  function choose(index, enter) {
    const file = rows[index];
    if (!file || !enabled()) return;
    const folder = enter && file.kind === "directory";
    if (!folder && !add(file)) return;
    close();
    input.setRangeText(folder ? "@" + file.path.slice(5) + "/" : "", start, end, "end");
    selection = folder ? { prefix: input.value.slice(0, input.selectionStart), start } : undefined;
    input.focus({ preventScroll: true });
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  menu.addEventListener("mousedown", (event) => event.preventDefault());
  menu.addEventListener("click", (event) => {
    const row = event.target.closest("[data-att-path]");
    if (row) choose(Number(row.dataset.attPath), Boolean(event.target.closest("[data-att-enter]")));
  });
  input.addEventListener("input", changed);
  input.addEventListener("blur", close);
  input.addEventListener("click", changed);
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.shiftKey || menu.hidden) return;
    if (event.key === "ArrowDown") highlight(current + 1);
    else if (event.key === "ArrowUp") highlight(current - 1);
    else if (event.key === "Escape") close();
    else if (event.key === "Enter" || event.key === "Tab") choose(current, event.key === "Tab");
    else {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) close();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  });
  return {
    close() {
      selection = undefined;
      close();
    }
  };
}
