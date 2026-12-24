import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// The model pays for the reference only on turns where it needs a topic.
const topics = {
  expressions: `Expressions use Vega expression syntax (as in Vega-Lite \`calculate\` and \`filter\`):

- Operators \`+ - * / %\`, comparisons \`== != < <= > >=\`, logic \`&& || !\`, ternary \`a ? b : c\`.
- Math: \`pow(x, y)\`, \`sqrt\`, \`exp\`, \`log\`, \`abs\`, \`round\`, \`floor\`, \`ceil\`, \`min\`, \`max\`, \`sin\`, \`cos\`, \`PI\`.
- Formatting: \`format(x, ',.2f')\` (d3-format); \`cnum(x)\` writes large numbers the Chinese way, such as \`12.3万\` or \`1.5亿\`.
- Arrays: \`length(a)\`, \`indexof(a, v)\`, \`sequence(start, stop, step)\`.
- Any name from \`state\` or \`computed\` can be used.

Any text field of a part may embed \`{{expression}}\`, replaced by its value, for example \`"Monthly {{format(monthly, ',.2f')}}"\`. This works only inside the block; the text around it is shown as written.

Several ui blocks can share state in one reply. Include "state":{"rate":3},"share":["rate"] in each, using the same initial value. Each block has its own computed values. Only the state names listed in both blocks are linked.`,
  parts: `Each part is an object whose \`type\` says what it is. Any part may add \`"visible": "expression"\` to hide it while the expression is false; so may each item of \`fields\` and \`list\`. A tone is \`ok\`, \`warn\`, \`danger\`, \`info\` or \`muted\`, or an expression giving one.

Layout:

- \`stack\` (\`children\`): vertical.
- \`row\` (\`children\`): side by side, equal widths; buttons and badges keep their own width.
- \`grid\` (\`columns\`, \`children\`): 2 to 4 columns, fewer on a narrow screen. Metrics in a grid become tiles.
- \`card\` (\`title?\`, \`children\`): a framed group. A segmented \`select\` placed first sits beside the title.
- \`tabs\` (\`tabs\`, \`bind?\`): \`tabs\`: \`[{"label": "...", "children": [...]}]\`, one panel shown at a time. With \`bind\`, each tab has a \`value\` and the bound \`state\` value picks the tab.
- \`divider\`: a separator.

Content:

- \`text\` (\`text\`, \`style?\`): \`style\`: \`title\`, \`body\` (default), \`muted\`.
- \`metric\` (\`label\`, \`value\`, \`format?\`, \`unit?\`, \`tone?\`, \`delta?\`, \`deltaTone?\`): a large number; \`value\` is an expression, \`format\` a d3-format. \`delta\` is the change written with its sign, such as \`"+12%"\` or \`"-3 ms"\`, shown with an arrow; \`deltaTone\` says whether that is good (\`ok\`) or not (\`warn\`, \`danger\`).
- \`badge\` (\`text\`, \`tone?\`): a short status.
- \`notice\` (\`text\`, \`title?\`, \`tone?\`): what to know before acting; \`danger\` for what cannot be undone.
- \`fields\` (\`items\`): \`[{"label": "...", "value": "..."}]\`, label and value pairs such as an order's details.
- \`list\` (\`items\`): \`[{"title": "...", "detail": "...", "meta": "...", "badge": "...", "tone": "..."}]\`, only \`title\` required: messages, files, events. \`meta\` is a time or amount at the end, \`badge\` a status in \`tone\`.
- \`steps\` (\`items\`, \`current?\`, \`style?\`): \`items\`: \`[{"label": "...", "detail": "..."}]\`. \`current\` is an expression for the index of the step under way; earlier steps are done. An item's \`state\` (\`done\`, \`current\`, \`todo\`, \`error\`) overrides it. \`style: "horizontal"\` suits up to 5 short steps.
- \`flow\` (\`nodes\`, \`edges?\`, \`direction?\`, \`lanes?\`): a flowchart the app lays out. \`nodes\`: \`[{"id": "...", "label": "...", "detail": "...", "shape": "...", "state": "...", "lane": "...", "fields": [...], "actions": [...]}]\`, only \`label\` required (and \`id\` once \`edges\` name it). \`shape\` is \`step\` (default), \`decision\` (a question whose ways out carry labels) or \`terminal\` (start and end). \`state\` is \`done\`, \`current\`, \`wait\` (waiting for the owner), \`error\`, \`todo\` or \`skip\` (a branch not taken), or an expression giving one; leave states out for a plain diagram. \`edges\`: \`[{"from": "id", "to": "id", "label": "..."}]\`; left out, the nodes join in the order written. List the main path first and a decision's main way out first; an edge back to an earlier step draws a loop. Edges take their colour from the states. \`direction\`: \`down\` (default) or \`right\` for a short pipeline; a narrow screen turns either into a list by itself. \`lanes\`: who does the steps, such as \`["你", "Queen", "Formicand"]\`, named by each node's \`lane\`. A node with \`fields\` (label and value pairs) or \`actions\` (\`[{"label": "...", "send": "..."}]\`) opens them when clicked.
- \`progress\` (\`label\`, \`value\`, \`tone?\`): \`value\` is an expression from 0 to 1.
- \`table\` (\`columns\`, \`rows\`): \`columns\`: \`[{"key": "...", "label": "..."}]\`; \`rows\`: objects, cells may use \`{{}}\`.
- \`chart\` (\`spec\`, \`height?\`, \`bind?\`, \`field?\`) shows a Vega-Lite chart. See charts.
- \`drawing\` (\`label\`, \`viewBox\`, \`shapes\`) draws a custom SVG. See drawing.

Input:

- \`slider\` (\`bind\`, \`label\`, \`min\`, \`max\`, \`step\`, \`format?\`): dragging sets the \`state\` value named by \`bind\`.
- \`number\` (\`bind\`, \`label\`, \`min?\`, \`max?\`, \`step?\`): a number field with − and + buttons.
- \`input\` (\`bind\`, \`label?\`, \`placeholder?\`, \`multiline?\`): text the owner types, such as a subject line; pass it on with \`{{name}}\` in a \`send\`.
- \`select\` (\`bind\`, \`label\`, \`options\`, \`style?\`): \`options\`: \`[{"label": "...", "value": ...}]\`, a dropdown by default. \`style: "segmented"\` shows 2 to 4 short options in a row; \`style: "cards"\` shows options that each need a line of \`detail\` and a \`meta\` figure, such as trains or plans.
- \`toggle\` (\`bind\`, \`label\`): a switch, true or false.
- \`checklist\` (\`bind\`, \`items\`): \`items\`: \`[{"label": "...", "value": "..."}]\`; the bound \`state\` value is the array of ticked values.

Action:

- \`button\` (\`label\`, \`set?\`, \`send?\`, \`style?\`): \`set\`: \`{name: "expression"}\` changes \`state\`, and text in an expression is quoted (\`{"unit": "'K'"}\`); \`send\` sends a message to you on the owner's behalf, may use \`{{}}\`. The first button that sends is the primary one; \`style: "danger"\` marks one that deletes or cannot be undone.
  A row of alternatives accepts a single choice. Keep exploratory changes local with set. Put each selected value directly in the send text as {{name}} so the choice can be restored later.`,
  charts: `\`spec\` is a standard Vega-Lite spec. Leave out \`$schema\`, \`width\`, \`background\` and \`config\`: the chart fills the width and the app sets its look.

- Names from \`state\` and \`computed\` are chart parameters: \`"filter": "datum.year <= years"\`, \`"calculate": "datum.x * rate"\`. The chart follows when they change. A field made by an earlier \`calculate\` is \`datum.name\`, never a bare name.
- For a series that depends on a parameter, generate the largest range with \`"data": {"sequence": {"start": 0, "stop": 41, "as": "year"}}\` and \`filter\` it down. Write the \`sequence\` bounds as numbers.
- Do not use Vega-Lite's own \`bind\` controls; use the parts above.
- Data goes in \`data.values\`; nothing loads from a URL.
- What the chart shows is field values and \`title\`: write series and category names in the owner's language in the data. When \`fold\` merges columns, name them that way too (\`"as": ["项目", "金额"]\`) so the legend does not show variable names.
- Dates are strings like \`"2025-12-01"\` with \`type\` \`temporal\`; the axis shows \`12/1\`.
- Ordered numbers such as hours, years or ranks are numbers in the data (\`1\`, not \`"1"\`) with \`type\` \`quantitative\` or \`ordinal\`. As text or \`nominal\` they sort as text and \`10\` comes before \`2\`.
- Large numbers on axes are shortened to 万 and 亿 by the app; do not add a \`format\`. Tooltips are on.
- To point something out, use \`layer\`: a \`rule\` for a limit or an average, \`text\` for a peak or a total, a \`color\` \`condition\` to highlight the selected or out-of-range item.
- Colours are only these names, which the app turns into the theme's colours; never write \`#\` colour values: \`danger\` (limits, overruns, losses), \`warn\` (the one item to point out; drawn in the accent), \`info\` (the other items beside it; drawn as a quiet grey), \`ok\` (on target, gains), \`muted\` (averages, reference lines). The default series colours need no help.
  - A limit line: \`{"mark": {"type": "rule", "color": "danger"}, "encoding": {"y": {"datum": 80}}}\`, with a \`text\` mark at its right end saying "limit 80%", also \`danger\`. At a value from \`state\` or \`computed\`: \`{"datum": {"expr": "average"}, "type": "quantitative"}\`.
  - One highlighted bar: \`"color": {"condition": {"test": "datum.month == 'Mar'", "value": "warn"}, "value": "info"}\`.
- To select a mark and update other parts, add "bind":"month","field":"monthName" on the chart part, outside spec. Declare month in state. A click writes the chosen datum.monthName into month. Match the field type. Highlight the selection via a colour condition.

Asked "At 3% a year, how long until 100,000 doubles? I want to play with it":

\`\`\`ui
{
  "state": { "principal": 100000, "rate": 3 },
  "computed": {
    "years": "log(2) / log(1 + rate / 100)"
  },
  "body": [
    { "type": "row", "children": [
      { "type": "slider", "bind": "principal", "label": "Principal", "min": 10000, "max": 1000000, "step": 10000, "format": ",d" },
      { "type": "slider", "bind": "rate", "label": "Rate (%)", "min": 0.5, "max": 10, "step": 0.1 }
    ]},
    { "type": "metric", "label": "Doubles in", "value": "years", "format": ".1f", "unit": "years" },
    { "type": "chart", "height": 200, "spec": {
      "data": { "sequence": { "start": 0, "stop": 51, "as": "year" } },
      "transform": [
        { "filter": "datum.year <= ceil(years) + 2" },
        { "calculate": "principal * pow(1 + rate / 100, datum.year)", "as": "amount" }
      ],
      "mark": "line",
      "encoding": {
        "x": { "field": "year", "type": "quantitative", "title": "Year" },
        "y": { "field": "amount", "type": "quantitative", "title": "Amount" }
      }
    }}
  ]
}
\`\`\``,
  layouts: `Use the owner's data and labels. A single \`card\` can hold the controls, results and actions together. Choose a layout that fits the question.

- Capacity calculator — a slider, a row of two computed metrics, then progress bars on a shared scale. A label like \`Gateway {{qps}} req/s\` puts the live reading at the end of the bar.
- Spending breakdown — a segmented period selector, then a donut chart for the selected period. Use a text layer for the total in the center and show each category’s share in the legend.
- Checklist — progress bound to the selected count, the choices, then any optional toggle.
- Schedule — start and duration controls above a horizontal range chart with one line per activity.
- Plan comparison — a quantity slider, table of recalculated prices, then a segmented choice beside the total.
- Latency trend — a metric and line chart with a rule bound to a threshold slider.
- Pick one — \`select\` with \`style: "cards"\`, what the choice changes (a count, the total), then a button that sends the choice.
- Before acting for real — a \`notice\` with the consequence, \`fields\` with what will happen, any \`input\` the owner may edit, then the action (\`danger\` when it deletes) and a button to hold off.
- Process — a \`flow\` for a release, an approval, a pipeline or how a system works. With states it shows how far things got; put \`fields\` and \`actions\` on the step that needs attention, and the next moves as buttons after it. A straight line of stages with nothing to branch is \`steps\`.
- Tracking — horizontal \`steps\` for a parcel's stages or vertical ones with dates for a longer process, \`fields\` for reference numbers, a \`list\` of the latest events.
- Digest — a \`grid\` of counts, \`tabs\` by kind each holding a \`list\` with badges, then the actions.
- Weekly figures — a \`grid\` of metrics with \`delta\`, then a chart switched by a segmented \`select\`.`,
  drawing: `Draw custom diagrams with a drawing part inside ui. Use viewBox [0,0,width,height], a short label and shapes. Each shape has type circle, rect, ellipse, line, path, polygon, polyline or text. Use SVG attributes such as x, y, cx, cy, r, width, height, d, points, fill, stroke, strokeWidth, textAnchor, fontSize, opacity. Text uses text. Attributes and text support {{expressions}}. Use the theme colours info, ok, warn, danger, muted and currentColor, or a hex colour. No raw SVG, images, HTML, style or URLs.
Give a shape a label and set to make it a selectable target. Set is the same as on a local button. For a movable point, use "cx":"{{x}}","cy":"{{y}}","label":"Point","drag":{"x":"x","y":"y"} with numeric state x and y. Dragging writes integer viewBox coordinates. You may bind just one axis. For a looping animation choose motion "pulse" or "spin". Keep the meaning clear without motion.
Example
{"state":{"count":1},"body":[{"type":"drawing","label":"Add a ring","viewBox":[0,0,300,130],"shapes":[{"type":"circle","cx":90,"cy":65,"r":"{{20+count*3}}","fill":"info","label":"Increment","set":{"count":"count%10+1"},"motion":"pulse"},{"type":"text","x":170,"y":70,"fill":"currentColor","text":"Count {{count}}"}]}]}`,
  jsx: `Use a single fenced queen-jsx block for a custom interactive demonstration. Write the body of a synchronous component with a top-level return. useState(initial) gives [value, setValue]. Call hooks in the same order on every render. State stays local. Use ordinary JS for calculations, arrays and map. No imports, React, DOM, timers, network, HTML strings, tools or message actions.
Use div, section, p, span, strong, em, small, h3, h4, ul, ol, li, label, output, button, input (range or checkbox), and svg with g, circle, rect, ellipse, line, path, polygon, polyline and text. Use onClick on buttons or labelled shapes, onChange on inputs with event.target.value or event.target.checked. Give the svg and every clickable shape an aria-label. SVG uses a viewBox, geometry, fill/stroke, strokeWidth, textAnchor, fontSize and optional motion="spin" or "pulse". Choose a palette name (info, ok, warn, danger, muted), currentColor or a hex colour. Use inline style only for simple layout and spacing. Keep computations small and show a static fallback in prose when the result matters.
Example
\`\`\`queen-jsx
const [n, setN] = useState(4)
return <section>
  <h3>{n} points</h3>
  <svg viewBox="0 0 280 60" aria-label="Points">
    {Array.from({length:n}, (_,i) => <circle key={i} cx={20+i*24} cy={30} r={8} fill="info"/>)}
  </svg>
  <button onClick={() => setN(n % 10 + 1)}>Next</button>
</section>
\`\`\``
};

export function registerUiReference(pi: ExtensionAPI) {
  pi.registerTool({
    name: "ui_reference",
    label: "Interactive view reference",
    description:
      "Read one topic for writing an interactive Queen reply. Use parts for controls, flow and actions.",
    parameters: Type.Object({
      topic: Type.Union([
        Type.Literal("parts"),
        Type.Literal("expressions"),
        Type.Literal("charts"),
        Type.Literal("layouts"),
        Type.Literal("drawing"),
        Type.Literal("jsx")
      ])
    }),
    async execute(_id, { topic }) {
      return { content: [{ type: "text", text: topics[topic] }], details: { topic } };
    }
  });
}
