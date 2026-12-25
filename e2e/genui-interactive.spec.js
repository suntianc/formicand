import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { renderMarkdown } from "../web/assets/markdown.js";
import { createTurnView } from "../web/assets/controllers/personal-agent-view.js";

const fence = (spec) => "\n\n```ui\n" + JSON.stringify(spec) + "\n```\n\n";
let dashboard;
test.beforeAll(async () => {
  dashboard = await startConfiguredDashboard();
});
test.afterAll(async () => {
  await dashboard.stop();
});

test.beforeEach(async ({ page }) => openExamples(page));

async function openExamples(page) {
  await page.goto(dashboard.base);
  await expect(page.locator("#composer-input")).toBeVisible();
  await page.evaluate(async () => {
    const { reconcileMarkup } = await import("/assets/ui/reconcile.js");
    const box = document.createElement("div");
    box.id = "examples";
    box.className = "chat-pane";
    box.style.cssText =
      "position:fixed;inset:0;z-index:9999;overflow:auto;padding:24px;background:var(--color-bg)";
    document.body.append(box);
    window.showTurn = (markup) => reconcileMarkup(box, markup);
    window.showReplies = (replies) =>
      reconcileMarkup(
        box,
        replies
          .map(
            (markup, i) =>
              '<article class="markdown-body" data-genui-turn="turn' +
              i +
              '" data-view-key="reply' +
              i +
              '">' +
              markup +
              "</article>"
          )
          .join("")
      );
    window.sent = [];
    box.addEventListener("genui-send", (event) => {
      const { text, choice } = event.detail;
      window.sent.push({ text, choice });
      event.detail.result = Promise.resolve(window.accept !== false);
    });
  });
}

async function show(page, ...sources) {
  const replies = sources.map((source) => renderMarkdown(source, { streaming: true, genui: true }));
  await page.evaluate((items) => window.showReplies(items), replies);
}

test("partial views retain input and reject actions until complete, failed sends can retry", async ({
  page
}) => {
  const input = { type: "input", label: "备注", bind: "draft" };
  const buttons = {
    type: "row",
    children: [
      { type: "button", label: "选 A", send: "选择 {{plan}}" },
      { type: "button", label: "选 B", send: "选择 B" }
    ]
  };
  const spec = { state: { draft: "", plan: "A" }, body: [input, buttons, { type: "text", text: "好了" }] };
  const start = "```ui\n" + JSON.stringify(spec).split('{"type":"text"')[0];
  await show(page, start + '{"type":"te');
  const root = page.locator("#examples");
  const field = root.getByLabel("备注");
  await expect(field).toBeVisible();
  await field.fill("不要上传的草稿");
  await expect(root.getByRole("button", { name: "选 A" })).toBeDisabled();
  await show(page, start + '{"type":"text","text":"unfinished } ]');
  await expect(field).toHaveValue("不要上传的草稿");
  await expect(field).toBeFocused();
  expect(await page.evaluate(() => window.sent)).toEqual([]);
  await show(page, fence(spec));
  const send = root.getByRole("button", { name: "选 A" });
  await expect(send).toBeEnabled();
  await expect(field).toHaveValue("不要上传的草稿");
  await expect(field).toBeFocused();
  await page.evaluate(() => {
    window.accept = false;
  });
  await send.click();
  await expect(send).toBeEnabled();
  await page.evaluate(() => {
    window.accept = true;
    for (const button of document.querySelectorAll("#examples .gu-button button")) button.click();
  });
  await expect(root.locator(".gu-sent")).toHaveText("已选：选 A");
  const sent = await page.evaluate(() => window.sent);
  expect(sent.map((item) => item.text)).toEqual(["选择 A", "选择 A"]);
  expect(sent[1].choice.values).toEqual({ plan: "A" });
});

test("a part whose type is not a known name is replaced alone, whatever it reads as", async ({ page }) => {
  await show(
    page,
    fence({
      body: [{ type: ["text"], text: "hi" }, { type: "constructor" }, { type: "text", text: "照常显示" }]
    })
  );
  const root = page.locator("#examples");
  await expect(root.getByText("照常显示", { exact: true })).toBeVisible();
  const errors = root.locator(".gu-fallback");
  await expect(errors).toHaveCount(2);
  await expect(errors.first()).toHaveAttribute("data-error", /未知组件 \["text"\]/);
});

test("a chart writes back only to opted-in parts of the same answer", async ({ page }) => {
  const spec = { state: { size: 2 }, share: ["size"] };
  const input = fence({
    ...spec,
    body: [{ type: "slider", bind: "size", label: "尺寸", min: 1, max: 6, step: 1 }]
  });
  const metric = [{ type: "metric", value: "size", label: "结果" }];
  const chart = fence({
    ...spec,
    body: [
      ...metric,
      {
        type: "chart",
        height: 120,
        bind: "size",
        field: "amount",
        spec: {
          data: {
            values: [
              { label: "A", amount: 2 },
              { label: "B", amount: 5 }
            ]
          },
          mark: "bar",
          encoding: {
            x: { field: "label", type: "nominal" },
            y: { field: "amount", type: "quantitative" },
            color: { condition: { test: "datum.amount == size", value: "info" }, value: "muted" }
          }
        }
      }
    ]
  });
  const other = fence({ state: spec.state, body: metric });
  await show(page, input, input);
  const slider = page.getByLabel("尺寸").first();
  await slider.focus();
  await slider.press("ArrowRight");
  await expect(slider).toHaveValue("3");
  await show(page, input + "下面联动" + chart + other, input);
  const values = page.locator("#examples .gu-metric-value");
  await expect(values).toHaveText(["3", "2"]);
  await page.locator("#examples .mark-rect path").last().click();
  await expect(slider).toHaveValue("5");
  await expect(values).toHaveText(["5", "2"]);
  await page.getByRole("group", { name: "amount 5" }).press("Home");
  await expect(slider).toHaveValue("2");
  await page.getByRole("group", { name: "amount 2" }).press("ArrowRight");
  await expect(slider).toHaveValue("5");
  await expect(page.getByLabel("尺寸").last()).toHaveValue("2");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });
  await expect(slider).toHaveValue("5");
  await slider.press("ArrowLeft");
  await expect(values).toHaveText(["4", "2"]);
  expect(await page.evaluate(() => window.sent)).toEqual([]);
});

test("a chart redraws between light palettes while keeping the reader's input", async ({ page }) => {
  const input = fence({ state: { note: "" }, body: [{ type: "input", label: "备注", bind: "note" }] });
  const plot = fence({
    body: [
      {
        type: "chart",
        height: 120,
        spec: {
          data: {
            values: [
              { x: 1, y: 2 },
              { x: 2, y: 4 }
            ]
          },
          mark: "line",
          encoding: {
            x: { field: "x", type: "quantitative" },
            y: { field: "y", type: "quantitative" }
          }
        }
      }
    ]
  });
  await show(page, input + plot);
  const field = page.getByLabel("备注");
  await field.fill("保留");
  const line = page.locator("#examples .mark-line path");
  for (const [name, color] of [
    ["ecosia", "rgb(162, 208, 76)"],
    ["yuna", "rgb(72, 36, 117)"]
  ]) {
    await page.evaluate((name) => window.formicandAppearance.set(name), name);
    await expect(line).toHaveCSS("stroke", color);
    await expect(field).toHaveValue("保留");
  }
});

test("custom drawings respond to controls, keyboard, dragging and motion preferences", async ({ page }) => {
  const drawing = {
    type: "drawing",
    label: "轨道",
    viewBox: [0, 0, 300, 120],
    shapes: [
      { type: "path", d: "M0 60 L{{x}} 60", stroke: "muted", strokeWidth: 2, fill: "none" },
      { type: "circle", cx: "{{x}}", cy: 60, r: 12, fill: "warn", label: "移动", drag: { x: "x" } },
      {
        type: "rect",
        x: 220,
        y: 8,
        width: 20,
        height: 20,
        fill: "info",
        label: "复位",
        set: { x: "50" },
        motion: "spin"
      },
      { type: "text", x: 10, y: 20, text: "位置 {{x}}", fill: "currentColor" }
    ]
  };
  const bad = { ...drawing, shapes: [{ type: "image", href: "https://invalid.example/image" }] };
  const spec = {
    state: { x: 50 },
    body: [drawing, { type: "slider", label: "位置", min: 0, max: 300, step: 1, bind: "x" }, bad]
  };
  await show(page, fence(spec));
  const root = page.locator("#examples");
  const track = root.getByRole("group", { name: "轨道" });
  await expect(track).toBeVisible();
  const dot = track.getByRole("slider", { name: "移动" });
  await dot.press("ArrowRight");
  await expect(dot).toHaveAttribute("cx", "51");
  await expect(track.locator("text")).toHaveText("位置 51");
  await dot.evaluate((node) => {
    for (let i = 0; i < 3; i++) node.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
  });
  await expect(dot).toHaveAttribute("cx", "54");
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await dot.evaluate((node) => {
    const svg = node.ownerSVGElement;
    svg.style.transform = "scale(0)";
    node.dispatchEvent(new PointerEvent("pointerdown", { isPrimary: true, button: 0 }));
    svg.style.removeProperty("transform");
  });
  expect(errors).toEqual([]);
  const box = await track.boundingBox();
  await dot.hover();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.up();
  await expect(root.getByLabel("位置", { exact: true })).toHaveValue("150");
  const reset = track.getByRole("button", { name: "复位" });
  await reset.press("Enter");
  await expect(dot).toHaveAttribute("cx", "50");
  await expect(track.locator("path")).toHaveAttribute("d", "M0 60 L50 60");
  await expect(root.locator(".gu-fallback")).toHaveCount(1);
  await expect(root.locator("image,foreignObject")).toHaveCount(0);
  await page.evaluate(() => {
    document.documentElement.dataset.reducedMotion = "off";
  });
  await expect
    .poll(() => reset.evaluate((shape) => shape.getAnimations().some((a) => a.playState === "running")))
    .toBe(true);
  await page.evaluate(() => {
    document.documentElement.dataset.reducedMotion = "reduce";
  });
  await expect.poll(() => reset.evaluate((shape) => shape.getAnimations().length)).toBe(0);
  expect(await page.evaluate(() => window.sent)).toEqual([]);
});

const jsx = (source) => "\n\n```queen-jsx\n" + source + "\n```\n\n";
const simulation = `
const [n,setN] = useState(3);
const [showDots,setShow] = useState(true);
return <section>
  <h3>{n} 个点</h3>
  <label>数量<input type="range" min="1" max="10" value={n} onChange={event => setN(+event.target.value)} /></label>
  <label><input type="checkbox" checked={showDots} onChange={event => setShow(event.target.checked)} />显示</label>
  {showDots && <svg viewBox="0 0 300 60" aria-label="点阵">
    {Array.from({length:n}, (_,i) => <circle key={i} cx={20+i*25} cy={30} r={8} fill="warn"/>)}
  </svg>}
  <button onClick={() => setN(n => n+1)}>增加</button>
</section>
`;

test("local JSX runs only in its own worker and keeps state through redraws", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await show(page, jsx(simulation));
  const host = page.locator("#examples");
  const view = host.locator(".gu-sandbox");
  await expect(view.locator("h3")).toHaveText("3 个点");
  await expect(view.locator("svg circle")).toHaveCount(3);
  await view.getByRole("button", { name: "增加" }).click();
  await expect(view.locator("svg circle")).toHaveCount(4);
  await view.getByRole("slider").press("ArrowRight");
  await expect(view.locator("h3")).toHaveText("5 个点");
  await view.getByRole("checkbox").uncheck();
  await expect(view.locator("svg")).toHaveCount(0);
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });
  await show(page, jsx(simulation) + "补充一段。");
  await view.getByRole("checkbox").check();
  await expect(view.locator("svg circle")).toHaveCount(5);
  expect(await page.evaluate(() => window.sent)).toEqual([]);
  await show(page, "结束");
  await expect.poll(() => page.workers().filter((w) => w.url().includes("queen-jsx")).length).toBe(0);
  expect(errors).toEqual([]);
});

test("JSX cannot use host capabilities, inject links or occupy the renderer", async ({ page }) => {
  const contacted = [];
  page.on("request", (request) => {
    if (request.url().includes("blocked.example")) contacted.push(request.url());
  });
  const host = page.locator("#examples");
  await show(
    page,
    jsx(
      'return <p>{[typeof window,typeof self,typeof document,typeof fetch,typeof postMessage,typeof process,typeof require,typeof XMLHttpRequest,typeof WebSocket,typeof send].join(",")}</p>'
    )
  );
  await expect(host.locator(".gu-sandbox p")).toHaveText(Array(10).fill("undefined").join(","));
  for (const bad of [
    'return <img src="https://blocked.example/pixel"/>',
    'return <svg><foreignObject><button data-pa-turn-retry="">x</button></foreignObject></svg>',
    'return <svg><rect fill="url(https://blocked.example#x)"/></svg>',
    'return <div style={{backgroundImage:"url(https://blocked.example)"}}>x</div>',
    'return <button data-code-copy="" onClick="send()">x</button>',
    "while (true) {}",
    'return <p>{"a".repeat(300000)}</p>'
  ]) {
    await show(page, jsx(bad));
    await expect(host.locator(".gu-fallback")).toHaveCount(1);
    await expect(host.locator(".gu-fallback pre")).toHaveText(bad);
  }
  await show(page, jsx(simulation));
  await expect(host.locator(".gu-sandbox h3")).toHaveText("3 个点");
  expect(contacted).toEqual([]);
  expect(await page.evaluate(() => window.sent)).toEqual([]);
});

test("long histories release offscreen workers and restore isolated hook state", async ({ page }) => {
  const workers = () => page.workers().filter((worker) => worker.url().includes("queen-jsx")).length;
  const boxes = page.locator("#examples [data-genui]");
  const program =
    "const [value, set] = useState(0); return <button onClick={() => set(value+1)}>Count {value}</button>";
  await show(page, ...Array(12).fill(jsx(program)));
  await expect(boxes).toHaveCount(12);
  const first = boxes.first().getByRole("button");
  await first.click();
  await expect(first).toHaveText("Count 1");
  for (const index of [3, 6, 9, 11]) {
    await boxes.nth(index).scrollIntoViewIfNeeded();
    await expect(boxes.nth(index).getByRole("button")).toHaveText("Count 0");
  }
  await expect.poll(workers).toBeLessThanOrEqual(3);
  const last = boxes.last().getByRole("button");
  await last.click();
  await expect(last).toHaveText("Count 1");
  await page.evaluate(() => {
    document.querySelector("#examples").hidden = true;
  });
  await expect.poll(workers).toBe(0);
  await page.evaluate(() => {
    document.querySelector("#examples").hidden = false;
  });
  await first.click();
  await expect(first).toHaveText("Count 2");
  await expect(last).toHaveText("Count 1");
  await show(page, "");
  await expect.poll(workers).toBe(0);
});

test("a receipt from another client restores the matching group only", async ({ page }) => {
  const choice = fence({
    state: { plan: "A" },
    body: [
      { type: "input", bind: "plan", label: "方案" },
      {
        type: "row",
        children: [
          { type: "button", label: "确认 {{plan}}", send: "方案 {{plan}}" },
          { type: "button", label: "取消", send: "取消" }
        ]
      }
    ]
  });
  await show(page, choice + choice, choice);
  const all = page.locator("#examples [data-genui]");
  await expect(all.locator("input")).toHaveCount(3);
  const block = await all.first().getAttribute("data-ui-owned");
  await page
    .locator("#examples article")
    .first()
    .evaluate((article, block) => {
      article.dataset.genuiChoices = JSON.stringify([
        {
          turnId: "turn0",
          block: block + ".1",
          path: "body[1].children[0]",
          group: "body[1].children",
          caption: "确认 B",
          values: { plan: "B" }
        }
      ]);
    }, block);
  await expect(all.nth(1).locator(".gu-sent")).toHaveText("已选：确认 B");
  await expect(all.nth(1).getByLabel("方案")).toHaveValue("B");
  for (const index of [0, 2]) {
    await expect(all.nth(index).getByRole("button", { name: "确认 A" })).toBeEnabled();
    await expect(all.nth(index).getByLabel("方案")).toHaveValue("A");
  }
  expect(await page.evaluate(() => window.sent)).toEqual([]);
});

test("a single final chunk preserves the draft without disclosing it in a choice", async ({ page }) => {
  const spec = {
    state: { notes: "" },
    body: [
      { type: "input", bind: "notes", label: "仅本地" },
      { type: "button", label: "继续 {{notes}}", send: "继续" }
    ]
  };
  await show(page, "```ui\n" + JSON.stringify(spec).slice(0, -2));
  const field = page.getByLabel("仅本地");
  await field.fill("私有内容");
  await page.locator("#examples article").evaluate((article) => {
    article.dataset.viewKey = "pending";
  });
  await show(page, fence(spec));
  await expect(field).toHaveValue("私有内容");
  await expect(field).toBeFocused();
  await page.getByRole("button", { name: "继续 私有内容" }).click();
  await expect(page.locator("#examples .gu-sent")).toHaveText("已选：继续");
  expect(await page.evaluate(() => JSON.stringify(window.sent))).not.toContain("私有内容");
});

test("shared values replay in submission order when the last choice was higher on the page", async ({
  page
}) => {
  const sample = (name) =>
    fence({
      state: { n: 1 },
      share: ["n"],
      body: [
        { type: "slider", label: name, min: 1, max: 10, step: 1, bind: "n" },
        { type: "button", label: "选择 {{n}}", send: "已选 {{n}}" }
      ]
    });
  await show(page, sample("上") + sample("下"));
  const article = page.locator("#examples article");
  await expect(article.getByRole("slider")).toHaveCount(2);
  // This client has already shown the latest choice. An older choice on a
  // different card reaches it in the same snapshot as its own receipt.
  const top = article.getByLabel("上", { exact: true });
  await top.evaluate((node) => {
    node.value = "5";
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await article.getByRole("button", { name: "选择 5" }).first().click();
  await expect(article.locator(".gu-sent")).toHaveText("已选：选择 5");
  await article.evaluate((el) => {
    const keys = [...el.querySelectorAll("[data-genui]")].map((node) => node.dataset.uiOwned);
    el.dataset.genuiChoices = JSON.stringify(
      [1, 0].map((i) => ({
        turnId: "turn0",
        block: keys[i] + ".0",
        path: "body[1]",
        group: "body[1]",
        caption: "选择 " + (i === 1 ? 3 : 5),
        values: { n: i === 1 ? 3 : 5 }
      }))
    );
  });
  await expect(article.locator(".gu-sent")).toHaveText(["已选：选择 5", "已选：选择 3"]);
  await expect(article.getByLabel("上", { exact: true })).toHaveValue("5", { timeout: 1800 });
  await expect(article.getByLabel("下", { exact: true })).toHaveValue("5");
  await article.evaluate((el) => {
    const [older] = JSON.parse(el.dataset.genuiChoices);
    el.dataset.genuiChoices = JSON.stringify([older]);
  });
  await expect(article.locator(".gu-sent")).toHaveText(["已选：选择 3"]);
  await expect(top).toHaveValue("3");
  await article.evaluate((el) => delete el.dataset.genuiChoices);
  await expect(article.locator(".gu-sent")).toHaveCount(0);
  await expect(article.getByRole("button", { name: "选择 3" })).toHaveCount(2);
  expect(await page.evaluate(() => window.sent.length)).toBe(1);
});

test("settling a stopped, failed or multi-step Queen turn keeps its actions attached to their original answer", async ({
  page
}) => {
  let open = true;
  const render = createTurnView({
    isHistoryOpen: () => open,
    isActivityOpen: () => false,
    isErrorOpen: () => false,
    canRetry: () => false,
    jobsOf: () => ""
  });
  const card = fence({
    state: { rate: 3 },
    body: [
      { type: "slider", min: 1, max: 9, step: 1, bind: "rate", label: "数值" },
      { type: "button", label: "决定", send: "我选 {{rate}}" }
    ]
  });
  function message(text, tool = false) {
    const content = [{ type: "text", text }];
    if (tool) content.push({ type: "toolCall", name: "read", id: "read-1", arguments: { path: "a" } });
    return [
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: { role: "assistant", content, stopReason: tool ? "toolUse" : "stop" } },
      { type: "turn_end" }
    ];
  }
  const root = page.locator("#examples");
  for (const state of ["stopped", "failed", "history", "split"]) {
    const turn = {
      id: state,
      message: { text: "试算", from: "owner", via: "client" },
      settled: false,
      errors: [],
      events: message(card, state === "history" || state === "split")
    };
    const paint = () => page.evaluate((html) => window.showTurn(html), render(turn, true));
    if (state === "split") {
      // A single message can also place equal blocks on both sides of a tool.
      turn.events[2].message.content.push({ type: "text", text: card });
      await paint();
      const cards = root.locator("[data-genui]");
      await expect(cards).toHaveCount(2);
      await cards.last().getByRole("button", { name: "决定" }).click();
      turn.choices = [await page.evaluate(() => window.sent.at(-1).choice)];
      for (const settled of [false, true]) {
        turn.settled = settled;
        await paint();
        await expect(cards.last().locator(".gu-sent")).toHaveCount(1);
        await expect(cards.first().getByRole("button", { name: "决定" })).toBeEnabled();
      }
      continue;
    }
    await paint();
    await root.getByRole("slider").press("ArrowRight");
    await root.getByRole("button", { name: "决定" }).click();
    const receipt = await page.evaluate(() => window.sent.at(-1).choice);
    expect(receipt).toMatchObject({ turnId: state, values: { rate: 4 } });
    turn.choices = [receipt];
    if (state === "history") {
      // A different assistant message in the same turn repeats the exact same UI.
      turn.events.push(
        { type: "tool_execution_end", toolName: "read", toolCallId: "read-1", result: { content: [] } },
        ...message(card)
      );
      await paint();
      await expect(root.locator(".gu-sent")).toHaveCount(1);
      await expect(root.getByRole("button", { name: "决定" })).toHaveCount(1);
    }
    turn.stopped = state === "stopped";
    turn.errors = state === "failed" ? ["connection lost"] : [];
    turn.settled = true;
    await paint();
    const previous = state === "history" ? root.locator(".execution-history") : root;
    await expect(previous.locator(".gu-sent")).toHaveCount(1);
    await expect(previous.getByRole("slider")).toHaveValue("4");
    await expect(previous.getByRole("button", { name: "决定" })).toHaveCount(0);
    if (state === "history") {
      open = false;
      await paint();
      await expect(root.locator(".execution-history .gu-root")).toHaveCount(0);
      const final = root.locator('[data-answer-kind="final"]');
      await final.getByRole("button", { name: "决定" }).click();
      const second = await page.evaluate(() => window.sent.at(-1).choice);
      expect(second.turnId).toBe(turn.id);
      expect(second.block).not.toBe(receipt.block);
      turn.choices.push(second);
      open = true;
      await paint();
      await expect(root.locator(".gu-sent")).toHaveCount(2);
    }
    // Reopening history must work without the in-memory canvas.
    await page.evaluate(() => window.showTurn(""));
    await expect(root.locator(".gu-root")).toHaveCount(0);
    await paint();
    await expect(previous.locator(".gu-sent")).toHaveCount(1);
    await expect(previous.getByRole("slider")).toHaveValue("4");
  }
  expect(await page.evaluate(() => window.sent.length)).toBe(5);
});

test("a choice arriving before a focused field keeps the caret on the same field", async ({ page }) => {
  for (const after of [
    { type: "slider", label: "数量", bind: "n", min: 1, max: 9, step: 1 },
    { type: "input", label: "另一项", bind: "more" },
    null
  ]) {
    const root = page.locator("#examples");
    await show(
      page,
      fence({
        state: { n: 5, notes: "", more: "" },
        body: [
          { type: "button", label: "选择", send: "决定" },
          { type: "input", label: "备注", bind: "notes" },
          ...(after ? [after] : [])
        ]
      })
    );
    await expect(root.getByRole("button", { name: "选择" })).toBeEnabled();
    const input = root.getByLabel("备注");
    await input.fill("保持位置");
    await input.press("ArrowLeft");
    await expect(input).toHaveValue("保持位置");
    await root.locator("article").evaluate((el) => {
      const block = el.querySelector("[data-genui]").dataset.genui + ".0";
      el.dataset.genuiChoices = JSON.stringify([
        { block, path: "body[0]", group: "body[0]", caption: "选择", values: {} }
      ]);
    });
    await expect(root.locator(".gu-sent")).toHaveCount(1);
    await expect(input).toBeFocused();
    await page.keyboard.type("!");
    await expect(input).toHaveValue("保持位!置");
    await expect(root.locator(".gu-fallback")).toHaveCount(0);
  }
});

test("queued JSX clicks never run the next screen's handler or break a finished example", async ({
  page
}) => {
  const root = page.locator("#examples");
  for (const next of ["<p>已打开</p>", "<button onClick={()=>setN(2)}>确认</button>"]) {
    await show(
      page,
      jsx(
        "const [n,setN]=useState(0);return n===0?<button onClick={()=>setN(1)}>打开</button>:n===1?" +
          next +
          ":<p>已确认</p>"
      )
    );
    const open = root.getByRole("button", { name: "打开" });
    await open.evaluate((button) => {
      button.click();
      button.click();
    });
    if (next.startsWith("<button")) {
      const confirm = root.getByRole("button", { name: "确认" });
      await expect(confirm).toBeVisible();
      await confirm.click();
      await expect(root.locator(".gu-sandbox p")).toHaveText("已确认");
    } else {
      await expect(root.locator(".gu-sandbox p")).toHaveText("已打开");
      await expect.poll(() => page.workers().filter((w) => w.url().includes("queen-jsx")).length).toBe(0);
      await expect(root.locator(".gu-sandbox p")).toHaveText("已打开");
    }
    await expect(root.locator(".gu-fallback")).toHaveCount(0);
  }
});

test("a reused JSX slot drops stale actions but keeps clicks on a counter", async ({ page }) => {
  const root = page.locator("#examples .gu-sandbox");
  for (const [button, expected] of [
    ["<button onClick={n ? () => set(2) : () => set(1)}>操作</button>", 1],
    ["<button key={n} onClick={()=>set(n+1)}>下一项</button>", 1],
    ['<button onClick={()=>set(n+1)}><span>{n?"确认":"打开"}</span></button>', 1],
    ["<button onClick={()=>set(n+1)}>{String(n)}</button>", 2]
  ]) {
    await show(
      page,
      jsx(
        "const [n,set]=useState(0);return <section>" +
          button +
          "<button onClick={()=>set(n+10)}>结束</button><p>值 {n}</p></section>"
      )
    );
    await expect(root.locator("p")).toHaveText("值 0");
    await root
      .getByRole("button")
      .first()
      .evaluate((node) => {
        node.click();
        node.click();
      });
    // The next deliberate click acts as a barrier for the two queued clicks.
    await root.getByRole("button", { name: "结束" }).click();
    await expect(root.locator("p")).toHaveText("值 " + (expected + 10));
    await show(page);
  }
});

test("draft input survives a late share declaration and stays linked", async ({ page }) => {
  const state = { note: "默认" };
  const body = [{ type: "input", label: "编辑", bind: "note" }];
  const share = ["note"];
  const other = fence({ state, share, body: [{ type: "input", label: "同步", bind: "note" }] });
  const root = page.locator("#examples");
  for (const spec of [
    { state, body, share },
    { state, share, body }
  ]) {
    const json = JSON.stringify(spec);
    await show(page, "\x60\x60\x60ui\n" + json.slice(0, json.indexOf("}]") + 1));
    const field = root.getByLabel("编辑");
    await expect(field).toHaveValue("默认");
    await field.fill("用户更改");
    await show(page, fence(spec) + other);
    await expect(root.getByLabel("同步")).toHaveValue("用户更改");
    await expect(field).toHaveValue("用户更改");
    await root.getByLabel("同步").fill("更新");
    await expect(field).toHaveValue("更新");
    await show(page);
    await expect(root.locator(".gu-root")).toHaveCount(0);
  }
});

test("a late share respects the most recent edit on either card", async ({ page }) => {
  const state = { note: "默认" };
  const share = ["note"];
  const input = (label) => ({ type: "input", label, bind: "note" });
  const earlier = fence({ state, share, body: [input("之前")] });
  const current = { state, body: [input("当前")], share };
  const partial = "\x60\x60\x60ui\n" + JSON.stringify(current).split('],"share"')[0];
  const root = page.locator("#examples");
  const first = root.getByLabel("之前"),
    second = root.getByLabel("当前");
  for (const expected of ["草稿", "之前的值", "再次编辑"]) {
    await show(page, earlier + partial);
    await first.fill("之前的值");
    if (expected !== "之前的值") await second.fill("草稿");
    if (expected === "再次编辑") await first.fill("再次编辑");
    await show(page, earlier + fence(current));
    await expect(root.locator('[data-genui-kind="draft"]')).toHaveCount(0);
    await expect(first).toHaveValue(expected);
    await expect(second).toHaveValue(expected);
    await show(page);
  }
});

test("a sent choice stays inside its own tab", async ({ page }) => {
  await show(
    page,
    fence({
      body: [
        {
          type: "tabs",
          tabs: [
            { label: "方案", children: [{ type: "button", label: "采用", send: "采用" }] },
            { label: "明细", children: [{ type: "text", text: "详情" }] }
          ]
        }
      ]
    })
  );
  const root = page.locator("#examples");
  await root.getByRole("button", { name: "采用" }).click();
  const sent = root.locator(".gu-sent");
  await expect(sent).toBeVisible();
  await root.getByRole("tab", { name: "明细" }).click();
  await expect(root.getByRole("tabpanel")).toHaveText("详情");
  await expect(sent).toBeHidden();
  await root.getByRole("tab", { name: "方案" }).click();
  await expect(root.getByRole("tabpanel")).toHaveText("已选：采用");
});

test("JSX accepts labelled SVG actions with keyboard and pointer", async ({ page }) => {
  const root = page.locator("#examples");
  for (const attr of ["label", "aria-label"]) {
    await show(
      page,
      jsx(
        'const [n,set]=useState(0);return <section><p>次数 {n}</p><svg viewBox="0 0 200 50" ' +
          attr +
          '="图形"><circle cx={40} cy={25} r={18} ' +
          attr +
          '="加一" onClick={()=>set(n+1)}/></svg></section>'
      )
    );
    const control = root.getByRole("button", { name: "加一" });
    await control.click();
    await expect(root.locator(".gu-sandbox p")).toHaveText("次数 1");
    await control.press("Enter");
    await expect(root.locator(".gu-sandbox p")).toHaveText("次数 2");
    await control.press("Space");
    await expect(root.locator(".gu-sandbox p")).toHaveText("次数 3");
    await show(page, "");
  }
});

test("JSX keeps rapid edits for an unchanged control and uses the last visibility entry", async ({
  page
}) => {
  await page.evaluate(() => {
    const Observer = window.IntersectionObserver;
    window.IntersectionObserver = class extends Observer {
      constructor(cb, opts) {
        super((entries, self) => {
          const target = entries.at(-1).target;
          if (!target.matches("#examples [data-genui-canvas]")) return cb(entries, self);
          window.intersect = (...values) =>
            cb(
              values.map((isIntersecting) => ({ target, isIntersecting })),
              self
            );
          window.intersect(false, true);
        }, opts);
      }
    };
  });
  const root = page.locator("#examples .gu-sandbox");
  await show(page, jsx(simulation));
  const button = root.getByRole("button", { name: "增加" });
  await button.evaluate((node) => {
    node.click();
    node.click();
    node.click();
  });
  await expect(root.locator("h3")).toHaveText("6 个点");
  await root.getByRole("slider").evaluate((node) => {
    for (let i = 1; i <= 9; i++) {
      node.value = String(i);
      node.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await expect(root.locator("h3")).toHaveText("9 个点");
  await page.evaluate(() => window.intersect(true, false));
  await expect.poll(() => page.workers().filter((w) => w.url().includes("queen-jsx")).length).toBe(0);
  await page.evaluate(() => window.intersect(false, true));
  await button.click();
  await expect(root.locator("h3")).toHaveText("10 个点");
});

test("a lost queued receipt reopens only its own controls and a kept one survives reconnect", async ({
  page
}) => {
  const spec = {
    state: { n: 2, note: "" },
    body: [
      { type: "slider", bind: "n", label: "数量", min: 1, max: 6, step: 1 },
      { type: "button", label: "确定 {{n}}", send: "提交 {{n}}" },
      { type: "input", bind: "note", label: "草稿" }
    ]
  };
  await show(page, fence(spec));
  const article = page.locator("#examples article");
  const field = article.getByLabel("草稿");
  const chip = article.locator(".gu-sent");
  const button = article.getByRole("button", { name: "确定 4" });
  const receipt = await article.locator("[data-genui]").evaluate((node) => ({
    turnId: "turn0",
    block: node.dataset.genui + ".0",
    path: "body[1]",
    group: "body[1]",
    caption: "确定 4",
    values: { n: 4 }
  }));
  const snapshot = (choices) =>
    article.evaluate((node, items) => {
      if (items) node.dataset.genuiChoices = JSON.stringify(items);
      else delete node.dataset.genuiChoices;
    }, choices);
  await field.fill("仅保留在本机");
  await snapshot([{ ...receipt, pending: true }]);
  await expect(chip).toHaveText("排队中：确定 4");
  await expect(button).toHaveCount(0);
  await snapshot(null);
  await expect(button).toBeEnabled();
  await expect(field).toHaveValue("仅保留在本机");
  await snapshot([{ ...receipt, pending: true }]);
  await expect(chip).toHaveText("排队中：确定 4");
  // A later, unsent experiment stays local when the queue drains.
  await article.getByRole("slider").press("ArrowRight");
  await expect(article.getByRole("slider")).toHaveValue("5");
  await snapshot([receipt]);
  await expect(chip).toHaveText("已选：确定 4");
  await expect(article.getByRole("slider")).toHaveValue("5");
  await expect(field).toHaveValue("仅保留在本机");
  await openExamples(page);
  await show(page, fence(spec));
  await snapshot([receipt]);
  await expect(chip).toHaveText("已选：确定 4");
  await expect(article.getByRole("slider")).toHaveValue("4");
  await expect(field).toHaveValue("");
  expect(await page.evaluate(() => window.sent)).toEqual([]);
});
