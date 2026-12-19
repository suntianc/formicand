// Playwright serializes this function into the isolated task page. Keep the
// classifier and the explicit read together. Never return a protected value.
export function sampleContent(
  elements: Node | Element[],
  read:
    | "value"
    | "checked"
    | "privacy"
    | "frame"
    | "privateFrame"
    | "innerText"
    | "allInnerTexts"
    | "allTextContents"
) {
  const nodes = Array.isArray(elements) ? elements : elements instanceof Element ? [elements] : [];
  function restricted(element: Element) {
    for (let current: Element | null = element; current;) {
      if (
        current.closest(
          '[hidden],[inert],[aria-hidden="true"],[aria-secret="true"],[data-sensitive],[data-private]'
        )
      )
        return true;
      const root = current.getRootNode();
      current = root instanceof ShadowRoot ? root.host : null;
    }
    return false;
  }
  function visible(element: Element) {
    if (
      !element.isConnected ||
      restricted(element) ||
      !element.checkVisibility({
        visibilityProperty: true,
        opacityProperty: true,
        contentVisibilityAuto: true
      })
    )
      return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  function sensitive(element: Element) {
    if (element.matches('input[type="password" i],:autofill')) return true;
    const mask = getComputedStyle(element).getPropertyValue("-webkit-text-security");
    if (mask && mask !== "none") return true;
    const metadata = ["type", "id", "name", "placeholder", "aria-label", "autocomplete", "title"].map((key) =>
      element.getAttribute(key)
    );
    const root = element.getRootNode();
    if (root instanceof Document || root instanceof ShadowRoot) {
      for (const id of (element.getAttribute("aria-labelledby") || "").split(/\s+/))
        if (id) metadata.push(root.getElementById(id)?.textContent ?? null);
    }
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    )
      for (const label of Array.from(element.labels ?? [])) metadata.push(label.textContent);
    return /password|passcode|secret|one.time|verification.?code|security.code|pin.code|(?:^|[^a-z])(?:otp|cv[vc]|csc|pin)(?:$|[^a-z])|cc-|card.?(?:number|num|no|code|expiry)|credit.?card|debit.?card|auth.?code|token|api.?key|验证码|密码|口令|密钥|卡号|银行卡|信用卡|安全码|支付码|动态码|卡有效期|助记词|私钥/i.test(
      metadata.join(" ")
    );
  }
  if (read === "privacy" || read === "privateFrame") {
    // Playwright may emit the same role for an ordinary and a masked field.
    // Only return a bounded allowlist of public values. A disappearing field
    // (between capturing the tree and sampling the DOM) is never trusted.
    const roles = new Set<string>(["textbox", "searchbox", "spinbutton", "combobox"]);
    const values = new Set<string>();
    let remaining = 64_000;
    for (const el of nodes) {
      const explicit = el.getAttribute("role")?.trim().split(/\s+/);
      for (const role of explicit ?? []) if (role) roles.add(role.toLowerCase());
      if (
        read === "privateFrame" ||
        remaining <= 0 ||
        !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
      )
        continue;
      if (!visible(el) || sensitive(el)) continue;
      const value = el.value;
      if (!value || value.length > remaining) continue;
      const text = value
        .replace(/[\u200B\u00AD]/gu, "")
        .trim()
        .replace(/\s+/gu, " ");
      if (text && !values.has(text)) {
        remaining -= value.length;
        values.add(text);
      }
    }
    return { kind: "privacy" as const, roles: [...roles], values: [...values] };
  }
  if (read === "innerText" || read === "allInnerTexts" || read === "allTextContents") {
    const single = read === "innerText";
    if (single && !nodes.length) return { kind: "missing" as const };
    if (single && nodes.length !== 1) return { kind: "ambiguous" as const };
    // Do not use raw textContent. It includes scripts, hidden markup and
    // initial form contents. Preserve order and one slot per matched node.
    const limit = { kind: "limit" as const };
    if (nodes.length > 200) return limit;
    const skip =
      'script,style,noscript,template,iframe,object,embed,input,textarea,select,option,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="searchbox"],[role="combobox"]';
    let remaining = 32_000,
      visited = 0;
    const texts: string[] = [];
    const range = document.createRange();
    for (const el of nodes) {
      if (!visible(el) || el.closest(skip)) {
        if (single) return { kind: "blocked" as const };
        texts.push("");
        continue;
      }
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let previous: DOMRect | undefined;
      let lastCell: Element | null = null;
      let result = "";
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (++visited > 10_000) return limit;
        const parent = node.parentElement;
        if (
          !parent ||
          parent.closest(skip) ||
          restricted(parent) ||
          !parent.checkVisibility({
            visibilityProperty: true,
            opacityProperty: true,
            contentVisibilityAuto: true
          })
        )
          continue;
        const mask = getComputedStyle(parent).getPropertyValue("-webkit-text-security");
        if (mask && mask !== "none") continue;
        range.selectNodeContents(node);
        const lines = range.getClientRects();
        if (!lines.length) continue;
        const value = node.nodeValue ?? "";
        if (value.length > remaining) return limit;
        let chunk = value;
        if (read !== "allTextContents") {
          const cell = parent.closest(
            'th,td,[role="cell"],[role="columnheader"],[role="rowheader"],[role="gridcell"]'
          );
          const separator =
            previous && lines[0].top >= previous.bottom
              ? "\n"
              : cell && lastCell && cell !== lastCell
                ? "\t"
                : "";
          const preserve = /^(pre|pre-wrap|break-spaces)$/.test(getComputedStyle(parent).whiteSpace);
          chunk = separator + (preserve ? value : value.replace(/\s+/gu, " "));
          lastCell = cell;
          previous = lines[lines.length - 1];
        }
        remaining -= chunk.length;
        if (remaining < 0) return limit;
        result += chunk;
      }
      texts.push(read === "allTextContents" ? result : result.trim().replace(/ *\n */gu, "\n"));
    }
    return { kind: "texts" as const, texts };
  }
  if (!nodes.length) return { kind: "missing" as const };
  if (nodes.length !== 1) return { kind: "ambiguous" as const };
  const el = nodes[0];
  const blocked = { kind: "blocked" as const };
  if (!visible(el)) return blocked;
  if (read === "frame") return { kind: "visible" as const };
  if (read === "checked") {
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio"))
      return el.indeterminate ? blocked : { kind: "field" as const, value: el.checked };
    if (el.matches('[role="checkbox"],[role="radio"],[role="switch"]')) {
      const value = el.getAttribute("aria-checked");
      if (value === "true" || value === "false") return { kind: "field" as const, value: value === "true" };
    }
    return blocked;
  }
  if (sensitive(el)) return blocked;
  if (el instanceof HTMLInputElement) {
    if (
      ![
        "text",
        "search",
        "email",
        "tel",
        "url",
        "number",
        "date",
        "datetime-local",
        "month",
        "time",
        "week"
      ].includes(el.type)
    )
      return blocked;
  } else if (el instanceof HTMLSelectElement) {
    if (el.multiple || el.size > 1) return blocked;
    const choice = el.selectedOptions.item(0);
    if (choice && (restricted(choice) || getComputedStyle(choice).display === "none")) return blocked;
  } else if (!(el instanceof HTMLTextAreaElement)) return blocked;
  const value = el.value;
  if (typeof value !== "string" || value.length > 16_384) return blocked;
  return { kind: "field" as const, value };
}

// Only edit the value in Playwright's ARIA text. A placeholder moves the
// scalar to a child "text" line. Names, options and other page text remain.
export function maskFieldText(snapshot: string, fields: { roles: string[]; values: string[] }): string {
  const roles = new Set(fields.roles);
  const visible = new Set(fields.values.flatMap((value) => [value, JSON.stringify(value)]));
  let depth = -1;
  return snapshot
    .split("\n")
    .map((line) => {
      const item = /^(\s*)- '?([a-z]+)\b/.exec(line);
      if (!item) return line;
      const indent = item[1].length;
      if (indent <= depth) depth = -1;
      if (!roles.has(item[2]) && !(depth !== -1 && indent === depth + 2 && item[2] === "text")) return line;
      if (item[2] !== "text") depth = indent;
      const head = /^(\s*- '?[a-z]+(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])*'?)(?:: (.*)|:)?$/.exec(line);
      if (!head) return item[1] + "- " + item[2];
      return !head[2] || visible.has(head[2]) ? line : head[1] + ": [redacted]";
    })
    .join("\n");
}
