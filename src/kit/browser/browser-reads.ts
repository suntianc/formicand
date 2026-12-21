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
  // A wrapping label also contains the raw text of textarea defaults and
  // select options. Those contents do not describe the field's purpose.
  function labelText(label: Element | null) {
    if (!label) return null;
    const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    let name = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement?.closest("script,style,textarea,select,option,[contenteditable]"))
        name += node.nodeValue ?? "";
    }
    return name;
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
        if (id) metadata.push(labelText(root.getElementById(id)));
    }
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    )
      for (const label of Array.from(element.labels ?? [])) metadata.push(labelText(label));
    const name = metadata.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2");
    return /pass.?word|pass.?code|secret.?key|one.?time|verification.?code|security.?code|pin.?code|(?:^|[^a-z])(?:otp|cv[vc]|csc|pin|secret|token)(?:$|[^a-z])|(?:^|[^a-z])cc-|card.?(?:number|num|no|code|expiry)|credit.?card|debit.?card|auth(?:orization|entication)?.?code|api.?key|验证码|授权码|认证码|密码|口令|密钥|卡号|银行卡|信用卡|安全码|支付码|动态码|卡有效期|助记词|私钥/i.test(
      name
    );
  }
  function textInput(el: HTMLInputElement) {
    return [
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
    ].includes(el.type);
  }
  if (read === "privacy" || read === "privateFrame") {
    // Playwright may emit the same role for an ordinary and a masked field.
    // Only return a bounded allowlist. Values that appear or change between
    // sampling the DOM and capturing the tree require a fresh observation.
    const roles = new Set<string>(["textbox", "searchbox", "spinbutton", "combobox"]);
    // Bind each allowed value to one control. Value equality alone would
    // disclose a password matching a different input or a checkbox default.
    const values = new Map<string, string>();
    const occupied = new Set<string>();
    let remaining = 64_000;
    for (const el of nodes) {
      const explicit = el.getAttribute("role")?.trim().split(/\s+/);
      for (const role of explicit ?? [])
        if (/^[a-z][a-z0-9-]*$/i.test(role) && role.toLowerCase() !== "text") roles.add(role.toLowerCase());
      if (read === "privateFrame" || !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement))
        continue;
      const rect = el.getBoundingClientRect();
      const box = [rect.x, rect.y, rect.width, rect.height].map(Math.round).join(",");
      if (occupied.has(box)) {
        values.delete(box);
        continue;
      }
      occupied.add(box);
      if (remaining <= 0 || !visible(el) || sensitive(el)) continue;
      if (el instanceof HTMLInputElement && !textInput(el)) continue;
      const value = el.value;
      if (!value || value.length > remaining) continue;
      const text = value
        .replace(/[\u200B\u00AD]/gu, "")
        .trim()
        .replace(/\s+/gu, " ");
      if (text) {
        remaining -= value.length;
        values.set(box, text);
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
    if (!textInput(el)) return blocked;
  } else if (el instanceof HTMLSelectElement) {
    if (el.multiple || el.size > 1) return blocked;
    const choice = el.selectedOptions.item(0);
    if (choice && (restricted(choice) || getComputedStyle(choice).display === "none")) return blocked;
  } else if (!(el instanceof HTMLTextAreaElement)) return blocked;
  const value = el.value;
  if (typeof value !== "string" || value.length > 16_384) return blocked;
  return { kind: "field" as const, value };
}

// Playwright's boxes identify fields across the capture and DOM sample.
// Strip only the actual box annotation, never a lookalike in a label or
// value. A placeholder moves the scalar to a child "text" line.
export function maskFieldText(
  snapshot: string,
  fields: { roles: string[]; values: [string, string][] }
): string {
  const roles = new Set(fields.roles);
  const visible = new Map(fields.values);
  let depth = -1;
  let allowed: string | undefined;
  return snapshot
    .split("\n")
    .map((line) => {
      const item = /^(\s*)- '?([a-z][a-z0-9-]*)\b/.exec(line);
      if (!item) return line;
      const indent = item[1].length;
      if (indent <= depth) depth = -1;
      const child = depth !== -1 && indent === depth + 2 && item[2] === "text";
      const field = roles.has(item[2]);
      if (!field && !child && !visible.size) return line;
      const head =
        /^(\s*- '?[a-z][a-z0-9-]*(?: "(?:[^"\\]|\\.)*")?(?: \[(?!box=)[^\]]*\])*)(?: \[box=(-?\d+,-?\d+,\d+,\d+)\])?('?)((?::(?: .*)?)?)$/.exec(
          line
        );
      if (field) {
        depth = indent;
        allowed = head ? visible.get(head[2]) : undefined;
      }
      if (!head) return field || child ? item[1] + "- " + item[2] : line;
      const [, label, , quote, suffix] = head;
      const key = label + quote;
      if ((field || child) && suffix.length > 1) {
        const value = suffix.slice(2);
        if (value !== allowed && value !== JSON.stringify(allowed)) return key + ": [redacted]";
      }
      return key + suffix;
    })
    .join("\n");
}
