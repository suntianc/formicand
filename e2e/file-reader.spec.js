import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import {
  configureMerge,
  seedArtifact,
  seedRequirement,
  seedAssistantMessage
} from "./p45-requirement-fixture.js";

async function withReader(page, run) {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const directory = join(dashboard.root, "project");
    await mkdir(directory, { recursive: true });
    const created = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
      data: { projectName: "预览验收", projectDirectory: directory }
    });
    const project = (await created.json()).project;
    await configureMerge(page, dashboard, project, directory);
    const records = await seedRequirement(page, dashboard, project, { phase: "review", title: "阅读" });
    const taskId = records.session.taskId;
    const seed = (path, content) => seedArtifact(page, dashboard, taskId, path, content);
    const start = () => page.goto(`${dashboard.base}/?task=${encodeURIComponent(taskId)}`);
    const drawer = page.locator("#artifact-drawer");
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await run({ directory, seed, start, drawer, dashboard, taskId });
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
  }
}

test("静态网页与对话并排，源码和放大阅读可往返", async ({ page }) => {
  await withReader(page, async ({ seed, start, drawer }) => {
    await seed("结果.html", "<style>h1{color:green}</style><h1>周报</h1>");
    await start();
    await page.locator("#output-pane-toggle").click();
    await page.locator('[data-requirement-panel] [data-artifact="结果.html"]').click();
    await expect(drawer).toBeVisible();
    await expect
      .poll(
        async () => {
          const chat = await page.locator("#work-entry .chat-body").boundingBox();
          return chat.x + chat.width <= (await drawer.boundingBox()).x;
        },
        { timeout: 2500 }
      )
      .toBeTruthy();
    await expect(drawer.frameLocator("iframe").locator("h1")).toHaveText("周报");
    await drawer.getByRole("button", { name: "源码", exact: true }).click();
    await expect(drawer.locator(".drawer-content")).toContainText("<h1>周报</h1>");
    await drawer.getByRole("button", { name: "放大阅读" }).click();
    await expect(page.locator("#work-entry .chat-body")).toBeHidden();
    await drawer.locator("[data-reader-files]").click();
    await expect(drawer.getByRole("searchbox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(drawer.locator("[data-reader-files]")).toBeFocused();
    await expect(drawer.locator(".drawer-content")).toContainText("<h1>周报</h1>");
    await page.keyboard.press("Escape");
    await expect(page.locator("#work-entry .chat-body")).toBeVisible();
    await expect(drawer).toBeVisible();
  });
});

test("文件中心按目录浏览，搜索超过一页的项目文件，关闭后保留草稿", async ({ page }) => {
  await withReader(page, async ({ directory, seed, start, drawer, dashboard, taskId }) => {
    const folder = join(directory, "reports");
    await mkdir(folder, { recursive: true });
    for (let i = 1; i <= 37; i++) await writeFile(join(folder, `record-${i}.md`), `# 第 ${i} 条记录`);
    await seed("记录.csv", "时间,地区\n今天,北京");
    await seed("a.md", "# 首项");
    await seed("z.md", "# 末项");
    await seedAssistantMessage(page, dashboard, taskId, "请看 `reports/record-2.md`。");
    await start();
    const trigger = page.locator("#files-pane-toggle");
    const input = page.locator("#composer-input");
    await input.fill("保留草稿");
    await trigger.click();
    await expect(drawer.locator("[data-reference]")).toContainText("record-2.md");
    const sort = drawer.locator("[data-sort]");
    await expect(sort).toHaveValue("recent");
    await expect(drawer.locator("[data-artifact] time")).toHaveCount(3);
    await sort.click();
    await page.locator(".select-menu").getByRole("option", { name: "名称升序" }).click();
    const names = () =>
      drawer.locator("[data-artifact]").evaluateAll((nodes) => nodes.map((node) => node.dataset.artifact));
    const ascending = await names();
    await sort.focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await expect(sort).toHaveValue("desc");
    expect(await names()).toEqual(ascending.reverse());
    await drawer.locator('[data-scope="project"]').click();
    await drawer.locator('[data-enter="reports"]').click();
    await expect(drawer.locator("[data-project]")).toHaveCount(30);
    await drawer.locator('[data-step="1"]').click();
    await expect(drawer.locator("[data-project]")).toHaveCount(7);
    const search = drawer.getByRole("searchbox");
    await search.fill("reports/RECord-37");
    await expect(drawer.locator("[data-project]")).toHaveCount(1);
    await drawer.locator("[data-project]").click();
    await expect(drawer.locator("h1")).toHaveText("第 37 条记录");
    await expect(input).toHaveValue("保留草稿");
    await input.fill("继续对话");
    await drawer.locator("[data-reader-files]").click();
    await expect(search).toHaveValue("reports/RECord-37");
    await drawer.locator("[data-catalog-back]").click();
    await expect(drawer.locator("h1")).toHaveText("第 37 条记录");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(input).toHaveValue("继续对话");
  });
});

test("CSV 按页查找和恢复阅读位置，保留原文和空值，Mermaid 渲染与源码互切", async ({ page }) => {
  await withReader(page, async ({ seed, start, drawer }) => {
    const rows = Array.from(
      { length: 240 },
      (_, index) => `${index},地区${index},,${index === 225 ? "唯一值" : "普通值"}`
    );
    await seed(
      "数据.csv",
      '\uFEFF编号,地区,备注,数额\r\n0,"北,京","跨\r\n行","金额""高"""\r\n' + rows.join("\r\n")
    );
    await seed("流程.mmd", "flowchart LR\nA[接收] --> B[处理]");
    await seed("汇总.tsv", "项目\t总额\n研发\t=2+2");
    await start();
    await page.locator("#files-pane-toggle").click();
    await drawer.locator('[data-artifact="数据.csv"]').click();
    const grid = drawer.locator(".reader-table");
    await expect(grid.locator("tbody tr").first().locator("td")).toHaveText([
      "0",
      "北,京",
      "跨 行",
      '金额"高"'
    ]);
    await expect(grid.locator("tbody tr").nth(1).locator("td").nth(2)).toHaveText("");
    await drawer.locator("[data-find-file]").click();
    const find = drawer.locator(".reader-find input");
    await find.fill("唯一值");
    await expect(grid.getByText("唯一值")).toBeInViewport();
    await expect(drawer.locator("[data-find-count]")).toHaveText("1 / 1");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeVisible();
    await drawer.locator('[data-read-zoom="10"]').click();
    const content = drawer.locator(".drawer-content");
    await content.evaluate((node) => (node.scrollTop = 370));
    await drawer.locator('[data-read-mode="source"]').click();
    await expect(drawer.locator(".code-line").first()).toContainText("编号,地区");
    await drawer.locator('[data-read-mode="preview"]').click();
    await expect(grid).toContainText("唯一值");
    await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBeCloseTo(370, 0);
    await drawer.locator("[data-reader-files]").click();
    await drawer.locator('[data-artifact="流程.mmd"]').click();
    await expect(drawer.locator("[data-diagram-canvas] svg")).toBeVisible();
    await drawer.locator('[data-read-mode="source"]').click();
    await expect(content).toContainText("flowchart LR");
    await drawer.locator('[data-drawer-file="数据.csv"]').click();
    await expect(drawer.locator('[data-read-zoom="reset"]')).toHaveText("110%");
    await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBeCloseTo(370, 0);
    await drawer.locator("[data-close-drawer]").click();
    await page.reload();
    await page.locator("#files-pane-toggle").click();
    await drawer.locator('[data-artifact="数据.csv"]').click();
    await expect(grid).toContainText("唯一值");
    await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBeCloseTo(370, 0);
    await drawer.locator("[data-reader-files]").click();
    await drawer.locator('[data-artifact="汇总.tsv"]').click();
    await expect(grid.locator("td")).toHaveText(["研发", "=2+2"]);
  });
});

test("HTML 保留样式和阅读位置，脚本、导航、表单和外部资源保持禁用", async ({ page }) => {
  await withReader(page, async ({ seed, start, drawer }) => {
    const requests = [];
    await page.route("https://assets.example.invalid/**", (route) => {
      requests.push(route.request().url());
      return route.abort();
    });
    const external = "https://assets.example.invalid/test";
    await seed(
      "静态.htm",
      `<html><head><title>设计稿</title><style>h1{font-size:37px}body{background-image:url('${external}')}</style>
      <meta http-equiv="refresh" content="0;url=${external}"><link rel="stylesheet" href="${external}"></head>
      <body class="reader-report" style="color:rgb(5, 22, 44)"><h1>标题</h1><a href="${external}">链接</a><img src="${external}">
      <script>document.body.innerHTML="脚本已运行"</script><iframe src="${external}"></iframe>
      <form action="${external}"><input type="text"><button>提交</button></form>
      ${"<p>段落内容</p>".repeat(160)}<h2>结论</h2></body></html>`
    );
    await start();
    await page.locator("#files-pane-toggle").click();
    await drawer.locator('[data-artifact="静态.htm"]').click();
    const doc = drawer.frameLocator("iframe");
    await expect(doc.locator("h1")).toHaveCSS("font-size", "37px");
    await expect(doc.locator("body")).toHaveClass("reader-report");
    await expect(doc.locator("h1")).toHaveCSS("color", "rgb(5, 22, 44)");
    await expect(
      doc.locator("iframe,script,form,a[href],img[src],link,meta[http-equiv=refresh]")
    ).toHaveCount(0);
    await expect(doc.locator("body")).not.toContainText("脚本已运行");
    await drawer.locator("[data-find-file]").click();
    await drawer.getByRole("searchbox").fill("结论");
    await expect(doc.locator("h2")).toBeInViewport();
    await page.keyboard.press("Escape");
    const position = () => doc.locator("html").evaluate((node) => node.scrollTop);
    const previous = await position();
    expect(previous).toBeGreaterThan(1000);
    await drawer.locator('[data-read-mode="source"]').click();
    await expect(drawer.locator(".drawer-content")).toContainText("<script>");
    await drawer.locator('[data-read-mode="preview"]').click();
    await expect.poll(position).toBe(previous);
    expect(requests).toEqual([]);
  });
});

test("不同窗口宽度保持可操作，阅读、进度面板和对话互切后保留输入", async ({ page }) => {
  await withReader(page, async ({ seed, start, drawer }) => {
    await seed("设计说明.md", "# 设计说明\n\n正文");
    await start();
    const input = page.locator("#composer-input");
    await input.fill("保留输入");
    await page.locator("#files-pane-toggle").click();
    await drawer.locator('[data-artifact="设计说明.md"]').click();
    await expect(drawer.locator("h1")).toHaveText("设计说明");
    for (const width of [1440, 1280, 1140, 1024, 901, 900, 640, 475, 320]) {
      await page.setViewportSize({ width, height: 760 });
      const chat = page.locator("#work-entry .chat-body");
      await expect(drawer.locator("[data-close-drawer]")).toBeInViewport();
      await expect(drawer.locator("[data-read-mode=source]")).toBeInViewport();
      const box = await drawer.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
      expect(box.x).toBeGreaterThanOrEqual(0);
      if (width > 900) {
        await expect(input).toBeVisible();
        const column = await chat.boundingBox();
        expect(column.width).toBeGreaterThanOrEqual(400);
        expect(column.x + column.width).toBeLessThanOrEqual(box.x);
      } else {
        await expect(chat).toBeHidden();
        expect(box.width).toBeGreaterThan(width - 32);
      }
    }
    await page.keyboard.press("Escape");
    await expect(input).toHaveValue("保留输入");
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.locator("#files-pane-toggle").click();
    await page.locator("#output-pane-toggle").click();
    await expect(drawer).toBeHidden();
    await expect(page.locator("#agent-pane")).toBeVisible();
    await expect(input).toHaveValue("保留输入");
  });
});

test("PDF 按需读页，重新打开回到原页，下载保持原文件", async ({ page }) => {
  await withReader(page, async ({ seed, start, drawer }) => {
    await page.setContent('<p style="break-after:page">First page</p><p>Second page</p>');
    const bytes = await page.pdf();
    await seed("手册.pdf", bytes);
    const raw = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/artifact") && url.searchParams.has("raw")) raw.push(url.pathname);
    });
    await start();
    await page.locator("#files-pane-toggle").click();
    await drawer.locator('[data-artifact="手册.pdf"]').click();
    const image = drawer.locator(".drawer-pdf-page img");
    await expect(image).toHaveAttribute("alt", "1 / 2");
    await drawer.locator('[data-pdf-page="2"]').click();
    await expect(image).toHaveAttribute("alt", "2 / 2");
    await expect.poll(() => image.evaluate((node) => node.naturalWidth)).toBeGreaterThan(100);
    await drawer.locator("[data-close-drawer]").click();
    await page.locator("#files-pane-toggle").click();
    await drawer.locator('[data-artifact="手册.pdf"]').click();
    await expect(image).toHaveAttribute("alt", "2 / 2");
    expect(raw).toEqual([]);
    const download = page.waitForEvent("download");
    await drawer.locator("a[download]").click();
    expect(await readFile(await (await download).path())).toEqual(bytes);
    await drawer.locator("[data-close-drawer]").click();
    await page
      .locator("#file-input")
      .setInputFiles({ name: "上传手册.pdf", mimeType: "application/pdf", buffer: bytes });
    await page.locator("#attachment-strip [data-upload-preview]").click();
    await expect(image).toHaveAttribute("alt", "1 / 2");
    await drawer.locator('[data-pdf-page="2"]').click();
    await expect(image).toHaveAttribute("alt", "2 / 2");
  });
});

test("项目文件与同名交付物分别定位，文件改写后读取当前内容", async ({ page }) => {
  await withReader(page, async ({ directory, seed, start, drawer, dashboard, taskId }) => {
    const path = join(directory, "方案.md");
    await writeFile(path, "# 项目文件\n\n" + "## 段落\n\n".repeat(90));
    await seed("方案.md", "# 交付成果\n\n" + "正文。\n\n".repeat(55));
    await seedAssistantMessage(page, dashboard, taskId, "`方案.md`\n\n`未打开.md`");
    await start();
    const file = page.locator('#conversation [data-file-ref="方案.md"]');
    await file.click();
    await expect(file).toHaveAttribute("aria-current", "true");
    await expect(drawer.locator("h1")).toHaveText("交付成果");
    await drawer.locator("[data-read-mode=source]").click();
    const list = page.locator("#conversation [data-all-files]");
    await list.click();
    await drawer.locator('[data-scope="project"]').click();
    const project = drawer.locator('[data-project="方案.md"]');
    await project.click();
    await expect(drawer.locator("h1")).toHaveText("项目文件");
    await expect(file).not.toHaveAttribute("aria-current", "true");
    const content = drawer.locator(".drawer-content");
    await content.evaluate((node) => (node.scrollTop = 640));
    await drawer.locator('[data-drawer-tab="attachment:方案.md"]').click();
    await expect(drawer.locator("[data-read-mode=source]")).toHaveAttribute("aria-pressed", "true");
    await drawer.locator('[data-drawer-tab="project:方案.md"]').click();
    await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBe(640);
    await writeFile(path, "# 第二次打开，文件已改写\n\n" + "## 新段落\n\n".repeat(100));
    await drawer.locator('[data-drawer-tab="attachment:方案.md"]').click();
    await drawer.locator('[data-drawer-tab="project:方案.md"]').click();
    await expect(drawer.locator("h1")).toHaveText("第二次打开，文件已改写");
    await expect.poll(() => content.evaluate((node) => node.scrollTop)).toBe(0);
    await drawer.locator("[data-close-drawer]").click();
    await expect(file).not.toHaveAttribute("aria-current", "true");
  });
});

test("上传的独立图表和静态网页共用文件列表，移除草稿附件后关闭对应预览", async ({ page }) => {
  await withReader(page, async ({ start, drawer, taskId }) => {
    const response = Promise.withResolvers();
    const requested = Promise.withResolvers();
    await page.route(`**/api/tasks/${taskId}`, async (route) => {
      requested.resolve();
      await response.promise;
      await route.continue();
    });
    await start();
    await requested.promise;
    await page.locator("#file-input").setInputFiles([
      { name: "设计.mermaid", mimeType: "text/plain", buffer: Buffer.from("graph TD\nA-->B") },
      { name: "资料.htm", mimeType: "text/html", buffer: Buffer.from("<h1>资料</h1>") }
    ]);
    const files = page.locator("#attachment-strip [data-upload-preview]");
    await expect(files).toHaveCount(2);
    await files.first().click();
    await expect(drawer.locator("[data-diagram-canvas] svg")).toBeVisible();
    response.resolve();
    await expect(page.locator("[data-history-loading]")).toHaveCount(0);
    await expect(drawer.locator(".diagram-source")).toBeHidden();
    await files.last().click();
    await expect(drawer.frameLocator("iframe").locator("h1")).toHaveText("资料");
    await page.locator('[data-remove-attachment="1"]').click();
    await expect(drawer.locator("iframe")).toHaveCount(0);
    await expect(drawer.locator("[data-diagram-canvas] svg")).toBeVisible();
    await page.locator('[data-remove-attachment="0"]').click();
    await expect(drawer).toBeHidden();
  });
});

test("打开、放大和关闭阅读面板时，长对话保持在原来那一条消息", async ({ page }) => {
  await withReader(page, async ({ seed, start, drawer, dashboard, taskId }) => {
    await seed("周报.md", "# 项目周报");
    for (let i = 0; i < 5; i++) {
      await seedAssistantMessage(
        page,
        dashboard,
        taskId,
        `第 ${i} 段记录。\n\n` + "这一段足够长，在对话和预览并排时会重新换行。".repeat(46) + "\n\n`周报.md`"
      );
    }
    await start();
    const conversation = page.locator("#conversation");
    const links = conversation.locator('[data-file-ref="周报.md"]');
    await expect(links).toHaveCount(5);
    const bottomGap = () =>
      conversation.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);
    await expect.poll(bottomGap).toBeLessThanOrEqual(1);
    await links.last().click();
    await expect(drawer.locator("h1")).toHaveText("项目周报");
    await expect.poll(bottomGap, { timeout: 1800 }).toBeLessThanOrEqual(1);
    const message = conversation.getByText("第 2 段记录。", { exact: true });
    await message.evaluate((node) => node.scrollIntoView({ block: "start" }));
    const before = (await message.boundingBox()).y;
    await drawer.locator("[data-reader-full]").click();
    await page.keyboard.press("Escape");
    await expect
      .poll(async () => Math.abs((await message.boundingBox()).y - before), { timeout: 1800 })
      .toBeLessThan(4);
    await drawer.locator("[data-close-drawer]").click();
    await expect
      .poll(async () => Math.abs((await message.boundingBox()).y - before), { timeout: 1800 })
      .toBeLessThan(4);
  });
});

test("切到观测时快捷键不影响工作会话的预览，回到工作后继续文内查找", async ({ page }) => {
  await withReader(page, async ({ seed, start, drawer }) => {
    await seed("方案.md", "# 说明\n\n## 结论\n\n两端可用");
    await start();
    await page.locator("#files-pane-toggle").click();
    await drawer.locator('[data-artifact="方案.md"]').click();
    await expect(drawer.locator("h1")).toHaveText("说明");
    await page.getByRole("tab", { name: "观测", exact: true }).click();
    await expect(page.locator("#observe-entry")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("tab", { name: "工作", exact: true }).click();
    await expect(drawer.locator("h1")).toHaveText("说明", { timeout: 2000 });
    await page.keyboard.press("ControlOrMeta+f");
    await expect(drawer.getByRole("searchbox")).toBeFocused();
    await page.keyboard.type("xyz");
    await expect(drawer.locator("[data-find-count]")).toHaveText("无匹配");
    await drawer.getByRole("searchbox").fill("结论");
    await expect(drawer.locator("[data-find-count]")).toHaveText("1 / 1");
  });
});

test("长 Mermaid 图再次打开后恢复图上的阅读位置", async ({ page }) => {
  await withReader(page, async ({ seed, start, drawer }) => {
    await seed(
      "长流程.mmd",
      "flowchart TD\n" + Array.from({ length: 18 }, (_, n) => `A${n} --> A${n + 1}`).join("\n")
    );
    await start();
    const content = drawer.locator(".drawer-content");
    const open = async () => {
      await page.locator("#files-pane-toggle").click();
      await drawer.locator('[data-artifact="长流程.mmd"]').click();
      await expect(drawer.locator("[data-diagram-canvas] svg")).toBeVisible();
    };
    await open();
    await content.evaluate((node) => (node.scrollTop = 410));
    await expect.poll(() => content.evaluate((node) => node.scrollTop), { timeout: 2000 }).toBe(410);
    await drawer.locator("[data-close-drawer]").click();
    await open();
    await expect.poll(() => content.evaluate((node) => node.scrollTop), { timeout: 2000 }).toBe(410);
  });
});
