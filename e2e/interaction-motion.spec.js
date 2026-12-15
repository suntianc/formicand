import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

/**
 * Scripted motion runs through the Web Animations API, so every call is
 * recorded with a description of its target; CSS motion is read back from
 * the computed style while it runs.
 */
const recordAnimations = () => {
  window.__animated = [];
  const animate = Element.prototype.animate;
  Element.prototype.animate = function (...args) {
    const node = this;
    window.__animated.push({
      id: node.id,
      classes: String(node.className?.baseVal ?? node.className ?? ""),
      key: node.dataset.viewKey,
      href: node.querySelector?.("use")?.getAttribute("href") ?? ""
    });
    return animate.apply(this, args);
  };
};
const animated = (page) => page.evaluate(() => window.__animated);
const reset = (page) => page.evaluate(() => (window.__animated = []));

test("interactions move: arrivals, copy, dialogs and sidebar rows", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(recordAnimations);
  const provider = await modelProtocolFixture("openai-completions", async () => ({
    text: "好的，已经处理完。"
  }));
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("第一条消息");
    await page.locator("#send-button").click();
    await expect(page.locator(".chat-message.main").last()).toContainText("已经处理完", { timeout: 30000 });
    await expect(page.locator("#send-button")).toHaveAccessibleName("发送", { timeout: 30000 });

    // A new conversation joins the sidebar by growing into place.
    expect((await animated(page)).some((entry) => entry.classes.includes("conversation-row"))).toBe(true);

    // A message sent into the open conversation slides in; earlier ones stay still.
    await reset(page);
    await page.locator("#composer-input").fill("第二条消息");
    await page.locator("#send-button").click();
    await expect(page.locator(".chat-message.user")).toHaveCount(2);
    await expect(page.locator(".chat-message.main")).toHaveCount(2, { timeout: 30000 });
    const arrivals = (await animated(page)).filter((entry) => entry.classes.includes("chat-message"));
    expect(arrivals.some((entry) => entry.classes.includes("user"))).toBe(true);
    expect(arrivals.length, JSON.stringify(arrivals)).toBeLessThanOrEqual(3);

    await expect(page.locator(".chat-message.main").last()).toContainText("已经处理完", { timeout: 30000 });
    await expect(page.locator("#send-button")).toHaveAccessibleName("发送", { timeout: 30000 });
    // Copying a message turns its icon into a check that pops, then back.
    await reset(page);
    const message = page.locator(".chat-message.user").last();
    await message.hover();
    const copy = message.locator("[data-user-copy]");
    await copy.click();
    await expect(copy.locator("use")).toHaveAttribute("href", "#i-check");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("第二条消息");
    expect((await animated(page)).some((entry) => entry.href === "#i-check")).toBe(true);
    await expect(copy.locator("use")).toHaveAttribute("href", "#i-copy", { timeout: 3000 });

    // A project group folds and unfolds smoothly in the sidebar.
    await reset(page);
    const projectButton = page.locator("[data-project-id]").first();
    const projectList = projectButton.locator("../..").locator(".conversation-list");
    await projectButton.click();
    await expect(projectButton).toHaveAttribute("aria-expanded", "false");
    await expect(projectList).toBeHidden();
    expect((await animated(page)).some((entry) => entry.classes.includes("conversation-list"))).toBe(true);
    await reset(page);
    await projectButton.click();
    await expect(projectButton).toHaveAttribute("aria-expanded", "true");
    await expect(projectList).toBeVisible();
    expect((await animated(page)).some((entry) => entry.classes.includes("conversation-list"))).toBe(true);

    // A dialog's card rises in over a fading backdrop.
    await reset(page);
    const settings = page.locator("[data-project-settings]").first();
    await settings.locator("..").hover();
    await settings.click();
    await page.getByRole("menuitem", { name: "重命名项目", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "重命名项目", exact: true })).toBeVisible();
    expect((await animated(page)).some((entry) => /modal-card|app-dialog/.test(entry.classes))).toBe(true);
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

test("reduced motion keeps every interaction still", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(recordAnimations);
  const provider = await modelProtocolFixture("openai-completions", async () => ({ text: "好的。" }));
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("第一条消息");
    await page.locator("#send-button").click();
    await expect(page.locator(".chat-message.main").last()).toContainText("好的", { timeout: 30000 });
    await expect(page.locator("#send-button")).toHaveAccessibleName("发送", { timeout: 30000 });
    await page.locator("#composer-input").fill("第二条消息");
    await page.locator("#send-button").click();
    await expect(page.locator(".chat-message.main")).toHaveCount(2, { timeout: 30000 });
    const projectButton = page.locator("[data-project-id]").first();
    const projectList = projectButton.locator("../..").locator(".conversation-list");
    await projectButton.click();
    await expect(projectList).toBeHidden();
    await projectButton.click();
    await expect(projectList).toBeVisible();
    const moved = (await animated(page)).filter((entry) =>
      /chat-message|conversation-row|conversation-list|modal-card/.test(entry.classes)
    );
    expect(moved).toEqual([]);
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

test("looping effects sleep offscreen and the app motion setting overrides the OS", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(dashboard.base);
    await page.evaluate(async () => {
      const { thinkingMark } = await import("/assets/ui/thinking-mark.js");
      window.formicandPreferences.setMotion("off");
      const host = document.createElement("div");
      host.id = "motion-probe";
      host.style.cssText = "position:fixed;top:0;left:0;width:100px;height:50px;overflow:auto";
      host.innerHTML =
        thinkingMark("test") +
        '<div class="app-dialog"><div class="dialog-actions"><button aria-busy="true">保存</button></div></div><div style="height:300px"></div>';
      document.body.append(host);
    });
    const host = page.locator("#motion-probe");
    const states = () =>
      host.evaluate((node) =>
        node
          .getAnimations({ subtree: true })
          .filter((a) => a.effect.target.closest("formicand-thinking") || a.animationName === "ui-spin")
          .map((a) => a.playState)
          .sort()
      );
    await expect.poll(states).toEqual(Array(4).fill("running"));
    await host.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await expect.poll(states).toEqual(Array(4).fill("paused"));
    // Changing the preference while the row is clipped also releases its tracks.
    await page.evaluate(() => window.formicandPreferences.setMotion("on"));
    await expect.poll(states).toEqual([]);
    await page.evaluate(() => window.formicandPreferences.setMotion("off"));
    await host.evaluate((node) => {
      node.scrollTop = 0;
    });
    await expect.poll(states).toEqual(Array(4).fill("running"));
    const detached = await host.evaluate(async (node) => {
      const effects = node.getAnimations({ subtree: true });
      node.remove();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const states = effects.map((effect) => effect.playState);
      document.body.append(node);
      return states;
    });
    expect(detached).toEqual(Array(4).fill("idle"));
    await host.evaluate((node) => {
      node.scrollTop = 0;
    });
    await expect.poll(states).toEqual(Array(4).fill("running"));
    await page.evaluate(() => window.formicandPreferences.setMotion("on"));
    await expect.poll(states).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test.describe("local thinking motion", () => {
  test.use({ timezoneId: "Asia/Kathmandu" });
  test("a wait follows the viewer's clock across all three boundaries and midnight", async ({ page }) => {
    const dashboard = await startConfiguredDashboard();
    try {
      const instant = (day, time) => new Date(`2026-12-${day}T${time}+05:45`);
      await page.clock.install({ time: instant(15, "04:59:00") });
      await page.goto(dashboard.base);
      await page.evaluate(async () => {
        const { thinkingMark } = await import("/assets/ui/thinking-mark.js");
        const pair = document.createElement("div");
        pair.id = "local-day-probe";
        pair.style.cssText = "position:fixed;top:10px;left:10px;display:flex";
        pair.innerHTML = thinkingMark("main") + thinkingMark("queen");
        document.body.append(pair);
      });
      const pair = page.locator("#local-day-probe");
      const periods = () =>
        pair.evaluate((el) => el.getAnimations({ subtree: true }).map((a) => a.effect.getTiming().duration));
      const advance = async (day, time, duration) => {
        await page.clock.fastForward(instant(day, time).getTime() - (await page.evaluate(() => Date.now())));
        await expect.poll(periods).toEqual(Array(6).fill(duration));
      };
      await expect.poll(periods).toEqual(Array(6).fill(2110));
      await advance(15, "05:00:00", 1570);
      await advance(15, "12:00:00", 1810);
      await advance(15, "18:00:00", 2110);
      await advance(16, "00:00:00", 2110);
      await advance(16, "05:00:00", 1570);
      await pair.evaluate((el) => el.remove());
    } finally {
      await dashboard.stop();
    }
  });
});
