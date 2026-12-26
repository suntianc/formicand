import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { createMenu } from "../ui/menu.js";
import { placePopover } from "../ui/popover-place.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { remoteComputer } from "../ui/remote-computer.js";
import { programDirectory, programMarkup, programRows, setupPrograms } from "./model-program-view.js";

export function createModelPrograms({ panel, detail, programs, selected, createDialog, showToast }) {
  const rows = () => programRows(programs.list({ forSettings: true }));
  const current = () => rows().find((item) => item.program === selected());
  const directory = panel.querySelector("[data-program-list]");
  const location = createDialog("is-program-location", ui("更换程序位置"));
  const menu = document.createElement("div");
  menu.className = "ui-menu program-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.innerHTML = `<button type="button" role="menuitem" data-program-refresh>${icon("refresh")}${ui("重新检测")}</button>
    <button type="button" role="menuitem" data-program-location>${icon("folder-open")}${ui("更换程序位置")}</button>`;
  const info = document.createElement("div");
  info.className = "program-info";
  info.id = "program-entrypoint-info";
  info.setAttribute("role", "tooltip");
  info.hidden = true;
  info.innerHTML = `<p>${ui("用官方工具包的默认标识时，多名用户测到 5 小时额度比终端里多扣六成到一倍。打开后改用 Formicand 的名字，用量接近终端。")}</p>
    <p>${ui("代价是 1M 模型更晚才压缩对话。用 API Key 登录时不生效。")}</p>`;
  document.body.append(menu, info);
  let actions;
  let anchor;
  let events;
  function close(restore = false) {
    events?.abort();
    events = undefined;
    const activeMenu = actions;
    actions = undefined;
    activeMenu?.dispose();
    info.hidden = true;
    anchor?.setAttribute("aria-expanded", "false");
    if (restore && anchor?.isConnected) anchor.focus({ preventScroll: true });
    anchor = undefined;
  }
  function togglePopup(button, popup) {
    const same = anchor === button;
    close();
    if (same) return;
    anchor = button;
    events = new AbortController();
    const { signal } = events;
    const place = () =>
      placePopover(
        popup,
        button,
        window.innerHeight,
        popup === info ? { align: "end", gap: 5, offsetX: 22 } : { align: "end", gap: 6 }
      );
    if (popup === menu) {
      const item = current();
      menu.querySelector("[data-program-refresh]").disabled = !item.enabled || !!item.refreshing;
      menu.querySelector("[data-program-location]").disabled = !item.settings;
      actions = createMenu(button, menu, {
        toggleOnClick: false,
        onOpen: place,
        onClose: () => {
          if (actions) close();
        }
      });
      actions.open();
    } else {
      info.hidden = false;
      button.setAttribute("aria-expanded", "true");
      place();
      button.addEventListener(
        "keydown",
        (event) => {
          if (event.isComposing || event.key !== "Escape") return;
          event.preventDefault();
          close(true);
        },
        { signal }
      );
      button.addEventListener("blur", () => close(), { signal });
      document.addEventListener(
        "pointerdown",
        (event) => {
          if (!button.contains(event.target) && !info.contains(event.target)) close();
        },
        { signal, capture: true }
      );
    }
    window.addEventListener("resize", () => close(), { signal, passive: true });
    // Keyboard focus may scroll the opener into view after the key event.
    detail.addEventListener(
      "scroll",
      () => {
        const bounds = detail.getBoundingClientRect();
        const box = button.getBoundingClientRect();
        if (box.bottom <= bounds.top || box.top >= bounds.bottom) close();
        else place();
      },
      { signal, passive: true }
    );
  }

  function editLocation() {
    const item = current();
    const { settings, name } = item;
    const chooser = !remoteComputer() && window.formicandDesktop?.pathForFile;
    location.subtitle(name);
    location.body.innerHTML = `<label class="provider-field">
      <span class="provider-field-label">${ui("程序位置")}</span>
      <span class="provider-input"><input data-executable-path type="text" maxlength="4096" autocomplete="off" spellcheck="false"
        value="${esc(settings.executablePath ?? "")}" placeholder="${esc(item.executablePath || ui("自动检测"))}">
        ${chooser ? `<button type="button" class="provider-input-icon" data-pick-program aria-label="${ui("选择文件")}">${icon("folder-open")}</button>` : ""}
      </span></label>${chooser ? '<input type="file" hidden>' : ""}`;
    location.foot.innerHTML = `<button type="button" class="settings-link" data-auto-location>${ui("自动检测")}</button>
      <span class="settings-row-spacer"></span>
      <button type="button" class="app-button is-secondary" data-path-cancel>${ui("取消")}</button>
      <button type="button" class="app-button is-primary" data-path-apply>${ui("应用")}</button>`;
    const path = location.body.querySelector("[data-executable-path]");
    const file = location.body.querySelector('[type="file"]');
    const owner = location.open();
    function apply(executablePath) {
      if (!owner() || current()?.program !== item.program) return;
      location.close();
      if (executablePath === settings.executablePath) return;
      void programs.save(item.program, (before) => ({ ...before, executablePath }));
    }
    location.foot.querySelector("[data-auto-location]").onclick = () => apply(undefined);
    location.foot.querySelector("[data-path-cancel]").onclick = () => location.close();
    location.foot.querySelector("[data-path-apply]").onclick = () => apply(path.value.trim() || undefined);
    path.onkeydown = (event) => {
      if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        apply(path.value.trim() || undefined);
      }
    };
    if (file) {
      location.body.querySelector("[data-pick-program]").onclick = () => file.click();
      file.onchange = () => {
        if (!owner() || !file.files[0]) return;
        const value = chooser(file.files[0]);
        if (value) path.value = value;
        else showToast(ui("无法读取程序位置"));
        path.focus();
      };
    }
  }

  function action(event) {
    const button = event.target.closest("button");
    if (!button) return;
    const program = button.closest("[data-setup-program]")?.dataset.setupProgram || selected();
    if (!program) return;
    if (button.matches("[data-program-more]")) return togglePopup(button, menu);
    if (button.matches("[data-entrypoint-info]")) return togglePopup(button, info);
    if (button.matches("[data-program-location]")) {
      close(true);
      return editLocation();
    }
    if (button.matches("[data-program-login]")) return void programs.login(program);
    if (button.matches("[data-program-refresh]")) return void programs.refresh(program);
    const field = button.dataset.programSetting;
    if (!field) return;
    const checked = button.getAttribute("aria-checked") !== "true";
    if (field === "visible") {
      const id = button.closest("[data-program-model]").dataset.programModel;
      void programs.save(program, (before) => {
        const hidden = new Set(before.hiddenModels);
        if (checked) hidden.delete(id);
        else hidden.add(id);
        return { ...before, hiddenModels: [...hidden] };
      });
    } else void programs.save(program, (before) => ({ ...before, [field]: checked }));
  }
  detail.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const button = event.target.closest("[data-program-more]");
    if (!button || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    togglePopup(button, menu);
    if (event.key === "ArrowUp") [...menu.querySelectorAll("button:enabled")].at(-1)?.focus();
  });
  menu.addEventListener("click", action);
  detail.addEventListener("click", action);
  detail.addEventListener("change", (event) => {
    const select = event.target;
    const value = select.value;
    if (select.matches("[data-program-permission]"))
      void programs.save(selected(), (before) => ({ ...before, runPermission: value }));
    if (select.matches("[data-program-effort]")) {
      const id = select.dataset.programEffort;
      void programs.save(selected(), (before) => {
        const modelEfforts = { ...before.modelEfforts };
        if (value) modelEfforts[id] = value;
        else delete modelEfforts[id];
        return { ...before, modelEfforts };
      });
    }
  });
  function render() {
    const data = rows();
    reconcileMarkup(directory, programDirectory(data, selected()));
    const setup = detail.querySelector("[data-setup-programs]");
    if (setup && !selected()) reconcileMarkup(setup, setupPrograms(data));
    const item = data.find((row) => row.program === selected());
    if (!item) return;
    reconcileMarkup(detail, programMarkup(item, { menuOpen: !menu.hidden, infoOpen: !info.hidden }));
    // After user input, changing option attributes no longer changes a select's value.
    for (const select of detail.querySelectorAll("select[data-value]"))
      if (select.value !== select.dataset.value) select.value = select.dataset.value;
    if (anchor && !anchor.isConnected) close();
  }
  return { render, close };
}
