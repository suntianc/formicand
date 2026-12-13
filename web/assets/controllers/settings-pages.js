import { createSettingsNodes } from "./settings-nodes.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";

/**
 * The settings surface: one page with a left navigation, replacing the old
 * overview dialog.
 *
 * The page owns navigation and the node connection and member sections. Feature controllers render their own rows into a section container
 * and register a refresh hook, so model, tool and update settings keep their
 * existing save semantics and identity checks.
 */
export const SETTINGS_SECTIONS = [
  "general",
  "nodes",
  "members",
  "models",
  "tools",
  "agents",
  "skills",
  "mcp",
  "personal-agent",
  "memory",
  "archived",
  "about"
];

export function createSettingsPages({
  root,
  app,
  api,
  nodes = () => [],
  members = () => [],
  mcp = () => [],
  addMcp,
  onClose
} = {}) {
  let section = "general";
  let opened = false;
  let previousFocus;
  const handlers = new Map();
  const trigger = document.querySelector("#user-menu-button");

  const $ = (selector) => root.querySelector(selector);
  const sectionButtons = () => [...root.querySelectorAll("[data-settings-section]")];
  const panels = () => [...root.querySelectorAll("[data-settings-panel]")];

  const nodeSettings = createSettingsNodes({
    root,
    api,
    nodes,
    visible: () => opened && section === "nodes"
  });
  const { renderNodes, watchResources } = nodeSettings;
  /* ---------------------------------------------------------------- members */

  function renderMembers() {
    const list = Array.isArray(members()) ? members() : [];
    $("#settings-member-rows").innerHTML = list
      .map(
        (member) => `<div class="member-card" data-member="${esc(member.id)}">
        <span class="member-card-mark is-person">${esc(String(member.name || "?").slice(0, 1))}</span>
        <span class="member-card-text">
          <span class="member-card-line">
            <span class="member-card-name">${esc(member.name)}</span>
            ${member.owner ? `<span class="settings-chip is-accent">${ui("负责人")}</span>` : ""}
          </span>
          ${
            member.channel
              ? `<span class="member-card-sub">${esc(ui("通知走 {channel}").replace("{channel}", member.channel))}</span>`
              : `<span class="member-card-sub is-warn">${ui("未设置通道")}</span>`
          }
        </span>
      </div>`
      )
      .join("");
  }

  /* ---------------------------------------------------------------- tools */

  function renderMcp() {
    const list = Array.isArray(mcp()) ? mcp() : [];
    $("#settings-mcp-group").hidden = !list.length;
    $("#settings-mcp-add").hidden = !addMcp;
    $("#settings-mcp-rows").innerHTML = list
      .map(
        (server) => `<div class="settings-row" data-mcp="${esc(server.name)}">
        <span class="settings-icon-box">${icon("plug")}</span>
        <span class="settings-row-text">
          <span class="settings-row-name">${esc(server.name)}</span>
          ${server.detail ? `<span class="settings-row-meta">${esc(server.detail)}</span>` : ""}
        </span>
        <span class="settings-row-spacer"></span>
        <span class="settings-row-state ${server.failed ? "is-warn" : "is-ok"}">${esc(server.state)}</span>
      </div>`
      )
      .join("");
  }

  function paint() {
    for (const button of sectionButtons()) {
      const selected = button.dataset.settingsSection === section;
      if (button.dataset.settingsSection === "about") button.hidden = !selected;
      if (selected) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    for (const panel of panels()) panel.hidden = panel.dataset.settingsPanel !== section;
  }

  function runSection() {
    if (section === "nodes") {
      renderNodes();
    }
    watchResources();
    if (section === "members") renderMembers();
    if (section === "tools") renderMcp();
    for (const handler of handlers.get(section) ?? []) handler();
  }

  function open(next) {
    if (!root) return;
    if (!opened) {
      previousFocus = document.activeElement;
      opened = true;
    }
    if (next && SETTINGS_SECTIONS.includes(next)) section = next;
    if (app) app.hidden = true;
    root.hidden = false;
    trigger?.setAttribute("aria-expanded", "true");
    paint();
    runSection();
    sectionButtons()
      .find((button) => button.dataset.settingsSection === section)
      ?.focus({ preventScroll: true });
  }

  function close({ restoreFocus = true } = {}) {
    if (!root || root.hidden) return;
    opened = false;
    watchResources();
    root.hidden = true;
    if (app) app.hidden = false;
    trigger?.setAttribute("aria-expanded", "false");
    onClose?.();
    if (!restoreFocus) return;
    if (previousFocus?.isConnected) previousFocus.focus();
    // Below 640 the opener sits in the sidebar drawer, which closed on the way in:
    // hand focus to the drawer's own opener instead of losing it.
    if (document.activeElement !== previousFocus)
      [...document.querySelectorAll(".sidebar-toggle")].find((toggle) => toggle.checkVisibility())?.focus();
  }

  function setSection(next) {
    if (!SETTINGS_SECTIONS.includes(next) || next === section) return;
    section = next;
    paint();
    runSection();
  }

  /* ---------------------------------------------------------------- wiring */

  $("#settings-back").addEventListener("click", () => close());
  $("#settings-about").addEventListener("click", () => {
    setSection("about");
    $('[data-settings-section="about"]').focus();
  });
  for (const button of sectionButtons())
    button.addEventListener("click", () => setSection(button.dataset.settingsSection));
  $(".settings-nav-items").addEventListener("keydown", (event) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const buttons = sectionButtons().filter((button) => !button.hidden);
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
    setSection(buttons[next].dataset.settingsSection);
  });
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    close();
  });
  trigger?.addEventListener("click", () => open());

  $("#settings-mcp-add").addEventListener("click", () => addMcp?.());

  // A timestamp already on screen follows the format preference immediately.
  window.formicandPreferences?.onChange?.(() => {
    if (section === "nodes") renderNodes();
    if (section === "members") renderMembers();
  });

  renderNodes();
  renderMembers();
  renderMcp();

  /** Re-render the open section after a live node change. */
  function refresh() {
    if (!opened) return;
    if (section === "nodes") {
      renderNodes();
    } else if (section === "members") renderMembers();
    else if (section === "tools") renderMcp();
  }

  /** Register work that has to run when its section is shown. */
  function onSection(name, handler) {
    if (!handlers.has(name)) handlers.set(name, new Set());
    handlers.get(name).add(handler);
    return () => handlers.get(name)?.delete(handler);
  }

  return {
    open,
    close,
    refresh,
    setSection,
    onSection,
    section: () => section,
    state: () => ({ open: opened, section }),
    /** A sub-page steps back to the page it was opened from, never closing it. */
    host: {
      open: (next) => open(next),
      close: () => true,
      onSection
    }
  };
}
