import { test, expect } from "@playwright/test";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { connectModelThroughUi, setupDialog } from "./model-provider-ui.js";
import { launchDesktop } from "./desktop-runtime-helper.js";

test("desktop response links use the system browser and backend URLs cannot open another window", async () => {
  test.setTimeout(90000);
  const root = await mkdtemp(join(tmpdir(), "formicand-desktop-links-"));
  const project = join(root, "project");
  await mkdir(project);
  const provider = await modelProtocolFixture("openai-completions", () => ({
    text: "参考资料：[产品文档](https://example.com/reference?q=formicand#section)"
  }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:FORMICAND_|FORMICAND_|PI_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/.test(name)
    )
  );
  Object.assign(env, {
    FORMICAND_DESKTOP_DATA: join(root, "profile"),
    FORMICAND_HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1",
    PI_OFFLINE: "1"
  });
  let native;
  const errors = [];
  try {
    native = await launchDesktop({
      executablePath: createRequire(import.meta.url)("electron"),
      args: ["--use-mock-keychain", resolve(".")],
      env,
      timeout: 60000
    });
    const page = await native.firstWindow();
    page.on("pageerror", (error) => errors.push(error.message));
    // Saving applies the provider in place; the window keeps its origin.
    await page.locator('[data-first-use="model"]').click();
    await expect(setupDialog(page)).toBeVisible();
    await connectModelThroughUi(page, {
      baseUrl: provider.baseUrl,
      model: "protocol-fixture",
      apiKey: "local-external-link-fixture"
    });
    await expect(page.locator("#model-select")).toContainText("protocol-fixture");
    await page.locator("#new-project").click();
    await page.locator("#add-project-name").fill("链接验收项目");
    await page.locator("#add-project-directory").fill(project);
    await page.locator("#add-project-submit").click();
    await expect(page.locator("#add-project-modal")).toBeHidden();
    await native.evaluate(({ shell }) => {
      globalThis.openedExternalLinks = [];
      // Observe routing without launching or navigating the user's browser.
      shell.openExternal = async (url) => globalThis.openedExternalLinks.push(url);
    });
    await page.locator("#composer-input").fill("请显示普通参考资料链接。");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("参考资料");
    await expect(page.locator("#stop-button")).toBeHidden();
    // Inline links reveal their domain on hover or keyboard focus.
    const reference = page.getByRole("link", { name: "产品文档" });
    await expect(reference.locator(".link-chip-title")).toHaveText("产品文档");
    await expect(reference.locator(".link-chip-host")).toHaveText("example.com");
    await reference.click();
    await expect
      .poll(() => native.evaluate(() => globalThis.openedExternalLinks))
      .toEqual(["https://example.com/reference?q=formicand#section"]);
    await expect(page.locator("#artifact-drawer")).toBeHidden();
    expect(await native.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);

    // Only the existing dashboard window has the backend session. Local URLs must stay in it.
    const original = page.url();
    expect(await page.evaluate(() => window.open("/assets/ui/language-en.js", "_blank") === null)).toBe(true);
    expect(
      await native.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map(({ webContents }) => {
          const { nodeIntegration, contextIsolation, sandbox } = webContents.getLastWebPreferences();
          return { url: webContents.getURL(), nodeIntegration, contextIsolation, sandbox };
        })
      )
    ).toEqual([{ url: original, nodeIntegration: false, contextIsolation: true, sandbox: true }]);
    expect(await native.evaluate(() => globalThis.openedExternalLinks)).toEqual([
      "https://example.com/reference?q=formicand#section"
    ]);
    expect(errors).toEqual([]);
  } finally {
    await native?.close();
    // The backend outlives the window by design; stop this test's own (#35), found
    // under the desktop data root (FORMICAND_DESKTOP_DATA), not FORMICAND_HOME.
    await stopNativeBackend(join(root, "profile"));
    await provider.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
