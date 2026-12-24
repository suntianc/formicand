import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { createProject, createTask } from "./p45-work-helpers.js";
import { seedRequirement } from "./p45-requirement-fixture.js";

test("the title row names the project, the requirement and walks back and forward through conversations", async ({
  page
}, testInfo) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const project = await createProject(page, dashboard, "顶栏项目", testInfo.outputPath("titlebar-project"));
    const seeded = await seedRequirement(page, dashboard, project, {
      title: "按分数文件汇总总分",
      phase: "review"
    });
    await createTask(page, dashboard, {
      taskId: "titlebar-b",
      goal: "第二个会话",
      projectId: project.projectId
    });
    await page.goto(`${dashboard.base}/?task=${encodeURIComponent(seeded.session.taskId)}`);
    const back = page.locator("#history-back");
    const forward = page.locator("#history-forward");
    const title = page.locator("#topbar-task");

    // Where the conversation lives and what it is working on.
    await expect(page.locator("#topbar-project")).toBeVisible();
    await expect(page.locator("[data-topbar-project-name]")).toHaveText("顶栏项目");
    const chip = page.locator("#topbar-requirement");
    await expect(chip).toHaveText("需求进度");
    await expect(chip).toHaveAttribute("title", "查看需求进度：按分数文件汇总总分");
    await expect(back).toBeDisabled();
    await expect(forward).toBeDisabled();
    const first = await title.textContent();

    // The chip opens the requirement panel it summarises.
    await expect(page.locator("#agent-pane")).toBeHidden();
    await chip.click();
    await expect(page.locator("#agent-pane")).toBeVisible();
    await page.locator("#output-pane-toggle").click();

    await page.locator('.conversation-item[data-task="titlebar-b"]').click();
    await expect(title).toHaveText("第二个会话");
    await expect(chip).toBeHidden();
    await expect(back).toBeEnabled();
    await expect(forward).toBeDisabled();

    await back.click();
    await expect(title).toHaveText(first);
    await expect(forward).toBeEnabled();
    await expect(back).toBeDisabled();
    await forward.click();
    await expect(title).toHaveText("第二个会话");

    // Revisiting the same task must keep both positions in the history.
    await page.locator(`.conversation-item[data-task="${seeded.session.taskId}"]`).click();
    await page.locator('.conversation-item[data-task="titlebar-b"]').click();
    await back.click();
    await expect(title).toHaveText(first);
    await expect(back).toBeEnabled();
    await forward.click();
    await expect(title).toHaveText("第二个会话");

    // The same history answers ⌘[ and ⌘] outside text fields.
    await page.locator("#topbar-task").click();
    await page.keyboard.press("Meta+BracketLeft");
    await expect(title).toHaveText(first);
    await page.keyboard.press("Meta+BracketRight");
    await expect(title).toHaveText("第二个会话");
    // Inside the composer the keys stay with the text.
    await page.locator("#composer-input").focus();
    await page.keyboard.press("Meta+BracketLeft");
    await expect(title).toHaveText("第二个会话");

    // One set of entry points (#32): the sidebar holds 新会话 and 搜索, and so
    // does the rail it collapses to; the title row leaves them out.
    const titleSearch = page.locator("#titlebar-search");
    const titleNew = page.locator("#titlebar-new-session");
    await expect(titleSearch).toBeHidden();
    await expect(titleNew).toBeHidden();
    const sideNew = await page.locator("#new-conversation").boundingBox();
    const sideSearch = await page.locator("#sidebar-search").boundingBox();
    expect(Math.round(sideSearch.y - (sideNew.y + sideNew.height))).toBe(6);
    expect(Math.round(sideSearch.width)).toBe(Math.round(sideNew.width));
    await page.locator("#sidebar-search").click();
    await expect(page.getByRole("dialog", { name: "搜索对话" })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.locator("#sidebar-toggle").click();
    await expect(titleSearch).toBeHidden();
    await expect(titleNew).toBeHidden();
    await page.locator("#new-conversation").click();
    // Without a model the new-session page is the first-use guide.
    await expect(title).toHaveText(/^(新会话|开始使用)$/);
    await expect(page).not.toHaveURL(/[?&]task=/);
    await expect(page.locator("[data-topbar-project-name]")).toHaveText("顶栏项目");
    await page.locator("#sidebar-search").click();
    await expect(page.getByRole("dialog", { name: "搜索对话" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.locator("#sidebar-toggle").click();
    // The switch widens with the opening sidebar; press it once it has settled.
    await expect(page.locator("body")).not.toHaveAttribute("data-layout-animating");
    // Observation is read-only: its title row carries neither entry.
    await page.locator("#entry-observe").click();
    await expect(page.locator("#app-layout")).toHaveAttribute("data-entry", "observe");
    await expect(titleSearch).toBeHidden();
    await expect(titleNew).toBeHidden();
    await page.locator("#entry-work").click();
  } finally {
    await dashboard.stop();
  }
});

test("a rail list taller than the room below its entry rises and stays inside the window", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    for (let index = 0; index < 12; index += 1)
      await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
        data: { taskId: `fit-${index}`, goal: `贴边 ${index}` }
      });
    await page.setViewportSize({ width: 1440, height: 420 });
    await page.goto(dashboard.base);
    await page.locator("#sidebar-toggle").click();
    const projects = page.locator("#sidebar-projects");
    await page.locator("#rail-projects").hover();
    await expect(projects).toBeVisible();
    const entry = await page.locator("#rail-projects").boundingBox();
    const box = await projects.boundingBox();
    expect(box.y).toBeLessThan(entry.y);
    expect(box.y).toBeGreaterThanOrEqual(28);
    expect(box.y + box.height).toBeLessThanOrEqual(420 - 28 + 1);
  } finally {
    await dashboard.stop();
  }
});

test("the rail ant walks out and returns once, stays still when idle and respects reduced motion", async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    const toggle = page.locator("#sidebar-toggle");
    const sidebar = page.locator("#conversation-sidebar");
    const grip = page.locator("#rail-grip");
    const playing = () => grip.evaluate((node) => node.getAnimations({ subtree: true }).length);
    const toBottom = async () => {
      const rail = await sidebar.boundingBox();
      await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height + 10);
      await expect(grip).toHaveClass(/is-out/);
    };
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("body")).not.toHaveAttribute("data-layout-animating");

    await toBottom();
    await expect(grip).toHaveAttribute("data-side", "bottom");
    await expect(grip).toHaveCSS("width", "28px");
    const ant = grip.locator(".rail-ant");
    await expect(ant).toBeVisible();
    await expect.poll(playing).toBe(0);
    await expect(grip).toHaveCSS("opacity", "1");
    // The first and last frames must have the same, stationary hit target.
    const box = await grip.boundingBox();
    await page.mouse.move(box.x + 14, box.y + 14);
    await page.mouse.down();
    await page.mouse.move(box.x + 14, box.y + 94, { steps: 4 });
    await expect(grip).toHaveClass(/is-walking/);
    await expect.poll(playing).toBe(0);
    expect((await grip.boundingBox()).y).toBe(box.y + 80);
    await page.mouse.up();
    await page.mouse.move(700, 400);
    await expect(grip).toHaveClass(/is-in/);
    // A completed return leaves no moving layers.
    await expect(grip).not.toHaveClass(/is-in/);
    await expect.poll(playing).toBe(0);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await toBottom();
    expect(await playing()).toBe(0);
    await expect(grip).toHaveCSS("opacity", "1");
    await page.mouse.move(700, 400);
    await expect(grip).toHaveCSS("opacity", "0");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    // Refolding the sidebar never replays a previous return.
    for (const out of [false, true]) {
      if (out) await toBottom();
      await page.evaluate(() => document.querySelector("#sidebar-toggle").click());
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(grip).not.toHaveClass(/is-(in|out)/);
      await page.evaluate(() => document.querySelector("#sidebar-toggle").click());
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator("body")).not.toHaveAttribute("data-layout-animating");
      await expect(grip).not.toHaveClass(/is-in/);
      expect(await playing()).toBe(0);
    }
  } finally {
    await dashboard.stop();
  }
});

test("the sidebar toggle collapses the sidebar on a wide window and remembers it", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId: "collapse-a", goal: "收起侧栏" }
    });
    await page.goto(dashboard.base);
    const toggle = page.locator("#sidebar-toggle");
    const sidebar = page.locator("#conversation-sidebar");
    await expect(toggle).toHaveAttribute("data-sidebar-mode", "collapse");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("#work-entry")).toHaveJSProperty("offsetLeft", 258);

    const settingsButton = page.locator("#user-menu-button");
    const glass = (node) => {
      const style = getComputedStyle(node);
      return [node.offsetWidth, style.backgroundImage, style.boxShadow, style.borderColor].join(" | ");
    };
    const openGlass = await settingsButton.evaluate(glass);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toHaveAttribute("aria-label", "展开侧栏");
    await expect.poll(async () => Math.round((await page.locator("#work-entry").boundingBox()).x)).toBe(10);
    // The navigation stays put in the title row.
    expect(Math.round((await toggle.boundingBox()).x)).toBe(12);
    // Collapsed, the sidebar is a rail of icons over the main panel's corner; 置顶 shows once something is pinned.
    await expect.poll(async () => Math.round((await sidebar.boundingBox()).width)).toBe(46);
    expect(Math.round((await sidebar.boundingBox()).x)).toBe(28);
    // Settings keep the open sidebar's glass button, centred under the rail.
    expect(await settingsButton.evaluate(glass)).toBe(openGlass);
    const settingsCentre = await settingsButton.boundingBox();
    expect(Math.round(settingsCentre.x + settingsCentre.width / 2)).toBe(28 + 23);
    await expect(page.locator("#rail-pinned")).toBeHidden();

    // 项目 opens the project tree beside the rail; a conversation picked there closes it.
    const projects = page.locator("#sidebar-projects");
    await expect(projects).toBeHidden();
    await page.locator("#rail-projects").hover();
    await expect(projects).toBeVisible();
    await projects.locator('.conversation-item[data-task="collapse-a"]').click();
    await expect(page).toHaveURL(/[?&]task=collapse-a/);
    await expect(projects).toBeHidden();
    await page.mouse.move(700, 400);

    // 工作 and 观测 share one place: the entry in use shows, and pressed it swaps.
    // In 观测 the rail carries its views, and 范围 opens the scope beside it.
    const work = page.locator("#entry-work");
    const observe = page.locator("#entry-observe");
    await expect(observe).toBeHidden();
    await expect(work).toHaveAttribute("title", "切换到观测");
    // The entry coming in eases into place.
    const easing = await page.evaluate(() => {
      document.querySelector("#entry-work").click();
      return document.querySelector("#observe-entry").getAnimations().length;
    });
    expect(easing).toBeGreaterThan(0);
    await expect(page.locator("#app-layout")).toHaveAttribute("data-entry", "observe");
    await expect(work).toBeHidden();
    await expect(observe).toBeVisible();
    await expect(page.locator("#new-conversation")).toBeHidden();
    const runs = page.locator('.observe-views [data-observe-view="runs"]');
    await expect(runs).toBeVisible();
    // Its own width: the views pop in, scaled for a moment.
    expect(await runs.evaluate((node) => node.offsetWidth)).toBe(36);
    await runs.click();
    await expect(runs).toHaveAttribute("aria-current", "page");
    const fill = (node) => getComputedStyle(node).backgroundColor;
    // The selected fill glides over from the view before, then stays.
    await expect(page.locator(".selection-glide")).toHaveCount(0);
    expect(await runs.evaluate(fill)).not.toBe("rgba(0, 0, 0, 0)");
    const scope = page.locator("[data-observe-scope-group]");
    await expect(scope).toBeHidden();
    await page.locator("#rail-scope").hover();
    await expect(scope).toBeVisible();
    await page.mouse.move(700, 400);
    await expect(scope).toBeHidden();
    // Back in work, work's entries come onto the rail the same way.
    const returning = await page.evaluate(() => {
      document.querySelector("#entry-observe").click();
      return document.querySelector("#new-conversation").getAnimations().length;
    });
    expect(returning).toBeGreaterThan(0);
    await expect(page.locator("#app-layout")).toHaveAttribute("data-entry", "work");
    await expect(work).toBeVisible();

    // At either end an ant crawls out of the rail to move it, and goes back in
    // once the pointer leaves; over the middle, and at the top while the rail
    // is up against the panel's top, there is none.
    const grip = page.locator("#rail-grip");
    const settled = () => grip.evaluate((node) => node.getAnimations({ subtree: true }).length);
    const ant = async (dy) => {
      const rail = await sidebar.boundingBox();
      await page.mouse.move(rail.x + rail.width / 2, dy < 0 ? rail.y + dy : rail.y + rail.height + dy);
      await expect(grip).toHaveClass(/is-out/);
      await expect.poll(settled).toBe(0);
    };
    const railTop = async () => Math.round((await sidebar.boundingBox()).y);
    const home = await railTop();
    const none = async (y) => {
      const rail = await sidebar.boundingBox();
      await page.mouse.move(rail.x + rail.width / 2, y(rail));
      await page.waitForTimeout(400);
      await expect(grip).not.toHaveClass(/is-out/);
    };
    const drag = async (dy, at = -10) => {
      await ant(at);
      const box = await grip.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + dy, { steps: 5 });
      await page.mouse.up();
    };
    await expect(grip).toHaveCSS("opacity", "0");
    await none((rail) => rail.y + rail.height / 2);
    await none((rail) => rail.y - 10);
    await ant(10);
    await expect(grip).toHaveAttribute("data-side", "bottom");
    await page.mouse.move(700, 400);
    await expect(grip).not.toHaveClass(/is-out/);
    await expect(grip).toHaveCSS("opacity", "0");

    // It moves the rail down the panel, never past the settings pill; the
    // place is kept, a double-click leaves it there, and Home puts it back.
    await drag(120, 10);
    expect(await railTop()).toBe(home + 120);
    await ant(-10);
    await expect(grip).toHaveAttribute("data-side", "top");
    expect((await grip.boundingBox()).y + 20).toBeLessThan((await sidebar.boundingBox()).y);
    await ant(10);
    await expect(grip).toHaveAttribute("data-side", "bottom");
    await drag(5000);
    const railBox = await sidebar.boundingBox();
    const settingsBox = await page.locator(".sidebar-bottom").boundingBox();
    expect(railBox.y + railBox.height).toBeLessThanOrEqual(settingsBox.y - 11);
    // Held by its top ant, the rail stops where the ant meets the panel's
    // top; a click only nudges the ant.
    await drag(-5000);
    expect(await railTop()).toBe(home + 14);
    await ant(-10);
    await expect(grip).toHaveAttribute("data-side", "top");
    expect((await grip.boundingBox()).y).toBeGreaterThanOrEqual(home - 16);
    await grip.click();
    expect(await grip.evaluate((node) => node.getAnimations().length)).toBeGreaterThan(0);
    expect(await railTop()).toBe(home + 14);
    await drag(80);
    await page.reload();
    await expect.poll(railTop).toBe(home + 94);
    await ant(-10);
    await grip.dblclick();
    expect(await railTop()).toBe(home + 94);
    await grip.focus();
    await page.keyboard.press("Home");
    expect(await railTop()).toBe(home);
    await page.mouse.move(700, 400);

    // 更多 takes 搜索 off the rail and moves 观测 to its top; the rail keeps that.
    await page.locator("#rail-more").click();
    const menu = page.getByRole("menu", { name: "收起栏入口" });
    await menu.getByRole("menuitemcheckbox", { name: "搜索" }).click();
    await expect(page.locator("#sidebar-search")).toBeHidden();
    const observePin = menu.getByRole("menuitemcheckbox", { name: "观测" });
    await observePin.focus();
    for (let step = 0; step < 6; step += 1) await page.keyboard.press("Alt+ArrowUp");
    await expect(observePin).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    const top = async (selector) => (await page.locator(selector).boundingBox()).y;
    expect(await top("#entry-work")).toBeLessThan(await top("#new-conversation"));

    await page.reload();
    await expect(page.locator("#sidebar-toggle")).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("#rail-projects")).toBeVisible();
    await expect(page.locator("#sidebar-search")).toBeHidden();
    expect(await top("#entry-work")).toBeLessThan(await top("#new-conversation"));

    // A rail-width window collapses to the same rail; a phone window uses the drawer.
    await page.setViewportSize({ width: 800, height: 800 });
    await expect(page.locator("#rail-projects")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(page.locator("#sidebar-toggle")).toHaveAttribute("data-sidebar-mode", "drawer");
    await page.locator("#sidebar-toggle").click();
    await expect(sidebar).toBeVisible();
    await page.locator("#sidebar-drawer-close").click();
    await expect(sidebar).toBeHidden();

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("#sidebar-toggle").click();
    await expect(sidebar).toBeVisible();
    await expect(page.locator("#sidebar-toggle")).toHaveAttribute("aria-expanded", "true");
  } finally {
    await dashboard.stop();
  }
});
