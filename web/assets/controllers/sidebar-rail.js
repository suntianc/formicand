import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createMenu } from "../ui/menu.js";
import { reducedMotion } from "../ui/motion.js";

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
/**
 * The bands at the rail's ends that call up its bubble (this far outside and
 * BUBBLE_EDGE inside), and the room the bubble needs outside it.
 */
const BUBBLE_ZONE = 16;
const BUBBLE_EDGE = 8;
const BUBBLE_ROOM = 30;
const BUBBLE_LINGER = 240;
/**
 * How far a drag stretches the bubble: any movement at least STRETCH_MIN, a
 * drag of STRETCH_SPEED px/ms about two thirds of the way to STRETCH_MAX; and
 * how soon it rounds out once the pointer rests.
 */
const STRETCH_MIN = 0.18;
const STRETCH_MAX = 0.4;
const STRETCH_SPEED = 0.3;
const STRETCH_REST = 140;
const BUBBLE_SIZE = 20;
/** A press that moves the pointer less than this is a click, and the bubble jiggles. */
const CLICK_SLOP = 3;
const JIGGLE = [
  { transform: "scale(1.2, 0.84)", offset: 0.18 },
  { transform: "scale(0.88, 1.14)", offset: 0.4 },
  { transform: "scale(1.07, 0.95)", offset: 0.6 },
  { transform: "scale(0.98, 1.02)", offset: 0.8 }
];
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

  function apply() {
    for (const [index, id] of rail.order.entries())
      sidebar.style.setProperty(`--rail-order-${id}`, String(index + 1));
    sidebar.dataset.railHidden = rail.hidden.join(" ");
  }

  /** Icon-only entries are named on hover while the rail shows; in the sidebar their words do. */
  function paintTitles() {
    const showing = isRail();
    for (const entry of RAIL_ENTRIES) {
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
      dropBubble();
    }
    placeRail();
  }

  const menuRow = (id) => {
    const entry = RAIL_ENTRIES.find((item) => item.id === id);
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
  function placeRail(offset = rail.offset) {
    if (!isRail()) return;
    const box = sidebar.getBoundingClientRect();
    // Held by a bubble, the rail stops where the bubble meets the panel's top or settings.
    const held = drag ? grip.dataset.side : null;
    const gap = held === "bottom" ? BUBBLE_ROOM : SETTINGS_GAP;
    const floor = held === "top" ? BUBBLE_ROOM - RAIL_TOP : 0;
    const room = settings.getBoundingClientRect().top - gap - box.height - (box.top - shown);
    shown = Math.round(Math.min(Math.max(offset, floor), Math.max(room, 0)));
    sidebar.style.setProperty("--rail-offset", `${shown}px`);
  }
  function keepOffset(offset) {
    placeRail(offset);
    rail = { ...rail, offset: shown };
    save();
  }
  // The bubble that moves the rail splits off an end while the pointer is at
  // that end and there is room for it, and goes back in once the pointer has
  // left; over the middle of the rail there is none.
  let bubbleSide = null;
  let linger = 0;
  /** The air between the rail's end and the panel's top or settings. */
  const roomFor = (side, box = sidebar.getBoundingClientRect()) =>
    side === "top" ? shown + RAIL_TOP : settings.getBoundingClientRect().top - box.bottom;
  /** The end whose band the pointer is in, if the bubble has room there. */
  function sideFor(y, box) {
    const side =
      y >= box.top - BUBBLE_ZONE && y <= box.top + BUBBLE_EDGE
        ? "top"
        : y >= box.bottom - BUBBLE_EDGE && y <= box.bottom + BUBBLE_ZONE
          ? "bottom"
          : null;
    return side && roomFor(side, box) >= BUBBLE_ROOM ? side : null;
  }
  function showBubble(side) {
    clearTimeout(linger);
    if (side === bubbleSide) return;
    grip.classList.remove("is-out", "is-in");
    grip.dataset.side = side;
    // A new start for the split when the bubble changes ends.
    void grip.offsetWidth;
    grip.classList.add("is-out");
    bubbleSide = side;
  }
  function hideBubble() {
    clearTimeout(linger);
    if (!bubbleSide || drag) return;
    grip.classList.replace("is-out", "is-in");
    bubbleSide = null;
  }
  /** The rail is going away: the bubble goes with it, without popping. */
  function dropBubble() {
    clearTimeout(linger);
    grip.classList.remove("is-out", "is-in");
    bubbleSide = null;
  }
  // Popped, it is done: left on, the pop would play again whenever the rail reappears.
  grip.addEventListener("animationend", (event) => {
    if (event.target === grip && event.animationName === "rail-bubble-pop") grip.classList.remove("is-in");
  });
  const leaveBubble = () => {
    clearTimeout(linger);
    linger = setTimeout(hideBubble, BUBBLE_LINGER);
  };
  function trackBubble(event) {
    if (!isRail() || drag || event.pointerType === "touch") return;
    if (event.target === grip) return showBubble(bubbleSide ?? "top");
    const box = sidebar.getBoundingClientRect();
    const across = event.clientX >= box.left - 4 && event.clientX <= box.right + 4;
    const side = across && sideFor(event.clientY, box);
    if (side) showBubble(side);
    else leaveBubble();
  }
  sidebar.addEventListener("pointermove", trackBubble);
  sidebar.addEventListener("pointerleave", leaveBubble);

  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !isRail()) return;
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    drag = {
      y: event.clientY,
      from: shown,
      moved: false,
      lastY: event.clientY,
      lastAt: event.timeStamp,
      stretch: 0,
      rest: 0
    };
    grip.classList.add("is-dragging");
    menu.close();
  });
  // Pulled away from the rail the bubble grows long and thin, pushed into it
  // short and wide: plainly even when slow, more the faster; at rest or held
  // at an end it rounds out. It stretches only as far as the room past its end.
  function stretch(value) {
    const most = (roomFor(grip.dataset.side) - BUBBLE_ROOM) / BUBBLE_SIZE;
    drag.stretch = Math.min(value, Math.max(most, 0));
    grip.style.setProperty("--stretch", drag.stretch.toFixed(3));
  }
  grip.addEventListener("pointermove", (event) => {
    if (!drag) return;
    if (Math.abs(event.clientY - drag.y) >= CLICK_SLOP) drag.moved = true;
    const want = drag.from + event.clientY - drag.y;
    placeRail(want);
    const dy = event.clientY - drag.lastY;
    if (!dy) return;
    const away = grip.dataset.side === "top" ? -1 : 1;
    const speed = (dy * away) / Math.max(event.timeStamp - drag.lastAt, 1);
    drag.lastY = event.clientY;
    drag.lastAt = event.timeStamp;
    const free = Math.abs(want - shown) < 1;
    const amount =
      STRETCH_MIN + (STRETCH_MAX - STRETCH_MIN) * (1 - Math.exp(-Math.abs(speed) / STRETCH_SPEED));
    stretch((drag.stretch + (free ? Math.sign(speed) * amount : 0)) / 2);
    clearTimeout(drag.rest);
    drag.rest = setTimeout(() => stretch(0), STRETCH_REST);
  });
  let wobble = null;
  const drop = () => {
    if (!drag) return;
    clearTimeout(drag.rest);
    const { moved, stretch: k } = drag;
    const held = getComputedStyle(grip).transform;
    drag = null;
    grip.style.removeProperty("--stretch");
    grip.classList.remove("is-dragging");
    // A click jiggles it; a drag lets it spring back from the shape it was
    // pulled into, past round and home, hovered or not.
    if (!reducedMotion()) {
      wobble?.cancel();
      const frames = moved
        ? [
            { transform: `scale(${1 + 0.5 * k}, ${1 - 0.6 * k})`, offset: 0.4 },
            { transform: `scale(${1 - 0.15 * k}, ${1 + 0.18 * k})`, offset: 0.72 }
          ]
        : JIGGLE;
      wobble = grip.animate([{ transform: held, offset: 0 }, ...frames], {
        duration: moved ? 460 : 620,
        easing: "ease-out"
      });
    }
    keepOffset(shown);
  };
  grip.addEventListener("pointerup", drop);
  grip.addEventListener("pointercancel", drop);
  // From the keyboard it stays out while focused, on the rail's top.
  grip.addEventListener("focus", () => {
    if (!grip.dataset.side) grip.dataset.side = "top";
  });
  grip.addEventListener("keydown", (event) => {
    const offset = { ArrowUp: shown - STEP, ArrowDown: shown + STEP, Home: 0 }[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    keepOffset(offset);
  });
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
    if (!entry) return;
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
      sidebar.removeEventListener("pointermove", trackBubble);
      sidebar.removeEventListener("pointerleave", leaveBubble);
      clearTimeout(linger);
    }
  };
}
