import { join } from "node:path";
import { test, expect, fixtureRequest } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { fakePrograms } from "../test/fixtures/local-programs.mjs";
import { openBuiltinAgent, leaveSettings } from "./model-provider-ui.js";

async function withPrograms(page, configure, check) {
  let cleanup;
  const fake = await fakePrograms({
    after: (close) => {
      cleanup = close;
    }
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const config = await configure(fake);
    const dashboard = await startConfiguredDashboard({
      config: { localPrograms: fake.settings, ...config },
      env: { HOME: fake.home, USERPROFILE: fake.home }
    });
    fake.cleanup(dashboard.stop);
    const request = async (path, data) => {
      const res = await fixtureRequest(page, data ? "post" : "get", dashboard.base + "/api/" + path, {
        data
      });
      expect(res.status()).toBe(200);
      return res.json();
    };
    await page.goto(dashboard.base);
    const panel = await openBuiltinAgent(page, "reviewer");
    const trigger = panel.locator("[data-agent-model]");
    const menu = page.locator("#agent-model-menu");
    await check({
      panel,
      menu,
      trigger,
      request,
      fake,
      sources: menu.locator(".model-sources"),
      models: menu.locator(".model-results"),
      rail: menu.getByRole("slider"),
      search: menu.getByRole("searchbox")
    });
    expect(errors).toEqual([]);
  } finally {
    await cleanup();
  }
}

const reviewer = { profileId: "local:antigravity#pro", thinkingLevel: "high", runPermission: "full" };
const withReviewer = () => ({ roleModels: { version: 1, host: { reviewer } } });

test("an Agent can retry a failed API catalog with local programs available and keep keyboard focus", async ({
  page
}) => {
  let failed = true;
  await page.route(/\/api\/models(\?.*)?$/, (route) =>
    failed ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.continue()
  );
  await withPrograms(
    page,
    () => ({}),
    async ({ trigger, menu, sources, models, search }) => {
      await trigger.click();
      await expect(sources.getByText("Claude")).toBeVisible();
      const retry = menu.getByRole("button", { name: "重试" });
      await expect(retry).toBeVisible({ timeout: 2000 });
      failed = false;
      await search.press("ArrowDown");
      await expect(retry).toBeFocused();
      await retry.press("Enter");
      await expect(models.getByRole("option").first()).toContainText("browser-fixture");
      await expect(search).toBeFocused();
      await expect(menu.locator(".model-inherit")).toHaveAccessibleName(/沿用 Maestro.*browser-fixture/);
      await search.press("Escape");
      await expect(trigger).toBeFocused();
    }
  );
});

test("Reviewer opens on the local model, keyboard selection saves its exact profile and keeps inheritance live", async ({
  page
}) => {
  await withPrograms(
    page,
    withReviewer,
    async ({ panel, trigger, menu, sources, models, rail, search, request }) => {
      const saved = async () =>
        (await request("agents?scope=global")).agents.find((a) => a.name === "reviewer").builtin.settings;
      await trigger.press("ArrowUp");
      await expect(search).toBeFocused();
      await expect(sources.getByRole("option", { selected: true })).toHaveText("Antigravity");
      await expect(models.getByRole("option", { selected: true })).toContainText("PRO");
      await expect(trigger).toHaveAccessibleName(/模型.*PRO.*高.*Antigravity/);
      await expect(menu.getByRole("meter")).toHaveCount(3);
      await expect(menu.getByRole("meter").nth(1)).toHaveAttribute("aria-valuenow", "100");
      await expect(menu.getByRole("meter").nth(1)).toHaveClass(/is-warning/);
      await expect(menu.getByRole("meter").first()).not.toHaveClass(/is-warning/);
      await search.press("Tab");
      const inherit = menu.getByRole("button", { name: /沿用 Maestro.*browser-fixture.*高/ });
      await expect(inherit).toBeFocused();
      await inherit.press("Tab");
      await page.keyboard.press("ArrowUp");
      await expect(sources.getByRole("option", { selected: true })).toHaveText("Codex");
      await expect(models.getByRole("option")).toHaveCount(2);
      await page.keyboard.press("ArrowRight");
      await models.press("Enter");
      await expect(trigger).toContainText("Codex");
      await models.press("Tab");
      await expect(menu.getByRole("button", { name: "恢复默认" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(rail).toBeFocused();
      await rail.press("Home");
      await expect(trigger).toHaveAccessibleName(/Model.*低.*Codex/);
      await rail.press("Escape");
      await expect(trigger).toBeFocused();
      await panel.locator("[data-agent-save]").click();
      await expect
        .poll(saved)
        .toEqual({ profileId: "local:codex#model", thinkingLevel: "low", runPermission: "full" });
      await expect(panel.locator("[data-agent-save]")).toBeEnabled();

      await trigger.click();
      await expect(models.getByRole("option", { selected: true })).toContainText("Model");
      await inherit.click();
      await expect(inherit).toHaveAttribute("aria-pressed", "true");
      await expect(trigger).toContainText("browser-fixture");
      await expect(menu).toBeVisible();
      await page.keyboard.press("Escape");
      await panel.locator("[data-agent-save]").click();
      await expect.poll(saved).toEqual({ runPermission: "full" });
      await leaveSettings(page);
      await page.locator("#model-select").click();
      const main = page.locator("#model-menu");
      await expect(main.getByText("本机程序")).toHaveCount(0);
      await main.getByText("最近用过").click();
      await expect(main.getByText("还没有最近用过的模型")).toBeVisible();
      await main.getByRole("searchbox").fill("Codex");
      await expect(main.getByText("没有匹配的模型")).toBeVisible();
    }
  );
});

test("a custom Agent inherits its role's local model and saves a new local profile without a redundant API model", async ({
  page
}) => {
  await withPrograms(page, withReviewer, async ({ panel, trigger, menu, sources, models, request }) => {
    const definition = {
      name: "auditor",
      description: "check",
      permission: "read",
      runPermission: "auto",
      prompt: ""
    };
    await request("agents/save", { target: { scope: "global" }, definition });
    await leaveSettings(page);
    await openBuiltinAgent(page, "reviewer");
    await panel.locator('[data-agent-select="global:auditor"]').click();
    await trigger.click();
    const inherit = menu.locator(".model-inherit");
    await expect(inherit).toHaveAccessibleName(/沿用 Reviewer.*PRO.*高/);
    await expect(inherit).toHaveAttribute("aria-pressed", "true");
    await sources.getByText("Claude").click();
    await models.getByText("Lite").click();
    await expect(menu.getByRole("slider")).toHaveCount(0);
    await expect(trigger).toContainText("Lite");
    await page.keyboard.press("Escape");
    await panel.locator("[data-agent-save]").click();
    await expect
      .poll(async () => {
        const saved = (await request("agents?scope=global")).agents.find(
          (a) => a.name === definition.name
        ).definition;
        return [saved.profile, saved.model, saved.runPermission];
      })
      .toEqual(["local:claude#lite", undefined, "auto"]);
  });
});

test("sign-in and installation states keep focus and refresh through local program events at minimum size", async ({
  page
}) => {
  await page.setViewportSize({ width: 752, height: 700 });
  const logins = [];
  await page.route("**/api/local-programs/login", (route) => {
    logins.push(route.request().postDataJSON());
    return route.fulfill({ json: { opened: true } });
  });
  await withPrograms(
    page,
    async (fake) => {
      await fake.set("codex", "login");
      fake.settings.antigravity = { executablePath: join(fake.home, "missing", "agy") };
    },
    async ({ trigger, sources, menu, models, fake, request }) => {
      await trigger.click();
      const codex = sources.getByRole("option", { name: /Codex/ });
      await codex.click();
      const login = menu.getByRole("button", { name: "打开终端登录" });
      await expect(login).toBeInViewport({ ratio: 1 });
      await expect(menu.getByText("Codex 还没登录")).toBeVisible();
      await expect(menu.getByText("在终端运行 codex login")).toBeVisible();
      await expect(menu.getByRole("slider")).toHaveCount(0);
      await codex.press("ArrowRight");
      await expect(login).toBeFocused();
      await login.press("Enter");
      await expect.poll(() => logins).toEqual([{ program: "codex" }]);
      await login.press("ArrowLeft");
      await expect(codex).toBeFocused();
      await codex.press("ArrowDown");
      await expect(menu.getByText("没有找到 Antigravity")).toBeVisible();
      await expect(menu.getByText("需要 agy 1.5.1 或更高版本")).toBeVisible();
      const install = menu.getByRole("link", { name: "查看安装方法" });
      await page.keyboard.press("ArrowRight");
      await expect(install).toBeFocused();
      await expect(install).toHaveAttribute("href", /^https:\/\/antigravity\.google\//);
      await install.press("Tab");
      const refresh = menu.getByRole("button", { name: "重新检测" });
      await expect(refresh).toBeFocused();
      await expect(refresh).toBeInViewport({ ratio: 1 });
      await expect(menu).toBeInViewport({ ratio: 1 });
      await codex.click();
      await fake.set("codex");
      // The real detector throttles repeated requests immediately after a completed probe.
      const checked = (await request("local-programs")).programs.find((p) => p.program === "codex").checkedAt;
      await expect.poll(() => Date.now() - Date.parse(checked)).toBeGreaterThan(750);
      const posted = page.waitForRequest("**/api/local-programs/refresh");
      await refresh.click();
      expect((await posted).postDataJSON()).toEqual({ program: "codex" });
      await expect(models.getByText("Model")).toBeVisible();
      await expect(login).toHaveCount(0);
      await expect(menu).toBeInViewport({ ratio: 1 });
    }
  );
});

for (const theme of ["light", "dark"]) {
  test(
    "the shared picker fits the minimum window, searches both source types and preserves the active row on refresh in " +
      theme,
    async ({ page }) => {
      await page.setViewportSize({ width: 752, height: 700 });
      await page.addInitScript((theme) => localStorage.setItem("formicand.appearance", theme), theme);
      const profileId = "local:claude#long-84";
      const levels = ["low", "medium", "high"];
      const many = Array.from({ length: 86 }, (_, index) => ({
        id: "long-" + index,
        name: index === 84 ? "browser-fixture" : "Model " + index,
        profileId: "local:claude#long-" + index,
        levels,
        defaultEffort: "medium"
      }));
      const local = {
        program: "claude",
        status: "ready",
        models: many,
        limits: [
          { windowMinutes: 300, usedPercent: 80 },
          ...Array.from({ length: 4 }, (_, i) => ({ name: "Pool " + i, usedPercent: 10 })),
          { windowMinutes: 10080, usedPercent: 80.5 }
        ]
      };
      let response = { programs: [local, { program: "codex", status: "disabled", models: [] }] };
      await page.route("**/api/local-programs", (r) => r.fulfill({ json: response }));
      await withPrograms(
        page,
        () => ({ roleModels: { version: 1, host: { reviewer: { profileId } } } }),
        async ({ menu, trigger, sources, models, search, rail }) => {
          await trigger.click();
          await expect(menu).toBeInViewport({ ratio: 1 });
          await expect(sources.getByText("Codex")).toHaveCount(0);
          await expect(sources.getByRole("option", { selected: true })).toHaveText("Claude");
          const active = models.getByRole("option", { selected: true });
          await expect(active).toHaveAttribute("data-profile", profileId);
          await expect(active).toBeInViewport({ ratio: 1 });
          await expect(menu).toHaveCSS(
            "background-color",
            theme === "light" ? "rgb(255, 255, 255)" : "rgb(35, 36, 39)"
          );
          await expect(menu.getByRole("meter").first()).not.toHaveClass(/is-warning/);
          await expect(menu.getByRole("meter").last()).toHaveClass(/is-warning/);
          await sources.getByRole("option", { selected: true }).press("Tab");
          const quotas = menu.getByRole("region", { name: "额度" });
          await expect(quotas).toBeFocused({ timeout: 2000 });
          await quotas.press("End");
          await expect(menu.getByRole("meter").last()).toBeInViewport({ ratio: 1 });
          await quotas.press("Tab");
          await expect(models).toBeFocused();
          await expect(rail).toBeInViewport({ ratio: 1 });
          await search.fill("BROWSER-fixture");
          await expect(menu.locator(".model-result-group")).toHaveText(["本机程序", "API 供应商"]);
          await expect(menu.locator(".model-result-source")).toHaveText(["Claude", "当前连接"]);
          await models.getByRole("option", { selected: true }).click();
          await rail.press("End");
          await search.clear();
          await expect(active).toBeInViewport({ ratio: 1 });
          await sources.locator('[data-source="api:default"]').click();
          await models.getByRole("option").click();
          await sources.getByText("最近用过").click();
          await models.getByRole("option", { name: /browser-fixture.*高.*Claude/ }).click();
          await expect(trigger).toHaveAccessibleName(/browser-fixture.*高.*Claude/);
          await page.keyboard.press("Escape");
          response = { programs: [{ program: "claude", status: "unknown", models: [], refreshing: true }] };
          await trigger.click();
          await expect(models).toHaveAttribute("aria-busy", "true");
          await expect(active).toBeInViewport({ ratio: 1 });
          await expect(menu.getByRole("meter")).toHaveCount(6);
          await page.setViewportSize({ width: 1440, height: 900 });
          await expect(menu).toHaveCSS("height", "472px");
          await expect(active).toBeInViewport({ ratio: 1 });
          await expect(menu.getByRole("slider")).toBeInViewport({ ratio: 1 });
          await page.keyboard.press("Escape");
          await leaveSettings(page);
          await page.setViewportSize({ width: 752, height: 700 });
          const main = page.locator("#model-menu");
          await page.locator("#model-select").click();
          await expect(main).toBeInViewport({ ratio: 1 });
          await expect(main).toHaveCSS("width", "476px");
          await expect(main.locator(".model-sources")).toHaveCSS("width", "152px");
          await expect(main.getByRole("slider")).toBeInViewport({ ratio: 1 });
          await main.getByText("最近用过").click();
          await expect(main.locator(".model-result-source")).toHaveText(["当前连接"]);
        }
      );
    }
  );
}
