// Serialized into the top frame's isolated world. Capture and lookup share
// exactly the same text boundaries, even across inline markup and whitespace.
export function pageText({ url, selection, limit = 24000, quote }) {
  if (location.href !== url || !document.body) return { error: "page_changed" };
  const selected = selection && window.getSelection();
  const range = selected && !selected.isCollapsed && selected.rangeCount ? selected.getRangeAt(0) : null;
  if (selection && !range) return { error: "select_text" };
  const skip =
    'script,style,noscript,template,iframe,object,embed,input,textarea,select,option,[role="textbox"],[role="searchbox"],[role="combobox"],[contenteditable]:not([contenteditable="false"]),[hidden],[inert],[aria-hidden="true"],[aria-secret="true"],[data-sensitive],[data-private]';
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const spans = [];
  const max = quote ? 500000 : limit;
  let text = "",
    block,
    space = false,
    count = 0,
    truncated = false;
  let node;
  while ((node = walker.nextNode())) {
    if (++count > 50000 || text.length > max) {
      truncated = true;
      break;
    }
    const el = node.parentElement;
    if (!el || el.closest(skip) || (range && !range.intersectsNode(node))) continue;
    const start = range?.startContainer === node ? range.startOffset : 0;
    const end = range?.endContainer === node ? range.endOffset : node.length;
    if (end <= start) continue;
    const value = node.data.slice(start, Math.min(end, start + max + 1));
    if (!value.trim()) {
      space = true;
      continue;
    }
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    const style = getComputedStyle(el);
    if (style.webkitTextSecurity && style.webkitTextSecurity !== "none") continue;
    const check = document.createRange();
    check.setStart(node, start);
    check.setEnd(node, end);
    const rect = check.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.right < 0) continue;
    const parent =
      el.closest("p,li,div,section,article,tr,td,th,pre,h1,h2,h3,h4,h5,h6,blockquote,dt,dd,figcaption") || el;
    if (block && block !== parent) {
      text += "\n";
      space = false;
    }
    block = parent;
    let cursor = 0;
    for (const word of value.matchAll(/\S+/gu)) {
      if (text.length > max) {
        truncated = true;
        break;
      }
      if (text && !text.endsWith("\n") && (space || word.index > cursor)) text += " ";
      if (quote) spans.push({ node, at: text.length, start: start + word.index, length: word[0].length });
      text += word[0];
      cursor = word.index + word[0].length;
      space = false;
    }
    space = cursor < value.length;
    if (value.length < end - start) {
      truncated = true;
      break;
    }
  }
  truncated ||= text.length > max;
  if (!quote) {
    if (!text) return { error: selection ? "select_text" : "page_empty" };
    return { text: text.slice(0, max).trim(), truncated };
  }
  const flat = text.replaceAll("\n", " ");
  const match = quote.replace(/\s+/gu, " ").trim();
  const index = flat.indexOf(match);
  if (truncated || !match || index < 0 || flat.indexOf(match, index + 1) !== -1) return { status: "changed" };
  const last = index + match.length - 1;
  const firstSpan = spans.find((s) => s.at <= index && index < s.at + s.length);
  const lastSpan = spans.find((s) => s.at <= last && last < s.at + s.length);
  if (!firstSpan || !lastSpan) return { status: "changed" };
  const result = document.createRange();
  result.setStart(firstSpan.node, firstSpan.start + index - firstSpan.at);
  result.setEnd(lastSpan.node, lastSpan.start + last - lastSpan.at + 1);
  firstSpan.node.parentElement.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  const top = result.getBoundingClientRect().top;
  if (top < 0 || top > innerHeight - 24) window.scrollBy({ top: top - innerHeight / 2, behavior: "instant" });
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

export async function capturePage(page, selection, limit) {
  const { tabId, url } = page;
  if (!readable(url)) throw Error(chrome.i18n.getMessage("page_unavailable"));
  let result;
  try {
    [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageText,
      args: [{ url, selection, limit }]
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
