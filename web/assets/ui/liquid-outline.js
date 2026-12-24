/** Draws the edge of a distance field: the outline shapes share once they melt together. */

const GRID = 3;
/** The smallest hole worth drawing, in square pixels. */
const SMALLEST_HOLE = 120;

/**
 * Which edges of a cell the outline crosses, by the corners inside it (top
 * left 8, top right 4, bottom right 2, bottom left 1): from edge, to edge, with
 * the top 0, the left 1, the right 2 and the bottom 3.
 */
const CROSSINGS = [
  [],
  [3, 1],
  [2, 3],
  [2, 1],
  [0, 2],
  [0, 1, 3, 2],
  [0, 3],
  [0, 1],
  [1, 0],
  [3, 0],
  [1, 3, 2, 0],
  [2, 0],
  [1, 2],
  [3, 2],
  [1, 3]
];

const areaOf = (loop) =>
  loop.reduce((sum, [x, y], index) => {
    const [nextX, nextY] = loop[(index + 1) % loop.length];
    return sum + (x * nextY - nextX * y) / 2;
  }, 0);

/** The zero line of a grid of distances as closed smooth curves (marching squares). */
function outline(values, columns, rows, left, top) {
  const next = new Map();
  const points = new Map();
  const cut = (edge) => {
    if (points.has(edge)) return;
    const down = edge & 1;
    const index = edge >> 1;
    const a = values[index];
    const b = values[down ? index + columns : index + 1];
    const t = a / (a - b);
    const x = left + (index % columns) * GRID;
    const y = top + Math.floor(index / columns) * GRID;
    points.set(edge, down ? [x, y + t * GRID] : [x + t * GRID, y]);
  };
  for (let row = 0; row < rows - 1; row += 1)
    for (let column = 0; column < columns - 1; column += 1) {
      const k = row * columns + column;
      const inside =
        (values[k] < 0 ? 8 : 0) |
        (values[k + 1] < 0 ? 4 : 0) |
        (values[k + columns + 1] < 0 ? 2 : 0) |
        (values[k + columns] < 0 ? 1 : 0);
      if (!inside || inside === 15) continue;
      const edges = [k * 2, k * 2 + 1, (k + 1) * 2 + 1, (k + columns) * 2];
      const pairs = CROSSINGS[inside];
      for (let index = 0; index < pairs.length; index += 2) {
        const from = edges[pairs[index]];
        const to = edges[pairs[index + 1]];
        cut(from);
        cut(to);
        next.set(from, to);
      }
    }
  let path = "";
  const middle = (a, b) => `${((a[0] + b[0]) / 2).toFixed(2)} ${((a[1] + b[1]) / 2).toFixed(2)}`;
  while (next.size) {
    const loop = [];
    let [edge] = next.keys();
    while (next.has(edge)) {
      const after = next.get(edge);
      next.delete(edge);
      loop.push(points.get(edge));
      edge = after;
    }
    // Where the two bars nearly touch, a pinhole would open and close within a frame or two.
    if (Math.abs(areaOf(loop)) < SMALLEST_HOLE) continue;
    path += `M${middle(loop.at(-1), loop[0])}`;
    for (const [index, point] of loop.entries())
      path += `Q${point[0].toFixed(2)} ${point[1].toFixed(2)} ${middle(point, loop[(index + 1) % loop.length])}`;
    path += "Z";
  }
  return path;
}

/**
 * The outline of everything inside a box where `distance(x, y)` is negative.
 * Keep the box clear of the shape: what reaches its edge is cut off there.
 */
export function trace({ left, top, right, bottom }, distance) {
  const columns = Math.ceil((right - left) / GRID) + 1;
  const rows = Math.ceil((bottom - top) / GRID) + 1;
  const values = new Float32Array(columns * rows);
  for (let row = 0; row < rows; row += 1)
    for (let column = 0; column < columns; column += 1) {
      const value = distance(left + column * GRID, top + row * GRID);
      const rim = !row || !column || row === rows - 1 || column === columns - 1;
      values[row * columns + column] = rim ? Math.max(value, 0.01) : value;
    }
  return outline(values, columns, rows, left, top);
}
