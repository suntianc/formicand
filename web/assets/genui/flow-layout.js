/**
 * Geometry of a ```ui flow part. It is pure: boxes come in with their measured
 * sizes and leave with positions, and edges leave as orthogonal routes, so the
 * layout runs in Node tests. Work is done on two axes: the rank axis the flow
 * runs along (down or right) and the cross axis beside it.
 */

const RANK_GAP = 34;
const LABEL_ROOM = 14;
const NODE_GAP = 32;
const DUMMY_GAP = 14;
const DUMMY_BREADTH = 8;
const LANE_PAD = 16;
const LOOP_GAP = 22;
const ARROW = 7;
const ARROW_HALF = 4.5;

export const COMPACT_ARROW = 26;
export const COMPACT_PAD = 8;
export const COMPACT_HEAD = 26;
export const COMPACT_ROW_GAP = 6;

/**
 * Which edges loop back and how rightX along the flow each node sits. Edges are
 * walked depth first in the order they were written, starting from the nodes
 * nothing leads into, so the written main path stays the spine; an edge to a
 * node still on the walk is a loop. Ranks are longest paths over the rest, and
 * a node nothing leads into moves down to sit just before what it leads to.
 */
export function analyseFlow(count, edges) {
  const out = Array.from({ length: count }, () => []);
  const indegree = new Array(count).fill(0);
  edges.forEach((edge, i) => {
    out[edge.from].push(i);
    indegree[edge.to]++;
  });
  const status = new Array(count).fill(0);
  const back = new Set();
  const seen = [];
  const roots = [...Array(count).keys()].sort(
    (a, b) => (indegree[a] === 0 ? 0 : 1) - (indegree[b] === 0 ? 0 : 1) || a - b
  );
  for (const root of roots) {
    if (status[root]) continue;
    status[root] = 1;
    seen.push(root);
    const stack = [[root, 0]];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const [v, k] = top;
      if (k >= out[v].length) {
        status[v] = 2;
        stack.pop();
        continue;
      }
      top[1]++;
      const e = out[v][k];
      const w = edges[e].to;
      if (status[w] === 1) back.add(e);
      else if (status[w] === 0) {
        status[w] = 1;
        seen.push(w);
        stack.push([w, 0]);
      }
    }
  }
  const forward = edges.map((_, i) => !back.has(i));
  const preds = Array.from({ length: count }, () => []);
  const succs = Array.from({ length: count }, () => []);
  edges.forEach((edge, i) => {
    if (!forward[i]) return;
    preds[edge.to].push(i);
    succs[edge.from].push(i);
  });
  const waiting = preds.map((list) => list.length);
  const queue = [...Array(count).keys()].filter((v) => waiting[v] === 0);
  const topo = [];
  const rank = new Array(count).fill(0);
  while (queue.length) {
    const v = queue.shift();
    topo.push(v);
    for (const e of succs[v]) {
      const w = edges[e].to;
      rank[w] = Math.max(rank[w], rank[v] + 1);
      if (--waiting[w] === 0) queue.push(w);
    }
  }
  for (const v of [...topo].reverse()) {
    if (preds[v].length || !succs[v].length) continue;
    rank[v] = Math.min(...succs[v].map((e) => rank[edges[e].to])) - 1;
  }
  const order = new Array(count);
  seen.forEach((v, i) => (order[v] = i));
  return { back, forward, rank, order, preds, succs };
}

/**
 * An edge that carries the flow straight on: it leaves a node with one way out
 * (or a decision's first way out) and enters a node with one way in. These
 * weigh most when placing nodes, so a chain of them lines up.
 */
function primaryEdges(edges, analysis, decisions) {
  const { forward, preds, succs } = analysis;
  return edges.map((edge, i) => {
    if (!forward[i]) return false;
    const ways = succs[edge.from];
    const out = ways.length === 1 || (decisions[edge.from] && ways[0] === i);
    return out && preds[edge.to].length === 1;
  });
}

/** Weighted isotonic fit: positions as near the wishes as the order and gaps allow. */
function fit(wish, weight, gaps) {
  const offset = [];
  let sum = 0;
  wish.forEach((_, i) => {
    if (i) sum += gaps[i];
    offset.push(sum);
  });
  const blocks = [];
  wish.forEach((value, i) => {
    blocks.push({ value: value - offset[i], weight: weight[i], size: 1 });
    while (blocks.length > 1 && blocks[blocks.length - 2].value > blocks[blocks.length - 1].value) {
      const b = blocks.pop();
      const a = blocks.pop();
      const w = a.weight + b.weight;
      blocks.push({ value: (a.value * a.weight + b.value * b.weight) / w, weight: w, size: a.size + b.size });
    }
  });
  const out = [];
  for (const block of blocks) for (let k = 0; k < block.size; k++) out.push(block.value + offset[out.length]);
  return out;
}

function crossings(layers, below) {
  let total = 0;
  for (let r = 0; r + 1 < layers.length; r++) {
    const at = new Map(layers[r + 1].map((v, i) => [v, i]));
    const pairs = [];
    layers[r].forEach((v, i) => {
      for (const w of below[v]) pairs.push([i, at.get(w)]);
    });
    for (let a = 0; a < pairs.length; a++)
      for (let b = a + 1; b < pairs.length; b++)
        if ((pairs[a][0] - pairs[b][0]) * (pairs[a][1] - pairs[b][1]) < 0) total++;
  }
  return total;
}

const near = (a, b) => Math.abs(a - b) < 0.5;

/** Drop points that do not turn the route. */
function simplify(points) {
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && near(last[0], p[0]) && near(last[1], p[1])) continue;
    const prev = out[out.length - 2];
    if (
      prev &&
      ((near(prev[0], last[0]) && near(last[0], p[0])) || (near(prev[1], last[1]) && near(last[1], p[1])))
    )
      out.pop();
    out.push(p);
  }
  return out;
}

/** Where an edge's label sits: the middle of its first leg when that leg has room, else of its longest. */
function labelPoint(points) {
  const legs = points.slice(1).map((p, i) => {
    const q = points[i];
    return {
      length: Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]),
      mid: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]
    };
  });
  if (!legs.length) return undefined;
  const pick = legs[0].length >= 30 ? legs[0] : legs.reduce((a, b) => (b.length > a.length ? b : a));
  return pick.mid;
}

/**
 * Lay the flow out as a graph.
 *
 * nodes: [{ w, h, decision?, lane? }] measured boxes; lane is an index.
 * edges: [{ from, to, label? }] node indices; label is true when it carries one.
 * direction: "down" or "right". lanes: how many lanes (0 for none).
 * laneHead: room before the first rank for lane names. fill: the cross size
 * lanes stretch to.
 *
 * Returns width and height, each node's x, y, w, h, each edge's points (the
 * last one is where its arrow points) with back set for loops and label at
 * the label's centre, and each lane's span.
 */
export function layoutFlow({ nodes, edges, direction = "down", lanes = 0, laneHead = 0, fill = 0 }) {
  const down = direction !== "right";
  const count = nodes.length;
  const decisions = nodes.map((n) => Boolean(n.decision));
  const analysis = analyseFlow(count, edges);
  const { forward, rank, order } = analysis;
  const primary = primaryEdges(edges, analysis, decisions);
  const breadthOf = (n) => (down ? n.w : n.h);
  const lengthOf = (n) => (down ? n.h : n.w);

  // Vertices: the nodes, then a waypoint for each rank a long edge crosses.
  const verts = nodes.map((n, i) => ({
    node: i,
    rank: rank[i],
    breadth: breadthOf(n),
    length: lengthOf(n),
    lane: n.lane ?? 0,
    key: order[i]
  }));
  const chains = edges.map(() => []);
  const below = verts.map(() => []);
  const above = verts.map(() => []);
  const weight = new Map();
  const link = (a, b, w) => {
    below[a].push(b);
    above[b].push(a);
    weight.set(`${a}>${b}`, w);
  };
  edges.forEach((edge, i) => {
    if (!forward[i]) return;
    let prev = edge.from;
    const chain = [edge.from];
    for (let r = rank[edge.from] + 1; r < rank[edge.to]; r++) {
      const v = verts.length;
      verts.push({
        node: -1,
        rank: r,
        breadth: DUMMY_BREADTH,
        length: 0,
        lane: nodes[edge.from].lane ?? 0,
        key: order[edge.from] + 0.5 + i / (edges.length + 1)
      });
      below.push([]);
      above.push([]);
      link(prev, v, 2);
      chain.push(v);
      prev = v;
    }
    link(prev, edge.to, primary[i] ? 8 : 1);
    chain.push(edge.to);
    chains[i] = chain;
  });

  const ranks = Math.max(0, ...verts.map((v) => v.rank)) + 1;
  const layers = Array.from({ length: ranks }, () => []);
  verts.forEach((v, i) => layers[v.rank].push(i));
  const byLane = (a, b) => (lanes ? verts[a].lane - verts[b].lane : 0);
  for (const layer of layers) layer.sort((a, b) => byLane(a, b) || verts[a].key - verts[b].key);

  // Order within ranks: barycentre sweeps, keeping the order with fewest crossings.
  let best = layers.map((l) => [...l]);
  let fewest = crossings(layers, below);
  for (let sweep = 0; sweep < 8 && fewest > 0; sweep++) {
    const downward = sweep % 2 === 0;
    for (let k = 1; k < ranks; k++) {
      const r = downward ? k : ranks - 1 - k;
      const ref = downward ? r - 1 : r + 1;
      const at = new Map(layers[ref].map((v, i) => [v, i]));
      const bary = new Map(
        layers[r].map((v, i) => {
          const linked = (downward ? above[v] : below[v]).filter((w) => at.has(w));
          return [v, linked.length ? linked.reduce((s, w) => s + at.get(w), 0) / linked.length : i];
        })
      );
      layers[r].sort((a, b) => byLane(a, b) || bary.get(a) - bary.get(b));
    }
    const now = crossings(layers, below);
    if (now < fewest) {
      fewest = now;
      best = layers.map((l) => [...l]);
    }
  }
  best.forEach((l, r) => (layers[r] = l));

  // Across the flow.
  const cross = new Array(verts.length).fill(0);
  const pad = (a, b) => (verts[a].node >= 0 && verts[b].node >= 0 ? NODE_GAP : DUMMY_GAP);
  const gapBetween = (a, b) => (verts[a].breadth + verts[b].breadth) / 2 + pad(a, b);
  const laneSpans = [];
  if (lanes) {
    // Lanes share one breadth; a rank's nodes in a lane sit side by side in its middle.
    const groups = new Map();
    for (const layer of layers)
      for (const v of layer) {
        const key = `${verts[v].rank}:${verts[v].lane}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(v);
      }
    const spanOf = (group) =>
      group.reduce((s, v, i) => s + verts[v].breadth + (i ? pad(group[i - 1], v) : 0), 0);
    let band = fill / lanes;
    for (const group of groups.values()) band = Math.max(band, spanOf(group) + 2 * LANE_PAD);
    for (let l = 0; l < lanes; l++) laneSpans.push([l * band, (l + 1) * band]);
    for (const group of groups.values()) {
      let edge = verts[group[0]].lane * band + band / 2 - spanOf(group) / 2;
      group.forEach((v, i) => {
        if (i) edge += pad(group[i - 1], v);
        cross[v] = edge + verts[v].breadth / 2;
        edge += verts[v].breadth;
      });
    }
  } else {
    for (const layer of layers) {
      let at = 0;
      layer.forEach((v, i) => {
        if (i) at += gapBetween(layer[i - 1], v);
        cross[v] = at;
      });
      const mid = at / 2;
      for (const v of layer) cross[v] -= mid;
    }
    const pull = (v) => {
      let sum = 0;
      let total = 0;
      for (const w of above[v]) {
        const k = weight.get(`${w}>${v}`);
        sum += k * cross[w];
        total += k;
      }
      for (const w of below[v]) {
        const k = weight.get(`${v}>${w}`);
        sum += k * cross[w];
        total += k;
      }
      return total ? [sum / total, total] : [cross[v], 0.01];
    };
    for (let round = 0; round < 40; round++) {
      const sequence = round % 2 === 0 ? layers : [...layers].reverse();
      for (const layer of sequence) {
        const pulls = layer.map(pull);
        const placed = fit(
          pulls.map((p) => p[0]),
          pulls.map((p) => p[1]),
          layer.map((v, i) => (i ? gapBetween(layer[i - 1], v) : 0))
        );
        layer.forEach((v, i) => (cross[v] = placed[i]));
      }
    }
    // Then, top down, a node the flow runs straight into lines up exactly with
    // the node before it; whatever is beside it moves aside.
    const straight = new Map();
    edges.forEach((edge, i) => {
      if (primary[i] && rank[edge.to] === rank[edge.from] + 1) straight.set(edge.to, edge.from);
    });
    for (const layer of layers) {
      const placed = fit(
        layer.map((v) => (straight.has(v) ? cross[straight.get(v)] : cross[v])),
        layer.map((v) => (straight.has(v) ? 1000 : 1)),
        layer.map((v, i) => (i ? gapBetween(layer[i - 1], v) : 0))
      );
      layer.forEach((v, i) => (cross[v] = placed[i]));
    }
  }

  // Along the flow.
  const span = new Array(ranks).fill(0);
  for (const v of verts) if (v.node >= 0) span[v.rank] = Math.max(span[v.rank], v.length);
  const labelled = new Array(ranks).fill(false);
  edges.forEach((edge, i) => {
    if (edge.label && forward[i]) labelled[rank[edge.from]] = true;
  });
  const start = [];
  let at = laneHead;
  for (let r = 0; r < ranks; r++) {
    start.push(at);
    at += span[r] + RANK_GAP + (labelled[r] ? LABEL_ROOM : 0);
  }
  const lead = (v) => start[verts[v].rank] + (span[verts[v].rank] - verts[v].length) / 2;
  const box = (v) => ({
    c0: cross[v] - verts[v].breadth / 2,
    c1: cross[v] + verts[v].breadth / 2,
    r0: lead(v),
    r1: lead(v) + verts[v].length
  });
  const channel = (r) => start[r] + span[r] + (RANK_GAP + (labelled[r] ? LABEL_ROOM : 0)) / 2;

  // Routes, in (cross, rank) pairs.
  const routes = edges.map((edge, i) => {
    if (!forward[i]) return undefined;
    const chain = chains[i];
    const from = box(edge.from);
    const next = chain[1];
    const points = [];
    const sideways = decisions[edge.from] && !near(cross[next], cross[edge.from]) && verts[next].node >= 0;
    if (sideways) {
      const side = cross[next] > cross[edge.from] ? from.c1 : from.c0;
      const mid = (from.r0 + from.r1) / 2;
      points.push([side, mid], [cross[next], mid], [cross[next], box(next).r0]);
    } else {
      points.push([cross[edge.from], from.r1]);
      for (let k = 1; k < chain.length; k++) {
        const v = chain[k];
        const ch = channel(verts[chain[k - 1]].rank);
        points.push([cross[chain[k - 1]], ch], [cross[v], ch]);
        points.push([cross[v], verts[v].node >= 0 ? box(v).r0 : start[verts[v].rank] + span[verts[v].rank]]);
      }
    }
    return simplify(points);
  });

  // Loops leave their step from the side and go round the boxes between their
  // ends, on whichever side is shorter; each further loop goes one step wider.
  let right = 0;
  let left = 0;
  edges.forEach((edge, i) => {
    if (forward[i]) return;
    const from = box(edge.from);
    const to = box(edge.to);
    const lo = Math.min(verts[edge.from].rank, verts[edge.to].rank);
    const hi = Math.max(verts[edge.from].rank, verts[edge.to].rank);
    const spanned = verts.flatMap((v, k) => (v.rank >= lo && v.rank <= hi ? [box(k)] : []));
    const rightX = Math.max(...spanned.map((b) => b.c1)) + LOOP_GAP * (right + 1);
    const leftX = Math.min(...spanned.map((b) => b.c0)) - LOOP_GAP * (left + 1);
    const goRight = rightX - from.c1 + (rightX - to.c1) <= from.c0 - leftX + (to.c0 - leftX);
    const fromMid = (from.r0 + from.r1) / 2;
    const toMid = (to.r0 + to.r1) / 2;
    if (goRight) right++;
    else left++;
    routes[i] = goRight
      ? [
          [from.c1, fromMid],
          [rightX, fromMid],
          [rightX, toMid],
          [to.c1, toMid]
        ]
      : [
          [from.c0, fromMid],
          [leftX, fromMid],
          [leftX, toMid],
          [to.c0, toMid]
        ];
  });

  // Shift so everything starts at zero.
  let min = lanes ? 0 : Infinity;
  let max = lanes ? laneSpans[laneSpans.length - 1][1] : -Infinity;
  for (let v = 0; v < count; v++) {
    min = Math.min(min, box(v).c0);
    max = Math.max(max, box(v).c1);
  }
  for (const route of routes)
    for (const p of route ?? []) {
      min = Math.min(min, p[0] - 1);
      max = Math.max(max, p[0] + 1);
    }
  const shift = -min;
  const length = Math.max(...nodes.map((_, v) => box(v).r1), laneHead);
  const toXY = (c, r) => (down ? [c + shift, r] : [r, c + shift]);
  const placed = nodes.map((n, v) => {
    const b = box(v);
    const [x, y] = toXY(b.c0, b.r0);
    return { x, y, w: n.w, h: n.h };
  });
  const lines = routes.map((route, i) => {
    const points = route.map(([c, r]) => toXY(c, r));
    return { points, back: !forward[i], label: edges[i].label ? labelPoint(points) : undefined };
  });
  const crossSize = max - min;
  return {
    width: down ? crossSize : length,
    height: down ? length : crossSize,
    nodes: placed,
    edges: lines,
    lanes: laneSpans.map(([a, b]) => [a + shift, b + shift])
  };
}

/**
 * The narrow form: ranks read top to bottom, one box each, and a rank that
 * holds several nodes becomes one framed group of rows. A group is a branch
 * when every way into it comes from a decision, else its rows run at once.
 */
export function compactPlan(count, edges, decisions) {
  const analysis = analyseFlow(count, edges);
  const ranks = [];
  for (let v = 0; v < count; v++) (ranks[analysis.rank[v]] ??= []).push(v);
  const groups = ranks.filter(Boolean).map((members) => {
    members.sort((a, b) => analysis.order[a] - analysis.order[b]);
    const branch = members.every(
      (v) => analysis.preds[v].length > 0 && analysis.preds[v].every((e) => decisions[edges[e].from])
    );
    return { members, kind: members.length > 1 ? (branch ? "branch" : "parallel") : "single" };
  });
  return { groups, analysis };
}

/**
 * Place a compact plan in `width`. sizes: [{ h, w? }] measured in each node's
 * role; a node given a w is centred at that width. Arrows join each group to
 * the next and list the edges that enter the group.
 */
export function compactPlace(plan, sizes, width, edges) {
  const nodes = [];
  const groups = [];
  const arrows = [];
  let y = 0;
  plan.groups.forEach((group, g) => {
    if (g > 0) {
      const into = edges.flatMap((edge, i) =>
        plan.analysis.forward[i] && group.members.includes(edge.to) ? [i] : []
      );
      arrows.push({ x: width / 2, y0: y, y1: y + COMPACT_ARROW, edges: into });
      y += COMPACT_ARROW;
    }
    if (group.kind === "single") {
      const v = group.members[0];
      const w = sizes[v].w ?? width;
      nodes[v] = { x: (width - w) / 2, y, w, h: sizes[v].h };
      y += sizes[v].h;
      return;
    }
    const top = y;
    y += COMPACT_PAD + (group.kind === "parallel" ? COMPACT_HEAD : 0);
    group.members.forEach((v, i) => {
      if (i) y += COMPACT_ROW_GAP;
      nodes[v] = { x: COMPACT_PAD, y, w: width - 2 * COMPACT_PAD, h: sizes[v].h };
      y += sizes[v].h;
    });
    y += COMPACT_PAD;
    groups.push({ x: 0, y: top, w: width, h: y - top, kind: group.kind });
  });
  return { width, height: y, nodes, groups, arrows };
}

/** How an edge is drawn, from the states at its ends. */
export function edgeKind(from, to) {
  if (!from || !to) return "plain";
  if (from === "skip" || to === "skip") return "skip";
  if (from === "done" && (to === "current" || to === "wait")) return "lead";
  if (from === "done" && (to === "done" || to === "error")) return "walked";
  return "todo";
}

/**
 * The SVG path of a route with rounded corners, stopping short of its end so
 * the arrowhead sits on it, and the arrowhead.
 */
export function edgePaths(points, corner = 8) {
  const pts = points.map((p) => [...p]);
  const n = pts.length;
  const [ex, ey] = pts[n - 1];
  const [sx, sy] = pts[n - 2];
  const len = Math.hypot(ex - sx, ey - sy) || 1;
  const ux = (ex - sx) / len;
  const uy = (ey - sy) / len;
  pts[n - 1] = [ex - ux * (ARROW - 1), ey - uy * (ARROW - 1)];
  const r = (v) => Math.round(v * 10) / 10;
  let line = `M${r(pts[0][0])} ${r(pts[0][1])}`;
  for (let i = 1; i < n; i++) {
    const [x, y] = pts[i];
    if (i === n - 1) {
      line += ` L${r(x)} ${r(y)}`;
      break;
    }
    const [px, py] = pts[i - 1];
    const [nx, ny] = pts[i + 1];
    const l1 = Math.hypot(x - px, y - py) || 1;
    const l2 = Math.hypot(nx - x, ny - y) || 1;
    const k = Math.min(corner, l1 / 2, l2 / 2);
    line += ` L${r(x - ((x - px) / l1) * k)} ${r(y - ((y - py) / l1) * k)}`;
    line += ` Q${r(x)} ${r(y)} ${r(x + ((nx - x) / l2) * k)} ${r(y + ((ny - y) / l2) * k)}`;
  }
  const bx = ex - ux * ARROW;
  const by = ey - uy * ARROW;
  const head = `M${r(ex)} ${r(ey)} L${r(bx - uy * ARROW_HALF)} ${r(by + ux * ARROW_HALF)} L${r(bx + uy * ARROW_HALF)} ${r(by - ux * ARROW_HALF)} Z`;
  return { line, head };
}
