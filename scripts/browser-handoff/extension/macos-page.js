// Runs in the isolated extension world, only in a document the user handed over.
(() => {
  if (globalThis.formicandHandoffInstalled) return;
  globalThis.formicandHandoffInstalled = true;
  const controlSelector = "button, a[href], input, textarea, select, [role=button]";
  const blockedTypes = new Set(["password", "file", "hidden", "image"]);
  let channel;
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "formicand-page" || port.sender?.id !== chrome.runtime.id) return;
    channel?.disconnect();
    channel = port;
    let paused = true;
    let elements = new Map();
    let marker, anchor, frame, resizeObserver, layoutObserver;
    function resetCursor() {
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
      const box = anchor?.isConnected
        ? anchor.getBoundingClientRect()
        : { left: 24, right: 24, top: 24, bottom: 24 };
      const left = Math.max(0, box.left),
        right = Math.min(innerWidth, box.right);
      const top = Math.max(0, box.top),
        bottom = Math.min(innerHeight, box.bottom);
      // Retain the last position while the page replaces or scrolls away from the control.
      if (anchor?.isConnected && (right <= left || bottom <= top)) return;
      marker.style.setProperty(
        "transform",
        "translate(" + Math.round((left + right) / 2) + "px," + Math.round((top + bottom) / 2) + "px)",
        "important"
      );
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(position);
    }
    function showCursor(el, click) {
      resetCursor();
      el?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      if (document.hidden) return;
      marker = document.createElement("span");
      marker.setAttribute("aria-hidden", "true");
      marker.style.cssText =
        "all:initial!important;display:block!important;position:fixed!important;left:0!important;top:0!important;width:0!important;height:0!important;pointer-events:none!important;z-index:2147483647!important;";
      const shadow = marker.attachShadow({ mode: "closed" });
      const css = document.createElement("style");
      css.textContent =
        "*{pointer-events:none!important}b{position:absolute;top:16px;left:12px;background:#005e53;color:white;border:1px solid white;border-radius:4px;padding:1px 4px;font:600 11px/15px system-ui}svg{position:absolute;left:-1px;top:-1px;width:20px;height:26px}i{position:absolute;left:-8px;top:-8px;width:14px;height:14px;border:2px solid #008e7f;border-radius:100%;animation:pulse .32s ease-out both}@keyframes pulse{from{transform:scale(.55);opacity:1}to{transform:scale(1.35);opacity:.25}}@media(prefers-reduced-motion:reduce){i{animation:none}}";
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 20 26");
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", "M1 1l4 22 5-7 8 1z");
      path.setAttribute("fill", "#006b5e");
      path.setAttribute("stroke", "white");
      path.setAttribute("stroke-width", "1.6");
      svg.append(path);
      const label = document.createElement("b");
      label.textContent = "Agent";
      shadow.append(css, svg, label);
      if (click) shadow.append(document.createElement("i"));
      document.documentElement.append(marker);
      anchor = el;
      position();
      if (!marker) return;
      addEventListener("scroll", schedule, { capture: true, passive: true });
      addEventListener("resize", schedule, { passive: true });
      resizeObserver = new ResizeObserver(schedule);
      if (el) resizeObserver.observe(el);
      layoutObserver = new PerformanceObserver(schedule);
      layoutObserver.observe({ type: "layout-shift" });
    }
    function suspend() {
      paused = true;
      elements.clear();
      resetCursor();
    }
    function human(event) {
      if (!event.isTrusted || paused) return;
      suspend();
      port.postMessage({ type: "takeover" });
    }
    function frameFocus() {
      setTimeout(() => {
        if (!paused && document.activeElement instanceof HTMLIFrameElement) {
          suspend();
          port.postMessage({ type: "takeover" });
        }
      }, 0);
    }
    addEventListener("blur", frameFocus);
    function visibility() {
      if (document.hidden) resetCursor();
    }
    for (const kind of ["pointerdown", "keydown", "beforeinput"]) addEventListener(kind, human, true);
    document.addEventListener("visibilitychange", visibility);
    port.onDisconnect.addListener(() => {
      suspend();
      if (channel === port) channel = undefined;
      for (const kind of ["pointerdown", "keydown", "beforeinput"]) removeEventListener(kind, human, true);
      removeEventListener("blur", frameFocus);
      document.removeEventListener("visibilitychange", visibility);
    });
    function visible(el) {
      return (
        el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
        el.getClientRects().length > 0
      );
    }
    function sensitive(el) {
      return (
        el instanceof HTMLInputElement &&
        (blockedTypes.has(el.type) || /one-time-code|password|cc-/i.test(el.autocomplete))
      );
    }
    function authenticationPage() {
      return [...document.querySelectorAll('input[type=password],input[autocomplete~="one-time-code"]')].some(
        visible
      );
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
    function fingerprint(el) {
      return JSON.stringify([
        el.tagName,
        el.getAttribute("type"),
        name(el),
        el.getAttribute("href"),
        el.formAction
      ]);
    }
    function observe() {
      elements = new Map();
      const prefix = crypto.getRandomValues(new Uint32Array(4)).join("-"),
        controls = [];
      for (const el of document.querySelectorAll(controlSelector)) {
        if (controls.length >= 100) break;
        if (!visible(el) || sensitive(el) || el.matches(":disabled,[aria-disabled=true]")) continue;
        const id = prefix + "/" + controls.length;
        elements.set(id, { el, fingerprint: fingerprint(el) });
        controls.push({
          id,
          role: el.getAttribute("role") || el.tagName.toLowerCase(),
          name: name(el),
          ...(el instanceof HTMLSelectElement
            ? {
                options: Array.from(el.options)
                  .slice(0, 40)
                  .map((o) => ({ label: o.label.slice(0, 100), value: o.value.slice(0, 100) }))
              }
            : {})
        });
      }
      const raw = document.body?.innerText || "";
      // Canvas content such as a web terminal has no readable text or fillable control.
      const canvas = [...document.querySelectorAll(".xterm, canvas")].some((el) => {
        const box = el.getBoundingClientRect();
        return visible(el) && box.width * box.height >= (innerWidth * innerHeight) / 4;
      });
      const snapshot = {
        title: document.title.slice(0, 160),
        text: raw.slice(0, 9000),
        controls,
        ...(canvas ? { nativeInput: true } : {}),
        truncated: raw.length > 9000 || controls.length === 100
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
    function execute(cmd) {
      if (paused) return result(false, "已暂停");
      if (document.activeElement instanceof HTMLIFrameElement) {
        suspend();
        port.postMessage({ type: "takeover" });
        return result(false, "用户正在子页面中操作");
      }
      if (authenticationPage()) {
        suspend();
        port.postMessage({ type: "takeover" });
        return result(false, "请用户完成身份验证");
      }
      if (cmd.operation === "observe") {
        if (!marker && !document.hidden) showCursor(undefined, false);
        return result(true, observe());
      }
      const entry = elements.get(cmd.elementId);
      elements.clear();
      if (
        !entry ||
        !entry.el.isConnected ||
        !visible(entry.el) ||
        sensitive(entry.el) ||
        entry.fingerprint !== fingerprint(entry.el) ||
        entry.el.matches(":disabled,[aria-disabled=true]")
      )
        return result(false, "页面已变化，请重新观察");
      const el = entry.el;
      if (cmd.operation === "click") {
        const baseTarget = document.querySelector("base[target]")?.target || "_self";
        const link = el.closest("a[href]");
        if (link) {
          const url = new URL(link.href, location.href);
          if (link.hasAttribute("download") || !["http:", "https:"].includes(url.protocol))
            return result(false, "此链接需要人工处理");
          const target = (link.target || baseTarget).toLowerCase();
          if (target !== "_self") {
            if (target !== "_blank") return result(false, "目标窗口需要人工处理");
            showCursor(el, true);
            return { detail: url.href };
          }
        }
        if (
          el.form &&
          ((el.formTarget || el.form.target || baseTarget).toLowerCase() !== "_self" ||
            new URL(el.getAttribute("formaction") || el.form.action, location.href).origin !==
              location.origin)
        )
          return result(false, "此表单需要人工处理");
        showCursor(el, true);
        el.click();
        return result(true, "点击已发出，请重新观察结果", "sent");
      }
      if (cmd.operation === "fill") {
        const proto =
          el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : el instanceof HTMLInputElement &&
                ["text", "search", "email", "url", "tel", "number"].includes(el.type)
              ? HTMLInputElement.prototype
              : null;
        if (!proto || el.readOnly) return result(false, "字段不支持填写");
        showCursor(el, false);
        Object.getOwnPropertyDescriptor(proto, "value").set.call(el, cmd.value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return result(true, "填写已发出，请重新观察结果", "sent");
      }
      if (
        cmd.operation === "select" &&
        el instanceof HTMLSelectElement &&
        [...el.options].some((o) => o.value === cmd.value && !o.disabled)
      ) {
        showCursor(el, false);
        el.value = cmd.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return result(true, "选择已发出，请重新观察结果", "sent");
      }
      return result(false, "控件不支持此操作");
    }
    port.postMessage({ type: "ready", origin: location.origin });
    port.onMessage.addListener((message) => {
      if (message.type === "show-cursor") {
        if (!paused && !marker && !document.hidden) showCursor(undefined, false);
        return;
      }
      if (message.type === "clear-cursor") {
        resetCursor();
        return;
      }
      if (message.type === "policy") {
        suspend();
        paused = message.paused;
        return;
      }
      if (message.type !== "command") return;
      let reply;
      try {
        reply = execute(message.command);
      } catch {
        reply = result(false, "无法确认页面操作结果", "unknown");
      }
      port.postMessage({
        type: "reply",
        id: message.id,
        ...(reply.detail ? { detail: reply.detail } : { result: reply })
      });
    });
  });
})();
