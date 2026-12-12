import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { chooseAppearance } from "./settings-helper.js";
import { join } from "node:path";

/** Record each theme change's view transition: its kind, animation and the theme it lands on. */
async function recordSweeps(page) {
  await page.evaluate(() => {
    window.sweepLog = [];
    const start = document.startViewTransition.bind(document);
    document.startViewTransition = (update) => {
      const transition = start(update);
      void transition.ready.then(() => {
        const root = document.documentElement;
        const animation = document
          .getAnimations()
          .find((entry) => entry.effect?.pseudoElement === "::view-transition-new(root)");
        window.sweepLog.push({
          sweep: root.dataset.themeSweep,
          name: animation?.animationName,
          duration: animation?.effect.getTiming().duration,
          theme: root.dataset.theme ?? root.dataset.scheme
        });
      });
      return transition;
    };
  });
}

const sweeps = (page) => page.evaluate(() => window.sweepLog);

async function openMain(page, dashboard, appearance) {
  await page.addInitScript((value) => {
    if (!localStorage.getItem("formicand.appearance")) localStorage.setItem("formicand.appearance", value);
  }, appearance);
  await page.goto(dashboard.base);
  await recordSweeps(page);
}

test("choosing a theme spreads it from the top-left corner and then clears the overlay", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.emulateMedia({ colorScheme: "light" });
    await openMain(page, dashboard, "light");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await chooseAppearance(page, "dark");
    await expect
      .poll(() => sweeps(page))
      .toEqual([{ sweep: "arc", name: "theme-sweep", duration: 600, theme: "dark" }]);
    await expect(page.locator("html")).not.toHaveAttribute("data-theme-sweep");
    // Back to the light system, then the system turns dark: each change sweeps.
    await chooseAppearance(page, "system");
    await expect.poll(() => sweeps(page).then((log) => log.at(-1)?.theme)).toBe("light");
    await expect(page.locator("html")).not.toHaveAttribute("data-theme-sweep");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() => sweeps(page).then((log) => log.map((entry) => entry.theme)))
      .toEqual(["dark", "light", "dark"]);
    // Choosing the theme already shown changes nothing, so nothing sweeps.
    await chooseAppearance(page, "dark");
    await page.waitForTimeout(300);
    expect(await sweeps(page)).toHaveLength(3);
  } finally {
    await dashboard.stop();
  }
});

test("following the system sweeps on an OS change, and fades with reduced motion", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await openMain(page, dashboard, "system");
    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() => sweeps(page))
      .toEqual([{ sweep: "arc", name: "theme-sweep", duration: 600, theme: "light" }]);
    await expect(page.locator("html")).not.toHaveAttribute("data-theme-sweep");
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await expect
      .poll(() => sweeps(page).then((log) => log.at(-1)))
      .toMatchObject({ sweep: "fade", name: "theme-sweep-fade", theme: "dark" });
    await expect(page.locator("html")).not.toHaveAttribute("data-theme-sweep");
  } finally {
    await dashboard.stop();
  }
});

test("the Queen window keeps its colours until the system change sweeps over them", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 560 });
  const answers = {
    "/api/status": { version: "1" },
    "/api/devices": { devices: [] },
    "/api/pairing": { code: "formicand-agent://test", host: {}, expiresAt: new Date(Date.now() + 60000) },
    "/api/model": { model: null, hasKey: false, keyStore: "keychain" }
  };
  await page.route("https://queen.test/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname in answers) return route.fulfill({ json: answers[pathname] });
    return route.fulfill({ path: join("dist/agent/window", pathname) });
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("https://queen.test/index.html");
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await expect(page.locator("html")).toHaveAttribute("data-scheme", "dark");
  const dark = await background();
  await recordSweeps(page);
  await page.emulateMedia({ colorScheme: "light" });
  await expect
    .poll(() => sweeps(page))
    .toEqual([{ sweep: "arc", name: "theme-sweep", duration: 600, theme: "light" }]);
  await expect(page.locator("html")).not.toHaveAttribute("data-theme-sweep");
  await expect(page.locator("html")).toHaveAttribute("data-scheme", "light");
  expect(await background()).not.toBe(dark);
});
