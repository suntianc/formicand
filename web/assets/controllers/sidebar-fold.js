import { holdLayout, motionDuration, onMotionPreferenceChange, reducedMotion } from "../ui/motion.js";
import { createFoldShape, mix, soft, win } from "../ui/sidebar-fold-shape.js";

/** Icons the open sidebar and the rail share: they travel from one to the other. */
const TRAVELLERS =
  "#new-conversation .ui-icon, #sidebar-search .ui-icon, .pa-sidebar .agent-avatar, .observe-views .nav-icon .ui-icon";
/** The state of her link on Queen's avatar, which the rail shows smaller. */
const DOT = ".pa-avatar > .pa-dot";
/** Icons only the rail has. */
const ARRIVALS = ".rail-item .ui-icon, .entry-switch .ui-icon";
/** The computer on screen leads to 电脑 on the rail. */
const COMPUTER = '.computer-tab[aria-selected="true"] > .ui-icon';
const MEASURED = `${TRAVELLERS}, ${DOT}, ${COMPUTER}, ${ARRIVALS}, .sidebar-settings`;
const LISTS = ".sidebar-scroll, .observe-group";
const PANELS = "#work-entry, #observe-entry, #observe-detail";
/** Half a rail entry: what an entry's own background closes up to. */
const ENTRY_RADIUS = 18;
/** An owner's rail this far down takes the longest, and how much longer that is. */
const LONGEST_FALL = 340;
const FALL_TIME = 0.35;
/** Turned back at once it still takes this share of the whole time. */
const SHORTEST = 0.35;
/** The keyframes each part is sampled at; the browser runs straight between them. */
const SAMPLES = 32;
const SVG = "http://www.w3.org/2000/svg";
const CLEAR = "rgba(0, 0, 0, 0)";

function boxOf(node) {
  const box = node?.getBoundingClientRect();
  return box?.width && box.height ? box : null;
}
const centreOf = (box) => ({ x: box.left + box.width / 2, y: box.top + box.height / 2 });

/**
 * Folds the sidebar into the rail and back in one piece (sidebar-fold-shape.js).
 *
 * The page is laid out once, for where it is going, and everything then only
 * moves: the open sidebar keeps its own markup until the rail takes its place,
 * and the main panel lies under it at full width, its content travelling with
 * the seam. A press on the way turns it around where it is; anything else that
 * lays the page out anew ends it at once.
 */
export function createSidebarFold({ sidebar, layout, settleRail, body = document.body }) {
  let run = null;

  function swap(collapsed) {
    body.classList.toggle("sidebar-collapsed", collapsed);
    if (collapsed) settleRail();
  }

  /** Where everything is, with the sidebar open or as the rail. */
  function measure(panel) {
    const box = panel.getBoundingClientRect();
    const style = getComputedStyle(panel);
    const parts = panel.id === "work-entry" ? [panel.querySelector(".chat-body")] : [...panel.children];
    const content = new Map();
    for (const node of parts) {
      const frame = boxOf(node);
      if (frame)
        content.set(node, {
          frame,
          column: [...node.querySelectorAll(".composer")].map(boxOf).find(Boolean) ?? frame
        });
    }
    const title = new Map();
    for (const node of layout.querySelectorAll(".titlebar-context > *")) {
      const at = boxOf(node);
      if (at) title.set(node, at.left);
    }
    const icons = new Map();
    for (const node of sidebar.querySelectorAll(MEASURED)) {
      const at = boxOf(node);
      if (!at) continue;
      const entry = node.closest("button");
      icons.set(node, {
        ...centreOf(at),
        size: at.width,
        color: getComputedStyle(node).color,
        ring: getComputedStyle(node).boxShadow,
        fill: getComputedStyle(entry).backgroundColor
      });
    }
    return {
      box,
      pad: parseFloat(style.paddingLeft),
      edge: style.borderTopColor,
      radius: parseFloat(style.borderTopLeftRadius),
      columns: getComputedStyle(layout).gridTemplateColumns,
      sidebar: sidebar.getBoundingClientRect(),
      content,
      title,
      icons
    };
  }

  /** The list's place in the open sidebar, with one computer or with several. */
  function openRoom(open, panel) {
    const surface = boxOf(sidebar.querySelector(".computer-tab-surface"));
    const sheet = boxOf(sidebar.querySelector(".sidebar-scroll"));
    const right = open.box.left + 0.5;
    if (!surface || !sheet || sheet.right < right)
      return { right, bottom: panel.bottom + 40, radius: open.radius };
    return {
      right,
      bottom: sheet.top + 0.5,
      radius: 14,
      tab: {
        left: surface.left + 0.5,
        top: surface.top + 0.5,
        right: surface.right - 0.5,
        first: sidebar.querySelector(".computer-tabs").hasAttribute("data-first")
      }
    };
  }

  function start(collapsed) {
    const panel = [...layout.querySelectorAll(PANELS)].find(boxOf);
    if (!panel || document.hidden || reducedMotion()) {
      swap(collapsed);
      window.dispatchEvent(new Event("resize"));
      return;
    }
    const animations = [];
    let travelling = [];
    let target = collapsed;
    let at = collapsed ? 0 : 1;
    let from = at;
    let clock = null;
    let frame = 0;

    // Read as it is, then as it will be. The sidebar stays, or goes back to, open.
    holdLayout(finish, body);
    sidebar.setAttribute("data-still", "");
    const before = measure(panel);
    swap(collapsed);
    const after = measure(panel);
    const [open, rail] = collapsed ? [before, after] : [after, before];
    const arriving = [...sidebar.querySelectorAll(ARRIVALS)]
      .filter((node) => rail.icons.has(node))
      .map((node) => ({
        key: node.closest("button").id,
        icon: node.cloneNode(true),
        at: rail.icons.get(node)
      }));
    const drawn = sidebar.hasAttribute("data-liquid") ? 0 : 0.5;
    // Held at its new width before anything is read again, or the conversation is laid out twice more.
    if (collapsed) swap(false);
    layout.style.gridTemplateColumns = rail.columns;
    panel.style.borderRadius = `${rail.radius}px`;
    sidebar.style.width = `${open.sidebar.width}px`;
    hold();

    const offset = parseFloat(sidebar.style.getPropertyValue("--rail-offset")) || 0;
    const frameOf = { left: rail.box.left + 0.5, top: rail.box.top + 0.5, right: rail.box.right - 0.5 };
    const main = { ...frameOf, bottom: rail.box.bottom - 0.5, radius: rail.radius };
    const railBox = {
      left: rail.sidebar.left + drawn,
      top: rail.sidebar.top + drawn,
      right: rail.sidebar.right - drawn,
      bottom: rail.sidebar.bottom - drawn,
      radius: rail.sidebar.width / 2
    };
    const shape = createFoldShape({
      panel: main,
      open: openRoom(open, main),
      rail: railBox,
      offset
    });

    /** Follows `u` rather than the clock, and outranks whatever a rendering writes on the node. */
    function track(node, look, list = animations) {
      const frames = Array.isArray(look)
        ? look
        : Array.from({ length: SAMPLES + 1 }, (_, index) => look(index / SAMPLES));
      const animation = node.animate(frames, { duration: 1000, fill: "both" });
      animation.pause();
      animation.currentTime = at * 1000;
      list.push(animation);
    }
    const moved = (x, y, across = 1, down = across) =>
      `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) scale(${across.toFixed(4)}, ${down.toFixed(4)})`;

    /* ------------------------------------------------ the shape and the rail's own icons */

    const scene = document.createElement("div");
    scene.className = "sidebar-fold";
    scene.setAttribute("aria-hidden", "true");
    const picture = document.createElementNS(SVG, "svg");
    const width = Math.max(open.box.left, rail.sidebar.right) + 48 - rail.box.left;
    Object.assign(picture.style, {
      left: `${rail.box.left}px`,
      top: `${rail.box.top}px`,
      width: `${width}px`,
      height: `${rail.box.height}px`
    });
    picture.setAttribute("viewBox", `${rail.box.left} ${rail.box.top} ${width} ${rail.box.height}`);
    picture.innerHTML =
      '<defs><linearGradient id="sidebar-fold-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0"/><stop offset="1"/></linearGradient></defs><path/>';
    const edge = picture.querySelector("path");
    edge.style.stroke = open.edge;
    // The window's own background, laid out as the window's: it may be a gradient.
    const room = document.createElement("div");
    room.className = "sidebar-fold-room";
    room.style.cssText = picture.style.cssText;
    const backdrop = document.createElement("div");
    const { backgroundColor, backgroundImage } = getComputedStyle(body);
    Object.assign(backdrop.style, {
      left: `${-rail.box.left}px`,
      top: `${-rail.box.top}px`,
      backgroundColor,
      backgroundImage
    });
    room.append(backdrop);
    scene.append(room, picture);

    const rect = (name) => {
      const node = document.createElementNS(SVG, "rect");
      node.setAttribute("class", name);
      picture.append(node);
      return node;
    };
    const place = (node, { left, top, right, bottom, radius }, opacity) => {
      node.setAttribute("x", left);
      node.setAttribute("y", top);
      node.setAttribute("width", right - left);
      node.setAttribute("height", bottom - top);
      node.setAttribute("rx", radius);
      node.style.opacity = opacity;
    };

    const pill = rect("sidebar-fold-rail");

    /* ------------------------------------------------ what the sidebar and the rail share */

    const travellers = new Map();
    for (const [node, start] of open.icons) {
      if (node.matches(COMPUTER)) {
        const slot = rail.icons.get(sidebar.querySelector("#rail-projects .ui-icon"));
        if (slot) travellers.set(node, { start, end: slot, leaves: true });
      } else if (rail.icons.has(node) && !node.matches(`${ARRIVALS}, ${DOT}`))
        travellers.set(node, { start, end: rail.icons.get(node) });
    }
    const steps = ({ start, end }) => ({
      x: (u) => mix(start.x, end.x, u),
      y: (u) => mix(start.y, end.y - offset, u) + shape.fall(u)
    });
    // Queen's avatar carries the dot of her link.
    const carrierOf = (icon) => icon.closest(".pa-avatar") ?? icon;
    const settings = sidebar.querySelector(".sidebar-settings");
    for (const [node, trip] of travellers) {
      const { start, end, leaves } = trip;
      const { x, y } = steps(trip);
      const straight = node === settings;
      track(carrierOf(node), (u) => ({
        transform: moved(
          x(u) - start.x,
          (straight ? mix(start.y, end.y, u) : y(u)) - start.y,
          mix(1, end.size / start.size, u)
        ),
        ...(leaves && { opacity: 1 - win(u, 0.25, 0.6) })
      }));
      const dot = carrierOf(node).querySelector(":scope > .pa-dot");
      const [near, far] = [open.icons.get(dot), rail.icons.get(dot)];
      if (near && far) {
        const grown = end.size / start.size;
        const dx = (far.x - end.x) / grown - (near.x - start.x);
        const dy = (far.y - end.y) / grown - (near.y - start.y);
        track(dot, [
          { transform: moved(0, 0), boxShadow: near.ring },
          { transform: moved(dx, dy, far.size / near.size / grown), boxShadow: far.ring }
        ]);
      }
      if (start.color !== end.color)
        track(node, [
          { color: start.color, offset: 0 },
          { color: start.color, offset: leaves ? 0.02 : 0 },
          { color: end.color, offset: leaves ? 0.14 : 1 },
          { color: end.color, offset: 1 }
        ]);
    }

    /* ------------------------------------------------ what only the sidebar has */

    const words = [];
    const holders = [];
    const carriers = new Set([...travellers.keys()].map(carrierOf));
    (function sort(node) {
      for (const child of node.children) {
        const { display, opacity } = getComputedStyle(child);
        if (carriers.has(child) || display === "none" || opacity === "0") continue;
        const inside = [...travellers.keys()].filter((icon) => child.contains(icon));
        if (!inside.length && display !== "contents") {
          words.push(child);
          continue;
        }
        if (inside.length) holders.push({ node: child, icon: inside.length === 1 ? inside[0] : null });
        sort(child);
      }
    })(sidebar);
    const middle = open.sidebar.left + open.sidebar.width / 2;
    for (const node of words) {
      const list = node.matches(LISTS);
      const holder = holders.findLast((item) => item.icon && item.node.contains(node));
      const trip =
        holder && centreOf(node.getBoundingClientRect()).x <= middle + 1 && travellers.get(holder.icon);
      const beside = trip && steps(trip);
      track(node, (u) => ({
        transform: beside
          ? moved(beside.x(u) - trip.start.x, beside.y(u) - trip.start.y)
          : moved(-shape.aside(u), 0),
        opacity: list ? 1 - soft(win(u, 0.05, shape.listGone)) : 1 - win(u, 0, 0.3)
      }));
    }

    // An entry's own background closes up around its icon; the list's is the shape's to draw.
    const fills = [];
    const seam = shape.room(0).right;
    const bare = { backgroundColor: CLEAR, borderColor: CLEAR, boxShadow: "none" };
    for (const { node, icon } of holders) {
      const style = getComputedStyle(node);
      const lined = parseFloat(style.borderTopWidth) > 0 && style.borderTopColor !== CLEAR;
      const { backgroundColor, borderTopColor, borderTopLeftRadius } = style;
      if (backgroundColor === CLEAR && !lined) continue;
      if (icon && icon !== settings) {
        const { left, right, top, height } = node.getBoundingClientRect();
        const fill = rect("sidebar-fold-entry");
        fill.style.fill = backgroundColor;
        if (lined) fill.style.stroke = borderTopColor;
        const { start, end } = travellers.get(icon);
        const { y } = steps({ start, end });
        const stays = end.fill !== CLEAR;
        const radius = parseFloat(borderTopLeftRadius);
        const above = top + height / 2 - start.y;
        fills.push((u) => {
          const inset = lined ? 0.5 : 0;
          const middle = y(u) + above * (1 - u);
          const half = mix(height / 2 - inset, ENTRY_RADIUS, u);
          place(
            fill,
            {
              left: mix(left + inset, end.x - ENTRY_RADIUS, u),
              top: middle - half,
              right: shape.room(u).right - mix(seam - right + inset, railBox.right - end.x - ENTRY_RADIUS, u),
              bottom: middle + half,
              radius: mix(radius, ENTRY_RADIUS, u)
            },
            stays ? 1 : 1 - win(u, 0.1, 0.6)
          );
        });
      }
      track(node, [bare, bare]);
    }
    for (const node of sidebar.querySelectorAll(LISTS)) if (boxOf(node)) track(node, [bare, bare]);

    /* ------------------------------------------------ what only the rail has */

    // They keep to the column the others travel in.
    const column = [...travellers.values()][0]?.start.x;
    for (const [index, { key, icon, at: end }] of arriving.sort((a, b) => a.at.y - b.at.y).entries()) {
      const lead = key === "rail-projects" && [...travellers.values()].find((trip) => trip.leaves);
      const { x, y } = steps({ start: lead ? lead.start : { x: column ?? end.x, y: end.y - offset }, end });
      const begin = 0.5 + Math.min(index, 3) * 0.05;
      Object.assign(icon.style, { width: `${end.size}px`, height: `${end.size}px`, color: end.color });
      scene.append(icon);
      track(icon, (u) => {
        const shown = lead ? win(u, 0.35, 0.75) : soft(win(u, begin, begin + 0.34));
        return {
          transform: moved(x(u) - end.size / 2, y(u) - end.size / 2, lead ? 1 : mix(0.5, 1, shown)),
          opacity: shown
        };
      });
    }

    /* ------------------------------------------------ the title row and the panel's content */

    const shared = [...rail.title.keys()].find((node) => open.title.has(node));
    const shift = shared ? open.title.get(shared) - rail.title.get(shared) : 0;
    for (const node of rail.title.keys())
      track(node, (u) => ({
        transform: moved(shift * (1 - u), 0),
        opacity: open.title.has(node) ? 1 : win(u, 0.4, 1)
      }));

    /** Lays the content out for where it is going. */
    function hold() {
      body.dataset.layoutAnimating = target ? "fold-in" : "fold-out";
      panel.style.paddingLeft = `${target ? rail.pad : open.box.left - rail.box.left + open.pad}px`;
    }
    /** Starts it from where it is. */
    function aim() {
      hold();
      for (const animation of travelling) animation.cancel();
      travelling = [];
      const [here, there] = target ? [rail, open] : [open, rail];
      for (const [node, { frame: outer, column }] of here.content) {
        const other = there.content.get(node)?.column;
        if (!other) continue;
        const [first, last] = target ? [other, column] : [column, other];
        // A little narrower or wider it can stretch over; past that its text would look squeezed.
        const stretches = Math.abs(Math.log(other.width / column.width)) < 0.18;
        track(
          node,
          (u) => ({
            transformOrigin: `${column.left - outer.left}px 0`,
            transform: moved(
              mix(first.left, last.left, shape.narrowing(u)) - column.left,
              0,
              stretches ? mix(first.width, last.width, shape.narrowing(u)) / column.width : 1,
              1
            )
          }),
          travelling
        );
      }
    }

    sidebar.append(scene);
    aim();

    /* ------------------------------------------------ playing it */

    function draw() {
      const path = shape.path(at);
      const opacity = 1 - win(at, 0.95, 1);
      backdrop.style.clipPath = `path("${path}")`;
      room.style.opacity = opacity;
      edge.setAttribute("d", path);
      edge.style.opacity = opacity;
      place(pill, shape.room(at), win(at, 0.8, 0.95));
      for (const fill of fills) fill(at);
      for (const animation of animations) animation.currentTime = at * 1000;
      for (const animation of travelling) animation.currentTime = at * 1000;
    }
    function tick() {
      const progress = clock.effect.getComputedTiming().progress ?? 0;
      at = mix(from, target ? 1 : 0, progress);
      if (progress >= 1) {
        finish();
        return;
      }
      draw();
      frame = requestAnimationFrame(tick);
    }
    function play() {
      const style = getComputedStyle(document.documentElement);
      const end = target ? 1 : 0;
      const far = Math.min(1, offset / LONGEST_FALL) * FALL_TIME;
      from = at;
      clock?.cancel();
      // The browser's own clock and curve, so both stay with the other motion tokens.
      clock = new Animation(
        new KeyframeEffect(null, null, {
          duration: motionDuration("--motion-fold", 500) * (1 + far) * Math.max(SHORTEST, Math.abs(end - at)),
          easing: style.getPropertyValue("--ease-fold").trim(),
          fill: "both"
        })
      );
      cancelAnimationFrame(frame);
      draw();
      // The first frame shows where it starts; the time its layout took is not part of the motion.
      frame = requestAnimationFrame(() => {
        clock.play();
        frame = requestAnimationFrame(tick);
      });
    }
    function turn(next) {
      if (next === target) return;
      target = next;
      aim();
      play();
    }
    function finish() {
      if (!run) return;
      run = null;
      cancelAnimationFrame(frame);
      clock?.cancel();
      window.removeEventListener("resize", finish);
      document.removeEventListener("visibilitychange", finish);
      offPreference();
      watch.disconnect();
      for (const animation of [...animations, ...travelling]) animation.cancel();
      scene.remove();
      layout.style.removeProperty("grid-template-columns");
      sidebar.style.removeProperty("width");
      panel.style.removeProperty("padding-left");
      panel.style.removeProperty("border-radius");
      holdLayout(null, body);
      swap(target);
      // Style the page as it now is before its own transitions apply again.
      void sidebar.offsetWidth;
      sidebar.removeAttribute("data-still");
      window.dispatchEvent(new Event("resize"));
    }
    const offPreference = onMotionPreferenceChange(finish);
    // Another conversation keeps the panel; another page or a side panel does not.
    const watch = new MutationObserver(finish);
    watch.observe(layout, {
      attributes: true,
      attributeFilter: ["data-entry", "data-view", "data-reader", "data-queen-pane"]
    });
    window.addEventListener("resize", finish);
    document.addEventListener("visibilitychange", finish);
    run = { turn };
    play();
  }

  return {
    fold(collapsed) {
      if (run) run.turn(collapsed);
      else start(collapsed);
    }
  };
}
