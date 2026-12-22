import { test, expect } from "./renderer-test.js";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { readFixtureRequestBody } from "../test/http-request-body-fixture.mjs";
import { createTask } from "./p45-work-helpers.js";

const reply = (outside) =>
  `查询在 \`src/hazard/HazardQuery.kt:3\`，上传在 \`Shared.kt\`，另见 \`missing.kt\`、\`notes.txt:501\` 和项目外的 \`${outside}\`。`;

function complete(response, text) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const [delta, finish] of [[{ role: "assistant", content: text }], [{}, "stop"]])
    response.write(
      `data: ${JSON.stringify({ id: "file-preview", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`
    );
  response.end("data: [DONE]\n\n");
}

test("a file a reply names opens from the project folder or anywhere by its full path, previews on a ⌘ click in the browser, or offers the matches", async ({
  page
}) => {
  test.setTimeout(120_000);
  const elsewhere = await mkdtemp(join(tmpdir(), "formicand-outside-"));
  const outside = join(elsewhere, "outside-notes.md");
  await writeFile(outside, "# Outside\n\nkept beside the project\n");
  const provider = createServer(async (request, response) => {
    await readFixtureRequestBody(request);
    if (request.method !== "POST") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
      return;
    }
    complete(response, reply(outside));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const local = await startDashboard({
    modelEndpoint: `http://127.0.0.1:${provider.address().port}`,
    model: "fixture-model"
  });
  try {
    const project = local.workspaceRoot;
    await mkdir(join(project, "src", "hazard"), { recursive: true });
    await writeFile(
      join(project, "src", "hazard", "HazardQuery.kt"),
      "package hazard\n\nfun query(change: Change) = platforms.map { it.inspect(change) }\n"
    );
    for (const folder of ["web", "api"]) {
      await mkdir(join(project, folder), { recursive: true });
      await writeFile(join(project, folder, "Shared.kt"), `// ${folder} upload\n`);
    }
    await writeFile(
      join(project, "notes.txt"),
      Array.from({ length: 510 }, (_, i) => `project line ${i + 1}`).join("\n")
    );
    const taskId = "file-preview";
    await createTask(page, local, { taskId, goal: "说明实现位置", projectId: local.projectId });
    await page.goto(local.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    await page.locator("#composer-input").fill("实现在哪里");
    await page.locator("#send-button").click();
    const answer = page.locator('.chat-message.main[data-answer-kind="final"] .markdown-body');
    await expect(answer).toBeVisible({ timeout: 30_000 });
    await expect(answer.locator("button.file-chip")).toHaveCount(5);

    const drawer = page.locator("#artifact-drawer");
    await answer.locator("button.file-chip", { hasText: "HazardQuery.kt" }).click();
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(".drawer-tab.active")).toHaveText("HazardQuery.kt");
    await expect(drawer.locator(".code-line.is-target")).toContainText("fun query(change: Change)");
    // The drawer's left edge drags wider; the width is kept for the next file
    // and a double click restores the default.
    const edge = drawer.locator(".artifact-drawer-resizer");
    // The mouse needs the divider's settled screen coordinates.
    await expect(page.locator("body")).not.toHaveAttribute("data-layout-animating", "reader");
    const wide = (await drawer.boundingBox()).width;
    const max = (await page.locator("#work-entry").boundingBox()).width - 406;
    const grip = await edge.boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + 200);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 - 200, grip.y + 200, { steps: 4 });
    await page.mouse.up();
    await expect
      .poll(async () => Math.round((await drawer.boundingBox())?.width ?? 0))
      .toBe(Math.round(Math.min(max, wide + 200)));
    await drawer.locator("[data-close-drawer]").click();
    await answer.locator("button.file-chip", { hasText: "HazardQuery.kt" }).click();
    await expect(drawer).toBeVisible();
    await expect
      .poll(async () => Math.round((await drawer.boundingBox())?.width ?? 0))
      .toBe(Math.round(Math.min(max, wide + 200)));
    expect((await page.locator(".chat-body").boundingBox()).width).toBeGreaterThanOrEqual(400);
    await edge.dblclick();
    await expect
      .poll(async () => Math.round((await drawer.boundingBox())?.width ?? 0))
      .toBe(Math.round(wide));
    await drawer.locator("[data-close-drawer]").click();
    await answer.locator("button.file-chip", { hasText: "notes.txt" }).click();
    // One scroll for the whole file: the linked line is drawn and shown, and the start is a scroll away.
    const target = drawer.locator(".code-line.is-target");
    await expect(target).toContainText("project line 501");
    await expect(target).toBeInViewport();
    await expect(drawer.locator("[data-line-page]")).toHaveCount(0);
    await drawer.locator(".drawer-content").evaluate((node) => (node.scrollTop = 0));
    await expect(drawer.locator('[data-preview-line="1"]')).toBeInViewport();
    await drawer.locator(".drawer-content").evaluate((node) => (node.scrollTop = node.scrollHeight));
    await expect(drawer.locator('[data-preview-line="510"]')).toBeInViewport();
    await drawer.locator("[data-close-drawer]").click();
    // The browser has no host to hand a file to an application, so a ⌘/Ctrl click previews it.
    await answer
      .locator("button.file-chip", { hasText: "notes.txt" })
      .click({ modifiers: [process.platform === "darwin" ? "Meta" : "Control"] });
    await expect(drawer.locator(".code-line.is-target")).toContainText("project line 501");
    await expect(drawer.locator("[data-open-main]")).toHaveCount(0);
    await drawer.locator("[data-close-drawer]").click();

    await answer.locator("button.file-chip", { hasText: "Shared.kt" }).click();
    const choices = drawer.locator("[data-choose-file]");
    await expect(choices).toHaveText(["api/Shared.kt", "web/Shared.kt"]);
    await choices.filter({ hasText: "web/Shared.kt" }).click();
    await expect(drawer.locator(".drawer-tab.active")).toHaveText("Shared.kt");
    await expect(drawer.locator(".drawer-content")).toContainText("// web upload");

    await drawer.locator("[data-close-drawer]").click();
    await answer.locator("button.file-chip", { hasText: "outside-notes.md" }).click();
    await expect(drawer.locator(".drawer-tab.active")).toHaveText("outside-notes.md");
    await expect(drawer.locator(".drawer-content")).toContainText("kept beside the project");
    await drawer.locator("[data-close-drawer]").click();

    await answer.locator("button.file-chip", { hasText: "missing.kt" }).click();
    await expect(page.locator("#toast")).toContainText("项目里找不到这个文件");
  } finally {
    await local.stop();
    provider.closeAllConnections();
    await new Promise((done) => provider.close(done));
    await rm(elsewhere, { recursive: true, force: true });
  }
});
