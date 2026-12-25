// Serialized into the top frame's isolated world. Capture and lookup share
// exactly the same text boundaries, even across inline markup and whitespace.
export function pageText({ url, selection, quote }) {
  if (location.href !== url || !document.body) return { error: "page_changed" };
  const selected = selection && window.getSelection();
  const range = selected && !selected.isCollapsed && selected.rangeCount ? selected.getRangeAt(0) : null;
  if (selection && !range) return { error: "select_text" };
  const skip =
    'script,style,noscript,template,iframe,object,embed,input,textarea,select,option,[role="textbox"],[role="searchbox"],[role="combobox"],[contenteditable]:not([contenteditable="false"]),[hidden],[inert],[aria-hidden="true"],[aria-secret="true"],[data-sensitive],[data-private]';
  const root = range?.commonAncestorContainer;
  const target = root?.nodeType === Node.ELEMENT_NODE ? root : root?.parentElement;
  const walker = document.createTreeWalker(target ?? document.body, NodeFilter.SHOW_TEXT);
  const spans = [];
  const pieces = [];
  const check = document.createRange();
  let length = 0,
    block,
    space = false;
  let node;
  while ((node = walker.nextNode())) {
    const el = node.parentElement;
    if (!el || (range && !range.intersectsNode(node))) continue;
    const start = range?.startContainer === node ? range.startOffset : 0;
    const end = range?.endContainer === node ? range.endOffset : node.length;
    if (end <= start) continue;
    const value = node.data.slice(start, end);
    if (!value.trim()) {
      space = true;
      continue;
    }
    if (el.closest(skip) || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
      continue;
    const style = getComputedStyle(el);
    if (style.webkitTextSecurity && style.webkitTextSecurity !== "none") continue;
    check.setStart(node, start);
    check.setEnd(node, end);
    const rect = check.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.right < 0) continue;
    const parent =
      el.closest("p,li,div,section,article,tr,td,th,pre,h1,h2,h3,h4,h5,h6,blockquote,dt,dd,figcaption") ||
      document.body;
    if (block && block !== parent) {
      pieces.push("\n");
      length++;
    } else if (length && (space || /^\s/u.test(value))) {
      pieces.push(" ");
      length++;
    }
    block = parent;
    const clean = value.trim().replace(/\s+/gu, " ");
    if (quote) spans.push({ node, at: length, length: clean.length });
    pieces.push(clean);
    length += clean.length;
    space = /\s$/u.test(value);
  }
  const text = pieces.join("");
  if (!quote) {
    if (!text) return { error: selection ? "select_text" : "page_empty" };
    // Only report missing page content when the site provides a signal.
    // A large text body, on its own, is a complete capture.
    if (!selection) {
      const available = (el) =>
        !el.closest(skip) && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
      for (const table of document.querySelectorAll("[aria-rowcount]")) {
        const count = Number(table.getAttribute("aria-rowcount"));
        if (count > 0 && available(table) && table.querySelectorAll('tr,[role="row"]').length < count)
          return { text, incomplete: "virtualized" };
      }
      if (
        document.readyState === "loading" ||
        [
          ...document.querySelectorAll(
            'body[aria-busy="true"],main[aria-busy="true"],[role="main"][aria-busy="true"]'
          )
        ].some(available)
      )
        return { text, incomplete: "loading" };
    }
    return { text };
  }
  const flat = text.replaceAll("\n", " ");
  const match = quote.replace(/\s+/gu, " ").trim();
  const index = flat.indexOf(match);
  if (!match || index < 0 || flat.indexOf(match, index + 1) !== -1) return { status: "changed" };
  // Only map whitespace back to DOM offsets in the two endpoint nodes.
  function offset(span, position) {
    let cursor = span.at;
    for (const word of span.node.data.matchAll(/\S+/gu)) {
      if (position < cursor + word[0].length) return word.index + position - cursor;
      cursor += word[0].length + 1;
    }
  }
  const last = index + match.length - 1;
  const firstSpan = spans.find((s) => s.at <= index && index < s.at + s.length);
  const lastSpan = spans.find((s) => s.at <= last && last < s.at + s.length);
  if (!firstSpan || !lastSpan) return { status: "changed" };
  const result = document.createRange();
  const from = offset(firstSpan, index);
  const to = offset(lastSpan, last);
  if (from === undefined || to === undefined) return { status: "changed" };
  result.setStart(firstSpan.node, from);
  result.setEnd(lastSpan.node, to + 1);
  firstSpan.node.parentElement.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  // A single article can be thousands of lines tall. Center the actual
  // passage inside each scrolling pane, starting with the innermost one.
  function reveal(scroller, top, height) {
    const rect = result.getBoundingClientRect();
    if (rect.top >= top && rect.bottom <= top + height) return;
    const inset = rect.height <= height ? (height - rect.height) / 2 : 0;
    scroller.scrollBy({ top: rect.top - top - inset, behavior: "instant" });
  }
  const common = result.commonAncestorContainer;
  let pane = common.nodeType === Node.ELEMENT_NODE ? common : common.parentElement;
  for (; pane && pane !== document.scrollingElement; pane = pane.parentElement) {
    if (pane.scrollHeight <= pane.clientHeight || !pane.clientHeight) continue;
    if (!/^(auto|scroll|overlay)$/.test(getComputedStyle(pane).overflowY)) continue;
    reveal(pane, pane.getBoundingClientRect().top + pane.clientTop, pane.clientHeight);
  }
  reveal(window, 0, innerHeight);
  if (CSS.highlights && typeof Highlight === "function") {
    const highlight = new Highlight(result);
    CSS.highlights.set("formicand-source", highlight);
    setTimeout(() => {
      if (CSS.highlights.get("formicand-source") === highlight) CSS.highlights.delete("formicand-source");
    }, 10000);
  } else {
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(result);
  }
  return { status: "located" };
}

export function readable(url) {
  try {
    const page = new URL(url);
    return (
      ["http:", "https:"].includes(page.protocol) && !page.username && !page.password && url.length <= 4096
    );
  } catch {
    return false;
  }
}

export function pageOf(tab) {
  return { tabId: tab.id, title: (tab.title || new URL(tab.url).hostname).slice(0, 300), url: tab.url };
}

export async function capturePage(page, selection) {
  const { tabId, url } = page;
  if (!readable(url)) throw Error(chrome.i18n.getMessage("page_unavailable"));
  let result;
  try {
    [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageText,
      args: [{ url, selection }]
    });
  } catch {
    throw Error(chrome.i18n.getMessage("page_unavailable"));
  }
  if (!result?.text) {
    const reason = result?.error === "page_changed" ? "updated_page" : result?.error;
    throw Error(chrome.i18n.getMessage(reason || "page_unavailable"));
  }
  return { ...page, ...result, selection };
}

// Keep each native message small even with five tabs and base64 uploads.
// Transport boundaries never discard text or split a Unicode code point.
export async function preparePages(pages, sendPart) {
  const result = [];
  for (const { text, ...page } of pages) {
    if (text.length <= 32000) {
      result.push({ ...page, text });
      continue;
    }
    const chunks = [];
    const size = 128 * 1024;
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + size, text.length);
      if (end < text.length) {
        const middle = start + size / 2;
        const split = text.slice(middle, end).lastIndexOf("\n");
        if (split >= 0) end = middle + split + 1;
        else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      }
      const { chunk } = await sendPart(text.slice(start, end));
      chunks.push(chunk);
      start = end;
    }
    result.push({ ...page, chunks });
  }
  return result;
}

// Never navigate an existing tab away from the page the person is reading.
export async function focusOriginal(source, isCopy, locate) {
  if (!source || !readable(source.url)) return { status: "unavailable" };
  const tabs = (await chrome.tabs.query({})).filter(
    (tab) => !tab.incognito && !isCopy(tab) && tab.url === source.url
  );
  const existing = tabs.find((tab) => tab.id === source.tabId) ?? tabs.find((tab) => tab.active) ?? tabs[0];
  const tab = existing
    ? await chrome.tabs.update(existing.id, { active: true })
    : await chrome.tabs.create({ url: source.url, active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  const tabId = tab.id,
    windowId = tab.windowId;
  if (!locate) return { status: "opened", windowId, tabId };
  if (!source.quote) return { status: "unavailable", windowId };
  const deadline = Date.now() + (existing && tab.status === "complete" ? 1000 : 12000);
  const target = { tabId };
  const css = "::highlight(formicand-source) { background-color: #ffcc72; color: #2a1500; }";
  do {
    const current = await chrome.tabs.get(tabId);
    if (current.status === "complete") {
      if (current.url !== source.url) return { status: "changed", windowId };
      const [{ result }] = await chrome.scripting.executeScript({
        target,
        func: pageText,
        args: [{ url: source.url, quote: source.quote }]
      });
      if (result?.status === "located") {
        // Chromium resolves USER ::highlight styles but can omit them at paint.
        await chrome.scripting.insertCSS({ target, css, origin: "AUTHOR" });
        return { status: "located", windowId };
      }
      if (existing || result?.error) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  } while (Date.now() < deadline);
  return { status: "changed", windowId };
}
