// Snapshot, not a network lookup. Reprice both sides with one tariff when comparing runs.
const source = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/";
const holidays = "https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html";
const daysOff2026 = [
  [101, 103],
  [215, 223],
  [404, 406],
  [501, 505],
  [619, 621],
  [925, 927],
  [1001, 1007]
];

export const priceOptions = {
  tariff: { type: "string", default: "auto" },
  "hit-price": { type: "string" },
  "miss-price": { type: "string" },
  "output-price": { type: "string" }
};

export function pricing(options = {}) {
  const tariff = options.tariff ?? "auto";
  if (!["auto", "peak", "offpeak"].includes(tariff)) throw new Error("--tariff 请选择 auto、peak 或 offpeak");
  const overrides = {};
  for (const field of ["hit", "miss", "output"]) {
    const name = field + "-price";
    const value = options[name];
    if (value === undefined) continue;
    if (!String(value).trim() || !Number.isFinite(Number(value)) || Number(value) < 0)
      throw new Error("--" + name + " 需要非负单价");
    overrides[field] = Number(value);
  }
  return {
    model: "DeepSeek-V4.1-Flash-1214",
    asOf: "2026-12-15",
    source,
    holidays,
    unit: "CNY / 1M tokens",
    tariff,
    overrides,
    offpeak: { hit: 0.02, miss: 1, output: 4, ...overrides },
    peak: { hit: 0.04, miss: 2, output: 8, ...overrides }
  };
}

export function period(prices, time) {
  if (prices.tariff !== "auto") return prices.tariff;
  // Beijing is UTC+8 year round. Weekends are off-peak even on a make-up workday.
  const local = new Date(time + 8 * 3600000);
  const day = (local.getUTCMonth() + 1) * 100 + local.getUTCDate();
  const hour = local.getUTCHours();
  if (
    local.getUTCDay() === 0 ||
    local.getUTCDay() === 6 ||
    (local.getUTCFullYear() === 2026 && daysOff2026.some(([from, to]) => day >= from && day <= to))
  )
    return "offpeak";
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18) ? "peak" : "offpeak";
}

// Pi's input excludes reads and writes. A cache write is billed at the miss rate.
export function counts(usage, rate) {
  const unknown = { input: null, hit: null, miss: null, output: null, cost: null };
  if (!usage) return unknown;
  const { input, cacheRead = 0, cacheWrite = 0, output } = usage;
  const fields = [input, cacheRead, cacheWrite, output];
  if (!fields.every((v) => Number.isSafeInteger(v) && v >= 0)) return unknown;
  // The SDK also initializes interrupted streams to all zeroes.
  if (!usage.tokenUsageReported && !fields.some(Boolean)) return unknown;
  const total = input + cacheRead + cacheWrite;
  if (!usage.cacheReadReported && !cacheRead && total > 0) return { ...unknown, input: total, output };
  const miss = input + cacheWrite;
  const cost = rate ? round((cacheRead * rate.hit + miss * rate.miss + output * rate.output) / 1e6) : null;
  return { input: total, hit: cacheRead, miss, output, cost };
}

const round = (value) => Number(value.toFixed(12));
export function summarize(rows) {
  const sum = (key) =>
    rows.length && rows.every((r) => r[key] !== null) ? rows.reduce((n, r) => n + r[key], 0) : null;
  const input = sum("input"),
    hit = sum("hit");
  const known = rows.filter((r) => r.cost !== null);
  const knownCost = round(known.reduce((n, r) => n + r.cost, 0));
  return {
    requests: rows.length,
    input,
    hit,
    miss: sum("miss"),
    output: sum("output"),
    hitRate: input && hit !== null ? hit / input : null,
    cost: rows.length && known.length === rows.length ? knownCost : null,
    priced: known.length,
    knownCost,
    systemChanges: rows.filter((r) => r.systemChanged).length,
    toolChanges: rows.filter((r) => r.toolsChanged).length,
    preservedPrefixes: rows.filter((r) => r.preserved).length,
    comparisons: rows.filter((r) => r.firstChange !== null).length
  };
}
