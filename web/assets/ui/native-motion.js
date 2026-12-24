// Only independently drawable content can sit above a WebContents. Text,
// interactive surfaces and layout-dependent transitions stay in their DOM stack.
const drawings = {
  "runs-head-pulse": "head",
  "ui-spin": "ring"
};

function colorReader() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const pen = canvas.getContext("2d", { willReadFrequently: true });
  const cache = new Map();
  return (value) => {
    if (cache.has(value)) return cache.get(value);
    pen.clearRect(0, 0, 1, 1);
    pen.fillStyle = value;
    pen.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
    const packed = ((r * 256 + g) * 256 + b) * 256 + a;
    if (cache.size > 64) cache.clear();
    cache.set(value, packed);
    return packed;
  };
}

const unbounded = { top: -Infinity, bottom: Infinity };

function nativeDrawingBounds(node) {
  const style = getComputedStyle(node);
  if (
    style.opacity !== "1" ||
    (style.transform !== "none" && !style.transform.startsWith("matrix(1, 0, 0, 1,"))
  )
    return null;
  // The scroll timeline stays running even when the conversation is still.
  // It changes only the edge mask, so the middle can keep its native layers.
  const chat = node.matches(".chat-pane .chat-scroll");
  for (const animation of node.getAnimations()) {
    if (animation.playState !== "running" || animation.effect.target !== node) continue;
    if (chat && animation.animationName === "chat-top-fade") continue;
    return null;
  }
  if (!chat || style.maskImage === "none") return unbounded;
  const rect = node.getBoundingClientRect();
  return {
    top: rect.top + parseFloat(style.getPropertyValue("--chat-top-fade")),
    bottom: rect.bottom - parseFloat(style.getPropertyValue("--chat-bottom-fade"))
  };
}

function uncovered(host, rect, radius) {
  // The indent slot can also contain a transparent hit target for the chevron.
  const row = host.closest(".conversation-row");
  const cx = rect.x + rect.width / 2,
    cy = rect.y + rect.height / 2;
  const through = getComputedStyle(host).pointerEvents === "none";
  for (const [dx, dy] of [
    [0, 0],
    [-radius, 0],
    [radius, 0],
    [0, -radius],
    [0, radius]
  ]) {
    const hit = document.elementFromPoint(cx + dx, cy + dy);
    const indent =
      row &&
      (hit === row || hit?.closest(".conversation-toggle, .conversation-indent")?.parentElement === row);
    if (!hit || !(host.contains(hit) || indent || (through && hit === host.parentElement))) return false;
  }
  return true;
}

// Observe all painted pixels, including the pulse overshoot and the wide
// axis of a turning ellipse. A shadow slot keeps the measuring box out of the
// conversation reconciler's children. It has no paint or pointer target.
const measuringRoots = new WeakMap();
function drawingArea(host, kind) {
  const inset = kind === "head" ? "-6%" : null;
  const saving = host.matches(".ui-status > .action-spinner");
  if (!inset && !saving) return host;
  if (host.localName !== "span" && host.localName !== "formicand-spinner") return;
  let root = measuringRoots.get(host);
  if (!root) {
    root = host.attachShadow({ mode: "closed" });
    root.append(document.createElement("slot"));
    measuringRoots.set(host, root);
  }
  const area = document.createElement("span");
  area.setAttribute("aria-hidden", "true");
  area.style.cssText =
    "position:absolute;display:block;pointer-events:none;" +
    (saving
      ? "left:50%;top:50%;transform:translate(-50%,-50%);width:calc(var(--action-spinner-size) + 2 * var(--action-spinner-stroke));aspect-ratio:1"
      : "inset:" + inset);
  root.append(area);
  return area;
}

export function installNativeMotion(bridge, reducedMotion, onPreference) {
  if (!bridge) return;
  const color = colorReader();
  const candidates = new Map();
  const owners = new WeakMap();
  let nextId = 1;
  let active = new Set();
  let previous = "";
  let retainingAtlas = false;
  let atlasReady = false;
  let atlasUnavailable = false;
  let frame = 0;
  const scrolling = new Map();
  let refused = false;
  let sent = 0;
  const schedule = () => {
    if (!frame && candidates.size) frame = requestAnimationFrame(refresh);
  };
  const resize = new ResizeObserver(schedule);
  const clips = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const item = candidates.get(owners.get(entry.target));
        if (item) {
          item.visible = entry.intersectionRatio > 0;
          item.unclipped = entry.intersectionRatio >= 0.999;
        }
      }
      schedule();
    },
    { threshold: [0, 0.999, 1] }
  );
  // Chromium's visual-occlusion check also sees drawings that ignore pointer events.
  const visibility = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const item = candidates.get(owners.get(entry.target));
        if (item) item.uncovered = entry.isVisible;
      }
      schedule();
    },
    { trackVisibility: true, delay: 100, threshold: [0, 1] }
  );
  const overlay = "dialog, [popover], [role=dialog], [role=menu], [role=tooltip], .modal-backdrop";
  const mutations = new MutationObserver((records) => {
    for (const record of records) {
      if (record.attributeName === "href" && candidates.has(record.target.parentElement)) return schedule();
      if (record.type === "childList" && candidates.has(record.target)) return schedule();
      if (
        record.target.matches?.(overlay) ||
        (record.type === "attributes" && [...candidates.keys()].some((host) => record.target.contains(host)))
      )
        return schedule();
      if (
        record.type === "childList" &&
        [...record.addedNodes, ...record.removedNodes].some((node) => node.matches?.(overlay))
      )
        return schedule();
    }
    // Content added or removed above a drawing moves it without resizing or
    // clipping it, so no observer reports the move. Compare positions once per frame.
    if (active.size && !moveCheck && !frame) moveCheck = requestAnimationFrame(checkMoved);
  });
  let moveCheck = 0;
  function checkMoved() {
    moveCheck = 0;
    for (const host of active) {
      const was = candidates.get(host)?.rect;
      const now = host.getBoundingClientRect();
      if (!was || now.x !== was.x || now.y !== was.y || now.width !== was.width || now.height !== was.height)
        return refresh();
    }
  }
  const shift = new PerformanceObserver(schedule);

  function release(host) {
    const candidate = candidates.get(host);
    if (!candidate) return;
    clearTimeout(candidate.delayTimer);
    if (candidate.symbol && !candidate.animation.effect.target)
      candidate.animation.effect.target = candidate.target;
    clips.unobserve(candidate.area);
    resize.unobserve(host);
    visibility.unobserve(candidate.area);
    owners.delete(candidate.area);
    if (candidate.area !== host) candidate.area.remove();
    candidates.delete(host);
  }
  function exposeBusyIndicator(element, animation) {
    if (
      animation.effect.pseudoElement !== "::before" ||
      element.querySelector(":scope > .action-spinner") ||
      !element.matches(
        '.ui-status[data-state="saving"], .provider-dialog .app-button[aria-busy="true"], .app-dialog .dialog-actions button[aria-busy="true"]'
      )
    )
      return;
    // A real box lets the compositor measure the flex item without guessing the
    // position of a generated ::before relative to the button text.
    const indicator = document.createElement("formicand-spinner");
    indicator.className = "action-spinner";
    indicator.setAttribute("aria-hidden", "true");
    element.prepend(indicator);
  }
  function collect(animation, symbol) {
    const kind = symbol || (animation.id === "gravity" ? "gravity" : drawings[animation.animationName]);
    if (
      !kind ||
      (!symbol &&
        (animation.effect.getTiming().iterations !== Infinity ||
          animation.playState === "idle" ||
          animation.playState === "finished"))
    )
      return;
    const element = animation.effect.target;
    if (!element) return;
    const host =
      symbol || kind === "gravity" || element.matches(".project-progress-icon > .ui-icon")
        ? element.parentElement
        : element;
    const loader = element.matches(".project-progress-icon > .ui-icon");
    if (
      (kind === "gravity" && atlasUnavailable) ||
      (bridge.kinds && !bridge.kinds.includes(loader ? "loader" : kind))
    )
      return;
    if (kind === "ring" && !loader && element.localName !== "formicand-spinner") {
      exposeBusyIndicator(element, animation);
      return;
    }
    const existing = candidates.get(host);
    if (existing?.animation === animation) return;
    if (existing) {
      release(host);
      refresh();
    }
    const area = drawingArea(host, kind);
    if (!area) return;
    if (!candidates.size) {
      mutations.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: [
          "class",
          "style",
          "href",
          "hidden",
          "open",
          "inert",
          "popover",
          "aria-expanded",
          "aria-hidden",
          "data-theme",
          "data-appearance",
          "data-layout-animating"
        ]
      });
      shift.observe({ type: "layout-shift" });
    }
    owners.set(area, host);
    candidates.set(host, {
      area,
      kind: loader ? "loader" : kind,
      animation,
      tracks: kind === "gravity" ? host.motions : [animation],
      target: element,
      symbol,
      id: nextId++,
      visible: false
    });
    clips.observe(area);
    resize.observe(host);
    // A growing composer moves the fade boundary without moving the glyph.
    const chat = host.closest(".chat-pane .chat-scroll");
    if (chat) resize.observe(chat);
    visibility.observe(area);
    const done = () => {
      if (candidates.get(host)?.animation === animation) {
        release(host);
        refresh();
      }
    };
    animation.finished.then(done, done);
    schedule();
  }

  function describe(host, item, ancestors) {
    const { kind, animation, id } = item;
    if (
      // Expanded process rows move as tool output streams. Keep their mark in the same
      // scrolling surface as the text so each scroll does not hand it between two layers.
      (kind === "gravity" && host.closest(".process-segment[open], .execution-history[open]")) ||
      !item.unclipped ||
      !item.uncovered ||
      (kind === "gravity" && atlasUnavailable) ||
      !host.isConnected ||
      host.closest("[inert]") ||
      document.body.dataset.layoutAnimating
    )
      return;
    if (
      item.symbol &&
      (item.target.parentElement !== host ||
        item.target.getAttribute("href") !== (kind === "checked-circle" ? "#i-circle-check" : "#i-check"))
    )
      return;
    const rect = host.getBoundingClientRect();
    item.rect = rect;
    if (!item.symbol && kind === "ring" && item.area === host && Math.abs(rect.width - rect.height) > 0.1)
      return;
    const style = getComputedStyle(host);
    const size = kind === "loader" ? parseFloat(style.width) : rect.width;
    if (size < 1 || size > 96 || !Number.isFinite(size) || style.visibility !== "visible") return;
    // The checkmark scales up to 1.15 about its centre.
    const overshoot = item.symbol ? rect.height * 0.075 : 0;
    for (let node = host.parentElement; node; node = node.parentElement) {
      let bounds = ancestors.get(node);
      if (bounds === undefined) {
        bounds = nativeDrawingBounds(node);
        ancestors.set(node, bounds);
      }
      if (!bounds || rect.top - overshoot < bounds.top || rect.bottom + overshoot > bounds.bottom) return;
    }
    if (!uncovered(host, rect, Math.max(0, Math.min(rect.width, rect.height) / 2 - 0.6))) return;
    const timing = animation.effect.getComputedTiming();
    const paint = host.localName === "formicand-spinner" ? getComputedStyle(host, "::before") : style;
    const top = paint.borderTopColor !== paint.borderLeftColor;
    const stroke =
      item.symbol || kind === "loader"
        ? (size * parseFloat(getComputedStyle(item.target).strokeWidth)) / 24
        : kind === "ring"
          ? parseFloat(paint.borderLeftWidth)
          : 0;
    const localTime = (animation.currentTime || 0) - timing.delay;
    if (item.symbol && localTime < 0) {
      // A staggered glyph can be fully visible before its Web Animation starts.
      if (!item.delayTimer && animation.playState === "running")
        item.delayTimer = setTimeout(() => {
          item.delayTimer = 0;
          schedule();
        }, -localTime);
      return;
    }
    if (item.symbol && localTime >= timing.activeDuration) return;
    return {
      id,
      kind,
      x: rect.x + (rect.width - size) / 2,
      y: kind === "ring" ? rect.y : rect.y + (rect.height - size) / 2,
      size,
      ...(kind === "gravity"
        ? { variant: host.variant, dark: document.documentElement.dataset.theme === "dark" }
        : {}),
      ...(kind === "ring" ? { height: rect.height } : {}),
      stroke,
      duration: timing.duration / 1000,
      phase: item.symbol
        ? localTime / timing.duration
        : item.started !== undefined
          ? ((performance.now() - item.started) % timing.duration) / timing.duration
          : timing.progress || 0,
      color: color(
        kind === "ring"
          ? paint.borderLeftColor
          : kind === "head"
            ? getComputedStyle(host, "::before").backgroundColor
            : kind === "loader"
              ? getComputedStyle(item.target).color
              : style.color
      ),
      accent: color(top ? paint.borderTopColor : paint.borderRightColor),
      top
    };
  }

  // The page hides its drawings as soon as a scene is sent. If the window refuses
  // it, every drawing goes back to the page, and the next change tries again.
  function send(scene, retainAtlas) {
    const ticket = ++sent;
    const settle = (ok) => {
      if (ticket !== sent) return;
      if (ok === "gravity" && !atlasUnavailable) {
        atlasUnavailable = true;
        refresh();
        return;
      }
      if (
        ok === true &&
        bridge.waitForAtlas &&
        !atlasReady &&
        scene.some((item) => item.kind === "gravity")
      ) {
        // Keep the Web sprites visible through the first native decode and upload.
        atlasReady = true;
        schedule();
      }
      if (ok) return;
      atlasReady = false;
      if (!scene.length) return;
      previous = "";
      refused = true;
      refresh();
      refused = false;
    };
    bridge.update(scene, devicePixelRatio, retainAtlas).then(settle, () => settle(false));
  }

  // Hover and focus restyle only what is under the pointer, so a change away from
  // every drawing needs no new hit test.
  function nearDrawing({ target, relatedTarget }) {
    for (const node of [target, relatedTarget]) {
      if (!node?.getBoundingClientRect) continue;
      const box = node.getBoundingClientRect();
      for (const { rect } of candidates.values())
        if (
          rect &&
          box.left < rect.right + 8 &&
          box.right > rect.left - 8 &&
          box.top < rect.bottom + 8 &&
          box.bottom > rect.top - 8
        )
          return true;
    }
    return false;
  }

  function refresh() {
    cancelAnimationFrame(frame);
    frame = 0;
    const scene = [];
    const next = new Set();
    const ancestors = new Map();
    for (const [host, item] of candidates) {
      // A re-rendered row can turn the host into another icon, and display:none or
      // reduced motion cancels CSS animations before their async finished rejection
      // runs. Drop them before handing back so writing currentTime/play cannot revive
      // a disassociated animation beside the next CSS-owned one.
      if (
        !item.symbol &&
        (!host.contains(item.target) ||
          item.animation.playState === "idle" ||
          item.animation.playState === "finished")
      )
        release(host);
    }
    const enabled = !document.hidden && !reducedMotion();
    if (enabled && !scrolling.has(document) && !refused) {
      for (const [host, item] of candidates) {
        if (scene.length === 64) break;
        if (scrolling.size && [...scrolling.keys()].some((scope) => scope.contains(host))) continue;
        const drawing = describe(host, item, ancestors);
        if (drawing) {
          if (drawing.kind !== "gravity" || !bridge.waitForAtlas || atlasReady) next.add(host);
          scene.push(drawing);
        }
      }
    }
    // Phase matters when starting a layer, never as a reason to send another IPC.
    const stamp = devicePixelRatio + JSON.stringify(scene.map(({ phase: _phase, ...drawing }) => drawing));
    // Keep the uploaded atlas through a scroll handoff and release it as soon
    // as the last waiting indicator disappears, even if the native scene was empty.
    const retainAtlas =
      enabled &&
      !atlasUnavailable &&
      [...candidates.values()].some((item) => item.kind === "gravity" && item.visible);
    if (!retainAtlas) atlasReady = false;
    if (
      (stamp !== previous || retainAtlas !== retainingAtlas) &&
      (scene.length || active.size || retainingAtlas)
    ) {
      previous = stamp;
      retainingAtlas = retainAtlas;
      send(scene, retainAtlas);
    }
    for (const host of active) {
      if (next.has(host)) continue;
      host.removeAttribute("data-native-motion");
      const item = candidates.get(host);
      if (item?.symbol) {
        item.animation.effect.target = item.target;
        continue;
      }
      if (item?.started !== undefined) {
        const elapsed = performance.now() - item.started;
        for (const track of item.tracks) track.currentTime = elapsed;
        delete item.started;
      }
      if (item?.visible && !document.hidden && !reducedMotion()) {
        for (const track of item.tracks) track.play();
      }
    }
    for (const host of next) {
      if (active.has(host)) continue;
      const item = candidates.get(host);
      host.dataset.nativeMotion = item.kind;
      if (item.symbol) {
        // Keep the Web timing/finished/cancel contract without animating a DOM layer.
        item.animation.effect.target = null;
      } else {
        item.started = performance.now() - (item.animation.currentTime || 0);
        for (const track of item.tracks) track.pause();
      }
    }
    active = next;
    if (!candidates.size) {
      resize.disconnect();
      mutations.disconnect();
      shift.disconnect();
    }
  }

  document.addEventListener(
    "animationstart",
    ({ target, animationName, pseudoElement }) => {
      if (drawings[animationName]) {
        for (const animation of target.getAnimations({ subtree: Boolean(pseudoElement) })) collect(animation);
      }
      schedule();
    },
    true
  );
  for (const animation of document.getAnimations()) collect(animation);
  for (const name of [
    "animationend",
    "animationcancel",
    "transitionrun",
    "transitionend",
    "transitioncancel",
    "toggle"
  ]) {
    document.addEventListener(name, schedule, true);
  }
  for (const name of ["focusin", "focusout", "pointerover", "pointerout"]) {
    document.addEventListener(
      name,
      (event) => {
        if (candidates.size && nearDrawing(event)) schedule();
      },
      true
    );
  }
  // The compositor scrolls before the scroll event reaches the page, so a wheel
  // hands the drawings back to the page one step earlier.
  const scrolled = (event) => {
    if (!candidates.size) return;
    let scope = document;
    if (document.documentElement.dataset.desktopPlatform === "win32" && event.target instanceof Element) {
      if (event.type === "scroll") scope = event.target;
      else {
        // A wheel may chain to an outer scroller. A real scroll event there will
        // include its drawings too. Other panes keep their compositor clocks.
        for (let node = event.target; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (
            (event.deltaY && /^(auto|scroll|overlay)$/.test(style.overflowY)) ||
            (event.deltaX && /^(auto|scroll|overlay)$/.test(style.overflowX))
          ) {
            scope = node;
            break;
          }
        }
      }
    }
    const pending = scrolling.get(scope);
    clearTimeout(pending);
    scrolling.set(
      scope,
      setTimeout(() => {
        scrolling.delete(scope);
        schedule();
      }, 100)
    );
    if (!pending) refresh();
  };
  for (const name of ["wheel", "scroll"])
    document.addEventListener(name, scrolled, { capture: true, passive: true });
  window.addEventListener("resize", schedule);
  document.addEventListener("visibilitychange", refresh);
  onPreference(refresh);
  bridge.onRefresh(() => {
    ++sent;
    previous = "";
    atlasReady = false;
    schedule();
  });
  return (animation, symbol) => collect(animation, symbol);
}
