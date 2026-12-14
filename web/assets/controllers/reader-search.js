import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";

export function searchBar() {
  return `<div class="reader-find" hidden role="search">
    ${icon("search")}<input type="search" maxlength="256" placeholder="${ui("在文件中查找")}" aria-label="${ui("在文件中查找")}">
    <span data-find-count aria-live="polite"></span>
    <button type="button" data-find-prev aria-label="${ui("上一个匹配项")}">${icon("chevron-up")}</button>
    <button type="button" data-find-next aria-label="${ui("下一个匹配项")}">${icon("chevron-down")}</button>
    <button type="button" data-find-close aria-label="${ui("关闭查找")}">${icon("close")}</button>
  </div>`;
}

const LIMIT = 5000;
function occurrences(value, term, match) {
  const text = value.toLowerCase();
  let offset = 0;
  while ((offset = text.indexOf(term, offset)) >= 0) {
    if (!match(offset)) break;
    offset += term.length;
  }
}

// Long previews draw their rows as they scroll into view; they are searched by their rows.
const skipLists = {
  acceptNode: (node) =>
    node.nodeName === "FORMICAND-LINES" ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
};

function ranges(root, term) {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, skipLists);
  const hits = [];
  while (walker.nextNode() && hits.length < LIMIT) {
    const node = walker.currentNode;
    if (node.nodeType !== Node.TEXT_NODE) continue;
    if (
      node.parentElement.closest(
        "style,script,button,.line-number,.drawer-line-number,.drawer-pdf-pager,.artifact-preview-note,.code-block-head,th[scope=row]"
      )
    )
      continue;
    if (!node.parentElement.getClientRects().length) continue;
    occurrences(node.data, term, (start) => {
      if (start + term.length > node.length) return false;
      const range = doc.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + term.length);
      hits.push({ range });
      return hits.length < LIMIT;
    });
  }
  return hits;
}

function rowHits(list, term, hits) {
  for (let row = list.first; row < list.count && hits.length < LIMIT; row++) {
    const texts = list.texts(row);
    for (let cell = 0; cell < texts.length && hits.length < LIMIT; cell++)
      occurrences(texts[cell] ?? "", term, (start) => {
        hits.push({ list, row, cell, start });
        return hits.length < LIMIT;
      });
  }
}

export function createReaderSearch() {
  let session, bar, field, panel, mark, timer, runSearch;
  function clearHighlight() {
    clearTimeout(timer);
    if (mark) {
      mark.highlights?.delete("reader-current");
      mark = undefined;
    }
  }
  function close(focus = true) {
    clearHighlight();
    if (!session) return false;
    session = undefined;
    if (bar) bar.hidden = true;
    if (focus) panel?.querySelector("[data-find-file]")?.focus({ preventScroll: true });
    return true;
  }
  function show(scroll = true) {
    if (!bar || !session) return;
    clearHighlight();
    const { hits, index } = session;
    bar.querySelector("[data-find-count]").textContent = hits.length
      ? `${index + 1} / ${hits.length}${hits.length === LIMIT ? "+" : ""}`
      : session.term
        ? ui("无匹配")
        : "";
    for (const button of bar.querySelectorAll("[data-find-prev],[data-find-next]"))
      button.disabled = hits.length < 2;
    const hit = hits[index];
    if (!hit) return;
    const range = hit.range ?? hit.list.range(hit.row, hit.cell, hit.start, session.term.length);
    if (!range) return;
    const node = range.startContainer.parentElement;
    const win = node.ownerDocument.defaultView;
    if (win.CSS.highlights) {
      win.CSS.highlights.set("reader-current", new win.Highlight(range));
      mark = win.CSS;
    }
    if (scroll) node.scrollIntoView({ block: "center", inline: "nearest" });
  }
  function bind(drawer, key) {
    if (session?.key !== key) close(false);
    panel = drawer;
    bar = panel.querySelector(".reader-find");
    if (!bar) return;
    field = bar.querySelector("input");
    const move = (delta) => {
      const n = session.hits.length;
      if (!n) return;
      session.index = (session.index + n + delta) % n;
      show();
    };
    function find(reset) {
      const term = field.value.trim().toLowerCase();
      const frame = panel.querySelector(".reader-html");
      const root =
        frame?.contentDocument?.body ??
        panel.querySelector(".office-doc")?.shadowRoot ??
        panel.querySelector(".drawer-content");
      const hits = term ? ranges(root, term) : [];
      const list = root.querySelector("formicand-lines");
      if (term && list) {
        rowHits(list, term, hits);
        // Colours arrive after the rows are drawn and replace their text: mark the match again.
        list.onpaint = (start, end) => {
          const hit = session?.hits[session.index];
          if (hit?.list === list && hit.row >= start && hit.row < end) show(false);
        };
      }
      session = {
        key,
        term,
        hits,
        index: reset ? 0 : Math.min(session?.index ?? 0, Math.max(0, hits.length - 1))
      };
      show();
    }
    function open() {
      bar.hidden = false;
      field.value = session?.term ?? "";
      field.focus();
      field.select();
      find(!session);
    }
    panel.querySelector("[data-find-file]").addEventListener("click", open);
    bar.querySelector("[data-find-prev]").onclick = () => move(-1);
    bar.querySelector("[data-find-next]").onclick = () => move(1);
    bar.querySelector("[data-find-close]").onclick = () => close();
    field.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => find(true), 100);
    };
    field.onkeydown = (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (field.value.trim().toLowerCase() !== session.term) find(true);
        else move(event.shiftKey ? -1 : 1);
      }
    };
    runSearch = find;
    if (session) open();
  }
  return {
    close,
    bind,
    refresh() {
      if (session) runSearch?.(true);
    },
    unbind(keepQuery) {
      if (keepQuery) {
        clearHighlight();
        // Keep just the query and match index when navigating to another page.
        if (session) session = { key: session.key, term: session.term, index: session.index };
      } else close(false);
      runSearch = bar = field = panel = undefined;
    }
  };
}
