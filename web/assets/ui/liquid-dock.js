/**
 * A second bar that parts from a first one like a drop of liquid, stays joined
 * to it by a short neck, and trails behind when the first one is dragged.
 *
 * This is the shape and its physics only, in the window's coordinates: the
 * second bar is a chain of points, one per button, each on a spring to its
 * place beside the first bar; the outline is the edge of one distance field
 * that both bars and the neck melt into. rail-dock.js draws it.
 */
import { trace } from "./liquid-outline.js";

/** Second bar: its half width, the distance between its buttons, and the gap to the first. */
export const DOCK_RADIUS = 20;
export const DOCK_STEP = 36;
const GAP = 11;

/** The owner's choice of feel: how fast the second bar follows, how much it swings, how thick the neck is. */
const FOLLOW = 10;
const DAMPING = 0.488;
const NECK = 5.35;

/** Springs, as angular frequency and damping ratio. */
const HOME = [17, 0.62];
const PART = [15, 0.66];
const SPREAD = [13, 0.6];
const REJOIN = [17, 0.95];
const GATHER = [20, 0.95];
const SAG = [26, 0.34];
const LINK = 190;
const LINK_DAMPING = 7;
/** The furthest points answer their springs this much weaker, so the ends swing last. */
const FAR_WEAKNESS = 0.3;

const TICK = 1 / 240;
const LONGEST_FRAME = 0.034;
const MARGIN = 7;
const BLEND = 13;

const clamp = (value, low, high) => Math.max(low, Math.min(value, high));

/** How far a bar pulled `distance` past its place gives way, up to `most`. */
export const giveWay = (distance, most) =>
  Math.sign(distance) * (1 - 1 / ((Math.abs(distance) * 0.6) / most + 1)) * most;

const melt = (a, b) => {
  const h = Math.max(BLEND - Math.abs(a - b), 0) / BLEND;
  return Math.min(a, b) - h * h * BLEND * 0.25;
};

/** Distance to a line of circles whose radius runs from one end's to the other's. */
function toSegment(x, y, ax, ay, bx, by, ar, br) {
  const ex = bx - ax;
  const ey = by - ay;
  const length = ex * ex + ey * ey;
  const t = length > 1e-6 ? clamp(((x - ax) * ex + (y - ay) * ey) / length, 0, 1) : 0;
  const dx = x - ax - ex * t;
  const dy = y - ay - ey * t;
  return Math.sqrt(dx * dx + dy * dy) - (ar + (br - ar) * t);
}

export function createLiquidDock() {
  /** The first bar at rest, the centre of the button the second one comes out of, and how far that may reach. */
  let rail = { left: 0, top: 0, width: 46, height: 278, button: 23, ceiling: 0, floor: 1000 };
  let count = 1;
  let open = false;
  let held = false;
  /** The first bar's displacement: sideways it springs back, vertically its owner places it. */
  const shift = { x: 0, y: 0, vx: 0 };
  /** How far the second bar has parted from the first, and how far its buttons have spread. */
  const part = { at: 0, v: 0 };
  const spread = { at: 0, v: 0 };
  /** The middle of the neck, which sags and swings on its own. */
  const sag = { x: 0, y: 0, vx: 0, vy: 0 };
  let chain = [];

  const button = () => ({
    x: rail.left + shift.x + rail.width / 2,
    y: rail.top + shift.y + rail.button
  });

  function gather() {
    const from = button();
    chain = Array.from({ length: count }, () => ({ x: from.x, y: from.y, vx: 0, vy: 0 }));
    Object.assign(sag, { x: from.x, y: from.y, vx: 0, vy: 0 });
  }
  gather();

  /** Where each button belongs now: beside the first bar, centred on the button that opened it. */
  function places() {
    const from = button();
    const middle = (count - 1) / 2;
    const reach = middle * DOCK_STEP * spread.at + DOCK_RADIUS;
    const low = rail.ceiling + reach;
    const centre = clamp(from.y, low, Math.max(low, rail.floor - reach));
    const aside = (rail.width / 2 + GAP + DOCK_RADIUS) * part.at;
    return Array.from({ length: count }, (_, index) => ({
      x: from.x + aside,
      y: centre + (index - middle) * DOCK_STEP * spread.at
    }));
  }

  const spring = (body, target, [rate, damping], dt) => {
    body.v += (rate ** 2 * (target - body.at) - 2 * damping * rate * body.v) * dt;
    body.at += body.v * dt;
    if (body.at < 0) body.at = body.v = 0;
  };

  /** The point of the second bar closest to a point. */
  function nearest(x, y) {
    let best = { x: chain[0].x, y: chain[0].y };
    let least = Infinity;
    for (let index = 0; index < count - 1; index += 1) {
      const a = chain[index];
      const b = chain[index + 1];
      const ex = b.x - a.x;
      const ey = b.y - a.y;
      const t = clamp(((x - a.x) * ex + (y - a.y) * ey) / (ex * ex + ey * ey || 1e-6), 0, 1);
      const point = { x: a.x + ex * t, y: a.y + ey * t };
      const distance = (point.x - x) ** 2 + (point.y - y) ** 2;
      if (distance < least) [best, least] = [point, distance];
    }
    return best;
  }
  const neckMiddle = () => {
    const from = button();
    const edge = from.x + rail.width / 2;
    const to = nearest(edge, from.y);
    return { x: (edge + to.x - DOCK_RADIUS * 0.8) / 2, y: (from.y + to.y) / 2 };
  };

  function step(dt) {
    if (!held) {
      const [rate, damping] = HOME;
      shift.vx += (rate ** 2 * -shift.x - 2 * damping * rate * shift.vx) * dt;
      shift.x += shift.vx * dt;
    }
    // Out: part first, then spread. Back: gather first, then rejoin.
    spring(part, open ? 1 : spread.at > 0.45 ? 0.8 : 0, open ? PART : REJOIN, dt);
    spring(spread, open && part.at > 0.55 ? 1 : 0, open ? SPREAD : GATHER, dt);
    const home = places();
    const from = button();
    const edge = from.x + rail.width / 2;
    const busy = Math.min(1, Math.max(0, 1 - Math.min(part.at, spread.at)) + (open ? 0 : 1));
    let closest = 0;
    let least = Infinity;
    for (const [index, place] of home.entries()) {
      const distance = Math.abs(place.y - from.y);
      if (distance < least - 0.5) [closest, least] = [index, distance];
    }
    const pushes = chain.map((point, index) => {
      const place = home[index];
      const behind = place.y - point.y;
      const dx = place.x + Math.min(46, Math.abs(behind) * 0.2) * spread.at - point.x;
      const far = Math.abs(index - closest) / Math.max(1, count - 1);
      const rate = FOLLOW * (1 - FAR_WEAKNESS * far) * (1 + busy * 1.9);
      const pull = rate * rate * (1 + (Math.hypot(dx, behind) / 150) ** 2);
      let ax = pull * dx - 2 * DAMPING * rate * point.vx;
      let ay = pull * behind - 2 * DAMPING * rate * point.vy;
      for (const side of [-1, 1]) {
        const other = chain[index + side];
        if (!other) continue;
        ax += LINK * (other.x - point.x) + LINK_DAMPING * (other.vx - point.vx);
        ay +=
          LINK * (other.y - point.y - side * DOCK_STEP * spread.at) + LINK_DAMPING * (other.vy - point.vy);
      }
      return [ax, ay];
    });
    for (const [index, point] of chain.entries()) {
      point.vx += pushes[index][0] * dt;
      point.vy += pushes[index][1] * dt;
      point.x += point.vx * dt;
      point.y += point.vy * dt;
      const closestX = edge + DOCK_RADIUS + 3;
      if (part.at > 0.9 && point.x < closestX) {
        point.x += (closestX - point.x) * Math.min(1, dt * 26);
        if (point.vx < 0) point.vx *= 0.86;
      }
    }
    const middle = neckMiddle();
    const [rate, damping] = SAG;
    sag.vx += (rate * rate * (middle.x - sag.x) - 2 * damping * rate * sag.vx) * dt;
    sag.vy += (rate * rate * (middle.y - sag.y) - 2 * damping * rate * sag.vy) * dt;
    sag.x += sag.vx * dt;
    sag.y += sag.vy * dt;
  }

  /** Everything where it ends up, at once. */
  function settle() {
    if (!held) shift.x = 0;
    shift.vx = 0;
    part.at = spread.at = open ? 1 : 0;
    part.v = spread.v = 0;
    chain = places().map((place) => ({ ...place, vx: 0, vy: 0 }));
    Object.assign(sag, neckMiddle(), { vx: 0, vy: 0 });
  }

  function resting() {
    if (held || Math.abs(shift.x) + Math.abs(shift.vx) >= 0.05) return false;
    if (Math.abs(part.v) + Math.abs(spread.v) >= 0.004) return false;
    if (Math.abs(part.at - (open ? 1 : 0)) >= 0.003) return false;
    const home = places();
    return chain.every(
      (point, index) =>
        Math.abs(point.vx) + Math.abs(point.vy) < 0.6 &&
        Math.hypot(point.x - home[index].x, point.y - home[index].y) < 0.25
    );
  }

  return {
    get open() {
      return open;
    },
    get shift() {
      return shift.x;
    },
    /** Whether any of the second bar is still out. */
    get out() {
      return open || part.at > 0.012;
    },
    place(next) {
      rail = { ...rail, ...next };
    },
    setCount(next) {
      if (next === count) return;
      count = Math.max(1, next);
      const from = chain;
      gather();
      // A computer more or fewer moves the others up; it does not start the bar over.
      for (const [index, point] of chain.entries())
        if (from.length) Object.assign(point, from[Math.min(index, from.length - 1)]);
    },
    setOpen(next) {
      if (next && part.at < 0.02) gather();
      open = next;
    },
    /** The first bar was moved: `x` while the pointer holds it, `y` where its owner put it. */
    hold(x) {
      held = true;
      shift.x = x;
      shift.vx = 0;
    },
    release() {
      held = false;
    },
    moveTo(y) {
      shift.y = y;
    },
    /** Let `seconds` pass; answers whether anything still moves. */
    advance(seconds) {
      for (let left = Math.min(LONGEST_FRAME, seconds); left > 0; left -= TICK) step(Math.min(left, TICK));
      if (!resting()) return true;
      settle();
      return false;
    },
    settle,
    places,
    /** Each button's centre, and how visible it is. */
    buttons: () => chain.map(({ x, y }) => ({ x, y, visible: clamp((spread.at - 0.6) * 3, 0, 1) })),
    path() {
      const x0 = rail.left + shift.x;
      const y0 = rail.top + shift.y;
      const half = rail.width / 2;
      const upper = y0 + half;
      const lower = y0 + rail.height - half;
      const live = part.at > 0.012;
      const neck = [];
      let radius = 0;
      let box = { left: x0, top: y0, right: x0 + rail.width, bottom: y0 + rail.height };
      const include = (x, y, r) => {
        box = {
          left: Math.min(box.left, x - r),
          top: Math.min(box.top, y - r),
          right: Math.max(box.right, x + r),
          bottom: Math.max(box.bottom, y + r)
        };
      };
      if (live) {
        const full = Math.min(DOCK_RADIUS, 3 + (DOCK_RADIUS - 3) * Math.min(1, part.at * 1.15));
        let length = 0;
        for (let index = 1; index < count; index += 1)
          length += Math.hypot(chain[index].x - chain[index - 1].x, chain[index].y - chain[index - 1].y);
        // Stretched it thins, squeezed it swells, as one amount of liquid would.
        const rest = (count - 1) * DOCK_STEP * Math.max(spread.at, 0.05);
        radius =
          clamp(full * Math.sqrt((rest + 40) / (length + 40)), 15, 23) * Math.min(1, full / DOCK_RADIUS);
        const from = { x: x0 + rail.width - 9, y: y0 + rail.button };
        const to = nearest(from.x, from.y);
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const distance = Math.hypot(dx, dy) || 1;
        const end = {
          x: to.x - (dx / distance) * (radius - 7),
          y: to.y - (dy / distance) * (radius - 7)
        };
        const gap = Math.max(0, distance - radius - 9);
        const middle = Math.max(1.3, Math.min(NECK * 1.25, NECK * Math.sqrt((GAP + 5) / (gap + 5))));
        const ends = Math.min(9.5, NECK + 3.4);
        const pieces = gap > 40 ? 14 : 8;
        for (let index = 0; index <= pieces; index += 1) {
          const t = index / pieces;
          const [a, b, c] = [(1 - t) ** 2, 2 * t * (1 - t), t * t];
          neck.push([
            a * from.x + b * sag.x + c * end.x,
            a * from.y + b * sag.y + c * end.y,
            (middle + (ends - middle) * Math.abs(2 * t - 1) ** 1.7) * Math.min(1, part.at * 1.4)
          ]);
        }
        for (const point of chain) include(point.x, point.y, radius);
        for (const point of neck) include(...point);
      }
      const around = {
        left: box.left - MARGIN,
        top: box.top - MARGIN,
        right: box.right + MARGIN,
        bottom: box.bottom + MARGIN
      };
      return trace(around, (x, y) => {
        const beyond = y < upper ? y - upper : y > lower ? y - lower : 0;
        const across = x - x0 - half;
        const distance = Math.sqrt(across * across + beyond * beyond) - half;
        if (!live) return distance;
        let bar = count === 1 ? Math.hypot(x - chain[0].x, y - chain[0].y) - radius : Infinity;
        for (let index = 0; index < count - 1; index += 1) {
          const a = chain[index];
          const b = chain[index + 1];
          bar = Math.min(bar, toSegment(x, y, a.x, a.y, b.x, b.y, radius, radius));
        }
        let join = Infinity;
        for (let index = 0; index < neck.length - 1; index += 1) {
          const [ax, ay, ar] = neck[index];
          const [bx, by, br] = neck[index + 1];
          join = Math.min(join, toSegment(x, y, ax, ay, bx, by, ar, br));
        }
        return melt(distance, melt(bar, join));
      });
    }
  };
}
