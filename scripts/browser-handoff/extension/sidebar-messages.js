import { button, icon, label, node, notify, report, t, when } from "./sidebar-ui.js";
import { pastActivity } from "./sidebar-progress.js";
import { readable } from "./sidebar-pages.js";

function link(url, text) {
  if (!readable(url)) return document.createTextNode(text);
  const a = node("a", "", text);
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}
function copy(text) {
  navigator.clipboard.writeText(text).then(() => notify(t("copied")), report);
}

// Repeated numbers and the optional list row share one lookup and its result.
function citation(source, index, locate) {
  let pending = false;
  let failed = false;
  let fallback;
  async function jump({ currentTarget }) {
    dismissPreview();
    if (pending) return;
    pending = true;
    currentTarget.setAttribute("aria-busy", "true");
    try {
      const { status } = await locate(source);
      failed = status !== "located";
      if (failed && currentTarget.isConnected)
        notify(t(status === "changed" ? "source_failed" : "page_unavailable"));
    } catch (error) {
      failed = true;
      if (currentTarget.isConnected) report(error);
    } finally {
      if (fallback) fallback.hidden = !failed;
      currentTarget.removeAttribute("aria-busy");
      pending = false;
    }
  }
  function excerpt() {
    const box = node("aside", "source-quote");
    const title = node("div", "source-title");
    if (index) title.append(node("span", "number", String(index)));
    const page = link(source.url, source.title || source.url);
    page.className = "truncate";
    page.title = t("open_page");
    const locateButton = button(index ? t("locate_quote", index) : t("locate"), jump, "locate");
    locateButton.append(t("locate"));
    title.append(page, locateButton);
    fallback = link(source.url, t("open_page"));
    fallback.hidden = !failed;
    box.append(title, node("div", "quote-text", source.quote), fallback);
    return box;
  }
  return { excerpt, mark: () => citationMark(index, source, jump) };
}

let previewAnchor;
function dismissPreview() {
  const preview = document.getElementById("citation-preview");
  if (!preview) return;
  preview.previousElementSibling.removeAttribute("aria-describedby");
  preview.remove();
  previewAnchor = undefined;
}

function showPreview(mark, source) {
  if (mark.nextElementSibling) return;
  dismissPreview();
  const rect = mark.getBoundingClientRect();
  previewAnchor = rect;
  const bounds = mark.closest("main").getBoundingClientRect();
  const above = rect.top - bounds.top;
  const below = bounds.bottom - rect.bottom;
  const preview = node("span", "citation-preview");
  preview.id = "citation-preview";
  preview.setAttribute("role", "tooltip");
  preview.style.maxHeight = Math.max(above, below) + "px";
  const card = node("span", "preview-card");
  const title = node("span", "source-title");
  title.append(
    node("span", "number", mark.textContent),
    node("span", "truncate", source.title || source.url)
  );
  const text = node("span", "preview-text", source.quote);
  // A scrollable excerpt would otherwise take the next Tab stop in Chromium.
  text.tabIndex = -1;
  card.append(title, text);
  preview.append(card);
  mark.after(preview);
  mark.setAttribute("aria-describedby", preview.id);
  // Keep the next line and source list clear whenever the preview fits above.
  const { width, height } = preview.getBoundingClientRect();
  preview.style.left =
    Math.max(12, Math.min(innerWidth - width - 12, rect.left + (rect.width - width) / 2)) + "px";
  if (above >= height || above > below) preview.style.bottom = innerHeight - rect.top + "px";
  else preview.style.top = rect.bottom + "px";
}

function citationMark(index, source, jump) {
  const wrap = node("span", "citation");
  const mark = node("button", "number", String(index));
  mark.type = "button";
  mark.setAttribute("aria-label", t("locate_quote", index));
  function close() {
    if (mark.hasAttribute("aria-describedby")) dismissPreview();
  }
  wrap.onpointerenter = (event) => {
    if (event.pointerType !== "touch") showPreview(mark, source);
  };
  wrap.onpointerleave = () => {
    if (!mark.matches(":focus-visible")) close();
  };
  mark.onfocus = () => {
    if (mark.matches(":focus-visible")) showPreview(mark, source);
  };
  mark.onblur = close;
  mark.onclick = jump;
  wrap.append(mark);
  return wrap;
}

window.addEventListener("resize", dismissPreview);
window.addEventListener("blur", dismissPreview);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") dismissPreview();
});
document.addEventListener(
  "scroll",
  (event) => {
    const preview = document.getElementById("citation-preview");
    if (!preview || !event.target.contains(preview)) return;
    // Scrolling a focused number into view can deliver a scroll event after focus.
    const rect = preview.previousElementSibling.getBoundingClientRect();
    if (rect.top !== previewAnchor.top || rect.left !== previewAnchor.left) dismissPreview();
  },
  { capture: true, passive: true }
);

// Build only text nodes and known elements. Page content and assistant output
// never become extension HTML, remote images or scriptable links.
function inline(parent, text, cite) {
  const parts =
    /〔(\d{1,2})〕|\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gu;
  let from = 0;
  for (const match of text.matchAll(parts)) {
    parent.append(text.slice(from, match.index));
    if (match[1]) parent.append(cite(Number(match[1])) ?? match[0]);
    else if (match[2]) parent.append(node("code", "", match[2]));
    else if (match[3]) parent.append(node("strong", "", match[3]));
    else parent.append(link(match[5], match[4]));
    from = match.index + match[0].length;
  }
  parent.append(text.slice(from));
}

function checklist(entries, heading, cite, key, checks) {
  const group = node("section", "checklist");
  const head = node("div", "list-title");
  const counter = node("span");
  head.append(node("strong", "", heading || t("checklist")), counter);
  group.append(head);
  const rows = [];
  const update = () => {
    counter.textContent = rows.filter(({ checked }) => checked).length + " / " + rows.length;
  };
  head.append(
    button(
      t("copy"),
      () =>
        copy(entries.map((entry, i) => "- [" + (rows[i].checked ? "x" : " ") + "] " + entry.text).join("\n")),
      "copy"
    )
  );
  entries.forEach((entry, i) => {
    const line = node("div", "entry");
    const box = node("input");
    box.type = "checkbox";
    label(box, entry.text);
    const uid = key + "-" + i;
    box.checked = checks.get(uid) ?? entry.done;
    box.onchange = () => {
      checks.set(uid, box.checked);
      update();
    };
    rows.push(box);
    const body = node("span");
    inline(body, entry.text, cite);
    line.append(box, body);
    group.append(line);
  });
  update();
  return group;
}

function markdown(parent, value, cite, key, checks) {
  const lines = value.trim().split(/\r?\n/);
  const todo = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const fence = line.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const code = [];
      const end = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (++i < lines.length && !end.test(lines[i])) code.push(lines[i]);
      parent.append(node("pre", "", code.join("\n")));
      continue;
    }
    const heading = line.match(/^(?:#{1,6}\s+(.+)|\*\*(.+)\*\*)$/);
    if (todo.test(line) || (heading && todo.test(lines[i + 1] ?? ""))) {
      if (heading) i++;
      const entries = [];
      while (i < lines.length) {
        const match = lines[i].match(todo);
        if (!match) break;
        entries.push({ text: match[2], done: match[1] !== " " });
        i++;
      }
      parent.append(checklist(entries, heading?.[1] || heading?.[2], cite, key + "-" + i, checks));
      i--;
      continue;
    }
    if (
      line.startsWith("|") &&
      /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1] || "")
    ) {
      const wrap = node("div", "table-wrap");
      const table = node("table");
      const row = (value, tag) => {
        const tr = node("tr");
        for (const item of value
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")) {
          const cell = node(tag);
          inline(cell, item.trim(), cite);
          tr.append(cell);
        }
        table.append(tr);
      };
      row(line, "th");
      i++;
      while (lines[i + 1]?.trim().startsWith("|")) row(lines[++i], "td");
      wrap.append(table);
      parent.append(wrap);
      continue;
    }
    const list = line.match(/^([-*+]|\d+[.)])\s+(.+)/);
    if (list) {
      const tag = /^\d/.test(list[1]) ? "ol" : "ul";
      let group = parent.lastElementChild;
      if (group?.localName !== tag || !lines[i - 1]?.trim()) {
        group = node(tag);
        if (tag === "ol") group.start = parseInt(list[1], 10);
        parent.append(group);
      }
      const item = node("li");
      inline(item, list[2], cite);
      group.append(item);
      continue;
    }
    if (/^(---+|\*\*\*+)$/.test(line)) {
      parent.append(node("hr"));
      continue;
    }
    const paragraph = node(heading ? "h4" : line.startsWith(">") ? "blockquote" : "p");
    inline(paragraph, heading?.[1] || heading?.[2] || line.replace(/^>\s?/, ""), cite);
    parent.append(paragraph);
  }
}

function citationList(entries, key, open) {
  const list = node("details", "citation-list");
  list.dataset.turn = "sources-" + key;
  const summary = node("summary");
  summary.append(icon("book"), t("citation_sources", entries.length), icon("down"));
  list.append(summary);
  function populate() {
    if (!list.open) return;
    list.ontoggle = null;
    list.append(...entries.map((entry) => entry.excerpt()));
  }
  if (open.has(list.dataset.turn)) {
    list.open = true;
    populate();
  } else list.ontoggle = populate;
  return list;
}

function answer(message, locate, checks, key, showAuthor, pages, open) {
  const article = node("article", "answer");
  if (message.live) article.setAttribute("aria-busy", "true");
  if (showAuthor) {
    const author = node("header", "author");
    const avatar = node("img");
    avatar.src = "overview.webp";
    avatar.alt = "";
    author.append(avatar, node("strong", "", "Maestro"), node("time", "", when(message.timestamp, true)));
    article.append(author);
    for (const page of pages) {
      const read = link(
        page.url,
        t(
          page.reused ? "referenced" : page.saved ? "saved_page" : "read",
          page.title || new URL(page.url).hostname
        )
      );
      if (read.nodeType !== Node.ELEMENT_NODE) continue;
      read.className = "read-page";
      read.replaceChildren(icon("book"), node("span", "truncate", read.textContent), icon("next"));
      read.title = page.truncated ? t("shortened") : page.url;
      if (page.truncated) read.append("…");
      if (page.incomplete) {
        const note = t("page_" + page.incomplete);
        read.append(node("small", "page-coverage", note));
        read.title = note + " · " + page.url;
      }
      article.append(read);
    }
  }
  const citations = (message.sources ?? []).map((source, i) =>
    source.quote ? citation(source, i + 1, locate) : undefined
  );
  const body = node("div", "reply-body");
  markdown(body, message.text, (n) => citations[n - 1]?.mark(), key, checks);
  article.append(body);
  if (message.live) return article;
  const entries = citations.filter(Boolean);
  if (entries.length) article.append(citationList(entries, key, open));
  const actions = node("div", "reply-actions");
  actions.append(button(t("copy"), () => copy(message.text), "copy"));
  article.append(actions);
  return article;
}

// Preserve completed blocks, selections and scrollable code while the last
// paragraph grows. Reparse Markdown so a split delimiter may change its type.
function reconcile(parent, next) {
  const children = [...next.childNodes];
  for (const [i, child] of children.entries()) {
    const old = parent.childNodes[i];
    if (!old) parent.append(child);
    else if (old.isEqualNode(child)) continue;
    else if (old.nodeType === Node.TEXT_NODE && child.nodeType === Node.TEXT_NODE) old.data = child.data;
    else if (old.nodeName === child.nodeName && ["P", "H4", "PRE"].includes(child.nodeName))
      reconcile(old, child);
    else old.replaceWith(child);
  }
  while (parent.childNodes.length > children.length) parent.lastChild.remove();
}

export function renderLive(parent, messages, partial, checks) {
  let article = parent.querySelector(".answer[aria-busy=true]");
  // Web references become numbered links only once the backend validates
  // them against the captured passages. Hide a marker split across frames.
  const text = partial.replace(/\[\[web:[^\]]*(?:\]\]|\]?$)/g, "").replace(/\[\[(?:w(?:eb?)?)?$/, "");
  if (!text.trim()) return article?.remove();
  const last = messages.at(-1);
  const key = `live-${messages.length}`;
  if (!article) {
    article = answer(
      { text, live: true },
      undefined,
      checks,
      key,
      last?.role !== "assistant",
      last?.sources ?? []
    );
    parent.append(article);
  } else {
    const next = document.createDocumentFragment();
    markdown(next, text, () => undefined, key, checks);
    reconcile(article.querySelector(".reply-body"), next);
  }
}

export function renderTranscript(parent, messages, locate, checks) {
  const open = new Set(
    [...(parent.closest("#conversation") ?? parent).querySelectorAll("details[open][data-turn]")].map(
      (item) => item.dataset.turn
    )
  );
  const output = document.createDocumentFragment();
  let pages = [],
    author = true;
  for (const [i, message] of messages.entries()) {
    if (message.role === "user") {
      const bubble = node("div", "user", message.text);
      for (const name of message.files ?? []) {
        const attachment = node("span", "message-file");
        attachment.append(icon("file"), node("span", "truncate", name));
        bubble.append(attachment);
      }
      output.append(bubble);
      pages = message.sources || [];
      for (const page of pages) if (page.quote) output.append(citation(page, 0, locate).excerpt());
      if (message.activity?.total) {
        const key = String(message.timestamp ?? i);
        output.append(pastActivity(message.activity, key, open.has(key)));
      }
      author = true;
    } else {
      output.append(answer(message, locate, checks, message.timestamp ?? i, author, pages, open));
      author = false;
    }
  }
  parent.replaceChildren(output);
}
