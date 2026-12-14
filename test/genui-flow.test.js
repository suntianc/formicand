import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyseFlow,
  compactPlace,
  compactPlan,
  edgeKind,
  edgePaths,
  layoutFlow
} from "../web/assets/genui/flow-layout.js";

const box = (w, h, more = {}) => ({ w, h, ...more });
const join = (pairs) => pairs.map(([from, to, label]) => ({ from, to, label: Boolean(label) }));
const centreX = (n) => n.x + n.w / 2;
const centreY = (n) => n.y + n.h / 2;
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function assertApart(nodes) {
  for (let i = 0; i < nodes.length; i++)
    for (let j = i + 1; j < nodes.length; j++)
      assert.ok(!overlaps(nodes[i], nodes[j]), `boxes ${i} and ${j} overlap`);
}

// start → test → ok? → pack → sign → upload → end, and ok → fix → back to test.
const release = {
  nodes: [
    box(64, 32),
    box(200, 52),
    box(140, 64, { decision: true }),
    box(200, 52),
    box(200, 52),
    box(200, 44),
    box(90, 32),
    box(170, 44)
  ],
  edges: join([
    [0, 1],
    [1, 2],
    [2, 3, "是"],
    [3, 4],
    [4, 5],
    [5, 6],
    [2, 7, "否"],
    [7, 1]
  ])
};

test("the walk in written order finds the loop and ranks the rest by longest path", () => {
  const { back, rank } = analyseFlow(release.nodes.length, release.edges);
  assert.deepEqual([...back], [7], "only fix → test loops back");
  assert.deepEqual(rank, [0, 1, 2, 3, 4, 5, 6, 3]);
  // A node nothing leads into sits just before what it leads to.
  const late = analyseFlow(
    4,
    join([
      [0, 1],
      [1, 2],
      [3, 2]
    ])
  );
  assert.equal(late.rank[3], 1);
});

test("the main path runs straight, a side branch steps aside and a loop goes round", () => {
  const geo = layoutFlow(release);
  assertApart(geo.nodes);
  const spine = [0, 1, 2, 3, 4, 5, 6].map((i) => centreX(geo.nodes[i]));
  assert.ok(
    spine.every((x) => Math.abs(x - spine[0]) < 0.5),
    `spine bends: ${spine}`
  );
  assert.ok(
    geo.nodes[7].x > geo.nodes[3].x + geo.nodes[3].w,
    "the branch not taken sits beside the main path"
  );

  // The decision's first way out leaves from its bottom, the other from its side.
  const ok = geo.nodes[2];
  const yes = geo.edges[2].points;
  assert.deepEqual(yes[0], [centreX(ok), ok.y + ok.h]);
  const no = geo.edges[6].points;
  assert.deepEqual(no[0], [ok.x + ok.w, centreY(ok)]);
  assert.ok(geo.edges[2].label && geo.edges[6].label, "labelled edges get a place for the label");

  // The loop enters the step it returns to from the side, outside every box it passes.
  const loop = geo.edges[7];
  assert.equal(loop.back, true);
  const test = geo.nodes[1];
  assert.deepEqual(loop.points.at(-1), [test.x + test.w, centreY(test)]);
  const outside = loop.points[1][0];
  for (const n of geo.nodes.slice(1, 4).concat(geo.nodes[7])) assert.ok(outside > n.x + n.w);
  assert.ok(geo.width >= outside, "the loop is inside the drawing's width");
});

test("a fork and its join stay centred on each other when the flow runs right", () => {
  const nodes = [box(140, 52), box(172, 52), box(172, 52), box(172, 52), box(130, 44), box(130, 44)];
  const edges = join([
    [0, 1],
    [0, 2],
    [0, 3],
    [1, 4],
    [2, 4],
    [3, 4],
    [4, 5]
  ]);
  const geo = layoutFlow({ nodes, edges, direction: "right" });
  assertApart(geo.nodes);
  const ys = geo.nodes.map(centreY);
  assert.ok(Math.abs(ys[0] - ys[2]) < 0.5, "the fork's middle way runs straight on");
  assert.ok(Math.abs(ys[4] - ys[2]) < 0.5 && Math.abs(ys[5] - ys[4]) < 0.5);
  assert.ok(ys[1] < ys[2] && ys[2] < ys[3]);
  assert.ok(geo.nodes[1].x > geo.nodes[0].x + geo.nodes[0].w, "ranks run left to right");
  assert.ok(geo.width > geo.height);
});

test("lanes share the width they are given and keep each step in its own lane", () => {
  const lanesOf = [0, 1, 2, 1, 0, 2];
  const geo = layoutFlow({
    nodes: lanesOf.map((lane) => box(176, 52, { lane })),
    edges: join([0, 1, 2, 3, 4].map((i) => [i, i + 1])),
    lanes: 3,
    laneHead: 48,
    fill: 720
  });
  assert.equal(geo.width, 720);
  assert.deepEqual(
    geo.lanes.map(([a, b]) => Math.round(b - a)),
    [240, 240, 240]
  );
  geo.nodes.forEach((n, i) => {
    const [a, b] = geo.lanes[lanesOf[i]];
    assert.ok(n.x >= a && n.x + n.w <= b, `step ${i} leaves its lane`);
    assert.ok(n.y >= 48, "steps start below the lane names");
  });
  // Too narrow for the boxes: lanes grow instead of squeezing them.
  const tight = layoutFlow({
    nodes: [box(200, 40, { lane: 0 }), box(200, 40, { lane: 1 })],
    edges: join([[0, 1]]),
    lanes: 2,
    fill: 100
  });
  assert.ok(tight.width >= 2 * 200);
});

test("larger graphs keep their boxes apart in both directions", () => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let round = 0; round < 20; round++) {
    const count = 6 + Math.floor(random() * 14);
    const nodes = Array.from({ length: count }, () =>
      box(100 + Math.floor(random() * 120), 40 + Math.floor(random() * 30))
    );
    const pairs = [];
    for (let v = 1; v < count; v++) pairs.push([Math.floor(random() * v), v]);
    for (let k = 0; k < count / 3; k++) {
      const a = Math.floor(random() * count);
      const b = Math.floor(random() * count);
      if (a !== b) pairs.push([a, b]);
    }
    for (const direction of ["down", "right"]) {
      const geo = layoutFlow({ nodes, edges: join(pairs), direction });
      assertApart(geo.nodes);
      for (const n of geo.nodes) assert.ok(n.x >= -0.5 && n.y >= -0.5 && n.x + n.w <= geo.width + 0.5);
      for (const edge of geo.edges) assert.ok(edge.points.length >= 2);
    }
  }
});

test("the compact form stacks ranks and frames a rank of several steps as one group", () => {
  const edges = join([
    [0, 1],
    [0, 2],
    [0, 3],
    [1, 4],
    [2, 4],
    [3, 4],
    [4, 5]
  ]);
  const plan = compactPlan(6, edges, [false, false, false, false, false, false]);
  assert.deepEqual(
    plan.groups.map((g) => g.kind),
    ["single", "parallel", "single", "single"]
  );
  const geo = compactPlace(
    plan,
    Array.from({ length: 6 }, () => ({ h: 44 })),
    336,
    edges
  );
  assertApart(geo.nodes);
  assert.equal(geo.groups.length, 1);
  const [group] = geo.groups;
  for (const v of [1, 2, 3]) {
    const n = geo.nodes[v];
    assert.ok(n.y >= group.y && n.y + n.h <= group.y + group.h && n.w < 336, "rows sit inside their frame");
  }
  assert.deepEqual(
    geo.arrows.map((a) => a.edges),
    [[0, 1, 2], [3, 4, 5], [6]]
  );
  // Ways out of a decision make a branch, not steps run at once.
  const branch = compactPlan(
    4,
    join([
      [0, 1],
      [1, 2],
      [1, 3]
    ]),
    [false, true, false, false]
  );
  assert.equal(branch.groups.at(-1).kind, "branch");
  // A terminal given its own width is centred.
  const ends = compactPlace(
    compactPlan(2, join([[0, 1]]), [false, false]),
    [{ h: 32, w: 80 }, { h: 44 }],
    300,
    join([[0, 1]])
  );
  assert.equal(ends.nodes[0].x, 110);
});

test("edges take their look from the states at their ends", () => {
  assert.equal(edgeKind("done", "done"), "walked");
  assert.equal(edgeKind("done", "error"), "walked");
  assert.equal(edgeKind("done", "current"), "lead");
  assert.equal(edgeKind("done", "wait"), "lead");
  assert.equal(edgeKind("current", "todo"), "todo");
  assert.equal(edgeKind("done", "skip"), "skip");
  assert.equal(edgeKind("skip", "done"), "skip");
  assert.equal(edgeKind("", "done"), "plain");
});

test("an edge's line stops short of its arrowhead, which points at the end", () => {
  const { line, head } = edgePaths([
    [0, 0],
    [0, 40],
    [60, 40]
  ]);
  assert.match(line, /^M0 0 L0 32 Q0 40 8 40 L54 40$/);
  assert.match(head, /^M60 40 L53 44\.5 L53 35\.5 Z$/);
});
