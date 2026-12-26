import { fixtureRequest, test, expect } from "./renderer-test.js";
import { renderedFonts } from "./font-helper.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

const taskId = "polish_task";

async function seedConversation(page, dashboard, reply) {
  await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
    data: { taskId, goal: "打磨回归会话" }
  });
  const detail = await (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks/${taskId}`)).json();
  await page.route(`**/api/tasks/${taskId}`, (route) =>
    route.fulfill({
      json: {
        ...detail,
        task: {
          ...detail.task,
          status: "completed",
          completion: { policy: "natural", signal: "natural_stop" }
        },
        runtime: { active: false },
        messages: [
          { role: "user", content: "说明结果", timestamp: 1 },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "先看看目录" },
              { type: "toolCall", id: "t1", name: "bash", arguments: { command: "cd src && ls" } }
            ],
            timestamp: 2,
            stopReason: "toolUse"
          },
          {
            role: "toolResult",
            toolCallId: "t1",
            toolName: "bash",
            content: [{ type: "text", text: "app.js" }],
            timestamp: 3
          },
          {
            role: "assistant",
            content:
              reply ?? "可以选中并复制的正文 `code`。\n\n第二段正文。\n\n## 小结\n\n```js\nconst a = 1;\n```",
            timestamp: 4,
            stopReason: "stop"
          }
        ]
      }
    })
  );
}

function characterWidthsInEm(element) {
  const range = document.createRange();
  const em = Number.parseFloat(getComputedStyle(element).fontSize);
  return Array.from(element.textContent, (_, i) => {
    range.setStart(element.firstChild, i);
    range.setEnd(element.firstChild, i + 1);
    return range.getBoundingClientRect().width / em;
  });
}

test("local reading and code fonts preserve Chinese columns and verbatim copy", async ({ page, context }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const summary = "结果：已完成 12 项检查。\n下一步：核对文件。";
    const markers = "⓪①②⑨⑩⑳㉑㉟㊱㊿㊀";
    const reply = [
      "Formicand 正文",
      markers,
      "**⑩㊿**",
      "```text\n" + summary + "\n```",
      "```text\niW10中日\n```"
    ];
    await seedConversation(page, dashboard, reply.join("\n\n"));
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    const body = '[data-answer-kind="final"] .markdown-body';
    const blocks = page.locator(body).locator(".code-block");
    await expect(blocks).toHaveCount(2);
    expect(await renderedFonts(page, `${body} p`)).toEqual(
      expect.arrayContaining(["FormicandText-Regular", "FormicandHanSC-Regular"])
    );
    // Single-digit markers used to take up 1.39 em and ⑩ switched to a system font.
    const markerWidths = await page
      .locator(body)
      .getByText(markers, { exact: true })
      .evaluate(characterWidthsInEm);
    for (const width of markerWidths) expect(width).toBeCloseTo(1, 2);
    expect(await renderedFonts(page, `${body} strong`)).toEqual(
      expect.arrayContaining(["FormicandText-SemiBold", "FormicandHanSC-SemiBold"])
    );
    expect(await renderedFonts(page, `${body} figure:last-child code`)).toEqual(
      expect.arrayContaining(["FormicandMono-Regular", "FormicandHanSC-Regular"])
    );
    const widths = await blocks.last().locator("code").evaluate(characterWidthsInEm);
    for (const width of widths.slice(0, 4)) expect(width).toBeCloseTo(widths[4] / 2, 2);
    expect(widths[5]).toBeCloseTo(widths[4], 2);
    const prose = blocks.first();
    await expect(prose.locator("code")).toHaveCSS("font-family", /Formicand Text/);
    await expect(prose.locator("pre")).toHaveCSS("white-space", "pre-wrap");
    await prose.locator("[data-code-wrap]").click();
    await expect(prose.locator("pre")).toHaveCSS("white-space", "pre");
    await prose.locator("[data-code-copy]").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(summary);
  } finally {
    await dashboard.stop();
  }
});

test("mixed prose keeps inline references together and standalone files in rows", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const reply = [
      "查看这次修改的具体位置（[entry.ts](src/entry.ts:12)）。",
      "",
      "- 读取 `task_id`",
      "- 核对（[an-extra-long-source-file-name-for-a-narrow-column.ts](src/long.ts:218)）。",
      "",
      "[entry.ts](src/entry.ts)",
      "[test.ts](src/test.ts)",
      "",
      "另附说明",
      "",
      "[说明](docs/readme.md)"
    ];
    await seedConversation(page, dashboard, reply.join("\n"));
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    const body = page.locator('[data-answer-kind="final"] .markdown-body');
    const opening = body.locator("p").first();
    await expect(opening).toHaveCSS("line-height", "26px");
    await expect(body.locator("li code")).toHaveCSS("font-family", /Formicand Text/);
    const grouped = body.locator('[data-file-ref="src/test.ts"]');
    const single = body.locator('[data-file-ref="docs/readme.md"]');
    await expect(grouped.locator(".file-icon")).toBeVisible();
    await expect(single.locator(".file-icon")).toBeVisible();
    await expect(single.locator(".file-chip-out")).toBeVisible();
    await expect(body.locator("[data-all-files]")).toHaveCount(1);
    const dimensions = (file) =>
      file.evaluate((row) => [
        row.offsetWidth,
        row.offsetHeight,
        row.querySelector(".file-icon").getBoundingClientRect().width
      ]);
    expect(await dimensions(single)).toEqual(await dimensions(grouped));
    const inline = opening.getByRole("button", { name: "entry.ts L12" });
    await expect(inline.locator(".file-icon")).toBeVisible();
    await expect(inline).toHaveAttribute("title", "打开 src/entry.ts:12");
    await expect(inline.locator(".file-chip-name")).toHaveCSS("text-decoration-line", "none");
    await expect(inline.locator(".file-chip-line")).toHaveText("L12");

    const geometry = await body.evaluate(async (root) => {
      await document.fonts.ready;
      // The text before the opening parenthesis fits. The filename needs a new line.
      root.style.width = "224px";
      const paragraph = root.querySelector("p");
      const range = document.createRange();
      const [first, second] = root.querySelectorAll("li");
      const lines = [];
      const top = paragraph.getBoundingClientRect().top;
      const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        for (let index = 0; index < node.length; index++) {
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          const rect = range.getBoundingClientRect();
          const line = Math.floor((rect.top + rect.height / 2 - top) / 26);
          lines[line] = (lines[line] ?? "") + node.data[index];
        }
      }
      return {
        lines,
        longFileLines: second.getBoundingClientRect().height / 26,
        gap: second.getBoundingClientRect().top - first.getBoundingClientRect().bottom,
        overflow: root.scrollWidth - root.clientWidth
      };
    });
    expect(geometry).toEqual({
      lines: ["查看这次修改的具体位置", "（entry.tsL12）。"],
      longFileLines: 2,
      gap: 10,
      overflow: 0
    });
    await expect(body.locator("li .file-chip-line")).toBeInViewport();
  } finally {
    await dashboard.stop();
  }
});

test("in the dark theme site icons get light only where they would be lost", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  const svg = (body, size = 32) =>
    `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">${body}</svg>`)}`;
  const star = '<path fill="#d97757" d="M16 5l3 8 8 3-8 3-3 8-3-8-8-3 8-3z"/>';
  const icons = {
    tile: [svg(`<rect width="32" height="32" rx="8" fill="#30302e"/>${star}`), "none"],
    inset: [svg(`<rect x="3" y="3" width="26" height="26" rx="6" fill="#111"/>${star}`), "none"],
    colour: [svg(star), "none"],
    disc: [svg('<circle cx="16" cy="16" r="16"/><path fill="#fff" d="M16 8l8 14H8z"/>'), "none"],
    ring: [svg('<circle cx="16" cy="16" r="14" fill="none" stroke="#000" stroke-width="4"/>'), "plate"],
    mark: [svg('<circle cx="16" cy="16" r="15" fill="#24292f"/>'), "plate"],
    bar: [svg('<rect x="12" y="2" width="8" height="28" fill="#000"/>'), "plate"],
    // A dark disc with its drawing cut out down to the edge, like GitHub's.
    cutout: [
      svg('<path fill="#24292f" d="M16 0a16 16 0 0 0-4 31.5V25a9 9 0 1 1 8 0v6.5A16 16 0 0 0 16 0z"/>'),
      "holes"
    ],
    // Shown as on a light page, so it needs the plate however bright its dark version is.
    adaptive: [
      svg(
        '<style>path{fill:#000}@media(prefers-color-scheme:dark){path{fill:#fff}}</style><path d="M16 3l13 26H3z"/>'
      ),
      "plate"
    ]
  };
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "dark"));
    await page.route("**/api/link-preview**", (route) => {
      const url = new URL(route.request().url()).searchParams.get("url");
      const [icon] = icons[new URL(url).hostname.split(".")[0]];
      return route.fulfill({ json: { url, icon, title: "" } });
    });
    const links = Object.keys(icons).map((name) => `[${name}](https://${name}.example/page)`);
    await seedConversation(page, dashboard, `见 ${links.join("、")}。`);
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    const body = page.locator('[data-answer-kind="final"] .markdown-body');
    await expect(body.locator(".link-chip-favicon")).toHaveCount(links.length);
    const lights = () =>
      body.locator(".link-chip").evaluateAll((chips) =>
        Object.fromEntries(
          chips.map((chip) => {
            const style = getComputedStyle(chip.querySelector("img"));
            const plate = style.backgroundColor === "rgba(0, 0, 0, 0)" ? "none" : "plate";
            const light = style.backgroundImage.startsWith("radial-gradient") ? "holes" : plate;
            return [new URL(chip.href).hostname.split(".")[0], light];
          })
        )
      );
    const expected = Object.fromEntries(Object.entries(icons).map(([name, [, light]]) => [name, light]));
    expect(await lights()).toEqual(expected);
    // Drawn again from what was read before.
    await page.locator("#new-conversation").click();
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    await expect(body.locator(".link-chip-favicon")).toHaveCount(links.length);
    expect(await lights()).toEqual(expected);
  } finally {
    await dashboard.stop();
  }
});

test("inline web sources stay compact as icons arrive and disclose their host without reflow", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  const release = Promise.withResolvers();
  try {
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "dark"));
    const site = "https://source.example";
    const first = `[1.8 发布说明](${site}/one)`;
    const second = `[1.9 发布说明](${site}/two)`;
    const long = "[文档](https://a-long-host-name-for-narrow-columns.docs.example/guide)";
    await page.route("**/api/link-preview**", async (route) => {
      await release.promise;
      const url = new URL(route.request().url()).searchParams.get("url");
      const mark =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6"/></svg>';
      const icon = url.startsWith(site) ? `data:image/svg+xml,${encodeURIComponent(mark)}` : "";
      await route.fulfill({ json: { url, icon, title: "来自预览的标题" } });
    });
    await seedConversation(
      page,
      dashboard,
      `版本 ${first} · ${second}。\n\n${long}\n\n另见\n\n${first}\n${second}`
    );
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    const body = page.locator('[data-answer-kind="final"] .markdown-body');
    const paragraph = body.locator("p").first();
    const links = paragraph.getByRole("link");
    await expect(links).toHaveCount(2);
    await body.evaluate(async (root) => {
      root.style.width = "320px";
      await document.fonts.ready;
    });
    const link = links.first();
    const host = link.locator(".link-chip-host");
    await expect(host).toBeHidden();
    const before = await link.boundingBox();
    release.resolve();
    const image = link.locator("img");
    await expect.poll(() => image.evaluate((node) => node.naturalWidth)).toBeGreaterThan(0);
    await expect(image).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(link).toHaveAttribute("title", `${site}/one`);
    await expect(link).toHaveAttribute("href", `${site}/one`);
    await expect(link.locator(".link-chip-title")).toHaveText("1.8 发布说明");
    await expect(paragraph).toHaveCSS("height", "26px");
    await link.hover();
    await expect(host).toBeInViewport({ ratio: 1 });
    await expect(host).toHaveText("source.example");
    expect(await link.boundingBox()).toEqual(before);
    await page.mouse.move(0, 0);
    await link.focus();
    await page.keyboard.press("Tab");
    await expect(links.last()).toBeFocused();
    await expect(links.last().locator(".link-chip-host")).toBeInViewport({ ratio: 1 });
    await expect(body.locator(".standalone-reference .link-chip-globe")).toBeVisible();
    await expect(body.locator(".reference-list .link-chip-host").first()).toBeVisible();
    // Make room for the first label but not its separator. The two should
    // move down together instead of leaving a middle dot at the next line's start.
    const separatorOffset = await paragraph.evaluate((node) => {
      const anchor = node.querySelector("a");
      node.style.width = `${Math.ceil(anchor.getBoundingClientRect().right - node.getBoundingClientRect().left)}px`;
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const index = walker.currentNode.data.indexOf("·");
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(walker.currentNode, index);
        range.setEnd(walker.currentNode, index + 1);
        return Math.abs(range.getBoundingClientRect().top - anchor.getBoundingClientRect().top);
      }
      throw new Error("The separator was lost");
    });
    expect(separatorOffset).toBeLessThan(6);
    await paragraph.evaluate((node) => node.style.removeProperty("width"));
    await body.evaluate((root) => (root.style.width = "200px"));
    await expect(paragraph).toHaveCSS("height", "52px");
    expect(await body.evaluate((root) => root.scrollWidth - root.clientWidth)).toBe(0);
  } finally {
    release.resolve();
    await dashboard.stop();
  }
});

test("desktop chrome keeps a top drag band while pane content stays selectable", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await seedConversation(page, dashboard);
    await page.goto(dashboard.base);
    // The preload script sets this flag in the native host; the browser stands in for it.
    await page.evaluate(() => {
      document.documentElement.dataset.desktopPlatform = "darwin";
      document.documentElement.dataset.titleBar = "inset";
    });
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    const final = page.locator('[data-answer-kind="final"]');
    await expect(final).toContainText("可以选中并复制的正文");

    // Chromium outside Electron does not compute -webkit-app-region; the
    // desktop titlebar spec checks the regions in the native host.
    expect(await page.locator("#work-entry").evaluate((node) => getComputedStyle(node).userSelect)).toBe(
      "text"
    );
    const band = await page.locator("#app-titlebar").boundingBox();
    const main = await page.locator("#work-entry").boundingBox();
    expect(band).toMatchObject({ x: 0, y: 0, height: 44 });
    expect(band.y + band.height).toBeLessThanOrEqual(main.y);
    expect(await page.locator(".titlebar-lead").evaluate((node) => getComputedStyle(node).paddingLeft)).toBe(
      "84px"
    );

    // Dragging across the answer selects its text.
    const paragraph = final.locator(".markdown-body p").first();
    const box = await paragraph.boundingBox();
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    expect(await page.evaluate(() => getSelection().toString())).toContain("可以选中");
  } finally {
    await dashboard.stop();
  }
});

test("the composer accepts typing only after the first draft restore", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    // Hold the draft lease: restoring the leased draft writes the input, so
    // the composer must refuse typing until that restore has happened.
    await page.addInitScript(() => {
      const request = navigator.locks.request.bind(navigator.locks);
      const gate = new Promise((resolve) => (window.releaseDraftLease = resolve));
      navigator.locks.request = (...args) => gate.then(() => request(...args));
    });
    await page.goto(dashboard.base);
    const input = page.locator("#composer-input");
    await expect(input).toHaveAttribute("aria-busy", "true");
    await expect(input).not.toBeEditable();
    await page.evaluate(() => window.releaseDraftLease());
    await expect(input).toBeEditable();
    await expect(input).not.toHaveAttribute("aria-busy");
    // Typing while the backend still loads survives the rest of startup.
    await input.fill("就绪后输入的文字");
    await expect(page.locator("#entry-work")).toBeVisible();
    await page.waitForTimeout(500);
    await expect(input).toHaveValue("就绪后输入的文字");
  } finally {
    await dashboard.stop();
  }
});

/** Text below the WCAG AA ratio for its size, skipping disabled and inert previews. */
const lowContrastText = () => {
  const parse = (value) => {
    const match = value.match(/rgba?\(([^)]+)\)/);
    if (!match) return null;
    const parts = match[1]
      .split(/[ ,/]+/)
      .filter(Boolean)
      .map(Number);
    return [parts[0], parts[1], parts[2], parts[3] ?? 1];
  };
  const luminance = (rgb) =>
    rgb
      .slice(0, 3)
      .map((value) => {
        const channel = value / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      })
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  const over = (top, base) =>
    top.slice(0, 3).map((value, index) => value * top[3] + base[index] * (1 - top[3]));
  const pageBase = document.documentElement.dataset.theme === "light" ? [241, 241, 239] : [16, 17, 19];
  const background = (element) => {
    const layers = [];
    for (let node = element; node; node = node.parentElement) {
      const color = parse(getComputedStyle(node).backgroundColor);
      if (color && color[3] > 0) {
        layers.push(color);
        if (color[3] >= 1) break;
      }
    }
    return layers.reduceRight((base, layer) => over(layer, base), pageBase);
  };
  const failures = [];
  const seen = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const element = walker.currentNode.parentElement;
    if (!walker.currentNode.textContent.trim() || seen.has(element)) continue;
    seen.add(element);
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    if (element.closest("[disabled], [aria-disabled='true'], [inert], .settings-group.is-placeholder, svg"))
      continue;
    const style = getComputedStyle(element);
    let opacity = 1;
    for (let node = element; node; node = node.parentElement)
      opacity *= Number(getComputedStyle(node).opacity);
    if (opacity < 0.75) continue;
    const back = background(element);
    const text = parse(style.color);
    const fore = over([text[0], text[1], text[2], text[3] * opacity], back);
    const [high, low] = [luminance(fore), luminance(back)].sort((a, b) => b - a);
    const ratio = (high + 0.05) / (low + 0.05);
    const size = parseFloat(style.fontSize);
    const required = size >= 24 || (Number(style.fontWeight) >= 700 && size >= 18.66) ? 3 : 4.5;
    if (ratio < required)
      failures.push(`${ratio.toFixed(2)} ${walker.currentNode.textContent.trim().slice(0, 24)}`);
  }
  return failures;
};

for (const theme of ["dark", "light"]) {
  test(`text keeps AA contrast in the ${theme} theme`, async ({ page }) => {
    const dashboard = await startConfiguredDashboard();
    try {
      await seedConversation(page, dashboard);
      await page.goto(dashboard.base);
      // The main and requirement panels sit 6 px apart; the window edge keeps 10 px (#23).
      await page.getByRole("button", { name: "切换任务面板" }).click();
      const side = page.locator("#agent-pane");
      await expect(side).toBeVisible();
      await expect
        .poll(async () => {
          const [left, right] = [await page.locator("#work-entry").boundingBox(), await side.boundingBox()];
          return [Math.round(right.x - (left.x + left.width)), Math.round(1440 - (right.x + right.width))];
        })
        .toEqual([6, 10]);
      await page.getByRole("button", { name: "切换任务面板" }).click();

      await page.getByRole("button", { name: "设置", exact: true }).first().click();
      await page.getByRole("radio", { name: theme === "dark" ? "深色" : "浅色", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      expect(await page.evaluate(lowContrastText), "settings").toEqual([]);
      await page.locator("#settings-back").click();
      await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
      await expect(page.locator('[data-answer-kind="final"]')).toContainText("可以选中");
      expect(await page.evaluate(lowContrastText), "conversation").toEqual([]);
      await page.locator("#entry-observe").click();
      await expect(page.locator("#observe-entry, [data-entry-panel='observe']").first()).toBeVisible();
      expect(await page.evaluate(lowContrastText), "observe").toEqual([]);
    } finally {
      await dashboard.stop();
    }
  });
}

test("the main panel edge resizes the sidebar without a dividing line, and settings share the inset panel", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(dashboard.base);
    const main = await page.locator("#work-entry").boundingBox();
    expect(Math.round(1440 - (main.x + main.width))).toBe(10);
    const divider = page.locator("#sidebar-divider");
    expect(await divider.evaluate((node) => getComputedStyle(node, "::after").opacity)).toBe("0");
    const handle = await divider.boundingBox();
    expect(handle.x + handle.width).toBeGreaterThan(main.x);
    expect(handle.x).toBeLessThan(main.x);

    const before = (await page.locator("#conversation-sidebar").boundingBox()).width;
    await page.mouse.move(main.x + 1, main.y + 300);
    await page.mouse.down();
    await page.mouse.move(main.x + 61, main.y + 300, { steps: 6 });
    // No line appears while dragging either (#20); keyboard focus still shows one.
    await expect(divider).toHaveClass(/is-dragging/);
    expect(await divider.evaluate((node) => getComputedStyle(node, "::after").opacity)).toBe("0");
    await page.mouse.up();
    const after = (await page.locator("#conversation-sidebar").boundingBox()).width;
    expect(Math.round(after - before)).toBe(60);

    await page.getByRole("button", { name: "设置", exact: true }).first().click();
    const settings = await page.locator(".settings-content").boundingBox();
    expect(Math.round(1440 - (settings.x + settings.width))).toBe(10);
    await expect(page.locator(".settings-content")).toHaveCSS("border-radius", "16px");
  } finally {
    await dashboard.stop();
  }
});

test("conversation rows, inline code references and steps keep their geometry on hover", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await seedConversation(
      page,
      dashboard,
      "在 [week.test.js:12](test/week.test.js#L12) 里看测试。\n\n第二段正文。"
    );
    await page.goto(dashboard.base);
    const row = page.locator(`.conversation-item[data-task="${taskId}"]`);
    await row.click();
    const final = page.locator('[data-answer-kind="final"]');
    await expect(final).toContainText("第二段正文");

    // The byline separates the collapsed history and the text without moving the paragraph rhythm.
    const gaps = await page.locator("#conversation").evaluate((root) => {
      const header = root.querySelector(".execution-history > summary").getBoundingClientRect();
      const author = root.querySelector('[data-answer-kind="final"] .reply-author').getBoundingClientRect();
      const [first, second] = root.querySelectorAll('[data-answer-kind="final"] .markdown-body p');
      return {
        header: Math.round(author.top - header.bottom),
        beforeText: Math.round(first.getBoundingClientRect().top - author.bottom),
        paragraph: Math.round(second.getBoundingClientRect().top - first.getBoundingClientRect().bottom)
      };
    });
    expect(gaps).toEqual({ header: 16, beforeText: 10, paragraph: 16 });

    const citation = final.getByRole("button", { name: "week.test.js L12" });
    const bounds = await citation.boundingBox();
    const fill = await citation.evaluate((node) => getComputedStyle(node).backgroundColor);
    await citation.hover();
    await expect(citation).not.toHaveCSS("background-color", fill);
    expect(await citation.boundingBox()).toEqual(bounds);
    expect((await final.locator("p").first().boundingBox()).height).toBe(26);

    // A hovered step only changes colour.
    await page.locator(".execution-history > summary").click();
    await page.locator(".process-segment > summary").click();
    const step = page.locator(".tool-step .activity-step-head").first();
    await expect(step).toBeVisible();
    await page.mouse.move(0, 0);
    const resting = await step.boundingBox();
    await step.hover();
    await page.waitForTimeout(300);
    expect(await step.boundingBox()).toEqual(resting);

    // Hover quick actions sit on the row without their own fill or a light fade mask.
    await row.hover();
    const quick = page.locator(`.conversation-row:has([data-task="${taskId}"]) .conversation-quick`);
    await expect(quick).toHaveCSS("opacity", "1");
    expect(
      await quick
        .locator("button")
        .first()
        .evaluate((node) => getComputedStyle(node).backgroundColor)
    ).toBe("rgba(0, 0, 0, 0)");
  } finally {
    await dashboard.stop();
  }
});
