// Serialized by chrome.scripting, in the isolated world of the main frame.
// Side-effect-free sampler shared by original tabs and explicitly named working fields.
async function visibleSample(query, expectedURL, working) {
  const fail = (errorCode, text) => ({ ok: false, text, errorCode, dispatchStatus: "not_sent" });
  const denied = () =>
    fail(
      working ? "field_unreadable" : "source_unreadable",
      "当前范围无法安全读取，请缩小到可见正文或唯一的普通草稿字段。"
    );
  const changed = () =>
    working
      ? fail("stale_page", "工作页已变化，请重新观察后读取。")
      : fail("source_changed", "原页已变化，请重新定位后读取。");
  const norm = (value) => (value || "").replace(/\s+/gu, " ").trim();
  const form =
    'input,textarea,select,option,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="searchbox"],[role="combobox"]';
  const skip =
    form +
    ',script,style,noscript,template,iframe,object,embed,[hidden],[inert],[aria-hidden="true"],[aria-secret="true"],[data-sensitive],[data-private]';
  const paymentOrSecret =
    /password|passcode|secret|one.time|verification|security.code|pin.code|otp|cv[vc]|csc|cc-|card.?(?:number|num|no|code|expiry)|credit.?card|debit.?card|auth.?code|token|api.?key|(?:^|\W)pin(?:$|\W)|验证码|密码|口令|密钥|卡号|银行卡|信用卡|安全码|支付码|动态码|有效期|助记词|私钥/i;
  const masked = (el) => {
    const style = getComputedStyle(el);
    return style.webkitTextSecurity && style.webkitTextSecurity !== "none";
  };
  const restricted =
    '[hidden],[inert],[aria-hidden="true"],[aria-secret="true"],[data-sensitive],[data-private]';
  const visible = (el) => {
    if (
      !el?.isConnected ||
      el.closest(restricted) ||
      !el.checkVisibility({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true })
    )
      return false;
    const box = el.getBoundingClientRect();
    const left = Math.max(0, box.left),
      right = Math.min(innerWidth, box.right),
      top = Math.max(0, box.top),
      bottom = Math.min(innerHeight, box.bottom);
    if (left >= right || top >= bottom) return false;
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return hit === el || el.contains(hit);
  };
  const textOf = (el) => {
    if (!el || el.closest(skip)) return "";
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node,
      out = "",
      count = 0;
    while ((node = walker.nextNode()) && out.length < 512 && ++count <= 200) {
      if (
        !node.parentElement.closest(skip) &&
        node.parentElement.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      )
        out += " " + node.data.slice(0, 512);
    }
    return norm(out);
  };
  function label(el) {
    const ids = (el.getAttribute("aria-labelledby") || "").trim().split(/\s+/).slice(0, 6);
    return norm(
      el.getAttribute("aria-label") ||
        ids
          .map((id) => id && textOf(document.getElementById(id)))
          .filter(Boolean)
          .join(" ") ||
        textOf(el.labels?.[0]) ||
        textOf(el) ||
        el.getAttribute("placeholder") ||
        el.title ||
        el.getAttribute("name")
    );
  }
  const roleOf = (el) =>
    el.getAttribute("role") ||
    {
      tr: "row",
      section: "region",
      article: "article",
      a: "link",
      button: "button",
      textarea: "textbox",
      select: el.multiple || el.size > 1 ? "listbox" : "combobox",
      input: el.type === "search" ? "searchbox" : "textbox",
      form: "form",
      dialog: "dialog",
      h1: "heading",
      h2: "heading",
      h3: "heading"
    }[el.localName] ||
    (el.isContentEditable ? "textbox" : el.localName);
  function matches(el, filter) {
    if (filter.role && roleOf(el) !== filter.role && el.localName !== filter.role) return false;
    if (!filter.name || label(el) === norm(filter.name)) return true;
    // A working observation can name a row by its own visible header. Accept
    // the same exact within name here, in original tabs too. Explicit labels
    // win, and neither a key column nor a nested table supplies this name.
    if (
      filter !== query.within ||
      roleOf(el) !== "row" ||
      el.hasAttribute("aria-label") ||
      el.hasAttribute("aria-labelledby")
    )
      return false;
    const headers = [...el.querySelectorAll("th[scope=row],[role=rowheader]")].filter(
      (header) => header.closest("tr,[role=row]") === el && visible(header) && textOf(header)
    );
    return headers.length === 1 && textOf(headers[0]) === norm(filter.name);
  }
  function unique(root, selector, filter) {
    const items = root.querySelectorAll(selector);
    if (items.length > 10000) return null;
    let found;
    for (const el of items)
      if (visible(el) && matches(el, filter)) {
        if (found) return null;
        found = el;
      }
    return found;
  }
  function ordinary(el) {
    if (
      !el ||
      el.matches(
        ":disabled,[readonly],[aria-disabled=true],[aria-readonly=true],[aria-autocomplete],:autofill"
      )
    )
      return false;
    // Native selects match :read-only even when users can change them.
    if (el.localName === "select") {
      if (!working || el.multiple || el.size > 1) return false;
      const choice = el.selectedOptions?.[0];
      if (!choice || choice.closest(restricted) || paymentOrSecret.test(choice.value)) return false;
      // Options in a closed dropdown have no hit area. Check their group as well.
      for (let node = choice; node && node !== el; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (
          style.display === "none" ||
          style.visibility !== "visible" ||
          style.opacity === "0" ||
          masked(node) ||
          paymentOrSecret.test([node.id, node.label, node.getAttribute("aria-label")].join(" "))
        )
          return false;
      }
    } else if (
      el.matches(":read-only") ||
      !(
        el.localName === "textarea" ||
        (el.localName === "input" && ["text", "search"].includes(el.type)) ||
        (el.isContentEditable && el.hasAttribute("contenteditable") && !el.querySelector(skip))
      )
    )
      return false;
    const details = [
      el.type,
      el.id,
      el.getAttribute("name"),
      el.autocomplete,
      el.inputMode,
      el.placeholder,
      el.title,
      label(el),
      el.getAttribute("aria-description"),
      el.getAttribute("aria-label"),
      textOf(el.labels?.[0])
    ];
    if (masked(el)) return false;
    if (el.isContentEditable) {
      const children = el.querySelectorAll("*");
      if (children.length > 1000) return false;
      for (const child of children)
        if (masked(child) || !child.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
          return false;
    }
    if (el.autocomplete && !/^(?:on|off)$/i.test(el.autocomplete)) return false;
    return !paymentOrSecret.test(details.join(" ")) && !["numeric", "decimal", "tel"].includes(el.inputMode);
  }
  const plainText = (node) => {
    if (
      !node ||
      node.nodeType !== Node.TEXT_NODE ||
      !node.parentElement ||
      node.parentElement.closest(skip) ||
      masked(node.parentElement) ||
      !visible(node.parentElement)
    )
      return false;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = range.getClientRects();
    return (
      rects.length > 0 &&
      [...rects].every((b) => {
        if (b.top < 0 || b.left < 0 || b.bottom > innerHeight || b.right > innerWidth || b.width === 0)
          return false;
        const hit = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
        return hit && node.parentElement.contains(hit);
      })
    );
  };
  const result = (key, raw, partial = false) => {
    let text = raw.slice(0, 4000);
    const snapshot = () => ({
      [key]: text,
      coverage: "main_frame_viewport",
      truncated: partial || text.length < raw.length
    });
    while (JSON.stringify(JSON.stringify(snapshot())).length > 10500)
      text = text.slice(0, Math.floor(text.length * 0.8));
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    return { ok: true, text: JSON.stringify(snapshot()), dispatchStatus: "not_sent" };
  };
  if (working && query.read !== "value") return denied();
  if (location.href !== expectedURL || window !== top || !document.body || query.scope === "document")
    return changed();
  const active = document.activeElement,
    visibility = document.visibilityState;
  let interrupted = false;
  const signal = new AbortController();
  const stop = () => {
    interrupted = true;
  };
  for (const kind of [
    "pointerdown",
    "beforeinput",
    "keydown",
    "wheel",
    "pagehide",
    "visibilitychange",
    "focusin"
  ])
    addEventListener(kind, stop, { capture: true, passive: true, signal: signal.signal });
  try {
    // Collect again after one task, suppressing a value if the document or the
    // user changed the selection, field or visible content during the read.
    let fieldIdentity, fieldRoot, selectionStart, selectionEnd;
    const sample = () => {
      let root = document.body;
      if (query.within) {
        root = unique(root, "[role],section,tr,article,form,dialog,li,main", query.within);
        if (!root)
          return working
            ? denied()
            : fail(
                "source_unreadable",
                "原页的可见范围内没有唯一匹配 within 的容器。name 需与行标题或容器名称完全一致，目标需在可见范围内。"
              );
      }
      if (query.read === "value") {
        if (!norm(query.name) || query.exact === false || query.limit !== undefined) return denied();
        const field = unique(root, form, query);
        if (!ordinary(field)) return denied();
        if (fieldIdentity && (fieldIdentity !== field || fieldRoot !== root)) return changed();
        fieldIdentity = field;
        fieldRoot = root;
        const raw = field.isContentEditable ? field.innerText : field.value;
        if (/^\s*(?:\d[ -]?){13,19}\s*$/.test(raw) || /^\s*\d{4,8}\s*$/.test(raw)) return denied();
        return result("value", raw);
      }
      if (query.read === "selection") {
        const selection = getSelection();
        if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return denied();
        const range = selection.getRangeAt(0);
        if (
          selectionStart &&
          (selectionStart !== range.startContainer || selectionEnd !== range.endContainer)
        )
          return changed();
        selectionStart = range.startContainer;
        selectionEnd = range.endContainer;
        const parent = range.commonAncestorContainer;
        // Never let a selection spanning a protected or off-screen node
        // smuggle its contents into an otherwise visible range.
        if (parent.nodeType === Node.TEXT_NODE)
          return plainText(parent) ? result("text", range.toString()) : denied();
        const walker = document.createTreeWalker(parent, NodeFilter.SHOW_TEXT);
        let node,
          count = 0,
          text = "";
        while ((node = walker.nextNode())) {
          if (++count > 10000) return denied();
          if (!range.intersectsNode(node)) continue;
          const chunk = node.data.slice(
            node === selectionStart ? range.startOffset : 0,
            node === selectionEnd ? range.endOffset : undefined
          );
          if (!chunk) continue;
          if (!plainText(node)) {
            if (chunk.trim()) return denied();
            text += " ";
          } else text += chunk;
          if (text.length > 4000) return result("text", text, true);
        }
        return text ? result("text", text) : denied();
      }
      if (query.name || query.role) {
        root = unique(
          root,
          "[role],article,tr,section,main,form,dialog,h1,h2,h3,h4,h5,h6,p,a,button,li,td,th",
          query
        );
        if (!root)
          return fail(
            "source_unreadable",
            "原页没有匹配到唯一的可见正文。读取普通草稿请用 query:{read:'value',name:'完整字段名'} 指定单个可见字段，省略 limit。"
          );
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const parts = [];
      let node,
        total = 0,
        count = 0;
      while ((node = walker.nextNode())) {
        if (++count > 10000 || total >= 4000 || parts.length >= (query.limit ?? 40))
          return result("text", parts.join("\n"), true);
        if (!node.data.trim() || !plainText(node)) continue;
        parts.push(node.data.trim().slice(0, 4001));
        total += parts.at(-1).length;
      }
      return result("text", parts.join("\n"));
    };
    const first = sample();
    if (!first.ok) return first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (
      interrupted ||
      document.activeElement !== active ||
      visibility !== document.visibilityState ||
      location.href !== expectedURL
    )
      return changed();
    const second = sample();
    return second.ok && first.text === second.text ? second : changed();
  } finally {
    signal.abort();
  }
}

// Working reads arrive through the bound port. Pin both checks to its document.
export async function readVisiblePage(s, query, matchesTab, documentId) {
  const working = Boolean(s.working);
  const fail = () => ({
    ok: false,
    errorCode: working ? "stale_page" : "source_changed",
    text: working ? "工作页已变化，请重新观察后读取。" : "原页不可读或已变化，请重新 list 定位。",
    dispatchStatus: "not_sent"
  });
  const { epoch, tabId, windowId, origin } = s;
  const valid = (tab) =>
    matchesTab(tab) &&
    Boolean(s.working) === working &&
    s.epoch === epoch &&
    s.tabId === tabId &&
    tab.id === tabId &&
    !tab.incognito &&
    tab.windowId === windowId &&
    !tab.discarded &&
    tab.status === "complete" &&
    (!tab.pendingUrl || tab.pendingUrl === tab.url) &&
    tab.url?.slice(0, 2048) === s.url &&
    new URL(tab.url).origin === origin;
  try {
    const before = await chrome.tabs.get(tabId);
    if (!valid(before) || (working && (!documentId || !s.features.includes("workingValue")))) return fail();
    const [sample] = await chrome.scripting.executeScript({
      target: working ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] },
      func: visibleSample,
      args: [query, before.url, working]
    });
    if (
      !sample?.documentId ||
      sample.frameId !== 0 ||
      !sample.result ||
      (working && sample.documentId !== documentId) ||
      !valid(before)
    )
      return fail();
    // Pin the follow-up check to the exact document, even after a same-URL reload.
    const [check] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [sample.documentId] },
      func: (url) => location.href === url && window === top,
      args: [before.url]
    });
    const after = await chrome.tabs.get(tabId);
    if (
      !valid(after) ||
      after.active !== before.active ||
      after.url !== before.url ||
      check?.documentId !== sample.documentId ||
      !check.result
    )
      return fail();
    return sample.result;
  } catch {
    // A closed/protected tab or withdrawn site access can include its URL in Chrome's error.
    return fail();
  }
}
