import { setTimeout as delay } from "node:timers/promises";
import type { Frame, JSHandle, Page } from "playwright-core";
import type { BrowserAction } from "./browser-contracts.js";
import { BrowserUseError } from "./browser-error.js";

type Wheel = Extract<BrowserAction, { type: "scroll" }>;

// One probe per document under the pointer. Only the target of this wheel
// may finish it. A scroll initiated by subsequent click preparation must
// never be mistaken for the previous wheel.
function watchWheel({ x, y, deltaX, deltaY }: Wheel) {
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const next = hit.shadowRoot.elementFromPoint(x, y);
    if (!next || next === hit) break;
    hit = next;
  }
  const child = hit instanceof HTMLIFrameElement ? hit : null;
  const rect = child?.getBoundingClientRect();
  const point =
    child && rect
      ? {
          x: ((x - rect.left) * child.offsetWidth) / rect.width - child.clientLeft,
          y: ((y - rect.top) * child.offsetHeight) / rect.height - child.clientTop
        }
      : null;
  const ancestors: Element[] = [];
  for (let el = hit; el;) {
    ancestors.push(el);
    const root = el.getRootNode();
    el = el.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  const root = document.scrollingElement;
  const scrollable = (el: Element) => {
    const style = getComputedStyle(el);
    const canX = el === root || /auto|scroll|overlay/.test(style.overflowX);
    const canY = el === root || /auto|scroll|overlay/.test(style.overflowY);
    return (
      (canX &&
        (deltaX > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth : deltaX < 0 && el.scrollLeft > 0)) ||
      (canY &&
        (deltaY > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight : deltaY < 0 && el.scrollTop > 0))
    );
  };
  const container = ancestors.find(scrollable);
  const beforeX = container?.scrollLeft ?? 0,
    beforeY = container?.scrollTop ?? 0;
  let stamp = -1,
    scrollStamp = -1,
    moved = false,
    done = false,
    conflict = false;
  let raf = 0;
  const finish = () => {
    controller.abort();
    clearTimeout(timer);
    cancelAnimationFrame(raf);
  };
  // Expiry discards the listener. It cannot make an unfinished wheel safe.
  const timer = setTimeout(finish, 30000);
  const complete = () => {
    if (controller.signal.aborted) return;
    done = true;
    finish();
  };
  const wheel = (event: WheelEvent) => {
    if (!event.isTrusted) return;
    if (
      stamp >= 0 ||
      Math.abs(event.clientX - x) > 2 ||
      Math.abs(event.clientY - y) > 2 ||
      Math.sign(event.deltaX) !== Math.sign(deltaX) ||
      Math.sign(event.deltaY) !== Math.sign(deltaY) ||
      (hit && !event.composedPath().includes(hit))
    ) {
      conflict = true;
      return;
    }
    stamp = event.timeStamp;
    if (!container) {
      // At the edge there may be no scrollend. Confirm that neither a scroll
      // nor a newly scrollable ancestor appears over two rendering updates.
      raf = requestAnimationFrame(() => {
        raf = requestAnimationFrame(() => {
          if (!conflict && !moved && !ancestors.some(scrollable)) complete();
        });
      });
    }
  };
  const scroll = (event: Event) => {
    if (!event.isTrusted || stamp < 0 || event.timeStamp < stamp) return;
    const target = event.target === document ? root : event.target;
    if (target !== container) {
      if (target instanceof Element && ancestors.includes(target)) conflict = true;
      return;
    }
    if (event.type === "scrollend") {
      if (moved && event.timeStamp >= scrollStamp && !conflict) complete();
      return;
    }
    const dx = container.scrollLeft - beforeX,
      dy = container.scrollTop - beforeY;
    if (
      dx * deltaX + dy * deltaY <= 0 ||
      Math.abs(dx) > Math.abs(deltaX) + 1 ||
      Math.abs(dy) > Math.abs(deltaY) + 1
    )
      conflict = true;
    moved = true;
    scrollStamp = event.timeStamp;
  };
  window.addEventListener("wheel", wheel, options);
  window.addEventListener("scroll", scroll, options);
  window.addEventListener("scrollend", scroll, options);
  // Element scroll events do not cross the shadow boundary. Observe the
  // root owning the actual scroller, still checking the target and sequence.
  const tree = container?.getRootNode();
  if (tree instanceof ShadowRoot) {
    tree.addEventListener("scroll", scroll, options);
    tree.addEventListener("scrollend", scroll, options);
  }
  window.addEventListener("pagehide", finish, options);
  return {
    child,
    point,
    finish,
    state: () => (conflict ? "unknown" : done ? "done" : stamp < 0 ? "idle" : "pending")
  };
}

type Probe = JSHandle<ReturnType<typeof watchWheel>>;
async function dispose(probe: Probe) {
  try {
    await probe.evaluate((w) => w.finish());
  } finally {
    await probe.dispose();
  }
}
export class FrameWheels {
  private readonly recent = new WeakMap<Page, { sequence: number; started: number; probes: Probe[] }>();
  clear(page: Page) {
    const previous = this.recent.get(page);
    this.recent.delete(page);
    // A document may have gone away. Its handles cannot be used again.
    if (previous) void Promise.allSettled(previous.probes.map(dispose));
  }
  async begin(page: Page, sequence: number, action: Wheel) {
    this.clear(page);
    const record = { sequence, started: performance.now(), probes: [] as Probe[] };
    this.recent.set(page, record);
    let frame: Frame | null = page.mainFrame(),
      point = action;
    while (frame) {
      const probe: Probe = await frame.evaluateHandle(watchWheel, point);
      if (this.recent.get(page) !== record) {
        await dispose(probe);
        throw new BrowserUseError(
          "stale_observation",
          "Page changed before the wheel input.",
          "not_sent",
          true
        );
      }
      record.probes.push(probe);
      const next = await probe.evaluate((w) => w.point);
      if (!next) break;
      const child = await probe.getProperty("child");
      try {
        frame = (await child.asElement()?.contentFrame()) ?? null;
        point = { ...action, ...next };
      } finally {
        await child.dispose();
      }
    }
  }
  async wait(page: Page, remaining: () => number, signal: AbortSignal) {
    const wheel = this.recent.get(page);
    if (!wheel) return;
    for (;;) {
      signal.throwIfAborted();
      remaining();
      const states = await Promise.all(wheel.probes.map((p) => p.evaluate((w) => w.state())));
      if (this.recent.get(page)?.sequence !== wheel.sequence || states.includes("unknown")) break;
      if (
        states.filter((s) => s === "done").length === 1 &&
        states.every((s) => s === "idle" || s === "done")
      ) {
        this.clear(page);
        return;
      }
      await delay(Math.min(12, remaining()), undefined, { signal });
    }
    throw new BrowserUseError(
      "target_unstable",
      "Could not match the previous wheel to its scrolling container."
    );
  }
}
