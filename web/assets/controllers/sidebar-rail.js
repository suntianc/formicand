import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createMenu } from "../ui/menu.js";
import { onMotionPreferenceChange, reducedMotion } from "../ui/motion.js";

const STORAGE_KEY = "formicand.sidebar-rail";
/** The rail's own entries in their first order, with the control each one is in the sidebar. */
export const RAIL_ENTRIES = [
  { id: "new", label: "新会话", icon: "plus", control: "#new-conversation" },
  { id: "search", label: "搜索", icon: "search", control: "#sidebar-search" },
  { id: "queen", label: "Queen", icon: "crown" },
  { id: "pinned", label: "置顶", icon: "pin", control: "#rail-pinned" },
  { id: "projects", label: "项目", icon: "folder", control: "#rail-projects" },
  { id: "observe", label: "工作 / 观测", icon: "radar" }
];
const IDS = RAIL_ENTRIES.map((entry) => entry.id);
/** Entries whose list opens beside the rail. */
const FLYOUT_ENTRIES = "#rail-pinned, #rail-projects, #rail-scope";
/** Clicks in a list that go somewhere; the list closes behind them. */
const NAVIGATION =
  "[data-task], [data-observe-view], [data-observe-scope], [data-project-create], #new-project";
/** The rail's top edge and the lists' padding and border, so a list's first row is level with its entry. */
const FLYOUT_INSET = 9;
const EDGE = 28;
/** The rail keeps this much air above the settings pill; a key press moves it a step. */
const SETTINGS_GAP = 12;
const STEP = 8;
// Keep the hit area fixed while the ant moves inside it.
const END_ZONE = 16;
const END_EDGE = 8;
const ANT_ROOM = 30;
const ANT_LINGER = 240;
const CLICK_SLOP = 3;
/** Past this the pointer drags the rail by its body, and the entry under it is not pressed. */
const BODY_SLOP = 4;
/** What opens over the page from the rail is not its body. */
const NOT_BODY =
  ".rail-menu, .sidebar-projects, #pinned-section, .observe-group, .sidebar-bottom, .rail-dock";

const STRIDE_REST = 100;
/** The rail's own margin above it in the panel (sidebar-collapsed-rail.css). */
const RAIL_TOP = 16;

/**
 * The owner's rail as saved: every entry once, in their order, and the ones
 * they took off it. Entries the saved order does not know keep their place
 * at the end.
 */
export function readRail(text) {
  let saved = null;
  try {
    saved = JSON.parse(text ?? "null");
    // eslint-disable-next-line no-restricted-syntax -- 本地存的排序被改坏时按默认顺序显示，不影响其他功能
  } catch {
    saved = null;
  }
  const order = Array.isArray(saved?.order)
    ? saved.order.filter((id, index, all) => IDS.includes(id) && all.indexOf(id) === index)
    : [];
  for (const id of IDS) if (!order.includes(id)) order.push(id);
  const hidden = Array.isArray(saved?.hidden) ? IDS.filter((id) => saved.hidden.includes(id)) : [];
  const offset = Number.isFinite(saved?.offset) && saved.offset > 0 ? Math.round(saved.offset) : 0;
  return { order, hidden, offset };
}

/**
 * The collapsed sidebar as a rail over the main panel (sidebar-collapsed-rail.css).
 * The stylesheet lays it out; this keeps the owner's order and pins, opens each
 * list level with its entry, closes it once a row in it has been chosen, and
 * names the icon-only entries while the rail shows.
 */
export function createSidebarRail({
  sidebar,
  body = document.body,
  storage = globalThis.localStorage,
  wide = window.matchMedia?.("(min-width: 640px)") ?? { matches: true }
}) {
  const more = sidebar.querySelector("#rail-more");
  const grip = sidebar.querySelector("#rail-grip");
  const settings = sidebar.querySelector(".sidebar-bottom");
  const panel = sidebar.querySelector("#rail-menu");
  let rail = readRail(read());
  /**
   * The computers' bar joined to the rail (rail-dock.js), while there is more
   * than one: the rail then moves by its body, sideways too, and pulls it along.
   */
  let dock = null;
  const joined = () => dock?.joined() === true;

  function read() {
    try {
      return storage?.getItem(STORAGE_KEY);
      // eslint-disable-next-line no-restricted-syntax -- 受限浏览器读取 localStorage 会抛出，收起栏按默认顺序
    } catch {
      return null;
    }
  }
  function save() {
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(rail));
      // eslint-disable-next-line no-restricted-syntax -- 存储被禁用或配额耗尽时 setItem 抛出，排序只保留在本次会话
    } catch {
      /* Keep the order for this session only. */
    }
  }

  const isRail = () => wide.matches && body.classList.contains("sidebar-collapsed");
  /** With several computers, 项目 is the way to all of them. */
  const entryOf = (id) => {
    const entry = RAIL_ENTRIES.find((item) => item.id === id);
    return id === "projects" && dock?.many() ? { ...entry, label: "电脑", icon: "nodes" } : entry;
  };

  function apply() {
    for (const [index, id] of rail.order.entries())
      sidebar.style.setProperty(`--rail-order-${id}`, String(index + 1));
    sidebar.dataset.railHidden = rail.hidden.join(" ");
  }

  /** Icon-only entries are named on hover while the rail shows; in the sidebar their words do. */
  function paintTitles() {
    const showing = isRail();
    for (const { id } of RAIL_ENTRIES) {
      const entry = entryOf(id);
      const control = entry.control && sidebar.querySelector(entry.control);
      if (!control) continue;
      if (showing) control.title = ui(entry.label);
      else control.removeAttribute("title");
    }
    for (const view of sidebar.querySelectorAll(".observe-views > .nav-item")) {
      const label = view.querySelector(":scope > span:not(.nav-icon, .observe-count)")?.textContent;
      if (showing && label) view.title = label;
      else view.removeAttribute("title");
    }
    for (const [selector, label] of [
      ["#entry-work", "切换到观测"],
      ["#entry-observe", "切换到工作"]
    ]) {
      const entry = sidebar.querySelector(selector);
      if (showing) entry.title = ui(label);
      else entry.removeAttribute("title");
    }
    more.title = ui("更多");
    if (!showing) {
      menu.close();
      resetAnt();
    }
    placeRail();
    dock?.sync();
  }

  const menuRow = (id) => {
    const entry = entryOf(id);
    const pinned = !rail.hidden.includes(id);
    const label = ui(entry.label);
    return `<div class="rail-menu-row${pinned ? "" : " is-unpinned"}" role="none" draggable="true" data-rail-id="${id}"><span class="rail-menu-handle" aria-hidden="true">${icon("grip")}</span><span class="rail-menu-icon" aria-hidden="true">${icon(entry.icon)}</span><span class="rail-menu-label">${esc(label)}</span><button type="button" class="rail-menu-pin" role="menuitemcheckbox" aria-checked="${pinned}" aria-label="${esc(label)}" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" title="${esc(pinned ? ui("从收起栏移除") : ui("固定到收起栏"))}">${icon("pin")}</button></div>`;
  };
  function renderMenu() {
    panel.innerHTML = rail.order.map(menuRow).join("");
  }
  function placeMenu() {
    const top = more.getBoundingClientRect().top - FLYOUT_INSET;
    sidebar.style.setProperty("--rail-menu-top", `${top}px`);
    const overflow = panel.getBoundingClientRect().bottom - (window.innerHeight - EDGE);
    if (overflow > 0) sidebar.style.setProperty("--rail-menu-top", `${Math.max(EDGE, top - overflow)}px`);
  }
  const menu = createMenu(more, panel, {
    closeOnSelect: false,
    onOpen: () => {
      renderMenu();
      placeMenu();
    }
  });

  // How far the owner moved the rail down, kept clear of the settings pill;
  // a short window lowers it only as far as fits.
  let shown = 0;
  let drag = null;
  /** The pointer is down on the rail's body and may yet drag it. */
  let press = null;
  function placeRail(offset = rail.offset) {
    if (!isRail()) return;
    const box = sidebar.getBoundingClientRect();
    // Leave the ant clear of the panel's top or settings.
    const held = drag ? grip.dataset.side : null;
    const gap = held === "bottom" ? ANT_ROOM : SETTINGS_GAP;
    const floor = held === "top" ? ANT_ROOM - RAIL_TOP : 0;
    const room = settings.getBoundingClientRect().top - gap - box.height - (box.top - shown);
    shown = Math.round(Math.min(Math.max(offset, floor), Math.max(room, 0)));
    sidebar.style.setProperty("--rail-offset", `${shown}px`);
    dock?.moveTo(shown);
  }
  function keepOffset(offset) {
    placeRail(offset);
    rail = { ...rail, offset: shown };
    save();
  }
  let linger = 0;
  let rest = 0;
  let frame = 0;
  const events = new AbortController();
  const { signal } = events;
  const roomFor = (side, box) =>
    side === "top" ? shown + RAIL_TOP : settings.getBoundingClientRect().top - box.bottom;
  function showAnt(side) {
    clearTimeout(linger);
    if (grip.classList.contains("is-out") && grip.dataset.side === side) return;
    grip.dataset.side = side;
    grip.classList.remove("is-in");
    grip.classList.add("is-out");
  }
  function hideAnt() {
    if (drag || grip.matches(":focus-visible") || !grip.classList.contains("is-out")) return;
    grip.classList.remove("is-out", "is-walking", "is-tapped");
    if (!reducedMotion() && !document.hidden) grip.classList.add("is-in");
  }
  function resetAnt() {
    clearTimeout(linger);
    clearTimeout(rest);
    cancelAnimationFrame(frame);
    frame = 0;
    if (drag?.holder.hasPointerCapture(drag.pointerId)) drag.holder.releasePointerCapture(drag.pointerId);
    drag?.settled?.();
    drag = press = null;
    dock?.release();
    grip.classList.remove("is-out", "is-in", "is-walking", "is-dragging", "is-tapped");
  }
  const onPreference = onMotionPreferenceChange((reduce) => {
    if (reduce) grip.classList.remove("is-in", "is-walking", "is-tapped");
  });
  grip.addEventListener(
    "animationend",
    (event) => {
      if (event.animationName === "rail-ant-home") grip.classList.remove("is-in");
      if (event.animationName === "rail-ant-tap") grip.classList.remove("is-tapped");
    },
    { signal }
  );
  const leaveAnt = () => {
    if (drag || !grip.classList.contains("is-out")) return;
    clearTimeout(linger);
    linger = setTimeout(hideAnt, ANT_LINGER);
  };
  function trackAnt(event) {
    if (!isRail() || drag || event.pointerType === "touch") return;
    if (event.target === grip) return showAnt(grip.dataset.side);
    const box = sidebar.getBoundingClientRect();
    const y = event.clientY;
    const side =
      y >= box.top - END_ZONE && y <= box.top + END_EDGE
        ? "top"
        : y >= box.bottom - END_EDGE && y <= box.bottom + END_ZONE
          ? "bottom"
          : null;
    if (
      side &&
      event.clientX >= box.left - 4 &&
      event.clientX <= box.right + 4 &&
      roomFor(side, box) >= ANT_ROOM
    )
      showAnt(side);
    else leaveAnt();
  }
  sidebar.addEventListener("pointermove", trackAnt, { signal, passive: true });
  sidebar.addEventListener("pointerleave", leaveAnt, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) {
        if (drag) keepOffset(shown);
        resetAnt();
      }
    },
    { signal }
  );
  function grab(event, holder) {
    clearTimeout(linger);
    holder.setPointerCapture(event.pointerId);
    drag = {
      holder,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      aside: 0,
      from: shown,
      offset: shown,
      moved: false
    };
    grip.classList.add("is-dragging");
    menu.close();
  }
  grip.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0 || drag || !isRail()) return;
      event.preventDefault();
      grab(event, grip);
    },
    { signal }
  );
  function follow() {
    frame = 0;
    if (!drag) return;
    const last = shown;
    placeRail(drag.offset);
    if (joined()) dock.hold(drag.aside);
    if (shown === last || reducedMotion()) return;
    grip.classList.add("is-walking");
    clearTimeout(rest);
    rest = setTimeout(() => grip.classList.remove("is-walking"), STRIDE_REST);
  }
  const drags = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dy = event.clientY - drag.y;
    const dx = joined() ? event.clientX - drag.x : 0;
    if (!drag.moved && Math.hypot(dx, dy) < CLICK_SLOP) return;
    if (!drag.moved) dock?.closeList();
    drag.moved = true;
    drag.offset = drag.from + dy;
    drag.aside = dx;
    if (!frame) frame = requestAnimationFrame(follow);
  };
  const drop = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    cancelAnimationFrame(frame);
    frame = 0;
    clearTimeout(rest);
    const { moved, offset, holder, settled } = drag;
    if (moved) keepOffset(offset);
    settled?.();
    drag = null;
    dock?.release();
    grip.classList.remove("is-dragging", "is-walking");
    if (!moved && !reducedMotion()) grip.classList.add("is-tapped");
    const bounds = grip.getBoundingClientRect();
    if (
      holder !== grip ||
      event.type !== "pointerup" ||
      event.clientX < bounds.left ||
      event.clientX > bounds.right ||
      event.clientY < bounds.top ||
      event.clientY > bounds.bottom
    )
      leaveAnt();
  };
  // The body is only taken once the pointer has moved: until then a press
  // belongs to the entry under it, and capturing it would take its click.
  sidebar.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0 || drag || !joined() || event.target.closest(`#rail-grip, ${NOT_BODY}`)) return;
      press = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    },
    { signal }
  );
  sidebar.addEventListener(
    "pointermove",
    (event) => {
      if (drag || press?.pointerId !== event.pointerId) return;
      if (!(event.buttons & 1)) {
        press = null;
        return;
      }
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < BODY_SLOP) return;
      grab(event, sidebar);
      Object.assign(drag, { x: press.x, y: press.y });
      press = null;
      const swallow = (click) => {
        click.preventDefault();
        click.stopPropagation();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      drag.settled = () => setTimeout(() => window.removeEventListener("click", swallow, { capture: true }));
    },
    { signal, passive: true }
  );
  sidebar.addEventListener("pointermove", drags, { signal, passive: true });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
    sidebar.addEventListener(type, drop, { signal });
  function focusAnt() {
    const box = sidebar.getBoundingClientRect();
    showAnt(roomFor("top", box) >= ANT_ROOM ? "top" : "bottom");
  }
  grip.addEventListener("focus", focusAnt, { signal });
  grip.addEventListener("blur", leaveAnt, { signal });
  grip.addEventListener(
    "keydown",
    (event) => {
      const offset = { ArrowUp: shown - STEP, ArrowDown: shown + STEP, Home: 0 }[event.key];
      if (offset === undefined) return;
      event.preventDefault();
      keepOffset(offset);
      focusAnt();
    },
    { signal }
  );
  const refit = () => placeRail();
  const resized = new ResizeObserver(refit);
  resized.observe(sidebar);
  window.addEventListener("resize", refit);

  function change(next) {
    rail = next;
    apply();
    save();
    const focused = document.activeElement?.closest?.("[data-rail-id]")?.dataset.railId;
    renderMenu();
    if (focused) panel.querySelector(`[data-rail-id="${focused}"] .rail-menu-pin`)?.focus();
  }
  function move(id, offset) {
    const order = rail.order.filter((item) => item !== id);
    const index = Math.min(Math.max(rail.order.indexOf(id) + offset, 0), order.length);
    order.splice(index, 0, id);
    change({ ...rail, order });
  }

  panel.addEventListener("click", (event) => {
    const id = event.target.closest(".rail-menu-pin")?.closest("[data-rail-id]")?.dataset.railId;
    if (!id) return;
    const hidden = rail.hidden.includes(id)
      ? rail.hidden.filter((item) => item !== id)
      : [...rail.hidden, id];
    change({ ...rail, hidden: IDS.filter((item) => hidden.includes(item)) });
  });
  // Alt+↑↓ moves the focused entry, as dragging its handle does. Caught on
  // the way down, so the menu's own arrow keys leave the focus where it is.
  panel.addEventListener(
    "keydown",
    (event) => {
      if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      const id = event.target.closest("[data-rail-id]")?.dataset.railId;
      if (!id) return;
      event.preventDefault();
      move(id, event.key === "ArrowUp" ? -1 : 1);
    },
    true
  );
  let dragging = null;
  panel.addEventListener("dragstart", (event) => {
    dragging = event.target.closest?.("[data-rail-id]");
    if (!dragging) return;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", dragging.dataset.railId);
    dragging.classList.add("is-dragging");
  });
  panel.addEventListener("dragover", (event) => {
    const over = event.target.closest?.("[data-rail-id]");
    if (!dragging || !over) return;
    event.preventDefault();
    if (over === dragging) return;
    const box = over.getBoundingClientRect();
    panel.insertBefore(dragging, event.clientY > box.top + box.height / 2 ? over.nextSibling : over);
  });
  panel.addEventListener("drop", (event) => event.preventDefault());
  panel.addEventListener("dragend", () => {
    if (!dragging) return;
    dragging.classList.remove("is-dragging");
    dragging = null;
    change({
      ...rail,
      order: [...panel.querySelectorAll("[data-rail-id]")].map((row) => row.dataset.railId)
    });
  });

  // A list opens level with its entry; when the window below is too short it
  // rises until it fits, and past the window's height it scrolls.
  const place = (event) => {
    const entry = isRail() && event.target.closest?.(FLYOUT_ENTRIES);
    if (!entry || (entry.id === "rail-projects" && dock?.many())) return;
    sidebar.classList.remove("rail-dismissed");
    const list = entry.nextElementSibling;
    const fit = () => {
      const cap = Math.min(window.innerHeight * 0.7, 560, window.innerHeight - EDGE * 2);
      const height = Math.min(list.scrollHeight + list.offsetHeight - list.clientHeight, cap);
      const top = Math.min(
        entry.getBoundingClientRect().top - FLYOUT_INSET,
        window.innerHeight - EDGE - height
      );
      sidebar.style.setProperty("--rail-flyout-top", `${Math.round(Math.max(EDGE, top))}px`);
    };
    fit();
    // The list shows on the entry's hover, which may land after this event.
    if (!list.offsetHeight) requestAnimationFrame(fit);
  };
  sidebar.addEventListener("pointerover", place);
  sidebar.addEventListener("focusin", place);
  // A row chosen in a list has done its work: the list closes until an entry is
  // pointed at or focused again (place above). Leaving the rail is no signal:
  // the list re-rendering under the pointer reports a leave without one.
  // Caught on the way down: the rows' own handlers stop the click from bubbling.
  sidebar.addEventListener(
    "click",
    (event) => {
      if (isRail() && event.target.closest(NAVIGATION) && !event.target.closest(".rail-item"))
        sidebar.classList.add("rail-dismissed");
    },
    true
  );

  const watch = new MutationObserver(paintTitles);
  watch.observe(body, { attributes: true, attributeFilter: ["class"] });
  wide.addEventListener?.("change", paintTitles);
  apply();
  paintTitles();

  return {
    isRail,
    /** The computers' bar, and what the rail tells it of its own moves. */
    join(next) {
      dock = next;
      paintTitles();
    },
    /** Another computer came or went, so 项目 may lead somewhere else. */
    refresh: paintTitles,
    get offset() {
      return shown;
    },
    get order() {
      return [...rail.order];
    },
    get hidden() {
      return [...rail.hidden];
    },
    destroy() {
      watch.disconnect();
      resized.disconnect();
      window.removeEventListener("resize", refit);
      wide.removeEventListener?.("change", paintTitles);
      menu.dispose();
      sidebar.removeEventListener("pointerover", place);
      sidebar.removeEventListener("focusin", place);
      events.abort();
      onPreference();
      resetAnt();
    }
  };
}
