import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { ui } from "../ui/language.js";
import { createMenu } from "../ui/menu.js";
import { createMotionGroup, reducedMotion } from "../ui/motion.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { computerIcon } from "../ui/computer-usage.js";
import { computerDot, computerLabel } from "./rail-dock.js";

/** The most tabs the sidebar's row holds; further computers wait behind 更多. */
const TABS = 4;

// Only the sheet outline stretches. The marks keep their proportions and
// buttons keep their final hit areas, even when another tab is chosen mid-glide.
function tabLayout(root) {
  const surface = root.querySelector(".computer-tab-surface");
  const box = surface?.getBoundingClientRect();
  if (!box?.width) return;
  const marks = new Map();
  for (const mark of root.querySelectorAll(".computer-tab > .ui-icon, .computer-dot")) {
    marks.set(mark, mark.getBoundingClientRect());
  }
  const name = root.querySelector(".computer-tab-name");
  return { surface, box, marks, name: name?.getClientRects().length ? name : null };
}

function moveTabs(moving, from, to) {
  if (!to) return;
  const glide = (node, frames) => moving.play(node, "selection", { frames, fill: "none" });
  const shift = (a, b) => `translate(${a.left - b.left}px, ${a.top - b.top}px)`;
  glide(to.surface, [
    { transform: `${shift(from.box, to.box)} scaleX(${from.box.width / to.box.width})` },
    { transform: "none" }
  ]);
  for (const [mark, end] of to.marks) {
    const start = from.marks.get(mark);
    if (!start || (start.left === end.left && start.top === end.top)) continue;
    glide(mark, [{ transform: shift(start, end) }, { transform: "none", offset: 0.8 }]);
  }
  if (to.name) {
    glide(to.name, [
      { opacity: 0, transform: "translateX(5px)" },
      { opacity: 0, transform: "translateX(5px)", offset: 0.74 },
      { opacity: 1, transform: "none" }
    ]);
  }
}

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
  const moving = createMotionGroup();

  const idOf = (node) => node?.closest?.("[data-computer]")?.dataset.computer;

  function tabMarkup(computer) {
    const label = esc(computerLabel(computer));
    const title = computer.shown
      ? `<span class="computer-tab-surface" aria-hidden="true"></span><span class="computer-tab-name">${esc(computer.name)}</span>`
      : "";
    return `<button type="button" role="tab" class="computer-tab${computer.online ? "" : " is-offline"}" data-view-key="computer:${esc(computer.id)}" data-computer="${esc(computer.id)}" aria-selected="${computer.shown}" aria-controls="project-list" tabindex="${computer.shown ? 0 : -1}" aria-label="${label}" title="${label}">${computerIcon(computer)}${computerDot(computer)}${title}</button>`;
  }

  function render() {
    const many = computers.many();
    const shown = computers.shown();
    const current = root.querySelector('[aria-selected="true"]');
    const changed = many && !root.hidden && current && current.dataset.computer !== shown.id;
    const before = changed && !document.hidden && !reducedMotion() && tabLayout(root);
    if (!many || changed) moving.cancel();
    if (many) body.dataset.computers = "many";
    else delete body.dataset.computers;
    root.hidden = !many;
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
    if (before) moveTabs(moving, before, tabLayout(root));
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
      moving.cancel();
      menu?.close();
      more.remove();
    }
  };
}
