import { test, expect } from "@playwright/test";
import { copyFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dashboardWindow, developmentExecutable, launchDesktop } from "./desktop-runtime-helper.js";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { connectModelThroughUi, setupDialog } from "./model-provider-ui.js";

test("desktop references follow an original, independent of a copy of the same file", async () => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "formicand-attachments-native-"));
  const fixture = join(root, "documents");
  const note = join(fixture, "notes.md");
  let observed;
  const provider = await modelProtocolFixture("openai-completions", (body) => {
    const last = body.messages.at(-1);
    if (last.role === "tool") {
      observed = last.content;
      return { text: "已核对原件" };
    }
    const manifest = JSON.stringify(last.content).match(/upload-[0-9a-f-]{36}/g);
    if (!manifest) return { text: "没有附件" };
    return { name: "read_attachment", arguments: { id: manifest.at(-1) } };
  });
  let native;
  try {
    await mkdir(fixture);
    await writeFile(note, "first draft");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(FORMICAND_|PI_|EXA_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/.test(key)
      )
    );
    Object.assign(env, {
      FORMICAND_DESKTOP_DATA: root,
      FORMICAND_HOME: join(root, "home"),
      FORMICAND_AGENT_HOME: join(root, "agent"),
      PI_CODING_AGENT_DIR: join(root, "pi"),
      FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
      FORMICAND_DISABLE_SESSION_TITLES: "1",
      FORMICAND_DESKTOP_BACKGROUND: "1",
      PI_OFFLINE: "1"
    });
    native = await launchDesktop({
      executablePath: await developmentExecutable(),
      args: ["--use-mock-keychain", resolve(".")],
      env,
      timeout: 60_000
    });
    const page = await dashboardWindow(native);
    await page.locator('[data-first-use="model"]').click();
    await expect(setupDialog(page)).toBeVisible();
    await connectModelThroughUi(page, {
      baseUrl: provider.baseUrl,
      model: "attachment-fixture",
      apiKey: "local-attachment-fixture"
    });
    await page.locator("#new-project").click();
    await page.locator("#add-project-name").fill("附件验收");
    await page.locator("#add-project-directory").fill(fixture);
    await page.locator("#add-project-submit").click();
    await expect(page.locator("#add-project-modal")).toBeHidden();
    await expect(page.locator("#composer-project")).toContainText("附件验收");
    await page.locator("#composer-input").fill("核对所选原件");
    // The native OS dialog is the only stub. The actual bridge, host identity, store, preview and Pi tool all run.
    await native.evaluate(
      ({ dialog }, { note, fixture }) => {
        dialog.showOpenDialog = async (_window, options) => ({
          canceled: false,
          filePaths: [options.properties.includes("openDirectory") ? fixture : note]
        });
      },
      { note, fixture }
    );
    const cards = page.locator("#attachment-strip [data-upload-preview]");
    const button = page.locator("#conversation-pane .attach-button");
    // Actual native file paths cross Electron's context bridge only for selected originals.
    const drag = await page.context().newCDPSession(page);
    const drop = async (path, modifiers) => {
      const box = await page.locator("#composer-input").boundingBox();
      for (const type of ["dragEnter", "dragOver", "drop"])
        await drag.send("Input.dispatchDragEvent", {
          type,
          modifiers,
          x: box.x + 6,
          y: box.y + 6,
          data: { items: [], files: [path], dragOperationsMask: 3 }
        });
    };
    await drop(fixture, 0);
    await expect(cards).toContainText("文件夹");
    await page.locator("#attachment-strip [data-remove-attachment]").click();
    await drop(note, 1);
    await expect(cards).toContainText("本机引用");
    await page.locator("#attachment-strip [data-remove-attachment]").click();
    const originalImage = join(fixture, "original.png");
    await copyFile("web/assets/brand/formicand-icon.png", originalImage);
    await drop(originalImage, 1);
    await expect(cards).toContainText("本机引用");
    await cards.click();
    const viewer = page.locator(".attachment-preview");
    await expect(viewer.locator("img")).toBeVisible();
    await expect(page.locator("#artifact-drawer")).toBeHidden();
    await page.keyboard.press("Escape");
    // A reference must not silently reopen a cached copy after its source disappears.
    await rm(originalImage);
    await cards.click();
    await expect(viewer.getByRole("alert")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.locator("#attachment-strip [data-remove-attachment]").click();
    await drop(note, 0);
    await expect(cards).not.toContainText("本机引用");
    await drag.detach();
    await expect(cards).toHaveCount(1);
    await button.click();
    await page.locator('[data-att-pick="directory"]:visible').click();
    await expect(cards.nth(1)).toContainText("文件夹");
    await cards.nth(1).click();
    const content = page.locator("#artifact-drawer .drawer-content");
    await expect(content).toContainText("notes.md");
    await page.keyboard.press("Escape");
    await page.locator("#attachment-strip [data-remove-attachment]").nth(1).click();
    await button.click();
    await page.locator('[data-att-pick="file"]:visible').click();
    await expect(cards.nth(1)).toContainText("本机引用");
    await cards.nth(1).click();
    await expect(content).toContainText("first draft");
    await page.keyboard.press("Escape");
    await writeFile(note, "new original");
    await cards.first().click();
    await expect(content).toContainText("first draft");
    await page.keyboard.press("Escape");
    await cards.nth(1).click();
    await expect(content).toContainText("new original");
    await page.screenshot({ path: test.info().outputPath("desktop-reference.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("已核对原件", { timeout: 30_000 });
    await expect(page.locator(".chat-message.user .att-message")).toContainText("本机引用");
    expect(JSON.stringify(observed)).toContain("new original");
    await expect(page.locator("#conversation .att-message")).toContainText("本机引用");
  } finally {
    await native?.close();
    await stopNativeBackend(root);
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
});
