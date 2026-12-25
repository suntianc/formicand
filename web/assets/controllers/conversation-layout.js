import { historyScrollAnchor, restoreAnchorTop } from "./conversation-pages.js";

// scrollTop can be fractional while scrollHeight and clientHeight are rounded.
export function atConversationEnd(scroll) {
  return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 1;
}

/** Capture before changing the reading width. Keep following the end or restore the same line. */
export function captureConversationAnchor(scroll) {
  if (!scroll?.clientHeight) return;
  if (atConversationEnd(scroll))
    return () => {
      scroll.scrollTop = scroll.scrollHeight;
    };
  const restoreTurn = historyScrollAnchor(scroll);
  // One streamed answer can span many screens. Anchor a line within it.
  const rect = scroll.getBoundingClientRect();
  const caret = document.caretPositionFromPoint?.(rect.left + rect.width / 2, rect.top + 10);
  if (!caret || !scroll.contains(caret.offsetNode) || caret.offsetNode.nodeType !== Node.TEXT_NODE)
    return restoreTurn;
  const range = document.createRange();
  range.setStart(caret.offsetNode, caret.offset);
  range.collapse(true);
  const before = range.getBoundingClientRect();
  if (!before.height) return restoreTurn;
  return () => {
    if (!scroll.contains(caret.offsetNode)) return restoreTurn();
    restoreAnchorTop(scroll, range, before.top);
  };
}

/** Keep the latest answer visible when the composer or window changes height. */
export function createConversationLayout(scroll) {
  let height = scroll.clientHeight;
  let following = atConversationEnd(scroll);
  const trackPosition = () => {
    // A viewport resize may dispatch scroll before ResizeObserver. Preserve the
    // user's pre-resize intent until the new viewport has been handled.
    if (scroll.clientHeight !== height) return;
    following = atConversationEnd(scroll);
  };
  scroll.addEventListener("scroll", trackPosition, { passive: true });
  const observer = new ResizeObserver(() => {
    const nextHeight = scroll.clientHeight;
    if (nextHeight === height) return;
    height = nextHeight;
    if (following) scroll.scrollTop = scroll.scrollHeight;
  });
  observer.observe(scroll);
  return () => {
    observer.disconnect();
    scroll.removeEventListener("scroll", trackPosition);
  };
}
