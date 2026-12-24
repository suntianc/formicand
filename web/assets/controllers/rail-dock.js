import { icon } from "../ui/icons.js";
import { systemMark } from "../ui/computer-usage.js";
import { escapeHtml as esc } from "../ui/html.js";
import { ui } from "../ui/language.js";
import { createLiquidDock, DOCK_RADIUS, DOCK_STEP, giveWay } from "../ui/liquid-dock.js";
import { animateLayout, onMotionPreferenceChange, reducedMotion } from "../ui/motion.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { sessionDate } from "../ui/time-format.js";
import { conversationTitle } from "./work-title.js";

/** How far the rail gives way sideways before it holds. */
const PULL_IN = 26;
const PULL_OUT = 150;
/** Kept clear of the window's edges, and between the bar and a list beside it. */
const EDGE = 28;
const LIST_GAP = 10;
/** From a list's top edge to the middle of its first line. */
const LIST_HEAD = 18;
const PROJECT_PAGE = 5;
const SVG = "http://www.w3.org/2000/svg";

export const computerIcon = (computer) => systemMark(computer.system) || icon("laptop");

/** What a computer's button says: its name, and what is the matter with it or waits there. */
export function computerLabel(computer) {
  const { unseen, question } = computer.attention;
  return [
    computer.name,
    !computer.online && ui("离线"),
    !computer.shown && question && ui("有待回答的问题"),
    !computer.shown && unseen > 0 && (unseen === 1 ? ui("1 个会话有新结果") : ui`${unseen} 个会话有新结果`)
  ]
    .filter(Boolean)
    .join(" · ");
}
/** The computer on screen shows its sessions; only the others need a dot. */
export function computerDot(computer) {
  const { unseen, question } = computer.attention;
  const kind = computer.shown ? null : question ? "question" : unseen ? "unseen" : null;
  return kind ? `<span class="computer-dot" data-kind="${kind}" aria-hidden="true"></span>` : "";
}

/**
 * The collapsed sidebar's second bar: the owner's computers, parting from the
 * rail like a drop of liquid when its computers button is pressed, and trailing
 * behind when the rail is dragged. A computer's button opens its projects and
 * sessions beside the bar; the page moves there once a session is chosen.
 */
export function createRailDock({
  sidebar,
  rail,
  computers,
  /** Whether the work entry is showing; 观测 has its own rail. */
  isWork = () => true,
  isUnread = () => false,
  /** Open a session of another computer. */
  openSession,
  body = document.body
}) {
  const key = sidebar.querySelector("#rail-projects");
  /** The project tree of the computer on screen, which is also its list here. */
  const tree = sidebar.querySelector(".sidebar-projects");
  const liquid = createLiquidDock();

  const picture = document.createElementNS(SVG, "svg");
  picture.setAttribute("class", "rail-liquid");
  picture.setAttribute("aria-hidden", "true");
  picture.innerHTML =
    '<defs><linearGradient id="rail-liquid-fill" gradientUnits="userSpaceOnUse" x1="0" x2="0"><stop offset="0"/><stop offset="1"/></linearGradient></defs><path/>';
  const shape = picture.querySelector("path");
  const gradient = picture.querySelector("linearGradient");
  const bar = document.createElement("div");
  bar.className = "rail-dock";
  bar.id = "rail-dock";
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", ui("电脑"));
  const list = document.createElement("section");
  list.className = "rail-computer-list";
  list.hidden = true;
  const tip = document.createElement("div");
  tip.className = "rail-dock-tip";
  tip.setAttribute("aria-hidden", "true");
  tree.after(picture, bar, list, tip);
  const treeTitle = document.createElement("span");
  treeTitle.className = "sidebar-section-title rail-tree-title";
  tree.querySelector(".sidebar-section-title").after(treeTitle);

  /** The computer whose list is open. */
  let listed = null;
  const limits = new Map();
  let box = null;
  let frame = 0;
  let last = 0;
  let live = false;
  const events = new AbortController();
  const { signal } = events;

  const isJoined = () => rail.isRail() && computers.many() && isWork() && !rail.hidden.includes("projects");
  const buttons = () => [...bar.children];
  const buttonOf = (id) => buttons().find((button) => button.dataset.computer === id);

  /* ---------------------------------------------------------------- drawing */

  /** The rail's place at rest. Read when its layout changes, never while it moves. */
  function measure() {
    const outer = sidebar.getBoundingClientRect();
    const entry = key.getBoundingClientRect();
    if (!outer.height || !entry.height) return false;
    box = {
      left: outer.left - liquid.shift,
      top: outer.top - rail.offset,
      width: outer.width,
      height: outer.height,
      button: entry.top + entry.height / 2 - outer.top
    };
    liquid.place({ ...box, ceiling: box.top - 4, floor: window.innerHeight - EDGE });
    return true;
  }

  function paint() {
    shape.setAttribute("d", liquid.path());
    gradient.setAttribute("y1", String(box.top + rail.offset));
    gradient.setAttribute("y2", String(box.top + rail.offset + box.height));
    sidebar.style.setProperty("--rail-aside", `${liquid.shift.toFixed(2)}px`);
    const places = liquid.buttons();
    for (const [index, button] of buttons().entries()) {
      const { x, y, visible } = places[index];
      button.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) scale(${0.5 + visible / 2})`;
      button.style.opacity = String(visible);
      button.style.visibility = visible > 0.02 ? "visible" : "hidden";
    }
  }

  function tick(now) {
    frame = 0;
    if (!live) return;
    const seconds = (now - last) / 1000;
    last = now;
    let moving = false;
    if (reducedMotion()) liquid.settle();
    else moving = liquid.advance(seconds);
    paint();
    if (moving) wake();
    else if (!liquid.out) bar.hidden = true;
  }
  function wake() {
    if (frame || !live) return;
    // After a rest the time spent still is not time the liquid moved through.
    if (performance.now() - last > 120) last = performance.now() - 16;
    frame = requestAnimationFrame(tick);
  }
  /** Straight to where everything ends up. */
  function still() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!live || !measure()) return;
    liquid.settle();
    paint();
    bar.hidden = !liquid.out;
  }

  /* ---------------------------------------------------------------- the bar */

  function renderBar() {
    const all = computers.list();
    const markup = all
      .map((computer) => {
        return `<button type="button" data-view-key="computer:${esc(computer.id)}" data-computer="${esc(computer.id)}" ${computer.online ? "" : ' class="is-offline"'} aria-label="${esc(computerLabel(computer))}"${computer.shown ? ' aria-current="true"' : ""} aria-haspopup="true" aria-expanded="${listed === computer.id}">${computerIcon(computer)}${computerDot(computer)}</button>`;
      })
      .join("");
    // Each button's place is the liquid's to set, so only what it says is redrawn.
    const placed = new Map(
      buttons().map((button) => [button.dataset.computer, button.getAttribute("style")])
    );
    reconcileMarkup(bar, markup);
    for (const button of buttons()) {
      const style = placed.get(button.dataset.computer);
      if (style) button.setAttribute("style", style);
    }
    liquid.setCount(all.length);
  }

  function setOpen(open, { focus = false } = {}) {
    if (open === liquid.open) return;
    if (open && !measure()) return;
    if (!open) closeList();
    liquid.setOpen(open);
    if (open) bar.hidden = false;
    else if (bar.contains(document.activeElement) || focus) key.focus({ preventScroll: true });
    key.setAttribute("aria-expanded", String(open));
    animateLayout(() => body.toggleAttribute("data-rail-dock", open), { part: "sidebar", body });
    hint();
    if (reducedMotion()) still();
    else wake();
  }

  /** Whether the bar belongs to the rail at all now, and everything it shows. */
  function sync() {
    const next = isJoined();
    const many = computers.many();
    sidebar.toggleAttribute("data-computers", many);
    key.querySelector("use").setAttribute("href", many ? "#i-nodes" : "#i-folder");
    key.setAttribute("aria-label", many ? ui("电脑") : ui("项目"));
    key.setAttribute("aria-controls", many ? bar.id : "sidebar-projects");
    treeTitle.textContent = many ? computers.shown().name : "";
    if (!next) {
      if (live) {
        closeList();
        liquid.setOpen(false);
        liquid.release();
        liquid.settle();
        cancelAnimationFrame(frame);
        frame = 0;
        live = false;
        sidebar.style.removeProperty("--rail-aside");
        sidebar.removeAttribute("data-liquid");
        body.removeAttribute("data-rail-dock");
        bar.hidden = true;
      }
      if (many) key.setAttribute("aria-expanded", "false");
      else key.removeAttribute("aria-expanded");
      return;
    }
    renderBar();
    if (live) {
      renderList();
      wake();
      return;
    }
    sidebar.setAttribute("data-liquid", "");
    key.setAttribute("aria-expanded", "false");
    live = true;
    bar.hidden = true;
    liquid.moveTo(rail.offset);
    still();
  }

  /* --------------------------------------------------------------- the lists */

  const stateMark = (task) =>
    task.pendingQuestion
      ? `<span class="conversation-question" role="img" aria-label="${esc(ui("有待回答的问题"))}"></span>`
      : task.status === "running"
        ? `<formicand-spinner class="conversation-activity" data-state="running" role="img" aria-label="${esc(ui("运行中"))}"></formicand-spinner>`
        : "";
  function rowMarkup(task) {
    const unread = isUnread(task.taskId);
    return `<div class="conversation-row" data-view-key="row:${esc(task.taskId)}"><span class="conversation-indent" aria-hidden="true"></span><button type="button" class="conversation-item${unread ? " is-unread" : ""}" data-computer-task="${esc(task.taskId)}" title="${esc(conversationTitle(task))}">${stateMark(task)}<span class="conversation-item-title"><span class="conversation-title-text">${esc(conversationTitle(task))}</span></span>${unread ? `<span class="conversation-unread" role="img" aria-label="${esc(ui("未读"))}"></span>` : ""}</button>${!unread && task.updatedAt ? `<time class="session-date" datetime="${esc(task.updatedAt)}">${esc(sessionDate(task.updatedAt))}</time>` : ""}</div>`;
  }
  /** Another computer's projects and sessions: enough to find a session and go there. */
  function listMarkup(computer) {
    const lists = computers.lists(computer.id);
    const head = `<div class="sidebar-section-label"><span class="sidebar-section-title">${esc(computer.name)}</span>${computer.online ? "" : `<span class="rail-computer-state">${esc(ui("离线"))}</span>`}</div>`;
    if (!lists) {
      const why = !computer.online
        ? ui("上线后才能看到它的会话")
        : computer.controllable
          ? ui("正在读取…")
          : computer.problem === "outdated"
            ? ui("它的 Formicand 要先升级")
            : ui("连不上它，请检查那边的防火墙");
      return `${head}<div class="sidebar-empty-state">${esc(why)}</div>`;
    }
    const byRecent = (a, b) =>
      Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
      (b.updatedAt || "").localeCompare(a.updatedAt || "");
    const live = lists.tasks.filter((task) => !task.archived).sort(byRecent);
    const groups = lists.projects
      .map((project) => ({
        id: project.projectId,
        name: project.projectName,
        tasks: live.filter((task) => task.projectId === project.projectId)
      }))
      .filter((group) => group.tasks.length);
    const loose = live.filter((task) => task.temporaryWorkspaceRoot && !task.browserSession);
    const browser = live.filter((task) => task.temporaryWorkspaceRoot && task.browserSession);
    if (loose.length) groups.unshift({ id: "", name: ui("临时会话"), tasks: loose, mark: "history" });
    if (browser.length)
      groups.unshift({ id: "browser", name: ui("浏览器"), tasks: browser, mark: "browser-tabs" });
    if (!groups.length) return `${head}<div class="sidebar-empty-state">${esc(ui("还没有对话"))}</div>`;
    return `${head}<div class="project-list">${groups
      .map(({ id, name, tasks, mark = "folder-open" }) => {
        const shown = tasks.slice(0, limits.get(`${computer.id}:${id}`) ?? PROJECT_PAGE);
        const more = tasks.length - shown.length;
        return `<section class="project-group" data-view-key="project:${esc(id)}"><div class="project-heading"><div class="project-row"><span class="project-disclosure" aria-hidden="true"><span class="project-folder">${icon(mark)}</span></span><span class="project-name">${esc(name)}</span></div></div><div class="conversation-list">${shown.map(rowMarkup).join("")}${more > 0 ? `<button class="project-more" type="button" data-computer-more="${esc(id)}" title="${esc(ui`还有 ${more} 个会话`)}">${esc(ui("展开剩余"))}</button>` : ""}</div></section>`;
      })
      .join("")}</div>`;
  }
  const panelOf = (id) => (id === computers.shown().id ? tree : list);
  function placeList() {
    const panel = panelOf(listed);
    const index = buttons().findIndex((button) => button.dataset.computer === listed);
    const place = liquid.places()[index];
    if (!place) return;
    const cap = Math.min(window.innerHeight * 0.7, 560, window.innerHeight - EDGE * 2);
    const height = Math.min(panel.scrollHeight + panel.offsetHeight - panel.clientHeight, cap);
    const top = Math.max(EDGE, Math.min(place.y - LIST_HEAD, window.innerHeight - EDGE - height));
    sidebar.style.setProperty("--dock-list-left", `${Math.round(place.x + DOCK_RADIUS + LIST_GAP)}px`);
    sidebar.style.setProperty("--dock-list-top", `${Math.round(top)}px`);
  }
  function renderList() {
    if (listed === null) return;
    const computer = computers.list().find((entry) => entry.id === listed);
    if (!computer) {
      closeList();
      return;
    }
    const panel = panelOf(listed);
    tree.classList.toggle("is-open", panel === tree);
    list.hidden = panel === tree;
    if (panel === list) {
      list.setAttribute("aria-label", computer.name);
      reconcileMarkup(list, listMarkup(computer));
    }
    placeList();
  }
  function openList(id) {
    listed = id;
    sidebar.classList.remove("rail-dismissed");
    hint();
    for (const button of buttons())
      button.setAttribute("aria-expanded", String(button.dataset.computer === id));
    list.scrollTop = 0;
    renderList();
  }
  function closeList({ focus = false } = {}) {
    if (listed === null) return;
    const button = buttonOf(listed);
    listed = null;
    button?.setAttribute("aria-expanded", "false");
    tree.classList.remove("is-open");
    list.hidden = true;
    if (focus) button?.focus({ preventScroll: true });
  }

  /** A computer's name beside its button, while no list says it already. */
  function hint(button) {
    const place =
      button && listed === null && liquid.open ? liquid.places()[buttons().indexOf(button)] : null;
    tip.classList.toggle("is-shown", Boolean(place));
    if (!place) return;
    const computer = computers.list().find((entry) => entry.id === button.dataset.computer);
    tip.textContent = computer.online ? computer.name : `${computer.name} · ${ui("离线")}`;
    tip.style.transform = `translate(${place.x + DOCK_RADIUS + LIST_GAP}px, ${place.y - DOCK_STEP / 2 + 4}px)`;
  }

  /* ----------------------------------------------------------------- wiring */

  key.addEventListener("click", () => live && setOpen(!liquid.open), { signal });
  bar.addEventListener(
    "click",
    (event) => {
      const id = event.target.closest("button")?.dataset.computer;
      if (id === undefined) return;
      if (listed === id) closeList();
      else {
        closeList();
        openList(id);
      }
    },
    { signal }
  );
  bar.addEventListener("pointerover", (event) => hint(event.target.closest("button")), { signal });
  bar.addEventListener("pointerout", () => hint(), { signal });
  bar.addEventListener("focusin", (event) => event.target.matches(":focus-visible") && hint(event.target), {
    signal
  });
  bar.addEventListener("focusout", () => hint(), { signal });
  bar.addEventListener(
    "keydown",
    (event) => {
      const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const all = buttons();
      all[(all.indexOf(document.activeElement) + step + all.length) % all.length]?.focus();
    },
    { signal }
  );
  list.addEventListener(
    "click",
    (event) => {
      const more = event.target.closest("[data-computer-more]");
      if (more) {
        const limit = `${listed}:${more.dataset.computerMore}`;
        limits.set(limit, (limits.get(limit) ?? PROJECT_PAGE) * 4);
        renderList();
        return;
      }
      const taskId = event.target.closest("[data-computer-task]")?.dataset.computerTask;
      if (!taskId) return;
      const id = listed;
      closeList();
      openSession(id, taskId);
    },
    { signal }
  );
  // A row chosen in the project tree has done its work, as it has in any of the rail's lists.
  tree.addEventListener(
    "click",
    (event) => {
      if (listed !== null && event.target.closest("[data-task], [data-project-create], #new-project"))
        closeList();
    },
    { signal, capture: true }
  );
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (listed === null) return;
      // A session's or a project's own menu belongs to the list it opened from.
      if (
        !event.target.closest?.(
          ".rail-dock, .rail-computer-list, .sidebar-projects, .session-menu, .modal-backdrop"
        )
      )
        closeList();
    },
    { signal }
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !live || !liquid.open)
        return;
      const inside = sidebar.contains(document.activeElement);
      if (listed === null && !inside) return;
      event.preventDefault();
      if (listed !== null) closeList({ focus: inside });
      else setOpen(false, { focus: true });
    },
    { signal }
  );
  document.addEventListener("visibilitychange", () => document.hidden && still(), { signal });
  const refit = () => {
    if (!live) return;
    if (measure()) wake();
    if (listed !== null) placeList();
  };
  window.addEventListener("resize", refit, { signal });
  const resized = new ResizeObserver(refit);
  resized.observe(sidebar);
  const onPreference = onMotionPreferenceChange((reduce) => reduce && still());
  const offChange = computers.onChange(() => rail.refresh());

  const dock = {
    many: computers.many,
    joined: () => live,
    sync,
    closeList,
    hold(dx) {
      liquid.hold(giveWay(dx, dx < 0 ? PULL_IN : PULL_OUT));
      wake();
    },
    release() {
      liquid.release();
      if (live) wake();
    },
    moveTo(offset) {
      liquid.moveTo(offset);
      if (live) wake();
    }
  };
  rail.join(dock);

  return {
    sync,
    close: () => setOpen(false),
    get open() {
      return liquid.open;
    },
    destroy() {
      events.abort();
      resized.disconnect();
      onPreference();
      offChange();
      cancelAnimationFrame(frame);
      for (const node of [picture, bar, list, tip, treeTitle]) node.remove();
    }
  };
}
