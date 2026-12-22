import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { ui } from "../ui/language.js";
import { createMenu } from "../ui/menu.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { computerDot, computerIcon, computerLabel } from "./rail-dock.js";

/** The most tabs the sidebar's row holds; further computers wait behind 更多. */
const TABS = 4;

/** The tabs that fit, the computer on screen always among them, and the rest. */
export function tabsOf(computers, most = TABS) {
  const tabs = computers.slice(0, most);
  const shown = computers.find((computer) => computer.shown);
  if (shown && !tabs.includes(shown)) tabs[most - 1] = shown;
  return { tabs, rest: computers.filter((computer) => !tabs.includes(computer)) };
}

/**
 * The owner's computers as folder tabs on top of the project list
 * (computers.css): the one on screen says its name and is one sheet with its
 * list and conversation, the others are icons. With one computer there are none.
 */
export function createComputerTabs({ root, topbar, computers, show, body = document.body }) {
  const more = document.createElement("div");
  more.className = "ui-menu computer-menu";
  more.setAttribute("role", "menu");
  more.setAttribute("aria-label", ui("更多电脑"));
  more.hidden = true;
  document.body.append(more);
  let menu;

  const idOf = (node) => node?.closest?.("[data-computer]")?.dataset.computer;

  function tabMarkup(computer) {
    const label = esc(computerLabel(computer));
    return `<button type="button" role="tab" class="computer-tab${computer.online ? "" : " is-offline"}" data-view-key="computer:${esc(computer.id)}" data-computer="${esc(computer.id)}" aria-selected="${computer.shown}" aria-controls="project-list" tabindex="${computer.shown ? 0 : -1}" aria-label="${label}" title="${label}">${computerIcon(computer)}${computer.shown ? `<span class="computer-tab-name">${esc(computer.name)}</span>` : ""}${computerDot(computer)}</button>`;
  }

  function render() {
    const many = computers.many();
    if (many) body.dataset.computers = "many";
    else delete body.dataset.computers;
    root.hidden = !many;
    const shown = computers.shown();
    topbar.hidden = !many;
    if (!many) {
      menu?.close();
      return;
    }
    topbar.querySelector("[data-topbar-computer-name]").textContent = shown.name;
    topbar.querySelector("[data-topbar-computer-icon]").innerHTML = computerIcon(shown);
    const { tabs, rest } = tabsOf(computers.list());
    const waiting = rest.find((computer) => computerDot(computer));
    reconcileMarkup(
      root,
      tabs.map(tabMarkup).join("") +
        (rest.length
          ? `<button type="button" class="computer-tab computer-more" data-view-key="more" aria-haspopup="menu" aria-expanded="false" aria-label="${esc(ui("更多电脑"))}" title="${esc(ui("更多电脑"))}">${icon("more")}${waiting ? computerDot(waiting) : ""}</button>`
          : "")
    );
    // On the first tab the sheet's own left edge runs straight up the tab.
    root.toggleAttribute("data-first", tabs[0].shown);
    reconcileMarkup(
      more,
      rest
        .map(
          (computer) =>
            `<button type="button" role="menuitem" data-view-key="computer:${esc(computer.id)}" data-computer="${esc(computer.id)}"${computer.online ? "" : ' class="is-offline"'} aria-label="${esc(computerLabel(computer))}">${computerIcon(computer)}<span data-menu-label>${esc(computer.name)}</span>${computerDot(computer)}</button>`
        )
        .join("")
    );
    if (!rest.length) menu?.close();
  }

  function openMore(trigger) {
    menu ??= createMenu(trigger, more, {
      toggleOnClick: false,
      onOpen: () => {
        const box = trigger.getBoundingClientRect();
        more.style.top = `${Math.round(box.bottom + 4)}px`;
        more.style.left = `${Math.round(Math.min(box.left, window.innerWidth - more.offsetWidth - 12))}px`;
      }
    });
    menu.setTrigger(trigger);
    if (more.hidden) menu.open();
    else menu.close(true);
  }

  root.addEventListener("click", (event) => {
    const trigger = event.target.closest(".computer-more");
    if (trigger) {
      openMore(trigger);
      return;
    }
    const id = idOf(event.target);
    if (id !== undefined) void show(id);
  });
  more.addEventListener("click", (event) => {
    const id = idOf(event.target);
    if (id !== undefined) void show(id);
  });
  root.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const all = [...root.children];
    all[(all.indexOf(document.activeElement) + step + all.length) % all.length]?.focus();
  });
  const off = computers.onChange(render);
  render();
  return {
    render,
    destroy() {
      off();
      menu?.close();
      more.remove();
    }
  };
}
