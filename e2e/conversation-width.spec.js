import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

// Include real scrollbar gutters when a short conversation grows beyond the viewport.
test.use({
  launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"], args: ["--disable-features=OverlayScrollbar"] }
});

async function seed(page, dashboard, { failed = false, archive = false } = {}) {
  const taskId = "reading-width";
  await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, { data: { taskId, goal: "阅读列验收" } });
  const user = { role: "user", timestamp: 1, content: "请核对这份合成报告。" };
  if (archive) {
    const file = {
      uploadId: "upload-11111111-1111-1111-1111-111111111111",
      name: "skills-1208.zip",
      size: 108544,
      kind: "archive",
      mimeType: "application/zip"
    };
    user.content = [
      "请在 main 分支核对 skills-1208.zip 里的示例，再按这些示例生成对应的目录和文档。",
      "",
      "<formicand_uploaded_files>",
      JSON.stringify({ version: 1, files: [file] }),
      "</formicand_uploaded_files>"
    ].join("\n");
  }
  let humanQuestion;
  const answer = {
    role: "assistant",
    timestamp: 2,
    stopReason: "stop",
    content: [
      { type: "thinking", thinking: "核对工具结果。" },
      {
        type: "text",
        text: `${"一段可读的报告正文。\n\n".repeat(40)}\n\`\`\`js\n${"long_code_".repeat(100)}\n\`\`\`\n\n| 列 | 值 |\n| --- | --- |\n| ${"long_cell_".repeat(60)} | 内容 |`
      }
    ]
  };
  if (archive) answer.content[1].text = "已核对文件。";
  const tools = Array.from({ length: archive ? 20 : 1 }, (_, index) => {
    const tool = { toolCallId: `read-${index}`, toolName: "read", args: { path: `part-${index}.md` } };
    return [
      { type: "tool_execution_start", ...tool },
      { type: "tool_execution_end", ...tool, result: "合成工具结果" }
    ];
  }).flat();
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    const detail = await (await route.fetch()).json();
    return route.fulfill({
      json: {
        ...detail,
        task: {
          ...detail.task,
          status: failed ? "failed" : "completed",
          lastError: failed ? "Synthetic connection failure" : undefined
        },
        runtime: { active: false },
        humanRequests: humanQuestion ? [humanQuestion] : [],
        messages: [user, answer],
        runtimeEvents: [
          { type: "turn_start" },
          { type: "message_start", message: user },
          { type: "message_start", message: answer },
          ...tools,
          { type: "message_end", message: answer },
          { type: "turn_end", message: answer }
        ].map((payload, index) => ({
          type: "runtime_event",
          runId: "reading-run",
          eventId: `reading-event-${index}`,
          payload
        }))
      }
    });
  });
  await page.goto(dashboard.base);
  await expect(page.locator(failed ? ".request-error" : ".chat-message.main")).toBeVisible();
  return {
    setHumanQuestion(request) {
      humanQuestion = request;
    },
    append(text) {
      answer.content[1].text += `\n\n${text}`;
    }
  };
}

async function geometry(page) {
  return page.evaluate(() => {
    const rect = (selector) => {
      const { x, width } = document.querySelector(selector).getBoundingClientRect();
      return { x, width, center: x + width / 2 };
    };
    return {
      pane: rect("#conversation-pane"),
      answer: rect(".chat-message.main"),
      user: rect(".chat-message.user"),
      history: rect(".execution-history"),
      composer: rect(".composer"),
      pageWidth: document.documentElement.scrollWidth
    };
  });
}

async function checkColumn(page) {
  const boxes = await geometry(page);
  for (const key of ["answer", "history", "composer"]) {
    expect(boxes[key].width, key).toBeLessThanOrEqual(768.5);
    expect(Math.abs(boxes[key].center - boxes.pane.center), key).toBeLessThanOrEqual(1);
    expect(Math.abs(boxes[key].x - boxes.composer.x), key).toBeLessThanOrEqual(1);
    expect(Math.abs(boxes[key].width - boxes.composer.width), key).toBeLessThanOrEqual(1);
  }
  expect(
    Math.abs(boxes.user.x + boxes.user.width - boxes.composer.x - boxes.composer.width)
  ).toBeLessThanOrEqual(1);
  expect(boxes.pageWidth).toBeLessThanOrEqual(page.viewportSize().width);
  return boxes;
}

test("expanding the process keeps the message and sent file on the composer edge", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.setViewportSize({ width: 1184, height: 764 });
    await seed(page, dashboard, { archive: true });
    await page.evaluate(() => (document.documentElement.dataset.desktopPlatform = "win32"));
    await expect
      .poll(() => page.locator("#conversation").evaluate((area) => area.offsetWidth - area.clientWidth))
      .toBe(8);
    const card = page.locator(".chat-message.user .att-row");
    await expect(card.locator(".att-mark use")).toHaveAttribute("href", "#i-type-archive");
    const icon = await card.locator(".att-mark").boundingBox();
    const initial = await card.boundingBox();
    expect.soft(icon.x - initial.x).toBeGreaterThanOrEqual(10);
    expect.soft(icon.y + icon.height / 2).toBeCloseTo(initial.y + initial.height / 2, 0);
    const before = await checkColumn(page);
    expect(initial.x + initial.width).toBeCloseTo(before.composer.x + before.composer.width, 0);
    const overflows = () => page.locator("#conversation").evaluate((n) => n.scrollHeight > n.clientHeight);
    expect(await overflows()).toBe(false);
    const history = page.locator(".execution-history");
    for (const expanded of [true, false]) {
      await history.locator("summary").first().click();
      if (expanded) await history.locator("details > summary").first().click();
      await expect.poll(overflows).toBe(expanded);
      const current = await checkColumn(page);
      expect(current.user).toEqual(before.user);
      const { x, width } = await card.boundingBox();
      expect({ x, width }).toEqual({ x: initial.x, width: initial.width });
    }
  } finally {
    await dashboard.stop();
  }
});

test("failure recovery stays within the shared column", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await seed(page, dashboard, { failed: true });
    for (const width of [1440, 2560, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.locator(".request-error")).toBeVisible();
      const error = await page.locator(".request-error").boundingBox();
      const composer = await page.locator("#conversation-pane .composer").boundingBox();
      expect(error.x).toBeCloseTo(composer.x, 0);
      expect(error.width).toBeCloseTo(composer.width, 0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    await dashboard.stop();
  }
});

test("reading columns stay within the viewport across desktop and mobile breakpoints", async ({
  page
}, info) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.emulateMedia({ colorScheme: "light" });
    await seed(page, dashboard);
    await page.locator("#composer-input").fill("边界窗口保留草稿");
    for (const width of [900, 901, 959, 960, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      for (const right of [false, true]) {
        const body = page.locator("body");
        const collapsed = await body.evaluate((node) => node.classList.contains("output-collapsed"));
        if (collapsed !== right) {
          // Below 1280 the panel is a drawer over the conversation, so while it
          // is open the header control sits underneath it; the drawer closes itself.
          if (collapsed) await page.locator("#output-pane-toggle").click();
          else await page.locator("[data-panel-collapse]").click();
        }
        // Measure once a toggled panel's columns have settled.
        await expect(body).not.toHaveAttribute("data-layout-animating");
        await checkColumn(page);
        const content = await page.locator(".chat-message.main").boundingBox();
        for (const selector of [".chat-message.main pre", ".chat-message.main table"]) {
          const box = await page.locator(selector).boundingBox();
          expect(box.x).toBeGreaterThanOrEqual(content.x - 1);
          expect(box.x + box.width).toBeLessThanOrEqual(content.x + content.width + 1);
        }
        expect(
          await page.locator(".chat-message.main pre").evaluate((node) => node.scrollWidth > node.clientWidth)
        ).toBe(true);
        await expect(page.locator("#composer-input")).toHaveValue("边界窗口保留草稿");
        await page.screenshot({ path: info.outputPath(`boundary-${width}-${Number(right)}.png`) });
        if (width > 900) {
          const divider = page.locator("#sidebar-divider");
          await divider.focus();
          await divider.press("End");
          await checkColumn(page);
          await divider.press("Home");
          await checkColumn(page);
        }
      }
    }
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    await dashboard.stop();
  }
});
