const VIRTUALIZE_THRESHOLD = 24;
const VIRTUAL_OVERSCAN = 6;
const VIRTUAL_HYSTERESIS = 2;

/** Measured round heights and the visible window belong to the selected task. */
export function createConversationViewport({ currentRender, redraw }) {
  // Long-conversation shell virtualization state (active only past threshold).
  let virtualTaskId;
  let virtualActive = false;
  let virtualWindow = { start: 0, end: -1 };
  const measuredHeights = new Map();
  let scrollSyncFrame;
  let scrollListenerBound = false;

  function measureRenderedExchanges(scroll, previous) {
    if (!previous?.exchangeKeys?.length) return;
    let offset = previous.exchangePartOffset;
    for (let index = 0; index < previous.exchangeKeys.length; index += 1) {
      const count = previous.counts[previous.exchangePartOffset + index] ?? 0;
      if (count > 0 && !previous.exchangeVirtualized[index]) {
        let userH = 0;
        let mainH = 0;
        let sawHeight = false;
        for (let step = 0; step < count; step += 1) {
          const node = scroll.childNodes[offset + step];
          if (!node || node.nodeType !== 1 || node.classList?.contains("is-virtual-shell")) continue;
          const height = node.offsetHeight || 0;
          if (height <= 0) continue;
          sawHeight = true;
          if (node.classList.contains("user")) userH += height;
          else mainH += height;
        }
        if (sawHeight) {
          const key = previous.exchangeKeys[index];
          const existing = measuredHeights.get(key);
          measuredHeights.set(key, {
            userH: userH || existing?.userH || 0,
            mainH: mainH || existing?.mainH || 0
          });
        }
      }
      offset += count;
    }
  }

  function findVisibleExchangeRange(scroll, previous) {
    const total = previous?.exchangeKeys?.length ?? 0;
    if (!total || !(scroll.clientHeight > 0)) return undefined;
    const viewTop = scroll.scrollTop || 0;
    const viewBottom = viewTop + scroll.clientHeight;
    let firstVisible = -1;
    let lastVisible = -1;
    let offset = previous.exchangePartOffset;
    for (let index = 0; index < total; index += 1) {
      const count = previous.counts[previous.exchangePartOffset + index] ?? 0;
      let top = Infinity;
      let bottom = -Infinity;
      for (let step = 0; step < count; step += 1) {
        const node = scroll.childNodes[offset + step];
        if (!node || node.nodeType !== 1) continue;
        const nodeTop = node.offsetTop;
        const nodeHeight = node.offsetHeight || 0;
        if (typeof nodeTop !== "number") continue;
        if (nodeTop < top) top = nodeTop;
        if (nodeTop + nodeHeight > bottom) bottom = nodeTop + nodeHeight;
      }
      if (bottom >= viewTop && top <= viewBottom) {
        if (firstVisible < 0) firstVisible = index;
        lastVisible = index;
      } else if (firstVisible >= 0 && top > viewBottom) {
        break;
      }
      offset += count;
    }
    if (firstVisible < 0) return undefined;
    return { firstVisible, lastVisible };
  }

  function bindVirtualScroll(scroll) {
    if (scrollListenerBound || !scroll?.addEventListener) return;
    scrollListenerBound = true;
    scroll.addEventListener(
      "scroll",
      () => {
        if (!virtualActive || scrollSyncFrame !== undefined) return;
        const schedule = globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 0));
        scrollSyncFrame = schedule(() => {
          scrollSyncFrame = undefined;
          const lastRender = currentRender();
          if (!virtualActive || !lastRender) return;
          const visible = findVisibleExchangeRange(scroll, lastRender);
          if (!visible) return;
          const total = lastRender.exchangeKeys.length;
          // Only re-render when the visible area approaches the edge of the
          // already-hydrated window (hysteresis prevents boundary thrashing).
          const nearStart =
            visible.firstVisible < virtualWindow.start + VIRTUAL_HYSTERESIS && virtualWindow.start > 0;
          const nearEnd =
            visible.lastVisible > virtualWindow.end - VIRTUAL_HYSTERESIS && virtualWindow.end < total - 1;
          const outside =
            visible.firstVisible > virtualWindow.end || visible.lastVisible < virtualWindow.start;
          if (!nearStart && !nearEnd && !outside) return;
          const nextStart = Math.max(0, visible.firstVisible - VIRTUAL_OVERSCAN);
          const nextEnd = Math.min(total - 1, visible.lastVisible + VIRTUAL_OVERSCAN);
          if (nextStart === virtualWindow.start && nextEnd === virtualWindow.end) return;
          virtualWindow = { start: nextStart, end: nextEnd };
          redraw();
        });
      },
      { passive: true }
    );
  }

  function select(scroll, taskId) {
    bindVirtualScroll(scroll);
    if (virtualTaskId === taskId) return;
    virtualTaskId = taskId;
    virtualActive = false;
    virtualWindow = { start: 0, end: -1 };
    measuredHeights.clear();
  }
  function prepare(scroll, taskId, rounds, previous, historyPrepend) {
    const virtualizeEnabled = rounds.length > VIRTUALIZE_THRESHOLD;
    virtualActive = virtualizeEnabled;
    if (historyPrepend && virtualizeEnabled && previous) {
      const visible = findVisibleExchangeRange(scroll, previous);
      if (visible) {
        // Hydrate the same exchanges in their new positions before restoring the
        // reader's anchor. Hydrating the recent tail first would reflow it twice.
        const first = rounds.findIndex(
          (round) => `${taskId}:${round.key}` === previous.exchangeKeys[visible.firstVisible]
        );
        if (first >= 0)
          virtualWindow = {
            start: Math.max(0, first - VIRTUAL_OVERSCAN),
            end: Math.min(
              rounds.length - 1,
              first + visible.lastVisible - visible.firstVisible + VIRTUAL_OVERSCAN
            )
          };
      }
    }
    // Measure currently rendered exchanges before any of them dehydrate so their
    // virtual shells preserve exact pixel height and scrolling never jumps.
    if (virtualizeEnabled && previous) measureRenderedExchanges(scroll, previous);

    return { virtualizeEnabled, virtualWindow, measuredHeights };
  }
  return {
    select,
    prepare,
    deactivate() {
      virtualActive = false;
    }
  };
}
