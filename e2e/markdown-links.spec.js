import { holdRendererAuthorization, fixtureRequest, test, expect } from "./renderer-test.js";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { readFixtureRequestBody } from "../test/http-request-body-fixture.mjs";

test("a final local artifact link downloads its indexed file without leaving the draft", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  const taskId = "markdown_task";
  const path =
    process.platform === "win32"
      ? "exports/res_scene/光影 场景_01 & #_.blend"
      : "exports/res_scene/光影 场景_01 & #?.blend";
  const bytes = Buffer.from("ISOLATED_SYNTHETIC_BLEND_LINK_CONTENT");
  const errors = [];
  const artifactRequests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.url().includes("/artifact?")) artifactRequests.push(new URL(request.url()));
  });
  try {
    const projectDirectory = join(dashboard.root, "separate-project");
    await mkdir(projectDirectory);
    const { project } = await (
      await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
        data: { projectName: "文件链接项目", projectDirectory }
      })
    ).json();
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId, goal: "合成本地链接验收", projectId: project.projectId }
    });
    const root = join(dashboard.workspaceRoot, taskId, "artifacts");
    await mkdir(join(root, "exports", "res_scene"), { recursive: true });
    await writeFile(join(root, path), bytes);
    const detail = await (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks/${taskId}`)).json();
    expect(detail.artifacts).toHaveLength(1);
    expect(detail.workspaceRoot).toBe(projectDirectory);
    expect(detail.storageRoot).toBe(dashboard.workspaceRoot);
    const absolute = join(root, path);
    const unknown = "/Users/fixture/sample_project/private_scene.blend";
    const otherTask = join(dashboard.workspaceRoot, "other_task", "artifacts", path);
    const text = [
      `[原生 Blender 工程](<${absolute}>)`,
      `[未登记](<${unknown}>)`,
      `[另一任务](<${otherTask}>)`,
      '[<img src=x onerror="globalThis.injected=1">](javascript:globalThis.injected=1)'
    ].join("\n\n");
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
            { role: "user", content: "生成合成工程", timestamp: 1 },
            { role: "assistant", content: text, timestamp: 2, stopReason: "stop" }
          ]
        }
      })
    );
    await page.goto(dashboard.base);
    // Filling before the first catalog types into the new-conversation draft;
    // this case is about the restored conversation keeping its own draft.
    await expect(page.locator(".conversation-item.active")).toHaveAttribute("data-task", taskId);
    await page.locator("#composer-input").fill("点击导出后仍保留的草稿");
    await page.locator("#file-input").setInputFiles({
      name: "draft.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("UNSENT_ATTACHMENT")
    });
    const final = page.locator('[data-answer-kind="final"]');
    const link = final.getByRole("link", { name: "原生 Blender 工程", exact: true });
    await expect(final.locator("a")).toHaveCount(1);
    await expect(final).toContainText(unknown);
    await expect(final).toContainText(otherTask);
    const href = new URL(await link.getAttribute("href"), dashboard.base);
    expect(href.pathname).toBe(`/api/tasks/${taskId}/artifact`);
    expect(href.searchParams.get("path")).toBe(path);
    expect(href.searchParams.get("download")).toBe("1");
    // Capture the settled URL: the link itself must not navigate or reselect.
    const beforeUrl = page.url();
    // A ⌘ or Ctrl click and a middle click never give the browser its own new
    // window, which would ask the backend without the session.
    const popups = [];
    page.on("popup", (popup) => popups.push(popup));
    const drawer = page.locator("#artifact-drawer");
    const viaModifier = page.waitForEvent("download");
    await link.click({ modifiers: [process.platform === "darwin" ? "Meta" : "Control"] });
    await drawer.getByRole("link", { name: "下载", exact: true }).click();
    expect(await readFile(await (await viaModifier).path())).toEqual(bytes);
    await drawer.locator("[data-close-drawer]").click();
    await link.click({ button: "middle" });
    // Unknown extensions with text bytes still open in the shared reader.
    await link.click();
    await expect(drawer).toContainText(bytes.toString());
    const download = page.waitForEvent("download");
    await drawer.getByRole("link", { name: "下载", exact: true }).click();
    const file = await download;
    await drawer.locator("[data-close-drawer]").click();
    await expect(drawer).toBeHidden();
    // Chromium sanitizes '?' in a suggested download filename; the request
    // below must still address the original indexed path and original bytes.
    expect(file.suggestedFilename()).toBe("光影 场景_01 & #_.blend");
    expect(await readFile(await file.path())).toEqual(bytes);
    expect(page.url()).toBe(beforeUrl);
    expect(popups).toEqual([]);
    await expect(page.locator(".conversation-item.active")).toHaveAttribute("data-task", taskId);
    await expect(page.locator("#composer-input")).toHaveValue("点击导出后仍保留的草稿");
    await expect(page.locator("#attachment-strip")).toContainText("draft.txt");
    // The chips' own decorative icons are the only SVG; nothing from the reply's text renders.
    await expect(
      final.locator(".markdown-body img, .markdown-body script, .markdown-body svg:not(.ui-icon)")
    ).toHaveCount(0);
    expect(await page.evaluate(() => globalThis.injected)).toBeUndefined();
    expect(artifactRequests.length).toBeGreaterThanOrEqual(1);
    // The page's own client fetches the bytes (session header, bound backend)
    // and hands the browser a blob, so the backend request is the one to check.
    const downloadUrl = artifactRequests.find((url) => url.searchParams.get("download") === "1");
    expect(downloadUrl).toBeTruthy();
    for (const url of artifactRequests) {
      expect(url.pathname).toBe(`/api/tasks/${taskId}/artifact`);
      expect(url.searchParams.get("path")).toBe(path);
    }
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("HTTP link punctuation and escaped labels remain inert in the production browser renderer", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    const result = await page.evaluate(async () => {
      const { renderMarkdown } = await import("/assets/markdown.js");
      const destination =
        'https://example.invalid/sample_project/res_scene/file__final**.glb?x=" onmouseover="globalThis.injected=1';
      const section = document.createElement("section");
      section.id = "markdown-security-fixture";
      section.innerHTML = renderMarkdown(
        `[<img src=x onerror="globalThis.injected=1">](<${destination}>)\n\n[unsafe](javascript:globalThis.injected=1)`
      );
      document.body.appendChild(section);
      const link = section.querySelector("a");
      link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      return {
        destination,
        href: link.getAttribute("href"),
        label: link.querySelector(".link-chip-title").textContent,
        handlers: [...link.attributes].filter((attribute) => attribute.name.startsWith("on")).length,
        links: section.querySelectorAll("a").length,
        executable: section.querySelectorAll("img, script, svg:not(.ui-icon), iframe").length,
        injected: globalThis.injected
      };
    });
    expect(result.href).toBe(result.destination);
    expect(result.label).toBe('<img src=x onerror="globalThis.injected=1">');
    expect(result.handlers).toBe(0);
    expect(result.links).toBe(1);
    expect(result.executable).toBe(0);
    expect(result.injected).toBeUndefined();
  } finally {
    await dashboard.stop();
  }
});

// The flake this file kept producing: the composer becomes editable before the
// first catalog lands, so typing there raced the page restoring the default
// conversation over it. Holding the catalog until the typing happened makes
// that ordering independent of machine speed.
test("a draft typed while the first catalog loads stays in the composer", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  let releaseCatalog;
  const catalogHeld = new Promise((resolve) => {
    releaseCatalog = resolve;
  });
  try {
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId: "catalog_task", goal: "catalog arrives after the typing" }
    });
    // Both first-catalog paths: the event client's snapshot and the fallback read.
    await page.route(/\/api\/(tasks|events\/snapshot)$/, async (route) => {
      const response = await route.fetch();
      await catalogHeld;
      await route.fulfill({ response });
    });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("catalog 到达前输入的草稿");
    releaseCatalog();
    await expect(page.locator('.conversation-item[data-task="catalog_task"]')).toHaveCount(1);
    await expect(page.locator("#composer-input")).toHaveValue("catalog 到达前输入的草稿");
  } finally {
    releaseCatalog();
    await dashboard.stop();
  }
});

// The upload is the composer's content too, even before its attachment exists:
// a catalog restored on top of it would retire the upload.
test("an upload in flight when the first catalog loads keeps its attachment", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  let releaseCatalog;
  let releaseUpload;
  let uploadReached;
  const catalogHeld = new Promise((resolve) => (releaseCatalog = resolve));
  const uploadHeld = new Promise((resolve) => (releaseUpload = resolve));
  const uploading = new Promise((resolve) => (uploadReached = resolve));
  try {
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId: "catalog_task", goal: "catalog arrives mid-upload" }
    });
    await page.route(/\/api\/(tasks|events\/snapshot)$/, async (route) => {
      const response = await route.fetch();
      await catalogHeld;
      await route.fulfill({ response });
    });
    await page.route(/\/api\/uploads\?/, async (route) => {
      uploadReached();
      const response = await route.fetch();
      await uploadHeld;
      await route.fulfill({ response });
    });
    const backendBound = page.waitForRequest(/\/api\/models(\?.*)?$/);
    await page.goto(dashboard.base);
    await backendBound;
    await page.locator("#file-input").setInputFiles({
      name: "held.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("UPLOAD_HELD_BY_THE_FIRST_CATALOG")
    });
    await uploading;
    // The catalog lands while the attachment is still uploading.
    releaseCatalog();
    await expect(page.locator('.conversation-item[data-task="catalog_task"]')).toHaveCount(1);
    releaseUpload();
    await expect(page.locator("#attachment-strip")).toContainText("held.txt");
  } finally {
    releaseCatalog();
    releaseUpload();
    await dashboard.stop();
  }
});

// Between the backend bind and the first catalog the composer must stay on the
// conversation the link names, or typing goes into another conversation's draft.
test("a conversation link keeps typing that lands before the catalog", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  let releaseCatalog;
  const catalogHeld = new Promise((resolve) => (releaseCatalog = resolve));
  try {
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId: "linked_task", goal: "the linked conversation" }
    });
    await page.route(/\/api\/(tasks|events\/snapshot)$/, async (route) => {
      const response = await route.fetch();
      await catalogHeld;
      await route.fulfill({ response });
    });
    const backendBound = page.waitForRequest(/\/api\/models(\?.*)?$/);
    await page.goto(`${dashboard.base}/?task=linked_task`);
    // The model read follows the bind, so drafts already belong to the backend.
    await backendBound;
    await page.locator("#composer-input").fill("绑定后、目录前输入的草稿");
    releaseCatalog();
    await expect(page.locator(".conversation-item.active")).toHaveAttribute("data-task", "linked_task");
    await expect(page.locator("#composer-input")).toHaveValue("绑定后、目录前输入的草稿");
  } finally {
    releaseCatalog();
    await dashboard.stop();
  }
});

// A conversation link the catalog no longer lists must not hand typed text to
// another conversation's draft, where it would be saved but never shown again.
test("a stale conversation link keeps early typing in the composer", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  let releaseCatalog;
  const authorization = holdRendererAuthorization(page);
  const catalogHeld = new Promise((resolve) => (releaseCatalog = resolve));
  try {
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId: "other_task", goal: "the fallback conversation" }
    });
    await page.route(/\/api\/(tasks|events\/snapshot)$/, async (route) => {
      const response = await route.fetch();
      await catalogHeld;
      await route.fulfill({ response });
    });
    await page.goto(`${dashboard.base}/?task=deleted_task`);
    await authorization.entered;
    // Typed before the backend bind, exactly as when a page opens and someone
    // starts writing immediately.
    await page.locator("#composer-input").fill("过期链接下输入的草稿");
    authorization.release();
    releaseCatalog();
    await expect(page.locator('.conversation-item[data-task="other_task"]')).toHaveCount(1);
    await expect(page.locator(".conversation-item.active")).toHaveCount(0);
    await expect(page.locator("#composer-input")).toHaveValue("过期链接下输入的草稿");
  } finally {
    authorization.release();
    releaseCatalog();
    await dashboard.stop();
  }
});

test("a streamed artifact link completed mid-reply opens the artifact preview before text_end arrives", async ({
  page
}) => {
  let releaseLinkChunk;
  let releaseFinish;
  const linkGate = new Promise((resolve) => (releaseLinkChunk = resolve));
  const finishGate = new Promise((resolve) => (releaseFinish = resolve));
  let artifactAbsolutePath = "";
  const writeChunk = (response, delta, finish = null) =>
    response.write(
      `data: ${JSON.stringify({ id: "stream-art", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    );
  const provider = createServer(async (request, response) => {
    await readFixtureRequestBody(request);
    if (request.method !== "POST") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    writeChunk(response, { role: "assistant" });
    writeChunk(response, { content: "查看生成结果：\n\n`report.md`\n\n" });
    await linkGate;
    writeChunk(response, { content: `[汇总报告](<${artifactAbsolutePath}>)` });
    await finishGate;
    writeChunk(response, {}, "stop");
    response.end("data: [DONE]\n\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const dashboard = await startDashboard({
      modelEndpoint: `http://127.0.0.1:${provider.address().port}`,
      model: "fixture-model"
    });
    try {
      const taskId = "stream_artifact_click";
      await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
        data: { taskId, goal: "流式产物链接点击验收" }
      });
      const artifactsDir = join(dashboard.workspaceRoot, taskId, "artifacts");
      await mkdir(artifactsDir, { recursive: true });
      artifactAbsolutePath = join(artifactsDir, "report.md");
      await writeFile(artifactAbsolutePath, "# 流式预览正文\n\nSTREAMED_ARTIFACT_BODY\n");

      await page.goto(dashboard.base);
      await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
      await page.locator("#composer-input").fill("输出报告链接");
      await page.locator("#send-button").click();

      const streamingAnswer = page.locator("[data-streaming-answer]");
      await expect(streamingAnswer).toContainText("查看生成结果：", { timeout: 30_000 });
      await expect(streamingAnswer.locator(".file-chip")).toHaveText("report.md");
      await expect(streamingAnswer.locator(".file-chip-out")).toBeVisible();
      await streamingAnswer.evaluate((node) => {
        window.__savedStreamingAnswer = node;
      });

      // Stream the completed artifact link while holding the run open before text_end.
      releaseLinkChunk();
      const link = streamingAnswer.locator('[data-message-artifact="report.md"]');
      await expect(link).toBeVisible({ timeout: 30_000 });
      await expect(streamingAnswer.locator(".file-chip")).toHaveCount(1);
      await expect(link.locator(".file-chip-out")).toBeVisible();
      expect(await streamingAnswer.evaluate((node) => node === window.__savedStreamingAnswer)).toBe(true);
      await expect(page.locator('[data-answer-kind="final"]')).toHaveCount(0);

      // Click the freshly streamed link BEFORE text_end arrives and verify preview opens.
      await link.click();
      const drawer = page.locator("#artifact-drawer");
      await expect(drawer).toBeVisible({ timeout: 15_000 });
      await expect(drawer.locator(".artifact-drawer-title")).toContainText("report.md");
      await expect(drawer).toContainText("STREAMED_ARTIFACT_BODY");

      releaseFinish();
      await expect(page.locator('[data-answer-kind="final"]')).toContainText("汇总报告", { timeout: 30_000 });
      await expect(page.locator('[data-answer-kind="final"] .file-chip')).toHaveCount(1);
      expect(errors).toEqual([]);
    } finally {
      releaseLinkChunk();
      releaseFinish();
      await dashboard.stop();
    }
  } finally {
    releaseLinkChunk();
    releaseFinish();
    provider.closeAllConnections();
    await new Promise((done) => provider.close(done));
  }
});

test("file:// project links render as file chips and open the project preview at the referenced line", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  const taskId = "file_scheme_link_task";
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const projectDirectory = join(dashboard.root, "file-link-project");
    await mkdir(join(projectDirectory, "desktop"), { recursive: true });
    const targetFile = join(projectDirectory, "desktop", "main.cjs");
    await writeFile(join(projectDirectory, "desktop", "config.json"), '{"sample": "PROJECT_FILE_BODY"}');
    await writeFile(targetFile, "// line 1\nconst beforeApply = true;\n// line 3\n");
    const { project } = await (
      await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
        data: { projectName: "file 协议链接项目", projectDirectory }
      })
    ).json();
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId, goal: "验证 file:// 链接预览", projectId: project.projectId }
    });
    const detail = await (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks/${taskId}`)).json();
    const url = pathToFileURL(targetFile);
    const wrongDrivePath = "Z:/unrelated/artifacts/main.cjs";
    const shortPath = "...\\desktop\\config.json";
    const literal = "Z:\\unrelated\\desktop\\config.json";
    const nested = `desktop/${"packages/".repeat(10)}compare.test.js`;
    await mkdir(join(projectDirectory, dirname(nested)), { recursive: true });
    await writeFile(join(projectDirectory, nested), "\n".repeat(102) + "compareDurations();");
    const reply = [
      `- 入口：[desktop/main.cjs](${url}#L2-L3)，远端：[remote](file://other-host${url.pathname})\n- 正文路径：${targetFile}:3\n- 目录外：${wrongDrivePath}`,
      "",
      "- [main.cjs:2](desktop/main.cjs#L2)：入口。",
      `- [${nested}:103](${nested}:103)：比较结果测试。`,
      "",
      "| 类型 | 路径 |",
      "| --- | --- |",
      `| JSON | \`${shortPath}\` |`,
      "",
      "```",
      literal,
      "```"
    ].join("\n");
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
            { role: "user", content: "看看入口在哪", timestamp: 1 },
            { role: "assistant", content: reply, timestamp: 2, stopReason: "stop" }
          ]
        }
      })
    );
    await page.goto(dashboard.base);
    await expect(page.locator(".conversation-item.active")).toHaveAttribute("data-task", taskId);
    const final = page.locator('[data-answer-kind="final"]');
    const chip = final.locator("button.file-chip", { hasText: "desktop/main.cjs" });
    await expect(chip).toBeVisible();
    await expect(chip.locator(".file-chip-line")).toHaveText("L2");
    await expect(final.locator("a")).toHaveCount(0);
    await expect(final).toContainText(`[remote](file://other-host${url.pathname})`);
    // A full path outside the project opens too, but a drive path names a file only on Windows.
    await expect(final.locator(`.file-chip[title="${wrongDrivePath}"]`)).toHaveJSProperty(
      "tagName",
      process.platform === "win32" ? "BUTTON" : "SPAN"
    );

    await chip.click();
    const drawer = page.locator("#artifact-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(".drawer-tab.active")).toHaveText("main.cjs");
    await expect(drawer.locator(".code-line.is-target")).toContainText("const beforeApply = true;");
    await final.getByRole("button", { name: "main.cjs L3" }).locator(".file-chip-line").click();
    await expect(drawer.locator(".code-line.is-target")).toContainText("// line 3");
    const table = final.locator(".table-block");
    await table.getByRole("button", { name: shortPath }).click();
    await expect(drawer.locator(".drawer-tab.active")).toHaveText("config.json");
    await expect(drawer).toContainText("PROJECT_FILE_BODY");
    await drawer.getByRole("button", { name: "关闭预览" }).click();
    await expect(drawer).toBeHidden();
    const locations = final.locator(".code-references");
    const lines = locations.locator(".file-chip-line");
    await expect(lines).toHaveText(["L2", "L103"]);
    const second = locations.getByRole("button").nth(1);
    await expect(second).toHaveAttribute("title", `打开 ${nested}:103`);
    const alignment = () =>
      locations.locator("li").evaluateAll((rows) =>
        rows.map((row) => {
          const line = row.querySelector(".file-chip-line").getBoundingClientRect();
          const description = row.querySelector(".code-reference-description").getBoundingClientRect();
          return {
            right: line.right,
            left: description.left,
            stacked: description.top >= line.bottom,
            overflow: row.scrollWidth - row.clientWidth
          };
        })
      );
    const [firstRow, secondRow] = await alignment();
    expect(firstRow).toEqual(secondRow);
    expect(firstRow).toMatchObject({ stacked: false, overflow: 0 });
    expect(firstRow.right).toBeLessThan(firstRow.left);
    await lines.nth(1).click();
    await expect(drawer.locator(".drawer-tab.active")).toHaveText("compare.test.js");
    await expect(drawer.locator(".code-line.is-target")).toContainText("compareDurations();");
    await drawer.getByRole("button", { name: "关闭预览" }).click();
    await expect(drawer).toBeHidden();
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.copiedFileTable = text;
          }
        }
      })
    );
    await table.hover();
    await table.locator("[data-code-copy]").click();
    await expect
      .poll(() => page.evaluate(() => window.copiedFileTable))
      .toBe(`| 类型 | 路径 |\n| --- | --- |\n| JSON | ${shortPath} |`);
    const code = final.locator(".code-block");
    await code.hover();
    await code.locator("[data-code-copy]").click();
    await expect.poll(() => page.evaluate(() => window.copiedFileTable)).toBe(literal);
    await page.setViewportSize({ width: 408, height: 760 });
    await expect
      .poll(async () => (await alignment()).every((row) => row.stacked && !row.overflow))
      .toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});
