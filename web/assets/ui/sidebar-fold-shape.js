/**
 * The open sidebar closing up into the rail, as one shape in the window's
 * coordinates: the room the sidebar takes out of the main panel narrows, lets
 * go of the panel's edges like a liquid, and ends as the rail. The shape only;
 * sidebar-fold.js plays it, `u` running from 0 (open) to 1 (the rail).
 */
import { trace } from "./liquid-outline.js";

/** The owner's choice of feel: how far the edges cling before they let go. */
const STICK = 40;
/** The panel's own corners, and where its edge turns at rest beside the rail. */
const LOOSE = 7;
const TAB_FOOT = 10;
const TAB_RADIUS = 10;
/** Past this much of the owner's own offset the rail narrows before it falls. */
const FAR = 120;
/** How far outside the panel the room starts, so its hidden corners stay hidden. */
const OUTSIDE = 24;

export const mix = (a, b, t) => a + (b - a) * t;
export const win = (t, from, to) => Math.min(1, Math.max(0, (t - from) / (to - from)));
export const soft = (t) => t * t * (3 - 2 * t);

/** Two shapes as one, their meeting corner filled to a radius of `k`. */
const join = (a, b, k) => Math.max(k, Math.min(a, b)) - Math.hypot(Math.max(k - a, 0), Math.max(k - b, 0));

/** Distance to a box with rounded corners. */
function toBox(x, y, { left, top, right, bottom, radius }) {
  const halfWidth = (right - left) / 2;
  const halfHeight = (bottom - top) / 2;
  const r = Math.min(radius, halfWidth, halfHeight);
  const dx = Math.abs(x - left - halfWidth) - halfWidth + r;
  const dy = Math.abs(y - top - halfHeight) - halfHeight + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

/**
 * `panel` is the main panel without the sidebar; `open` the edges of the room
 * the sidebar takes from it, with the selected computer's `tab` if the list is
 * part of the panel; `rail` where the rail ends up, `offset` how far of that
 * its owner moved it down.
 */
export function createFoldShape({ panel, open, rail, offset }) {
  const far = Math.min(1, offset / FAR);
  const narrowing = (u) => mix(u, win(u, 0, 0.8), far);
  const fall = (u) => offset * soft(win(u, 0.22, 1));

  function room(u) {
    const leaving = win(u, 0.14, 0.84);
    return {
      left: mix(panel.left - OUTSIDE, rail.left, leaving),
      top: mix(panel.top - OUTSIDE, rail.top - offset, leaving) + fall(u),
      right: mix(open.right, rail.right, narrowing(u)),
      bottom: mix(open.bottom, rail.bottom - offset, u) + fall(u),
      radius: mix(open.radius, rail.radius, narrowing(u))
    };
  }

  /** Between the room and an edge of the panel, thinner as the two part. */
  const cling = (u, rest, gap) =>
    (mix(rest, LOOSE, win(u, 0.4, 0.68)) + STICK * Math.sin(Math.PI * win(u, 0, 0.68))) /
    (1 + Math.max(0, gap) / 12);

  return {
    room,
    fall,
    narrowing,
    /** How far aside the seam between the sidebar and the panel has moved. */
    aside: (u) => (open.right - rail.right) * narrowing(u),
    /** How soon the list has to be gone: the room falls through it. */
    listGone: mix(0.62, 0.4, far),
    /** What shows the window's backdrop instead of the panel. */
    path(u) {
      const hole = room(u);
      const above = cling(u, panel.radius, hole.top - panel.top);
      const below = cling(u, panel.radius, panel.bottom - hole.bottom);
      const beside = cling(u, TAB_FOOT, hole.left - panel.left);
      const { tab } = open;
      const height = tab ? open.bottom - tab.top : 0;
      const sinking = tab && {
        left: tab.left,
        top: hole.bottom - height * (1 - win(u, 0, 0.36)),
        right: mix(tab.right, tab.left + (tab.right - tab.left) * 0.8, u),
        bottom: hole.bottom + 60,
        radius: TAB_RADIUS
      };
      const middle = sinking && (sinking.left + sinking.right) / 2;
      const foot = sinking && Math.min(TAB_FOOT, (hole.bottom - sinking.top) * 0.6);
      return trace(
        {
          left: panel.left - 2 * LOOSE,
          top: panel.top - 2 * LOOSE,
          right: Math.max(open.right, rail.right) + STICK + 2 * LOOSE + panel.radius,
          bottom: panel.bottom + 2 * LOOSE
        },
        (x, y) => {
          const inRoom = toBox(x, y, hole);
          const shell = Math.min(
            -toBox(x, y, panel),
            join(y - panel.top, inRoom, above),
            join(panel.bottom - y, inRoom, below),
            join(x - panel.left, inRoom, beside)
          );
          if (!foot) return shell;
          const cut = x > middle || !tab.first ? foot : 0;
          return cut ? -join(-shell, toBox(x, y, sinking), cut) : Math.max(shell, -toBox(x, y, sinking));
        }
      );
    }
  };
}
