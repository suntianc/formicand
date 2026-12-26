import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";

/**
 * The settings surface: one page with a left navigation, replacing the old
 * overview dialog.
 *
 * The page owns navigation. Feature controllers render their own rows into a
 * section container and register a refresh hook, so model, tool and update
 * settings keep their existing save semantics and identity checks.
 */
export const SETTINGS_SECTIONS = [
  "general",
  "models",
  "tools",
  "agents",
  "skills",
  "mcp",
  "personal-agent",
  "memory",
  "archived",
  "storage",
  "about"
];

/** What these hold belongs to the computer the page works in; the others belong to this window. */
const COMPUTER_SECTIONS = new Set([
  "models",
  "tools",
  "agents",
  "skills",
  "mcp",
  "memory",
  "archived",
  "storage"
]);

export function createSettingsPages({ root, app, mcp = () => [], addMcp, onClose } = {}) {
  let section = "general";
  let opened = false;
  let computerMarkup = "";
  let backend;
  let previousFocus;
  const handlers = new Map();
  const cleanups = new Set();
  const trigger = document.querySelector("#user-menu-button");

  const $ = (selector) => root.querySelector(selector);
  const sectionButtons = () => [...root.querySelectorAll("[data-settings-section]")];
  const panels = () => [...root.querySelectorAll("[data-settings-panel]")];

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
    const mark = $("#settings-computer");
    if (mark) mark.hidden = !computerMarkup || !COMPUTER_SECTIONS.has(section);
    for (const button of sectionButtons()) {
      const selected = button.dataset.settingsSection === section;
      if (button.dataset.settingsSection === "about") button.hidden = !selected;
      if (selected) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    for (const panel of panels()) panel.hidden = panel.dataset.settingsPanel !== section;
  }

  function leaveSection() {
    for (const cleanup of cleanups) cleanup();
    cleanups.clear();
  }

  function runSection() {
    leaveSection();
    if (section === "tools") renderMcp();
    for (const handler of handlers.get(section) ?? []) {
      const cleanup = handler();
      if (typeof cleanup === "function") cleanups.add(cleanup);
    }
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
    leaveSection();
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

  renderMcp();

  /** Whose settings these are, while there is more than one computer; empty with only this one. */
  function setComputer(markup) {
    if (computerMarkup === markup) return;
    computerMarkup = markup;
    const mark = $("#settings-computer");
    if (mark) mark.innerHTML = markup;
    paint();
  }

  /** Another backend is in reach: an open section shows that one's settings, not what it read before. */
  function setBackend(backendId) {
    if (backend === backendId) return;
    backend = backendId;
    if (opened) runSection();
  }

  /** Re-render the open section after its data changed. */
  function refresh() {
    if (opened && section === "tools") renderMcp();
  }

  /** A section may return a cleanup for a navigation, backend change or close. */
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
    setComputer,
    setBackend,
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
