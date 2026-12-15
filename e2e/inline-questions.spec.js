import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

const question = "取消导出后，如何处理临时文件？";
const choices = [
  "自动删除本次导出的临时文件，保留原文件和此前成功导出的结果。下次导出从第一行重新开始，适合经常更新数据的小表格。",
  "保留临时文件和已写入的行数，下次导出时检查源文件是否有变化。内容一致就从中断处继续，内容有变就从第一行重新开始，避免重复或遗漏数据。",
  "每次取消时询问。保留文件时记录原始路径和导出时间，下一次打开同一项目时显示未完成的任务。",
  "移动到项目的临时目录，保留一天。用户再次开始导出时，只在文件仍然可用且内容一致的情况下提示继续。",
  "在项目目录中另存为带有 partial 后缀的文件，供用户核对已经生成的内容。"
];

async function scenario(page, questions, exercise, { defaultProject = true } = {}) {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const provider = await modelProtocolFixture("openai-completions", async (_body, requests) => {
    if (requests.length === 1) {
      await ready.promise;
      return { name: "askhuman", arguments: { questions } };
    }
    if (requests.length === 2) {
      await release.promise;
      return { text: "中途取消不会覆盖原文件。" };
    }
    return { text: "已按你的选择完成检查。" };
  });
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl, defaultProject });
  try {
    await page.goto(dashboard.base);
    const composer = page.locator("#composer-input");
    await composer.fill("把表格导出改成流式处理，支持中途取消。");
    await page.locator("#send-button").click();
    await expect(composer).toHaveValue("");
    await composer.fill("再加一组 50 万行的测试");
    ready.resolve();
    const panel = page.locator("#human-questions");
    await expect(panel).toBeVisible({ timeout: 30000 });
    await expect(panel.locator("form")).toHaveCount(0);
    const taskId = await page.locator(".conversation-item.active").getAttribute("data-task");
    const detail = async () =>
      (await fixtureRequest(page, "get", dashboard.base + "/api/tasks/" + taskId)).json();
    await exercise({ panel, composer, detail, release, provider });
  } finally {
    ready.resolve();
    release.resolve();
    await dashboard.stop();
    await provider.close();
  }
}

const capture = (page, name) => page.screenshot({ path: test.info().outputPath(name + ".png") });

test("opening an answered question while Main is still working only adds the question and reply", async ({
  page
}) => {
  await scenario(
    page,
    [{ label: "临时文件", question, options: ["保留文件", "自动删除"] }],
    async ({ panel }) => {
      await panel.locator("[data-human-expand]").click();
      await panel.getByRole("radio").first().check();
      await panel.locator(".human-submit").click();
      await panel.locator("[data-human-now]").click();
      await expect(panel).toBeHidden();
      await expect(page.locator("#run-control")).toHaveAttribute("data-state", "working");
      const receipt = page.locator(".question-receipt");
      await receipt.locator("summary").click();
      await expect(receipt.locator(".human-answer-question")).toHaveText(question);
      await expect(receipt.locator(".human-answer-value")).toHaveText("保留文件");
      const whitespace = await receipt.evaluate((node) => {
        const rows = node.querySelectorAll("summary, .human-answer-question, .human-answer-value");
        return node.offsetHeight - [...rows].reduce((height, row) => height + row.offsetHeight, 0);
      });
      expect(whitespace).toBeLessThan(30);
    }
  );
});

test("a question leaves Main working and the composer editable through selection, undo, collapse and delivery", async ({
  page
}) => {
  await page.addInitScript(() => localStorage.setItem("formicand.appearance", "light"));
  await page.emulateMedia({ colorScheme: "light" });
  await scenario(
    page,
    [
      {
        question,
        options: ["自动删除临时文件", "保留临时文件，方便续传", "每次取消时询问"],
        recommended: [0]
      }
    ],
    async ({ panel, composer, detail, release, provider }) => {
      const run = page.locator("#run-control");
      await expect(run).toHaveAttribute("data-state", "working");
      await expect(page.locator(".composer-hint-running")).toBeVisible();
      await expect(run.locator("[data-run-pause]")).toBeVisible();
      await expect(run.locator("[data-run-stop]")).toBeVisible();
      await expect(composer).toBeFocused();
      await expect(composer).toHaveValue("再加一组 50 万行的测试");
      await expect(page.locator(".question-receipt")).toContainText(question);
      await expect(page.locator(".question-receipt")).not.toContainText("等你回答");
      expect(
        await page
          .locator(".question-receipt summary strong")
          .evaluate((node) => node.scrollWidth - node.clientWidth)
      ).toBeLessThanOrEqual(1);
      await capture(page, "question-working");
      await panel.locator("[data-human-expand]").click();
      const first = panel.getByRole("radio").first();
      await expect(first).not.toBeChecked();
      await first.check();
      const note = panel.locator("textarea");
      await note.fill("保留之前导出的文件");
      const history = panel.locator("[data-human-history]");
      await history.click();
      await expect(first).not.toBeChecked();
      await expect(note).toHaveValue("保留之前导出的文件");
      await history.click();
      await expect(first).toBeChecked();
      await capture(page, "question-selection");
      await note.press("Escape");
      await expect(panel).toContainText("已存草稿");
      await expect(composer).toBeFocused();
      await panel.locator("[data-human-expand]").click();
      await expect(first).toBeChecked();
      await panel.locator(".human-submit").click();
      await panel.locator("[data-human-undo-send]").click();
      await expect(first).toBeChecked();
      await expect(note).toHaveValue("保留之前导出的文件");
      expect((await detail()).humanRequests[0].status).toBe("pending");
      release.resolve();
      await expect(run).toHaveAttribute("data-state", "asking");
      await expect(page.locator(".composer-hint-running")).toBeHidden();
      await expect(page.locator(".composer-hint-idle")).toBeVisible();
      await expect(page.locator(".question-receipt")).toContainText("等你回答");
      await expect(panel.locator("form")).toBeVisible();
      await panel.locator(".human-submit").click();
      await panel.locator("[data-human-now]").click();
      await expect(panel).toBeHidden();
      await expect(page.locator("#conversation")).toContainText("已按你的选择完成检查。", { timeout: 20000 });
      await expect(composer).toHaveValue("再加一组 50 万行的测试");
      expect(provider.requests.length).toBe(3);
      expect(JSON.stringify(provider.requests.at(-1).body.messages)).not.toContain("再加一组");
      await expect(run).toBeHidden();
      const historyFold = page.locator(".execution-history > summary");
      if (await historyFold.isVisible()) await historyFold.click();
      const receipt = page.locator(".question-receipt");
      await expect(receipt.locator("summary")).toContainText("自动删除临时文件");
      await receipt.locator("summary").click();
      await expect(receipt.locator(".human-answer-value")).toContainText("保留之前导出的文件");
      await capture(page, "question-sent");
    }
  );
});

test("long vertical options at 150 percent scroll without moving the question or composer, and stop cancels a scheduled answer", async ({
  page
}) => {
  await page.setViewportSize({ width: 760, height: 700 });
  await page.addInitScript(() => localStorage.setItem("formicand.font-size", "150"));
  await page.emulateMedia({ colorScheme: "dark" });
  await scenario(
    page,
    [{ question, options: choices, recommended: [0] }],
    async ({ panel, composer, detail, release }) => {
      await panel.locator("[data-human-expand]").click();
      const list = panel.locator(".human-options");
      const heading = panel.locator("h3");
      const submit = panel.locator(".human-submit");
      await expect(heading).toHaveCSS("font-size", "21px");
      await expect(page.locator("[data-run-stop]")).toBeInViewport();
      const temporary = page.locator(".temporary-conversations");
      await expect(temporary).toBeVisible();
      await expect(temporary.locator(".conversation-list")).toBeHidden();
      await temporary.getByRole("button", { name: "临时会话" }).hover();
      await expect(temporary.locator(".conversation-item")).toBeVisible();
      await panel.hover();
      await expect(temporary.locator(".conversation-list")).toBeHidden();
      await expect(list).toBeInViewport();
      await expect(submit).toBeInViewport();
      await expect(composer).toBeInViewport();
      const before = await heading.boundingBox();
      const metrics = await list.evaluate((node) => ({
        visible: node.clientHeight,
        total: node.scrollHeight,
        overflow: node.scrollWidth - node.clientWidth,
        outer: node.closest("#human-questions").scrollHeight - node.closest("#human-questions").clientHeight
      }));
      expect(metrics.total).toBeGreaterThan(metrics.visible);
      expect(metrics.visible).toBeGreaterThan(90);
      expect(metrics.overflow).toBeLessThanOrEqual(1);
      expect(metrics.outer).toBeLessThanOrEqual(1);
      await capture(page, "question-dark-150");
      await list.locator("label").last().click();
      await expect(list.getByRole("radio").last()).toBeChecked();
      expect(await list.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
      expect((await heading.boundingBox()).y).toBeCloseTo(before.y, 0);
      await expect(composer).toHaveValue("再加一组 50 万行的测试");
      await capture(page, "question-long-selected");
      await composer.press("Escape");
      await expect(panel.locator("form")).toHaveCount(0);
      await panel.locator("[data-human-expand]").click();
      await expect(list.locator("label").last()).toBeInViewport();
      await expect(list.getByRole("radio").last()).toBeChecked();
      await submit.click();
      await composer.press("Escape");
      await expect(list.getByRole("radio").last()).toBeChecked();
      await expect(list.locator("label").last()).toBeInViewport();
      release.resolve();
      await expect(page.locator("#run-control")).toHaveAttribute("data-state", "asking");
      await submit.click();
      await expect(panel.locator("[data-human-undo-send]")).toBeVisible();
      await page.locator("[data-run-stop]").click();
      await expect(panel).toBeHidden();
      await expect(composer).toHaveValue("再加一组 50 万行的测试");
      expect((await detail()).humanRequests[0].status).toBe("cancelled");
      await capture(page, "question-stopped");
    },
    { defaultProject: false }
  );
});

test("skipping one preference keeps multi-select answers and skips never count as approval", async ({
  page
}) => {
  await scenario(
    page,
    [
      {
        question: "需要哪些检查？",
        label: "测试",
        options: ["取消导出", "空表", "超大文件"],
        multiple: true,
        required: true
      },
      { question: "偏好的文件命名方式？", label: "文件名", options: ["按日期", "按项目"] }
    ],
    async ({ panel, detail, release }) => {
      await panel.locator("[data-human-expand]").click();
      await expect(panel.locator("[data-human-skip]")).toHaveCount(0);
      await panel.getByRole("checkbox").first().check();
      await panel.getByRole("checkbox").last().check();
      await panel.locator('[data-human-move="1"]').click();
      await panel.locator("[data-human-skip]").click();
      await expect(panel.locator(".human-step").last()).toContainText("已跳过");
      await panel.getByRole("radio").first().check();
      await expect(panel.locator(".human-step").last()).not.toContainText("已跳过");
      await expect(panel.locator("[data-human-skip]")).toBeVisible();
      await panel.locator("[data-human-history]").click();
      await expect(panel.locator(".human-step").last()).toContainText("已跳过");
      await capture(page, "question-skip");
      release.resolve();
      await panel.locator(".human-submit").click();
      await expect(panel).toBeHidden({ timeout: 10000 });
      const decision = (await detail()).humanRequests[0];
      expect(decision.skipped).toEqual([1]);
      expect(decision.answer).toContain("取消导出");
      expect(decision.answer).toContain("超大文件");
      expect(decision.answer).not.toContain("按日期");
    }
  );
});

test("long English choices remain readable with large text and pressing Escape keeps the response", async ({
  page
}) => {
  await page.setViewportSize({ width: 760, height: 700 });
  await page.addInitScript(() => {
    localStorage.setItem("formicand.font-size", "150");
    localStorage.setItem("formicand.language", "en");
    localStorage.setItem("formicand.appearance", "light");
  });
  await page.emulateMedia({ colorScheme: "light" });
  const options = [
    "Keep the original file and remove the partial export. A new attempt starts with the first row and always includes the latest changes.",
    "Save the partial export alongside the source. Resume from the last complete row only when the source has not changed.",
    "Ask before removing a partial export so I can decide whether to keep the data already written."
  ];
  await scenario(
    page,
    [
      {
        question: "What should happen to unfinished files if someone cancels the export?",
        options,
        recommended: [0]
      }
    ],
    async ({ panel, composer, release }) => {
      await expect(panel.locator("[data-human-expand]")).toHaveText("Answer");
      await panel.locator("[data-human-expand]").click();
      await expect(panel.getByRole("radio")).toHaveCount(3);
      await expect(panel.getByRole("radio").first()).toBeFocused();
      await page.keyboard.press("2");
      await expect(panel.getByRole("radio").nth(1)).toBeChecked();
      await expect(panel.getByRole("button", { name: "Undo selection" })).toBeVisible();
      const submit = panel.getByRole("button", { name: "Send answer" });
      await expect(submit).toBeInViewport();
      await expect(composer).toBeInViewport();
      expect(
        await panel.evaluate((node) => [
          node.scrollWidth - node.clientWidth,
          node.scrollHeight - node.clientHeight
        ])
      ).toEqual([0, 0]);
      await capture(page, "question-long-english");
      await submit.click();
      await expect(panel.locator("[data-human-countdown]")).toHaveText(/^[1-3]s until sent$/);
      await page.keyboard.press("Escape");
      await expect(panel.getByRole("radio").nth(1)).toBeChecked();
      await expect(panel).not.toContainText(/[\u4e00-\u9fff]/);
      release.resolve();
      await page.locator("[data-run-stop]").click();
      await expect(panel).toBeHidden();
    }
  );
});

test("stop can be retried inline without losing the answer or the ordinary draft", async ({ page }) => {
  await scenario(
    page,
    [{ question, options: choices.slice(0, 2) }],
    async ({ panel, composer, detail, release }) => {
      await panel.locator("[data-human-expand]").click();
      await panel.getByRole("radio").last().check();
      await panel.locator("textarea").fill("保留原件");
      await page.route(
        "**/action",
        (route) => route.fulfill({ status: 409, json: { error: "停止未送达" } }),
        { times: 2 }
      );
      const stop = page.locator("[data-run-stop]");
      await stop.click();
      await expect(panel).toContainText("停止状态待确认");
      await panel.locator("[data-back]").click();
      await expect(panel.getByRole("radio").last()).toBeChecked();
      await expect(panel.locator("textarea")).toHaveValue("保留原件");
      await stop.click();
      await panel.locator("[data-retry]").click();
      await expect(panel).toBeHidden({ timeout: 10000 });
      release.resolve();
      await expect(composer).toHaveValue("再加一组 50 万行的测试");
      expect((await detail()).humanRequests[0].status).toBe("cancelled");
    }
  );
});
