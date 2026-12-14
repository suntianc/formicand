import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { renderMarkdown } from "../web/assets/markdown.js";
import {
  chartConfig,
  cnum,
  display,
  fitChart,
  isNumericCell,
  loadsUrl,
  parseUiSource,
  renameIdentifiers,
  renameInSpec
} from "../web/assets/genui/spec.js";

const dom = (html) => parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;
const palette = {
  font: "sans-serif",
  text: "#eee",
  muted: "#aaa",
  grid: "#111",
  domain: "#222",
  rule: "#333",
  block: "#000",
  series: ["#s1", "#s2", "#s3", "#s4", "#s5", "#s6", "#s7"],
  ramp: ["#r1", "#r2", "#r3"],
  named: { ok: "#0f0", warn: "#ff0", danger: "#f00", info: "#00f", muted: "#888" }
};
const reply = (json) => `看一下：\n\n\`\`\`ui\n${json}\n\`\`\`\n\n拖一拖。`;

test("a ```ui block becomes a view only where the reply asks for it", () => {
  const source = '{"state":{"a":1},"body":[{"type":"text","text":"<b>{{a}}</b>"}]}';
  const view = dom(renderMarkdown(reply(source), { genui: true }));
  const figure = view.querySelector("figure[data-genui]");
  assert.ok(figure, "the block is a view");
  // The JSON is kept as text, never as markup, and only the drawer reads it.
  assert.equal(figure.querySelector("[data-genui-source]").textContent, source);
  assert.equal(figure.querySelector("b"), null);
  assert.ok(
    figure.querySelector("[data-genui-canvas] .gu-skeleton"),
    "a skeleton holds the place until it is drawn"
  );
  assert.match(figure.getAttribute("data-ui-owned"), /^[0-9a-z]+$/);
  assert.equal(view.querySelectorAll("p").length, 2, "the text around it stays Markdown");

  // Elsewhere (Formicand's own conversations) it is just code.
  const plain = dom(renderMarkdown(reply(source)));
  assert.equal(plain.querySelector("[data-genui]"), null);
  assert.equal(plain.querySelector("figure.code-block .code-block-language").textContent, "ui");
});

test("a ```ui block still being written shows the skeleton, not half a JSON", () => {
  const view = dom(renderMarkdown('看一下：\n\n```ui\n{"state": {"a"', { genui: true, streaming: true }));
  const figure = view.querySelector("figure.genui-block.is-streaming");
  assert.ok(figure.querySelector(".gu-skeleton"));
  assert.doesNotMatch(figure.textContent, /state/);
  assert.equal(figure.hasAttribute("data-genui"), false, "nothing to draw until the fence closes");
});

test("the same block keeps its key across repaints and a changed one does not", () => {
  const key = (json) =>
    dom(renderMarkdown(reply(json), { genui: true }))
      .querySelector("[data-genui]")
      .getAttribute("data-ui-owned");
  assert.equal(key('{"body":[]}'), key('{"body":[]}'));
  assert.notEqual(key('{"body":[]}'), key('{"body":[{"type":"divider"}]}'));
});

test("a block whose brackets slipped is still read, and other broken JSON keeps its error", () => {
  // A part closed twice, as a model wrote it.
  assert.deepEqual(parseUiSource('{"body":[{"type":"table","rows":[]}}]}'), {
    body: [{ type: "table", rows: [] }]
  });
  assert.deepEqual(parseUiSource('{"a":[1,2,],"b":{"c":"x}]\\"",}}'), { a: [1, 2], b: { c: 'x}]"' } });
  assert.deepEqual(parseUiSource('{"a":{"b":[1'), { a: { b: [1] } });
  assert.throws(() => parseUiSource('{"a": nope}'), /Unexpected token 'o'/);
});

test("renaming a variable reaches identifiers only, not strings or members", () => {
  const rename = new Map([["height", "v_height"]]);
  assert.equal(
    renameIdentifiers("height * 2 + datum.height + 'height' + max(height, 1e3)", rename),
    "v_height * 2 + datum.height + 'height' + max(v_height, 1e3)"
  );
  assert.deepEqual(
    renameInSpec(
      { transform: [{ filter: "datum.x < height" }, { calculate: "height", as: "height" }], title: "height" },
      rename
    ),
    {
      transform: [{ filter: "datum.x < v_height" }, { calculate: "v_height", as: "height" }],
      title: "height"
    }
  );
});

test("a chart takes the palette's colours, drops what the client decides and fixes common slips", () => {
  const fitted = fitChart(
    {
      $schema: "https://vega.github.io/schema/vega-lite/v6.json",
      background: "#fff",
      config: { axis: { labelColor: "red" } },
      layer: [
        { mark: { type: "rule", color: "danger" }, encoding: { y: { datum: 80 } } },
        {
          mark: "bar",
          encoding: {
            x: { field: "月份", type: "nominal", axis: { format: "%m/%d" } },
            color: { field: "类别", condition: { test: "datum.a", value: "warn" }, value: "info" }
          }
        }
      ]
    },
    palette
  );
  assert.equal(fitted.$schema, undefined);
  assert.equal(fitted.background, undefined);
  assert.equal(fitted.config, undefined);
  assert.equal(fitted.layer[0].mark.color, "#f00");
  const bar = fitted.layer[1].encoding;
  assert.equal(bar.color.condition.value, "#ff0");
  assert.equal(bar.color.value, "#00f");
  assert.equal(bar.color.legend.title, null, "legends carry no title");
  assert.equal(bar.x.axis.formatType, "time", "a date pattern on an untyped field is a date format");
  const rule = fitChart({ mark: "rule", encoding: { x: { datum: { expr: "average" } } } }, palette);
  assert.deepEqual(rule.encoding.x, { datum: { expr: "average" }, type: "quantitative" });
  // A word that is not a colour name, or not in a colour place, is left alone.
  assert.deepEqual(fitChart({ title: "danger", mark: { color: "teal" } }, palette), {
    title: "danger",
    mark: { color: "teal" }
  });
});

test("the chart config is built from the palette", () => {
  const config = chartConfig(palette);
  assert.deepEqual(config.range.category, palette.series);
  // Amounts use the theme's one-hue ramp, not a stock scheme.
  assert.deepEqual(config.range.ramp, palette.ramp);
  assert.deepEqual(config.range.heatmap, palette.ramp);
  assert.equal(config.axis.labelColor, palette.muted);
  assert.equal(config.arc.stroke, palette.block);
});

test("charts cannot load data from anywhere", () => {
  assert.equal(loadsUrl({ data: { url: "https://example.com/a.csv" } }), true);
  assert.equal(loadsUrl({ layer: [{ data: { values: [] } }, { data: { url: "x" } }] }), true);
  assert.equal(loadsUrl({ data: { values: [{ url: "a" }] } }), true);
  assert.equal(loadsUrl({ mark: { href: "x" }, data: { values: [{ a: 1 }] } }), false);
});

test("numbers read the way the owner writes them", () => {
  assert.equal(cnum(12345), "1.23万");
  assert.equal(cnum(-150000000), "-1.5亿");
  assert.equal(cnum(1234.5678), "1,235");
  assert.equal(cnum(3.14159), "3.14");
  assert.equal(display(1234567.891), "1,234,567.89");
  assert.equal(display([1, "二"]), "1、二");
  assert.equal(display(undefined), "");
  for (const cell of ["1,000", "-3.5%", "¥120 元", "12 小时", "4.2GB"])
    assert.equal(isNumericCell(cell), true, cell);
  for (const cell of ["第 3 名", "约 10 个", "2025-12-01"]) assert.equal(isNumericCell(cell), false, cell);
});
