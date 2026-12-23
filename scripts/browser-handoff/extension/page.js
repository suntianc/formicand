// Runs in the isolated extension world, only on a working tab.
(() => {
  if (globalThis.formicandHandoffInstalled) return;
  globalThis.formicandHandoffInstalled = true;
  // This is the Agent's working copy, so leaving it never asks first: Chrome would bring the tab
  // and its window in front of the user for that question.
  addEventListener("beforeunload", (event) => event.stopImmediatePropagation(), true);
  const controlSelector =
    "button, a[href], input, textarea, select, summary, [contenteditable=''], [contenteditable=true], " +
    "[role=button], [role=link], [role=tab], [role=menuitem], [role=option], [role=checkbox], " +
    "[role=radio], [role=switch], [role=textbox], [role=combobox], label";
  const blockedTypes = new Set(["password", "hidden", "image"]);
  // On an HTTP working page the isolated world lacks randomUUID, but the
  // receiver still expects UUIDs for pagination. Keep the same v4 format.
  function randomUUID() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  }
  let channel, release;
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "formicand-page" || port.sender?.id !== chrome.runtime.id) return;
    channel?.disconnect();
    release?.();
    channel = port;
    // The Agent's own debugger input is trusted as well; it must not count as the user's.
    let agentInputUntil = 0;
    let cursorAllowed = true;
    // On Windows the cursor shows only while an action lands; on macOS it stays with the Agent's tab.
    let brief = false;
    let elements = new Map();
    const scoped = globalThis.formicandObservation?.({
      randomUUID,
      visible,
      sensitive,
      controlSelector,
      watchFrame,
      terminalViewport
    });
    let modern = false;
    let stopWatching;
    function watchChanges(id) {
      const observer = new MutationObserver(() => {
        stop();
        if (channel === port) port.postMessage({ type: "observation-changed", id });
      });
      const timer = setTimeout(stop, 800);
      function stop() {
        clearTimeout(timer);
        observer.disconnect();
        stopWatching = undefined;
      }
      stopWatching = stop;
      observer.observe(document, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          "aria-label",
          "aria-disabled",
          "role",
          "disabled",
          "hidden",
          "aria-hidden",
          "inert",
          "open"
        ]
      });
    }
    let pendingCheck;
    let observedFrame;
    let screenshotCurrent = false;
    let marker, anchor, timer, frame, resizeObserver, layoutObserver;
    function resetCursor() {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      layoutObserver?.disconnect();
      marker?.remove();
      marker = undefined;
      anchor = undefined;
      removeEventListener("scroll", schedule, true);
      removeEventListener("resize", schedule);
    }
    function position() {
      if (!marker || document.hidden) return;
      // A screenshot point stays where it was in the viewport.
      if (anchor && !(anchor instanceof Element)) {
        place(anchor.x, anchor.y);
        return;
      }
      // A brief cursor marks one action, so it leaves with its control; a held one stays where it
      // was, and one never placed shows at the last action or not at all.
      const stay = () => {
        if (brief || (fresh && !lastTip)) resetCursor();
        else if (fresh) place(lastTip[0], lastTip[1]);
      };
      if (!anchor?.isConnected) {
        stay();
        return;
      }
      const box = anchor.getBoundingClientRect();
      const left = Math.max(0, box.left),
        right = Math.min(innerWidth, box.right);
      const top = Math.max(0, box.top),
        bottom = Math.min(innerHeight, box.bottom);
      const offscreen = right <= left || bottom <= top;
      if (offscreen) {
        stay();
        return;
      }
      place(Math.round((left + right) / 2), Math.round((top + bottom) / 2));
    }
    // Where the last pointer stood, so the next one glides from there like the native one.
    let lastTip,
      fresh = false,
      glideMs = 0;
    function place(x, y) {
      const from = fresh && lastTip && Math.hypot(lastTip[0] - x, lastTip[1] - y) > 1 ? lastTip : null;
      fresh = false;
      lastTip = [x, y];
      const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
      glideMs = from && !still ? Math.min(450, Math.max(180, Math.hypot(from[0] - x, from[1] - y) / 1.6)) : 0;
      marker.style.setProperty("--glide", glideMs + "ms");
      if (glideMs) {
        marker.style.setProperty("transform", "translate(" + from[0] + "px," + from[1] + "px)", "important");
        void marker.offsetWidth;
        marker.style.setProperty(
          "transition",
          "transform " + glideMs + "ms cubic-bezier(.42,0,.58,1)",
          "important"
        );
      } else marker.style.setProperty("transition", "none", "important");
      marker.style.setProperty("transform", "translate(" + x + "px," + y + "px)", "important");
    }
    // The cursor appears where the Agent last acted, and not at all before its first action.
    function restoreCursor() {
      if (lastTip) showCursor({ x: lastTip[0], y: lastTip[1] }, false);
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(position);
    }
    // el is a control, a viewport point {x, y}, or nothing for the corner.
    function showCursor(el, click) {
      resetCursor();
      if (el?.ownerDocument && el.ownerDocument !== document) {
        const point = scoped?.pointOf(el);
        if (!point || point.error) return;
        el = point;
      }
      if (el instanceof Element)
        el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      if (document.hidden || !cursorAllowed) return;
      marker = document.createElement("span");
      marker.setAttribute("aria-hidden", "true");
      marker.style.cssText =
        "all:initial!important;display:block!important;position:fixed!important;left:0!important;top:0!important;width:0!important;height:0!important;pointer-events:none!important;z-index:2147483647!important;";
      const shadow = marker.attachShadow({ mode: "closed" });
      const css = document.createElement("style");
      // Same pointer as the native one: a rounded translucent arrow with a soft orange glow,
      // an "Agent" tag, and on a click a dip about the tip followed by an orange ring, after any glide.
      css.textContent =
        "*{pointer-events:none!important}" +
        "svg{position:absolute;left:-3px;top:-3px;width:24px;height:26px;overflow:visible;transform-origin:3px 3px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.25)) drop-shadow(0 0 6px rgba(255,101,37,.6))}" +
        "path{fill:rgba(24,24,27,.55);stroke:rgba(255,255,255,.9);stroke-width:1.5;stroke-linejoin:round}" +
        "b{position:absolute;left:15px;top:17px;box-sizing:border-box;height:20px;padding:0 9px;border-radius:10px;border:1px solid rgba(255,255,255,.22);background:rgba(24,24,27,.62);-webkit-backdrop-filter:blur(12px) saturate(1.6);backdrop-filter:blur(12px) saturate(1.6);color:rgba(255,255,255,.95);font:600 11px/18px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;white-space:nowrap}" +
        "i{position:absolute;left:-20px;top:-20px;box-sizing:border-box;width:40px;height:40px;border-radius:50%;border:2px solid rgba(255,101,37,.9);background:rgba(255,101,37,.22);opacity:0;animation:ring .6s ease-out calc(var(--glide,0ms) + 90ms) both}" +
        ".press{animation:press .22s var(--glide,0ms) both}" +
        "@keyframes press{40%{transform:scale(.8)}}" +
        "@keyframes ring{0%{transform:scale(.3);opacity:1}40%{opacity:1}to{transform:scale(1);opacity:0}}" +
        "@media(prefers-reduced-motion:reduce){.press{animation:none}i{animation:none;opacity:0}}";
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 26");
      const path = document.createElementNS(svg.namespaceURI, "path");
      // The design file's arrow, hotspot (3, 3), drawn at 82% height like the native one.
      path.setAttribute(
        "d",
        "M4.3 4.6C3.9 2.9 5.2 2.2 6.4 3.1L18.9 12.6C20.5 13.8 19.9 15.4 18.1 15.6L14.2 16.1C13.4 16.2 12.9 16.6 12.5 17.3L10.4 21C9.4 22.8 7.9 22.4 7.6 20.6Z"
      );
      path.setAttribute("transform", "translate(3 3) scale(1 .82) translate(-3 -3)");
      svg.append(path);
      shadow.append(css, svg);
      if (click) {
        svg.classList.add("press");
        shadow.append(document.createElement("i"));
      } else {
        const label = document.createElement("b");
        label.textContent = "Agent";
        shadow.append(label);
      }
      document.documentElement.append(marker);
      anchor = el;
      fresh = true;
      position();
      if (!marker) return;
      addEventListener("scroll", schedule, { capture: true, passive: true });
      addEventListener("resize", schedule, { passive: true });
      resizeObserver = new ResizeObserver(schedule);
      if (el instanceof Element) resizeObserver.observe(el);
      layoutObserver = new PerformanceObserver(schedule);
      layoutObserver.observe({ type: "layout-shift" });
      if (brief) timer = setTimeout(resetCursor, 850 + glideMs);
    }
    function invalidateObservation() {
      screenshotCurrent = false;
      scoped?.invalidate();
      pendingCheck = undefined;
      elements.clear();
      for (const controller of watchedFrames.values()) controller.abort();
      watchedFrames.clear();
      resetCursor();
    }
    // Inputs in an already focused child do not cause another blur in its parent.
    const interactions = ["pointerdown", "keydown", "beforeinput", "compositionstart", "wheel"];
    const watchedFrames = new Map();
    function watchFrame(doc) {
      const win = doc.defaultView;
      if (!win || watchedFrames.has(doc)) return;
      const controller = new AbortController();
      watchedFrames.set(doc, controller);
      const { signal } = controller;
      for (const kind of interactions)
        win.addEventListener(kind, human, { capture: true, passive: true, signal });
      win.addEventListener("pagehide", invalidateObservation, { signal });
    }
    function human(event) {
      if (event.isTrusted) screenshotCurrent = false;
      if (event.isTrusted && performance.now() > agentInputUntil) invalidateObservation();
    }
    function frameFocus() {
      // Input in an embedded document does not bubble into this one.
      setTimeout(() => {
        if (
          channel === port &&
          performance.now() > agentInputUntil &&
          document.activeElement instanceof HTMLIFrameElement
        )
          invalidateObservation();
      }, 0);
    }
    function focusedFrame() {
      return document.activeElement instanceof HTMLIFrameElement ? document.activeElement : null;
    }
    function focusedControl() {
      let el = document.activeElement;
      while (el && !sensitive(el)) {
        const nested =
          el.shadowRoot?.activeElement ??
          (el.localName === "iframe" ? el.contentDocument?.activeElement : null);
        if (!nested) break;
        el = nested;
      }
      return el;
    }
    addEventListener("blur", frameFocus);
    function visibility() {
      if (document.hidden) resetCursor();
      else if (cursorAllowed && !brief && !marker) restoreCursor();
    }
    for (const kind of interactions) addEventListener(kind, human, { capture: true, passive: true });
    const restored = (event) => {
      if (event.persisted) invalidateObservation();
    };
    addEventListener("pagehide", invalidateObservation);
    addEventListener("pageshow", restored);
    addEventListener("popstate", invalidateObservation);
    addEventListener("hashchange", invalidateObservation);
    document.addEventListener("visibilitychange", visibility);
    const dispose = () => {
      if (channel !== port) return;
      stopWatching?.();
      invalidateObservation();
      channel = undefined;
      release = undefined;
      for (const kind of interactions) removeEventListener(kind, human, true);
      removeEventListener("blur", frameFocus);
      removeEventListener("pagehide", invalidateObservation);
      removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", visibility);
      removeEventListener("popstate", invalidateObservation);
      removeEventListener("hashchange", invalidateObservation);
    };
    release = dispose;
    port.onDisconnect.addListener(dispose);
    function visible(el) {
      return (
        el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
        el.getClientRects().length > 0
      );
    }
    function sensitive(el) {
      return (
        (el.localName === "input" && blockedTypes.has(el.type)) ||
        /one-time-code|password|cc-/i.test(el.autocomplete || "") ||
        Boolean(el.closest("[aria-secret=true],[data-sensitive],[data-private]")) ||
        (el.matches("input,textarea,[contenteditable],[role=textbox]") &&
          /password|passcode|one.time|verification.code|(?:^|[\s_-])(?:otp|cvv|cvc|pin)(?:$|[\s_-])|card.?(?:number|code)|api.?key|验证码|密码|卡号|安全码|密钥/i.test(
            [
              el.id,
              el.getAttribute("name"),
              el.getAttribute("aria-label"),
              el.getAttribute("placeholder"),
              el.getAttribute("aria-description"),
              el.labels?.[0]?.innerText
            ].join(" ")
          ))
      );
    }
    function verificationPage() {
      // Inspect only the focused document chain; cross-origin frame contents are outside this tool.
      let doc = document;
      while (doc) {
        if ([...doc.querySelectorAll('input[autocomplete~="one-time-code"]')].some(visible)) return true;
        const focused = doc.activeElement;
        doc = focused?.localName === "iframe" ? focused.contentDocument : null;
      }
      return false;
    }
    function name(el) {
      return (
        el.getAttribute("aria-label") ||
        el.labels?.[0]?.innerText ||
        el.innerText ||
        el.getAttribute("placeholder") ||
        el.getAttribute("title") ||
        el.getAttribute("name") ||
        el.tagName
      )
        .trim()
        .slice(0, 160);
    }
    function current(entry) {
      return (
        entry &&
        (entry.valid
          ? entry.valid()
          : entry.el.isConnected &&
            visible(entry.el) &&
            !sensitive(entry.el) &&
            entry.fingerprint === fingerprint(entry.el))
      );
    }
    function fingerprint(el) {
      return JSON.stringify([
        el.tagName,
        el.getAttribute("type"),
        name(el),
        el.getAttribute("href"),
        el.formAction
      ]);
    }
    function normalizeBlankRows(text) {
      return text.replace(/^[ \u00a0]+$/gm, "");
    }
    function terminalViewport(term) {
      for (const selector of [".xterm-accessibility-tree", ".xterm-rows"]) {
        const tree = term.querySelector(selector);
        if (!tree || !visible(tree)) continue;
        const lines = Array.from(tree.children)
          .filter(visible)
          .map((row) => row.innerText);
        const viewport = normalizeBlankRows(lines.join("\n")).replace(/\n+$/, "");
        if (viewport.trim()) return viewport;
      }
      return "";
    }
    function observe() {
      elements = new Map();
      observedFrame = focusedFrame();
      const prefix = crypto.getRandomValues(new Uint32Array(4)).join("-"),
        controls = [];
      for (const el of document.querySelectorAll(controlSelector)) {
        if (controls.length >= 100) break;
        if (!visible(el) || sensitive(el) || el.matches(":disabled,[aria-disabled=true]")) continue;
        // A label is a control only as the visible face of a hidden file field.
        if (el instanceof HTMLLabelElement && el.control?.type !== "file") continue;
        const id = prefix + "/" + controls.length;
        elements.set(id, { el, fingerprint: fingerprint(el) });
        controls.push({
          id,
          role: el.getAttribute("role") || el.tagName.toLowerCase(),
          name: name(el),
          ...(el instanceof HTMLInputElement && el.type !== "text" ? { type: el.type } : {}),
          ...(el instanceof HTMLLabelElement ? { type: "file" } : {}),
          ...(el instanceof HTMLSelectElement
            ? {
                options: Array.from(el.options)
                  .slice(0, 40)
                  .map((o) => ({ label: o.label.slice(0, 100), value: o.value.slice(0, 100) }))
              }
            : {})
        });
      }
      let raw = document.body?.innerText || "";
      // Terminal viewports on a long page can fall outside the page text budget. Preserve
      // the row boundaries and spacing supplied by xterm's screen reader or DOM renderer.
      const missing = [];
      const textLimit = 9000;
      const pageExcerpt = normalizeBlankRows(raw.slice(0, textLimit));
      for (const term of document.querySelectorAll(".xterm")) {
        if (!visible(term)) continue;
        const viewport = terminalViewport(term);
        if (viewport && !pageExcerpt.includes(viewport)) {
          // The newest output and prompt are at the bottom of a long terminal.
          missing.push(viewport.slice(-textLimit).replace(/^[\uDC00-\uDFFF]/, ""));
        }
      }
      if (missing.length) raw = missing.join("\n\n") + "\n\n" + raw;
      // A canvas can still need native input even when the page exposes its terminal text.
      const canvas = [...document.querySelectorAll(".xterm, canvas")].some((el) => {
        const box = el.getBoundingClientRect();
        return visible(el) && box.width * box.height >= (innerWidth * innerHeight) / 4;
      });
      const snapshot = {
        title: document.title.slice(0, 160),
        text: raw.slice(0, textLimit),
        controls,
        ...(canvas ? { nativeInput: true } : {}),
        truncated: raw.length > textLimit || controls.length === 100
      };
      while (JSON.stringify(snapshot).length > 29000 && controls.length) {
        elements.delete(controls.pop().id);
        snapshot.truncated = true;
      }
      return JSON.stringify(snapshot);
    }
    function result(ok, text, dispatchStatus = "not_sent") {
      return { ok, text, dispatchStatus };
    }
    const textTypes = ["text", "search", "email", "url", "tel", "number"];
    // A same-origin frame has its own DOM prototypes. Use its native setter even
    // when a framework has installed a value tracker on the element itself.
    function fieldSetter(el) {
      const view = el.ownerDocument.defaultView;
      if (el.localName === "textarea")
        return Object.getOwnPropertyDescriptor(view.HTMLTextAreaElement.prototype, "value").set;
      if (el.localName === "input" && textTypes.includes(el.type))
        return Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value").set;
    }
    // Pasted text travels in the event itself, so the system clipboard is never read or replaced.
    // Without a control ID, the page's single web terminal or its focused editor receives it.
    function paste(cmd) {
      let el;
      if (cmd.elementId) {
        const entry = elements.get(cmd.elementId);
        elements.clear();
        if (!current(entry)) return result(false, "页面已变化，请重新观察");
        el = entry.el;
      } else {
        const active = focusedControl();
        const root = active?.getRootNode() ?? document;
        const terminals = root.querySelectorAll(".xterm-helper-textarea");
        el = terminals.length === 1 ? terminals[0] : active !== active?.ownerDocument.body ? active : null;
      }
      if (!el || sensitive(el) || el.matches(":disabled,[aria-disabled=true]"))
        return result(false, "没有可以接收粘贴的位置，请观察后用 elementId 指定输入框");
      const view = el.ownerDocument.defaultView;
      const data = new view.DataTransfer();
      data.setData("text/plain", cmd.text);
      showCursor(el.closest(".xterm") || el, false);
      const taken = !el.dispatchEvent(
        new view.ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
      );
      // xterm.js reads the event's text without cancelling it.
      if (!taken && !el.classList.contains("xterm-helper-textarea")) {
        const setValue = fieldSetter(el);
        if (!setValue || el.readOnly)
          return result(
            false,
            "页面没有接收粘贴内容，请重新观察；需要时调用 show 后在原生窗口输入",
            "unknown"
          );
        // A script paste has no default action, so insert at the caret as a real paste would.
        const start = el.selectionStart ?? el.value.length,
          end = el.selectionEnd ?? start;
        setValue.call(el, el.value.slice(0, start) + cmd.text + el.value.slice(end));
        el.dispatchEvent(
          new view.InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: cmd.text })
        );
        el.dispatchEvent(new view.Event("change", { bubbles: true }));
      }
      if (cmd.enter) {
        const sendEnter = (type) =>
          el.dispatchEvent(
            new view.KeyboardEvent(type, {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              which: 13,
              charCode: type === "keypress" ? 13 : 0,
              bubbles: true,
              cancelable: true
            })
          );
        // A cancelled keydown suppresses keypress in the browser (e.g. xterm handles Enter there).
        if (sendEnter("keydown")) sendEnter("keypress");
        sendEnter("keyup");
      }
      return result(true, "粘贴已发出，请重新观察结果", "sent");
    }
    function editable(el) {
      return (
        el.localName === "textarea" ||
        (el.localName === "input" && textTypes.includes(el.type)) ||
        el.isContentEditable
      );
    }
    // The viewport point where trusted input reaches the control, or why it cannot.
    function pointOf(el) {
      if (modern) return scoped.pointOf(el);
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const box = el.getBoundingClientRect();
      const left = Math.max(0, box.left),
        right = Math.min(innerWidth, box.right);
      const top = Math.max(0, box.top),
        bottom = Math.min(innerHeight, box.bottom);
      if (right <= left || bottom <= top) return { error: "控件不在可见区域，请重新观察" };
      const x = (left + right) / 2,
        y = (top + bottom) / 2;
      const hit = document.elementFromPoint(x, y);
      if (hit && hit !== el && !el.contains(hit) && !(el.control && el.control === hit))
        return { error: "控件被其他内容遮挡（" + name(hit).slice(0, 40) + "），请先关闭遮挡或重新观察" };
      return { x, y };
    }
    // Hands one trusted input to the extension worker, which sends it through the debugger.
    function input(details) {
      agentInputUntil = performance.now() + 3000;
      return { input: details };
    }
    // Puts the caret at the end of a field, or selects everything in it to be replaced.
    function focusField(el, selectAll) {
      el.focus({ preventScroll: true });
      if (el.localName === "input" || el.localName === "textarea") {
        if (selectAll) el.select();
        else el.setSelectionRange(el.value.length, el.value.length);
        return;
      }
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      if (!selectAll) range.collapse(false);
      const selection = el.ownerDocument.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
    // Keys and typed text go to the observed control, or to the element that already has focus.
    function keyboardTarget(cmd) {
      if (!cmd.elementId) {
        const el = focusedControl();
        if (el && sensitive(el)) return { error: "当前焦点在密码或验证码框，请交给用户输入" };
        return { el };
      }
      const entry = elements.get(cmd.elementId);
      elements.clear();
      if (!current(entry)) return { error: "页面已变化，请重新观察" };
      if (sensitive(entry.el)) return { error: "密码或验证码框请交给用户输入" };
      return { el: entry.el };
    }
    function keyboard(cmd) {
      const target = keyboardTarget(cmd);
      if (target.error) return result(false, target.error);
      if (cmd.elementId) {
        showCursor(target.el, false);
        if (cmd.operation === "type" && editable(target.el)) focusField(target.el, false);
        else target.el.focus({ preventScroll: true });
      }
      return cmd.operation === "type"
        ? input({ kind: "type", text: cmd.text })
        : input({ kind: "press", keys: cmd.keys, repeat: cmd.repeat });
    }
    function scroll(cmd) {
      let point = { x: innerWidth / 2, y: innerHeight / 2 };
      if (cmd.elementId) {
        const entry = elements.get(cmd.elementId);
        elements.clear();
        if (!current(entry)) return result(false, "页面已变化，请重新观察");
        if (modern) {
          point = scoped.pointOf(entry.el);
          if (point.error) return staleTarget();
        } else {
          const box = entry.el.getBoundingClientRect();
          point = {
            x: Math.min(Math.max(box.left + box.width / 2, 1), innerWidth - 1),
            y: Math.min(Math.max(box.top + box.height / 2, 1), innerHeight - 1)
          };
        }
      }
      return input({ kind: "scroll", ...point, direction: cmd.direction, amount: cmd.amount ?? 3 });
    }
    // A left click that would download unasked, leave http(s), submit elsewhere or open another
    // window is the user's; a new tab opens in the background instead, and a download the Agent
    // asked for from such a link is fetched directly. Returns nothing when the click may go.
    function leftClick(el, expectDownload) {
      const doc = el.ownerDocument;
      const baseTarget = doc.querySelector("base[target]")?.target || "_self";
      const link = el.closest("a[href]");
      if (link) {
        const url = new URL(link.href, doc.baseURI);
        const web = ["http:", "https:"].includes(url.protocol);
        const target = (link.target || baseTarget).toLowerCase();
        if (expectDownload && web && target !== "_self") return { download: url.href };
        const local = ["blob:", "data:"].includes(url.protocol) && link.hasAttribute("download");
        if (!expectDownload && (link.hasAttribute("download") || local))
          return result(false, "此链接会下载文件；需要这个文件时加 expectDownload: true");
        if (!web && !(expectDownload && local)) return result(false, "此链接需要人工处理");
        // A link with download saves its file wherever it points.
        if (web && target !== "_self") {
          if (target !== "_blank") return result(false, "目标窗口需要人工处理");
          return { detail: url.href };
        }
      }
      const control = el.closest("button, input") ?? el;
      if (
        control.form &&
        ((control.formTarget || control.form.target || baseTarget).toLowerCase() !== "_self" ||
          new URL(control.getAttribute("formaction") || control.form.action, doc.baseURI).origin !==
            doc.defaultView.origin)
      )
        return result(false, "此表单需要人工处理");
    }
    // A page without its own menu would open Chrome's native one over the user's screen.
    function quietContextMenu(el) {
      const quiet = (event) => {
        if (!event.defaultPrevented) event.preventDefault();
      };
      el.ownerDocument.defaultView.addEventListener("contextmenu", quiet, {
        signal: AbortSignal.timeout(2000)
      });
    }
    // Clicks and drags at screenshot pixels, which are the viewport's CSS pixels.
    function pointer(cmd) {
      const inside = (x, y) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
      if (!inside(cmd.x, cmd.y) || (cmd.operation === "drag" && !inside(cmd.toX, cmd.toY)))
        return result(false, "坐标超出页面可见区域，请重新截图");
      const hit = modern ? scoped.elementAt(cmd.x, cmd.y) : document.elementFromPoint(cmd.x, cmd.y);
      if (!hit) return result(false, "坐标处没有页面内容，请重新截图");
      if (cmd.operation === "drag") {
        showCursor({ x: cmd.toX, y: cmd.toY }, true);
        return input({ kind: "drag", x: cmd.x, y: cmd.y, toX: cmd.toX, toY: cmd.toY });
      }
      if (cmd.button === "right") quietContextMenu(hit);
      else {
        const guarded = leftClick(hit, cmd.expectDownload);
        if (guarded?.detail || guarded?.download) showCursor({ x: cmd.x, y: cmd.y }, true);
        if (guarded) return guarded;
      }
      showCursor({ x: cmd.x, y: cmd.y }, true);
      return input({ kind: "click", x: cmd.x, y: cmd.y, button: cmd.button, double: cmd.double });
    }
    // Clicks what opens the file chooser. The debugger holds the chooser back and names its field
    // with the token's event, and this script then sets the files there, as choosing them would.
    function upload(el, list) {
      const point = pointOf(el);
      if (point.error) return result(false, point.error);
      const view = el.ownerDocument.defaultView;
      const files = list.map(
        (file) =>
          new view.File([Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0))], file.name, {
            type: file.type
          })
      );
      const token = "formicand-files-" + randomUUID();
      const take = (event) => {
        const field = event.composedPath()[0];
        if (!(field instanceof view.HTMLInputElement) || field.type !== "file") return;
        event.stopImmediatePropagation();
        view.removeEventListener(token, take, true);
        const chosen = new view.DataTransfer();
        for (const file of files) chosen.items.add(file);
        field.files = chosen.files;
        field.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
        field.dispatchEvent(new view.Event("change", { bubbles: true }));
      };
      view.addEventListener(token, take, { capture: true, signal: AbortSignal.timeout(10000) });
      showCursor(el, true);
      return input({ kind: "upload", ...point, token, count: files.length });
    }
    function staleTarget() {
      return {
        ...result(false, "目标或控件状态无法确认，请重新观察"),
        errorCode: "stale_target",
        requiresObservation: true
      };
    }
    function checkToggle(entry, desired) {
      if (!current(entry) || entry.ambiguous || !entry.canCheck?.()) return staleTarget();
      const checked = scoped.checked(entry.el);
      if (typeof checked !== "boolean") return staleTarget();
      if (checked === desired)
        return {
          ...result(true, "控件已处于目标状态"),
          checked,
          check: { kind: "checked", status: "condition_met" }
        };
      if (checked !== entry.checked) return staleTarget();
    }
    function verifyInput() {
      const check = pendingCheck;
      pendingCheck = undefined;
      const { kind, entry, desired } = check || {};
      const sent = result(true, "已派发，请核对结果", "sent");
      if (!check || !current(entry))
        return {
          ...sent,
          requiresObservation: true,
          ...(kind && { check: { kind, status: "unavailable" } })
        };
      const { el } = entry;
      const actual = kind === "checked" ? scoped.checked(el) : el.isContentEditable ? el.innerText : el.value;
      const matched = actual === desired;
      const status = actual === undefined ? "unavailable" : matched ? "condition_met" : "mismatch";
      return {
        ...sent,
        check: { kind, status },
        ...(kind === "checked" ? { checked: actual } : { valueMatchesInput: matched }),
        ...(!matched && { requiresObservation: true })
      };
    }
    function verifyPoint() {
      if (!pendingCheck) return staleTarget();
      const { entry, desired, point } = pendingCheck;
      const stop = checkToggle(entry, desired);
      if (stop) return stop;
      const actual = scoped.pointOf(entry.el, false);
      if (actual.error || actual.x !== point.x || actual.y !== point.y) return staleTarget();
      return input({ kind: "click", ...actual, positioned: true, verify: true });
    }
    function execute(cmd, trusted, regionText) {
      // The blur timer can run after an incoming command when the user clicks into a frame.
      if (focusedFrame() !== observedFrame && (elements.size || scoped?.active)) invalidateObservation();
      if (verificationPage()) {
        invalidateObservation();
        return result(false, "请用户输入验证码");
      }
      if (cmd.operation === "observe") {
        if (!brief && !marker && !document.hidden) restoreCursor();
        if (modern) {
          if (cmd.query?.read === "value") {
            // Validate the field in the same isolated reader used on an original tab.
            elements.clear();
            scoped.fieldRead();
            return { fieldQuery: cmd.query };
          }
          const next = new Map();
          const response = scoped.observe(cmd, next, regionText);
          if (response.ok) {
            agentInputUntil = 0;
            observedFrame = focusedFrame();
            elements = next;
          }
          return response;
        }
        if (cmd.query || cmd.cursor) return result(false, "网页脚本需要刷新，请重新载入工作页。");
        return result(true, observe());
      }
      if (cmd.operation !== "screenshot") scoped?.invalidate();
      if (cmd.desiredChecked !== undefined && !modern) return result(false, "当前网页脚本不支持状态检查。");
      if (cmd.operation === "paste") return paste(cmd);
      const trustedOnly =
        ["hover", "press", "type", "scroll", "screenshot", "click_at", "drag", "upload"].includes(
          cmd.operation
        ) ||
        cmd.button ||
        cmd.double ||
        cmd.expectDownload;
      if (!trusted && trustedOnly)
        return result(false, "这一步需要浏览器调试连接，请 show 后用 computer 操作");
      if (cmd.operation === "screenshot") {
        screenshotCurrent = true;
        // The Agent's own cursor would cover what it is about to look at.
        marker?.style.setProperty("visibility", "hidden", "important");
        return { capture: true };
      }
      if (cmd.operation === "click_at" || cmd.operation === "drag") {
        if (!screenshotCurrent) return result(false, "页面已变化，请重新 screenshot");
        return pointer(cmd);
      }
      if (cmd.operation === "press" || cmd.operation === "type") return keyboard(cmd);
      if (cmd.operation === "scroll") return scroll(cmd);
      const entry = elements.get(cmd.elementId);
      elements.clear();
      if (!current(entry) || entry.el.matches(":disabled,[aria-disabled=true]")) return staleTarget();
      const el = entry.el;
      if (cmd.operation === "click") {
        if (cmd.desiredChecked !== undefined) {
          const stop = checkToggle(entry, cmd.desiredChecked);
          if (stop) return stop;
        }
        if (cmd.button !== "right") {
          const guarded = leftClick(el, cmd.expectDownload);
          if (guarded?.detail || guarded?.download) showCursor(el, true);
          if (guarded) return guarded;
        }
        if (trusted) {
          const point = pointOf(el);
          if (point.error) return result(false, point.error);
          if (cmd.button === "right") quietContextMenu(el);
          showCursor(el.ownerDocument === document ? el : point, true);
          if (cmd.desiredChecked !== undefined) {
            pendingCheck = { kind: "checked", entry, desired: cmd.desiredChecked, point };
            return { input: { kind: "hover", ...point, prepare: true } };
          }
          return input({ kind: "click", ...point, button: cmd.button, double: cmd.double });
        }
        showCursor(el, true);
        if (cmd.desiredChecked !== undefined) {
          const stop = checkToggle(entry, cmd.desiredChecked);
          if (stop) return stop;
          pendingCheck = { kind: "checked", entry, desired: cmd.desiredChecked };
        }
        el.click();
        if (pendingCheck) return verifyInput();
        return result(true, "点击已发出，请重新观察结果", "sent");
      }
      if (cmd.operation === "upload") return upload(el, cmd.files);
      if (cmd.operation === "hover") {
        const point = pointOf(el);
        if (point.error) return result(false, point.error);
        showCursor(el, false);
        return input({ kind: "hover", ...point });
      }
      if (cmd.operation === "fill" && trusted) {
        if (!editable(el) || el.readOnly) return result(false, "字段不支持填写");
        showCursor(el, false);
        focusField(el, true);
        if (modern) {
          if (!current(entry) || !scoped.focused(el)) return staleTarget();
          pendingCheck = { kind: "value", entry, desired: cmd.value };
        }
        return input({ kind: "type", text: cmd.value, ...(modern && { verify: true }) });
      }
      if (cmd.operation === "fill") {
        const setValue = fieldSetter(el);
        if (!setValue || el.readOnly) return result(false, "字段不支持填写");
        showCursor(el, false);
        if (modern) pendingCheck = { kind: "value", entry, desired: cmd.value };
        setValue.call(el, cmd.value);
        const view = el.ownerDocument.defaultView;
        el.dispatchEvent(new view.Event("input", { bubbles: true }));
        el.dispatchEvent(new view.Event("change", { bubbles: true }));
        return modern ? verifyInput() : result(true, "填写已发出，请重新观察结果", "sent");
      }
      if (
        cmd.operation === "select" &&
        el.localName === "select" &&
        [...el.options].some((o) => o.value === cmd.value && !o.disabled)
      ) {
        showCursor(el, false);
        el.value = cmd.value;
        const view = el.ownerDocument.defaultView;
        el.dispatchEvent(new view.Event("input", { bubbles: true }));
        el.dispatchEvent(new view.Event("change", { bubbles: true }));
        return result(true, "选择已发出，请重新观察结果", "sent");
      }
      return result(false, "控件不支持此操作");
    }
    port.postMessage({
      type: "ready",
      origin: location.origin,
      scoped: Boolean(scoped),
      regionText: Boolean(scoped?.regions)
    });
    port.onMessage.addListener((message) => {
      if (channel !== port) return;
      if (message.type === "clear-cursor") {
        cursorAllowed = false;
        resetCursor();
        return;
      }
      if (message.type === "native") {
        if (message.on) invalidateObservation();
        return;
      }
      if (message.type === "capture-done") {
        marker?.style.removeProperty("visibility");
        return;
      }
      if (message.type === "confirm-point") {
        let checked;
        try {
          checked = verifyPoint();
        } catch {
          checked = staleTarget();
        }
        port.postMessage({
          type: "reply",
          id: message.id,
          ...(checked.input ? checked : { result: checked })
        });
        if (!checked.input) pendingCheck = undefined;
        return;
      }
      if (message.type === "input-done") {
        if (message.verify) {
          let feedback;
          try {
            feedback = verifyInput();
          } catch {
            feedback = { ...result(true, "已派发，请重新观察", "sent"), requiresObservation: true };
          }
          port.postMessage({ type: "reply", id: message.id, result: feedback });
        }
        // Events the input caused can still arrive just after the worker's last command.
        agentInputUntil = performance.now() + 300;
        return;
      }
      if (message.type !== "command") return;
      stopWatching?.();
      modern = Boolean(message.scoped && scoped);
      pendingCheck = undefined;
      if (["hold", "brief", "none"].includes(message.cursor)) {
        cursorAllowed = message.cursor !== "none";
        brief = message.cursor === "brief";
        if (!cursorAllowed) resetCursor();
      }
      let reply;
      try {
        reply = execute(message.command, message.trusted === true, message.regionText === true);
        // A change is only a reason to repeat the query. Send no DOM content.
        if (
          message.watchChanges &&
          modern &&
          reply.ok &&
          !elements.size &&
          message.command.operation === "observe" &&
          message.command.query &&
          !message.command.query.read
        )
          watchChanges(message.id);
      } catch {
        reply = result(false, "无法确认页面操作结果", "unknown");
      } finally {
        if (!["observe", "screenshot"].includes(message.command.operation)) elements.clear();
      }
      port.postMessage({
        type: "reply",
        id: message.id,
        ...(reply.detail
          ? { detail: reply.detail }
          : reply.download
            ? { download: reply.download }
            : reply.input
              ? { input: reply.input }
              : reply.capture
                ? { capture: true }
                : { result: reply })
      });
    });
  });
})();
