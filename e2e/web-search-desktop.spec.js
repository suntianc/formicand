import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { developmentExecutable, launchDesktop } from "./desktop-runtime-helper.js";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { openWebSearchSettings } from "./settings-helper.js";
import { exaMcpFixture, sourceConversationFixture } from "../test/exa-mcp-fixture.mjs";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { connectModelThroughUi, setupDialog } from "./model-provider-ui.js";
import { siteIcon } from "./source-preview-helper.js";

test("native App after normal model setup performs anonymous search and source fetch without a search key", async () => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "formicand-search-desktop-"));
  const exaServer = await exaMcpFixture(),
    provider = await modelProtocolFixture("openai-completions", sourceConversationFixture());
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:FORMICAND_|FORMICAND_|PI_|EXA_)/.test(name))
  );
  Object.assign(env, {
    FORMICAND_DESKTOP_DATA: root,
    FORMICAND_DESKTOP_BACKGROUND: process.env.FORMICAND_DESKTOP_BACKGROUND ?? "1",
    FORMICAND_HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
    FORMICAND_EXA_MCP_ENDPOINT: exaServer.endpoint,
    FORMICAND_WEB_LOCAL_READ: "0",
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1",
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0"
  });
  delete env.ELECTRON_RUN_AS_NODE;
  let native;
  try {
    native = await launchDesktop({
      executablePath: await developmentExecutable(),
      args: ["--use-mock-keychain", resolve(".")],
      env
    });
    const page = await native.firstWindow();
    await page.locator('[data-first-use="model"]').click();
    await expect(setupDialog(page)).toBeVisible();
    await connectModelThroughUi(page, {
      baseUrl: provider.baseUrl,
      model: "protocol-fixture",
      apiKey: "synthetic-model-key"
    });
    await expect(page.locator("#composer-input")).toBeVisible();
    const searchSettings = (body) =>
      page.evaluate(async (body) => {
        const nonce = window.formicandDesktop?.transportNonce;
        const response = await fetch("/api/web-search-settings", {
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
          headers: {
            ...(nonce ? { "x-formicand-desktop-nonce": nonce } : {}),
            ...(body ? { "content-type": "application/json" } : {})
          }
        });
        return response.json();
      }, body);
    const exaOf = (status) => status.services.find((service) => service.id === "exa");
    const fresh = await searchSettings();
    expect(fresh.enabled).toBe(true);
    expect(fresh.services.filter((service) => service.active).map((service) => service.id)).toEqual([
      "exa",
      "tavily",
      "firecrawl",
      "anysearch",
      "keenable"
    ]);
    expect(exaOf(fresh)).toMatchObject({ hasKey: false, active: true });
    expect(JSON.stringify(fresh)).not.toContain("ApiKey");
    // Only the local Exa fixture answers here; the other services would go to the network.
    const status = await searchSettings({
      services: {
        tavily: { enabled: false },
        firecrawl: { enabled: false },
        anysearch: { enabled: false },
        keenable: { enabled: false }
      }
    });
    expect(status.services.filter((service) => service.active).map((service) => service.id)).toEqual(["exa"]);
    await page.locator("#new-project").click();
    await page.locator("#add-project-name").fill("搜索验收项目");
    await page.locator("#add-project-directory").fill(root);
    await page.locator("#add-project-submit").click();
    await expect(page.locator("#add-project-modal")).toBeHidden();
    // Electron handles HTTP before Playwright routing. Exercise the actual preview
    // service with a cached site icon in this test's isolated desktop profile.
    const url = "https://example.org/paper";
    const site = new URL("/", url).href;
    const cache = join(root, "cache", "link-previews");
    await mkdir(cache, { recursive: true });
    await writeFile(
      join(cache, createHash("sha256").update(site).digest("hex") + ".json"),
      JSON.stringify({ url: site, title: "Site home", icon: siteIcon, fetchedAt: Date.now() })
    );
    await page.locator("#composer-input").fill("搜索相关论文，读取来源并附链接");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("来源读取成功", { timeout: 30_000 });
    await expect(page.locator(`#conversation .markdown-body a[href="${url}"] img`).first()).toBeVisible();
    expect(exaServer.calls.map((call) => call.name)).toEqual(["web_search_exa", "web_fetch_exa"]);
    // Exercise Electron's external link routing without launching the user's browser.
    await native.evaluate(({ shell }) => {
      globalThis.openedSources = [];
      shell.openExternal = async (url) => globalThis.openedSources.push(url);
    });
    const bar = page.locator("#conversation .reply-actions");
    const chip = bar.getByRole("button", { name: "1 个来源" });
    await expect(chip.locator("img")).toHaveAttribute("src", siteIcon);
    await chip.click();
    await bar.getByRole("link", { name: "Public paper" }).locator("img").click();
    await expect.poll(() => native.evaluate(() => globalThis.openedSources)).toEqual([url]);
    await expect(chip).toHaveAttribute("aria-expanded", "false");
    const search = await openWebSearchSettings(page);
    const master = search.locator("[data-search-enabled]");
    await master.click();
    await expect(master).toHaveAttribute("aria-checked", "false");
    await expect(master).toBeEnabled();
    expect((await searchSettings()).enabled).toBe(false);
    await master.click();
    await expect(master).toHaveAttribute("aria-checked", "true");
    await expect(master).toBeEnabled();
    const exa = search.locator('[data-service="exa"]');
    await exa.getByRole("button", { name: "设置 Exa 的密钥", exact: true }).click();
    await exa.locator('[name="exaApiKey"]').fill("synthetic-exa-key");
    await exa.getByRole("button", { name: "保存", exact: true }).click();
    await expect(exa.locator("[data-service-state]")).toHaveText("已填密钥");
    expect(exaOf(await searchSettings()).hasKey).toBe(true);
    await exa.getByRole("button", { name: "设置 Exa 的密钥", exact: true }).click();
    await exa.getByRole("button", { name: "清除密钥", exact: true }).click();
    await expect(exa.locator("[data-service-state]")).toHaveText("免注册");
    expect(exaOf(await searchSettings()).hasKey).toBe(false);
  } finally {
    await native?.close();
    // Stopping the isolated backend also ends the resident Main it left running:
    // quitting the App keeps it by design, and this run has no next turn.
    await stopNativeBackend(root);
    await provider.close();
    await exaServer.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
