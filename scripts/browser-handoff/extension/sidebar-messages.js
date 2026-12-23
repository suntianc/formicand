import { button, icon, label, node, notify, report, t, when } from "./sidebar-ui.js";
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

function sourceView(source, index, locate) {
  const box = node("aside", "source-quote");
  const title = node("div", "source-title");
  if (index) title.append(node("span", "number", String(index)));
  const page = link(source.url, source.title || source.url);
  page.className = "truncate";
  page.title = t("open_page");
  title.append(page);
  const locateButton = button(
    t("locate"),
    async () => {
      locateButton.disabled = true;
      try {
        const { status } = await locate(source);
        if (status !== "located") {
          notify(t(status === "changed" ? "source_failed" : "page_unavailable"));
          fallback.hidden = false;
        } else fallback.hidden = true;
      } catch (error) {
        fallback.hidden = false;
        report(error);
      } finally {
        locateButton.disabled = false;
      }
    },
    "locate"
  );
  locateButton.append(t("locate"));
  title.append(locateButton);
  const fallback = link(source.url, t("open_page"));
  fallback.hidden = true;
  box.append(title, node("div", "quote-text", source.quote), fallback);
  return box;
}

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
    if (line.startsWith("\x60\x60\x60")) {
      const code = [];
      while (++i < lines.length && !lines[i].startsWith("\x60\x60\x60")) code.push(lines[i]);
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
    const paragraph = node(heading ? "h4" : "p");
    inline(paragraph, heading?.[1] || heading?.[2] || line.replace(/^[-*]\s+/, "• "), cite);
    parent.append(paragraph);
  }
}

function answer(message, locate, checks, key, showAuthor, pages) {
  const article = node("article", "answer");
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
        t(page.reused ? "referenced" : "read", page.title || new URL(page.url).hostname)
      );
      if (read.nodeType !== Node.ELEMENT_NODE) continue;
      read.className = "read-page";
      read.replaceChildren(icon("book"), node("span", "truncate", read.textContent), icon("next"));
      read.title = page.truncated ? t("shortened") : page.url;
      if (page.truncated) read.append("…");
      article.append(read);
    }
  }
  const sources = message.sources ?? [];
  const excerpt = node("div");
  const buttons = [];
  function show(n) {
    for (const [i, btn] of buttons) btn.setAttribute("aria-pressed", String(i === n));
    excerpt.replaceChildren(sourceView(sources[n - 1], n, locate));
  }
  function cite(n) {
    if (!sources[n - 1]?.quote) return;
    const mark = button(String(n), () => {
      show(n);
      excerpt.scrollIntoView({ block: "nearest" });
    });
    mark.className = "number";
    label(mark, t("see_quote", n));
    buttons.push([n, mark]);
    return mark;
  }
  markdown(article, message.text, cite, key, checks);
  if (buttons.length) {
    show(buttons[0][0]);
    article.append(excerpt);
  }
  const actions = node("div", "reply-actions");
  actions.append(button(t("copy"), () => copy(message.text), "copy"));
  article.append(actions);
  return article;
}

export function renderTranscript(parent, messages, locate, checks) {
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
      for (const page of pages) if (page.quote) output.append(sourceView(page, 0, locate));
      author = true;
    } else {
      output.append(answer(message, locate, checks, message.timestamp ?? i, author, pages));
      author = false;
    }
  }
  parent.replaceChildren(output);
}
