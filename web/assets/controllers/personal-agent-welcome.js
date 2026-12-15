import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createMenu } from "../ui/menu.js";
import { localDay } from "../ui/local-day.js";

export function queenWelcome() {
  const { period } = localDay();
  const greeting =
    period === "evening"
      ? ui("晚上好，今天想做点什么？")
      : period === "morning"
        ? ui("上午好，今天想做点什么？")
        : ui("下午好，今天想做点什么？");
  return `<div class="pa-welcome" data-view-key="pa-empty"><img src="/assets/brand/queen-welcome.webp" alt="" width="340" height="340" draggable="false"><h2>${esc(greeting)}</h2></div>`;
}

// Suggestions append to the draft. Sending stays with the composer.
export function installQueenShortcuts(pane, input) {
  const commands = pane.querySelector("[data-pa-shortcuts]");
  const prompts = [
    ["list-checks", ui("整理本周日程")],
    ["table", ui("分析一份表格")],
    ["globe", ui("查找网页资料")]
  ];
  commands.innerHTML = prompts
    .map(([glyph, text]) => `<button type="button">${icon(glyph)}${esc(text)}</button>`)
    .join("");
  commands.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const prefix = input.value && !/\s$/.test(input.value) ? "\n" : "";
    input.setRangeText(prefix + button.textContent, input.value.length, input.value.length, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  });
}

// The desktop owns one pairing. Its clients are managed from Devices.
export function installQueenHostMenu(trigger, openSettings) {
  const menu = document.createElement("div");
  menu.id = "pa-host-menu";
  menu.hidden = true;
  menu.className = "pa-host-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", ui("Queen 所在设备"));
  menu.innerHTML = `<strong>${ui("Queen 所在设备")}</strong><button type="button" role="menuitem" data-page="connection">${icon("laptop")}<span><b data-current-host></b><small data-host-state></small></span>${icon("check")}</button><button type="button" role="menuitem" data-page="devices">${icon("monitor-smartphone")}${ui("管理配对设备")}</button>`;
  document.body.append(menu);
  const control = createMenu(trigger, menu, {
    onOpen() {
      const box = trigger.getBoundingClientRect();
      menu.style.left =
        Math.max(10, Math.min(box.left - 6, window.innerWidth - menu.offsetWidth - 10)) + "px";
      menu.style.top = box.bottom + 11 + "px";
      window.addEventListener("resize", close);
    },
    onClose() {
      window.removeEventListener("resize", close);
    }
  });
  function close() {
    control.close();
  }
  menu.addEventListener("click", (event) => {
    const button = event.target.closest("[data-page]");
    if (button) openSettings(button.dataset.page);
  });
  return {
    close,
    update(host, online) {
      menu.querySelector("[data-current-host]").textContent = host;
      menu.querySelector("[data-host-state]").textContent = online ? ui("已连接 · 端到端加密") : ui("未连接");
    }
  };
}
