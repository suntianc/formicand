const GAP = 4;
const EDGE = 8;
/** With room on neither side, the list still shows a few rows. */
const LEAST = 120;

/**
 * Put a fixed list beside the control that opened it, whole inside the window:
 * below the control, or above it when the list does not fit below and there is
 * more room there. What is taller than its side scrolls, in the panel or in a
 * list inside it. The panel must already show, so its size can be read.
 */
export function placePopover(panel, anchor, maxHeight) {
  const { innerWidth, innerHeight } = panel.ownerDocument.defaultView;
  const box = anchor.getBoundingClientRect();
  panel.style.maxHeight = `${maxHeight}px`;
  const natural = panel.offsetHeight;
  const below = innerHeight - box.bottom - GAP - EDGE;
  const above = box.top - GAP - EDGE;
  const up = natural > below && above > below;
  const room = Math.min(maxHeight, Math.max(LEAST, up ? above : below));
  panel.style.maxHeight = `${Math.round(room)}px`;
  // Its width once it scrolls, bar and all.
  const left = Math.min(Math.max(EDGE, box.left), innerWidth - EDGE - panel.offsetWidth);
  panel.style.left = `${Math.round(Math.max(EDGE, left))}px`;
  panel.style.top = `${Math.round(up ? box.top - GAP - Math.min(natural, room) : box.bottom + GAP)}px`;
}

/** Between a menu that scrolls with the page and the end of the area it scrolls in. */
const INSET = 12;

function scrollerOf(node) {
  for (let at = node.parentElement; at; at = at.parentElement)
    if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  return document.documentElement;
}

/**
 * The same choice for a menu laid out under its control and scrolling with it:
 * where the scrolling area ends too soon below and has more room above, the
 * menu gets `is-above`, which its style turns upwards.
 */
export function turnPopover(menu, anchor, maxHeight) {
  menu.style.maxHeight = `${maxHeight}px`;
  const bounds = scrollerOf(anchor).getBoundingClientRect();
  const box = anchor.getBoundingClientRect();
  const below = bounds.bottom - box.bottom - INSET;
  const above = box.top - bounds.top - INSET;
  const up = menu.offsetHeight > below && above > below;
  menu.classList.toggle("is-above", up);
  menu.style.maxHeight = `${Math.min(maxHeight, Math.max(0, up ? above : below))}px`;
}
