import { test } from "node:test";
import assert from "node:assert/strict";
import { createFoldShape } from "../web/assets/ui/sidebar-fold-shape.js";

const panel = { left: 10, top: 44, right: 1430, bottom: 890, radius: 16 };
const tab = { left: 10, top: 239, right: 137, first: true };
const railAt = (offset) => ({ left: 28, top: 60 + offset, right: 74, bottom: 300 + offset, radius: 23 });
const shapeAt = (offset, open = { right: 258, bottom: 274, radius: 14, tab }) =>
  createFoldShape({ panel, open, rail: railAt(offset), offset });

const loops = (path) => path.split("Z").filter(Boolean);
function boundsOf(loop) {
  const numbers = loop.match(/-?\d+(\.\d+)?/g).map(Number);
  const xs = numbers.filter((_, index) => index % 2 === 0);
  const ys = numbers.filter((_, index) => index % 2 === 1);
  return {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys)
  };
}

test("the fold ends exactly on the rail, wherever its owner left it", () => {
  for (const offset of [0, 60, 170, 340]) {
    const shape = shapeAt(offset);
    const { left, top, right, bottom, radius } = shape.room(1);
    assert.deepEqual({ left, top, right, bottom, radius }, railAt(offset));
    assert.equal(shape.room(0).right, 258);
    assert.equal(shape.room(0).bottom, 274);
    // The rail has parted from the panel's edges by then: an outline of its own.
    const rail = loops(shape.path(1))
      .map(boundsOf)
      .find((box) => box.left > 20 && box.right < 80);
    assert.ok(rail, `no rail of its own at offset ${offset}`);
    assert.ok(Math.abs(rail.top - (60 + offset)) < 2 && Math.abs(rail.bottom - (300 + offset)) < 2);
  }
});

test("the seam only ever moves towards the rail", () => {
  for (const offset of [0, 60, 340]) {
    const shape = shapeAt(offset);
    let last = shape.room(0);
    for (let step = 1; step <= 50; step++) {
      const next = shape.room(step / 50);
      assert.ok(next.right <= last.right && next.left >= last.left, `turned back at ${step}`);
      assert.ok(next.bottom - next.top > 0 && next.right - next.left >= 46);
      last = next;
    }
    assert.equal(shape.aside(0), 0);
    assert.equal(shape.aside(1), 258 - 74);
  }
});

test("a sidebar without computer tabs keeps its whole column until it folds", () => {
  const shape = shapeAt(0, { right: 258, bottom: panel.bottom + 40, radius: 16 });
  const column = loops(shape.path(0))
    .map(boundsOf)
    .find((box) => box.right > 250);
  assert.ok(column.bottom >= panel.bottom - 1);
  assert.deepEqual(shape.room(1), railAt(0));
});
