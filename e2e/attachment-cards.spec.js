import { test, expect } from "./renderer-test.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

const textFile = (name, content = name) => ({ name, mimeType: "text/plain", buffer: Buffer.from(content) });
const sample = "changebot-agent-architecture-review-v2.1.md";
const longFile = textFile(sample, "# 系统设计\n\n第一版");
async function display(page, theme, scale = 1) {
  await page.evaluate(
    ({ theme, scale }) => {
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.setProperty("--text-scale", String(scale));
    },
    { theme, scale }
  );
  await page.evaluate(() => document.fonts.ready);
}
async function capture(page, name) {
  await page
    .locator("#conversation-pane")
    .screenshot({ path: test.info().outputPath(name + ".png"), animations: "disabled" });
}

test("a compact card keeps its suffix, expands the full draft list and folds long sent messages", async ({
  page
}) => {
  const provider = await modelProtocolFixture("openai-completions", () => ({ text: "已收到。" }));
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    await page.setViewportSize({ width: 1150, height: 790 });
    await page.goto(dashboard.base);
    const input = page.locator("#composer-input");
    const choose = page.locator("#file-input");
    const draft = page.locator("#attachment-strip");
    await input.fill("先阅读一下这个文档");
    await choose.setInputFiles(longFile);
    await expect(draft.locator("[data-upload-preview]")).toHaveAttribute("title", sample);
    await page.locator("#send-button").click();
    const sent = page.locator(".chat-message.user .att-message");
    await expect(sent.locator(".att-tail")).toHaveText(/v2\.1\.md$/);
    await expect(sent.locator("small")).toContainText("Markdown");
    await expect(page.locator('[data-answer-kind="final"]')).toContainText("已收到", { timeout: 30_000 });
    await input.fill("对照这版看看，有哪些变化？");
    await choose.setInputFiles(textFile("changebot-agent-architecture-review-v2.2.md"));
    await expect(draft.locator("[data-upload-preview]")).toHaveCount(1);
    for (const theme of ["dark", "light"]) {
      await display(page, theme);
      await capture(page, "single-" + theme);
    }
    const patch = "--- a/demo.ts\n+++ b/demo.ts\n@@ -12,1 +12,1 @@\n-const n = 1\n+const n = 2\n";
    await choose.setInputFiles([
      textFile("review.patch", patch),
      textFile(
        "notes.ipynb",
        JSON.stringify({
          cells: [
            { cell_type: "markdown", source: "# 概览" },
            { cell_type: "code", source: ["print(42)"] }
          ]
        })
      ),
      textFile("index.ts"),
      textFile("Makefile"),
      textFile("Dockerfile"),
      textFile(".gitignore"),
      textFile("data.csv")
    ]);
    const more = draft.locator(".att-more");
    await expect(more).toHaveText("+6");
    await expect(page.locator("#send-button")).toBeEnabled();
    await more.click();
    const all = draft.locator(".att-all");
    await expect(all.locator("[data-upload-preview]")).toHaveCount(8);
    expect(await all.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    await capture(page, "manager");
    await all.locator('[title="review.patch"]').click();
    const reader = page.locator("#artifact-drawer");
    await expect(reader.locator(".att-patch strong")).toHaveText("demo.ts");
    await expect(reader.locator('[data-kind="delete"] .drawer-line-number')).toHaveText("12");
    await expect(reader.locator('[data-kind="add"]')).toContainText("const n = 2");
    await reader.screenshot({ path: test.info().outputPath("patch.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    if (!(await all.isVisible())) await more.click();
    await all.locator('[title="notes.ipynb"]').click();
    await expect(reader).toContainText("# 概览");
    await reader.locator('[data-inspect="next"]').click();
    await expect(reader).toContainText("print(42)");
    await reader.screenshot({ path: test.info().outputPath("notebook.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    if (!(await all.isVisible())) await more.click();
    await all.locator("[data-remove-attachment]").last().click();
    await expect(all.locator("[data-upload-preview]")).toHaveCount(7);
    await page.keyboard.press("Escape");
    await expect(all).toBeHidden();
    await expect(more).toBeFocused();
    await page.locator("#send-button").click();
    const cards = sent.last();
    await expect(cards.locator(".att-toggle")).toContainText("还有 5 个文件");
    await expect(cards.locator(".att-row:visible")).toHaveCount(2);
    await cards.locator(".att-toggle").click();
    await expect(cards.locator(".att-row:visible")).toHaveCount(7);
    await expect
      .poll(() => cards.locator(".att-rows").evaluate((el) => el.scrollHeight > el.clientHeight))
      .toBe(true);
    await capture(page, "expanded");
    await cards.locator(".att-toggle").click();
    await expect(cards.locator(".att-row:visible")).toHaveCount(2);
    await page.setViewportSize({ width: 640, height: 800 });
    await display(page, "dark", 1.5);
    await choose.setInputFiles([
      longFile,
      textFile("project-configuration-with-an-extremely-long-name-01.swift"),
      textFile("test.txt")
    ]);
    await expect(more).toBeVisible();
    await expect(page.locator("#send-button")).toBeEnabled();
    for (const loc of [draft, cards, ...(await draft.locator(".att-row").all())]) {
      expect(await loc.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
    await capture(page, "narrow");
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

test("an image-only message keeps three tiles and its lightbox navigates hidden images", async ({ page }) => {
  const provider = await modelProtocolFixture("openai-completions");
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    await page.goto(dashboard.base);
    const buffer = await readFile("web/assets/brand/formicand-icon.png");
    await page
      .locator("#file-input")
      .setInputFiles([1, 2, 3, 4].map((i) => ({ name: i + ".png", mimeType: "image/png", buffer })));
    await expect(page.locator("#attachment-strip .att-more")).toHaveText("+2");
    await page.locator("#send-button").click();
    const pictures = page.locator(".chat-message.user .att-pictures");
    await expect(pictures.locator(".att-row:visible")).toHaveCount(3);
    await expect(pictures.locator(".att-count")).toHaveText("+1");
    await pictures.locator(".att-count").click();
    const viewer = page.locator(".attachment-preview");
    await expect(viewer.locator(".att-nav")).toContainText("3 / 4");
    await page.keyboard.press("ArrowRight");
    await expect(viewer.locator("img")).toHaveAttribute("alt", "4.png");
    await expect(viewer.locator("img")).toHaveAttribute("src", /^blob:/);
    await viewer.locator('[data-step="1"]').click();
    await expect(viewer.locator("img")).toHaveAttribute("alt", "1.png");
    await page.keyboard.press("Escape");
    await expect(viewer).toBeHidden();
    await capture(page, "images");
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

test("pasting files in the English composer preserves names, with explicit consent for a blocked reference", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.addInitScript(() => localStorage.setItem("formicand.language", "en"));
    await page.goto(dashboard.base);
    const entry = page.locator("#composer-input");
    await expect(page.locator("#conversation-pane .attach-button")).toHaveAttribute(
      "title",
      "Add attachments · Drop or paste files"
    );
    await entry.fill("Review these");
    await entry.evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File(["hello"], "plan.md", { type: "text/markdown" }));
      data.items.add(new File(["1,2"], "numbers.csv", { type: "text/csv" }));
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    });
    const draft = page.locator("#attachment-strip");
    await expect(draft.locator("[data-upload-preview]")).toHaveCount(2);
    await expect(draft.locator(".attachment-name").first()).toHaveText("plan.md");
    await expect(draft.locator(".attachment-name").last()).toHaveText("numbers.csv");
    await entry.evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File(["archive"], "project.txt", { type: "text/plain" }));
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, altKey: true, dataTransfer: data })
      );
    });
    await expect(draft.locator(".att-visible .att-resolve")).toHaveText("Upload a copy");
    await expect(draft.locator(".att-waiting small")).toContainText("Nothing uploaded.");
    await expect(page.locator("#send-button")).toBeDisabled();
    await draft.locator("[data-resolve-file]").click();
    await expect(draft.locator(".att-waiting")).toHaveCount(0);
    await expect(draft.locator(".att-more")).toHaveText("+1");
    await draft.locator(".att-more").click();
    await expect(draft.locator(".att-all [data-upload-preview]")).toHaveCount(3);
    await expect(draft.locator(".att-manager .att-title")).toHaveText("3 attachments");
    await expect(draft).not.toContainText(/\p{Script=Han}/u);
  } finally {
    await dashboard.stop();
  }
});

test("returning to a paginated archive restores the selected file and downloading preserves every byte", async ({
  page
}) => {
  const python = process.env.FORMICAND_PYTHON || "python3";
  const archive = test.info().outputPath("records.zip");
  await promisify(execFile)(python, [
    "-c",
    `import sys, zipfile
with zipfile.ZipFile(sys.argv[1],"w") as z:
    for i in range(175):
        z.writestr("source/file-"+str(i)+".md","Source "+str(i))`,
    archive
  ]);
  const provider = await modelProtocolFixture("openai-completions");
  const dashboard = await startDashboard({
    modelEndpoint: provider.baseUrl,
    env: { FORMICAND_PYTHON: python }
  });
  try {
    await page.goto(dashboard.base);
    await page.locator("#file-input").setInputFiles(archive);
    await page.locator("#attachment-strip [data-upload-preview]").click();
    const drawer = page.locator("#artifact-drawer");
    await expect(drawer.locator(".att-entry")).toHaveCount(100);
    await drawer.locator('[data-inspect="forward"]').click();
    await expect(drawer.locator(".att-entry")).toHaveCount(75);
    const file = drawer.locator('[data-att-entry="source/file-167.md"]');
    await file.scrollIntoViewIfNeeded();
    await file.click();
    await expect(drawer.locator(".att-section")).toContainText("Source 167");
    await drawer.locator('[data-inspect="root"]').click();
    await expect(file).toBeFocused();
    await expect(file).toBeInViewport();
    await drawer.screenshot({ path: test.info().outputPath("archive.png"), animations: "disabled" });
    await expect(drawer.locator(".att-entry")).toHaveCount(75);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      drawer.locator("[download]").first().click()
    ]);
    expect(download.suggestedFilename()).toBe("records.zip");
    expect(await readFile(await download.path())).toEqual(await readFile(archive));
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});
