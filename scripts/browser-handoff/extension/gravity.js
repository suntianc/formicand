const { PI, cos, sin, max, abs, sqrt } = Math;
const tau = 2 * PI,
  loop = (t) => t - Math.floor(t);
export const gravityByPeriod = { morning: "skip", afternoon: "skim", evening: "chase" };
// Periodic cubic splines, solved for the second derivatives across the seam.
// Each row contains normalized time, center, and projected diameter in CSS pixels.
function curve(knots) {
  const n = knots.length;
  const h = knots.map((k, j) => (j + 1 === n ? 1 : knots[j + 1][0]) - k[0]);
  const table = knots.map((p, j) => {
    const i = (j + n - 1) % n,
      k = (j + 1) % n;
    const row = Array(n).fill(0);
    row[i] = h[i];
    row[j] = 2 * (h[i] + h[j]);
    row[k] = h[j];
    return row.concat(
      p.slice(1).map((v, a) => 6 * ((knots[k][a + 1] - v) / h[j] - (v - knots[i][a + 1]) / h[i]))
    );
  });
  for (let j = 0; j < n; j++) {
    const base = table[j][j];
    table[j] = table[j].map((x) => x / base);
    for (let i = 0; i < n; i++)
      if (i !== j) {
        const f = table[i][j];
        table[i] = table[i].map((x, k) => x - table[j][k] * f);
      }
  }
  return (phase) => {
    const t = loop(phase);
    let i = 0;
    while (i < n - 1 && t >= knots[i + 1][0]) i++;
    const j = (i + 1) % n,
      a = (t - knots[i][0]) / h[i],
      b = 1 - a,
      w = (h[i] * h[i]) / 6;
    return knots[i]
      .slice(1)
      .map(
        (v, c) =>
          b * v +
          a * knots[j][c + 1] +
          w * ((b * b * b - b) * table[i][n + c] + (a * a * a - a) * table[j][n + c])
      );
  };
}
let skim;
function flyby() {
  return (skim ??= [
    curve([
      [0, 5.05, 6.43, 6.78],
      [0.125, 4.89, 6.69, 6.55],
      [0.226, 5.16, 7.53, 6.38],
      [0.325, 5.31, 7.33, 6.22],
      [0.417, 5.93, 5.66, 5.99],
      [0.528, 7.29, 5.33, 5.82],
      [0.63, 7.4, 6.86, 6.43],
      [0.731, 6.12, 8.04, 6.88],
      [0.86, 4.8, 7.07, 6.76]
    ]),
    curve([
      [0, 9.4, 9.6, 5.53],
      [0.135, 8.83, 9.32, 5.47],
      [0.225, 8.14, 6.01, 5.07],
      [0.32, 8.66, 3.56, 5.02],
      [0.432, 10.56, 6.29, 5.61],
      [0.548, 9.28, 9.42, 5.94],
      [0.67, 8.67, 10.34, 5.29],
      [0.81, 9.99, 8.51, 5.41],
      [0.927, 9.6, 9.47, 5.58]
    ]),
    curve([
      [0, 10.64, 3.28, 4.02],
      [0.095, 11.18, 3.51, 3.84],
      [0.193, 11.61, 5.12, 3.78],
      [0.277, 10.87, 8.9, 4.36],
      [0.345, 8.12, 11.1, 4.64],
      [0.421, 4.27, 10.89, 4.45],
      [0.49, 2.36, 8.05, 3.91],
      [0.584, 3.13, 4.17, 3.19],
      [0.677, 6.1, 2.52, 3.44],
      [0.794, 9.28, 3.03, 4.11],
      [0.89, 10.16, 3.62, 4.22]
    ])
  ]);
}

// The inclined orbit changes depth, speed and radius together.
function chase(t, i) {
  const a = t * tau,
    b = a + [2.24, 4.15, 0.14][i];
  const n = b - 0.29 * sin(b - 0.35) + 0.11 * sin(2 * b + 0.25) + 0.13 * cos(a * 2 + [0.45, 2.75, 4.82][i]);
  const k = sin(n - 0.26);
  const x = (4.1 + 0.43 * sin(b + a + 0.49)) * cos(n);
  const y = (3.66 + 0.64 * cos(a * 2 + 0.5)) * sin(n) + 0.54 * cos(2 * n - 0.44);
  const r = -0.52 + 0.15 * sin(a + 0.35);
  const size = [5.58, 5.0, 4.04][i] * (1 + 0.192 * k + 0.044 * cos(2 * b + 1.25));
  return [7 + 0.894 * (x * cos(r) - y * sin(r)), 6.89 + 0.899 * (x * sin(r) + y * cos(r)), size];
}
// The orange ball compresses on contact. The support yields a beat later.
function leap(t) {
  const a = tau * (t - 0.19);
  const press = (center, width) => Math.exp(-((Math.sin(PI * (t - center)) / (width * PI)) ** 2));
  const left = press(0.19, 0.026),
    right = press(0.69, 0.024);
  const sag = press(0.212, 0.05),
    tilt = press(0.714, 0.047);
  const bx = 4.17 - 0.34 * cos(a) + 0.36 * sin(2 * a + 0.32) - 0.205 * sag;
  const wx = 9.47 - 0.41 * cos(a) + 0.28 * sin(2 * a + 1.62) + 0.24 * tilt;
  const K = 6.18 + 0.26 * sin(a - 0.324) + 0.25 * cos(a);
  const W = 5.61 - 0.33 * sin(a + 0.65) - 0.28 * cos(a);
  const O = 3.74 + 0.46 * sin(a + 0.26) + 0.19 * cos(2 * a + 0.32);
  const dr = 0.102 * (left + right) - 0.051 * (press(0.14, 0.038) + press(0.646, 0.037));
  const bk = 0.089 * press(0.206, 0.036),
    wh = 0.106 * press(0.707, 0.031);
  const ox = 7.04 - 3.25 * cos(a) + 0.22 * sin(2 * a + 0.33) + 0.24 * sin(a);
  const spring = (sqrt(sin(a) ** 2 + 0.0036) - 0.06) / 0.9418;
  const oy = 4.25 - 0.21 * cos(a) - 2.08 * spring + 0.78 * left + 1.09 * right + 0.16 * sin(a);
  const by = 9.03 - 0.41 * sin(a + 0.62) + 0.75 * sag - 0.31 * press(0.31, 0.055);
  const wy = 9.24 + 0.31 * sin(a - 0.4) + 0.83 * tilt - 0.4 * press(0.818, 0.043);
  // Keep the two surfaces touching throughout each landing.
  const settle = (x, y, h) => {
    const edge = oy + sqrt(max(0, ((h + O / (1 + dr)) / 2 - 0.054) ** 2 - (ox - x) ** 2));
    const blend = max(0.22 - abs(y - edge), 0);
    return max(y, edge) + (blend * blend) / 0.88;
  };
  return [
    [bx, settle(bx, by, K / (1 + bk)), K * (1 + bk), K / (1 + bk)],
    [wx, settle(wx, wy, W / (1 + wh)), W * (1 + wh), W / (1 + wh)],
    [ox, oy, O * (1 + dr), O / (1 + dr)]
  ];
}
function pose(id, t) {
  if (id === "skip") return leap(t);
  const points = id === "skim" ? flyby().map((c) => c(t)) : [0, 1, 2].map((i) => chase(t, i));
  return points.map(([x, y, d]) => [x, y, d, d]);
}

// One cycle, including both ends of the seam. Each sample gives the center
// and projected width/height of the ink, pearl and orange spheres on a 14px
// canvas. Web Animations and the two desktop compositors interpolate linearly.
export function gravityFrames(variant) {
  if (!Object.values(gravityByPeriod).includes(variant)) throw new RangeError("Unknown gravity motion");
  return Array.from({ length: 129 }, (_, index) =>
    pose(variant, index / 128).map((point) => point.map((n) => Math.round(n * 1000) / 1000))
  );
}
