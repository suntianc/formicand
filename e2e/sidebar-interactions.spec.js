import { attachTestRenderer, fixtureRequest, test, expect } from "./renderer-test.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

const projectName = "研究项目 · 多智能体协作与交互界面设计";
const conversationTitle = "梳理项目中的界面布局、字体层级和侧边栏交互细节";

async function seed(page, dashboard, { extraTasks = 0 } = {}) {
  const projects = [];
  for (const [name, directory] of [
    [projectName, "research"],
    ["工作文档", "documents"]
  ]) {
    const projectDirectory = join(dashboard.root, directory);
    await mkdir(projectDirectory);
    const response = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
      data: { projectName: name, projectDirectory }
    });
    expect(response.status()).toBe(201);
    projects.push((await response.json()).project);
  }
  for (const [taskId, goal, project] of [
    ["sidebar-current", "当前会话", projects[0]],
    ["sidebar-long", conversationTitle, projects[0]],
    ["sidebar-document", "整理工作文档", projects[1]]
  ]) {
    const response = await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId, goal, projectId: project.projectId }
    });
    expect(response.ok()).toBe(true);
  }
  for (let index = 0; index < extraTasks; index++) {
    const response = await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: {
        taskId: `sidebar-history-${index}`,
        goal: `项目中的历史会话 ${index + 1}`,
        projectId: projects[0].projectId
      }
    });
    expect(response.ok()).toBe(true);
  }
  await page.goto(dashboard.base);
  await expect(page.locator(".project-group")).toHaveCount(2);
  const expectedVisible = Math.min(2 + extraTasks, 5) + 1;
  await expect(page.locator(".conversation-item")).toHaveCount(expectedVisible);
  // A 640-1023 window folds the tree into the icon rail; its project opens it.
  const group = page.locator(`[data-project="${projects[0].projectId}"]`);
  const firstTask = group.locator(".conversation-item").first();
  if (!(await firstTask.isVisible())) await group.locator(".project-row").focus();
  const current = extraTasks > 0 ? firstTask : page.locator('[data-task="sidebar-current"]');
  await current.click();
  await page.locator("#composer-input").fill("保留当前会话的未发送草稿");
  return {
    group,
    heading: group.locator(".project-heading"),
    project: group.locator(".project-row"),
    settings: group.locator(".project-settings"),
    create: group.locator(".project-create"),
    row: group.locator(".conversation-row").filter({ has: page.locator('[data-task="sidebar-long"]') }),
    task: page.locator('[data-task="sidebar-long"]'),
    // Hover quick actions; the context menu opens from the row itself.
    quick: group
      .locator(".conversation-row")
      .filter({ has: page.locator('[data-task="sidebar-long"]') })
      .locator(".conversation-quick"),
    pin: page.locator('[data-quick-task="sidebar-long"][data-quick-action="pin"]')
  };
}

async function moveOutside(page) {
  await page.mouse.move(900, 70);
}

async function pointerHits(button) {
  return button.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
}

async function expectStableBox(locator, original) {
  const box = await locator.boundingBox();
  for (const key of ["x", "y", "width", "height"]) expect(box[key], key).toBeCloseTo(original[key], 2);
}

test("long sidebar titles keep their geometry while project and conversation actions appear", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const sidebar = await seed(page, dashboard);
    await moveOutside(page);
    const name = sidebar.group.locator(".project-name"),
      title = sidebar.task.locator(".conversation-title-text");
    const nameBox = await name.boundingBox(),
      titleBox = await title.boundingBox();
    await sidebar.heading.hover();
    await expectStableBox(name, nameBox);
    await moveOutside(page);
    await sidebar.row.hover();
    await expectStableBox(title, titleBox);
    for (const action of [sidebar.settings, sidebar.create]) {
      const box = await action.boundingBox();
      expect(box.width).toBe(24);
      expect(box.height).toBe(24);
    }
    const pinBox = await sidebar.pin.boundingBox();
    expect([pinBox.width, pinBox.height]).toEqual([22, 22]);
    await sidebar.task.click({ button: "right" });
    await page.locator('[data-session-action="unread"]').click();
    // At rest the red dot sits at the row's right end; pointing at the row
    // brings the quick actions there instead.
    const unread = sidebar.task.locator(".conversation-unread");
    await moveOutside(page);
    await expect(unread).toHaveCSS("opacity", "1");
    const unreadBox = await unread.boundingBox();
    await sidebar.row.hover();
    await expect(unread).toHaveCSS("opacity", "0");
    const quickBox = await sidebar.quick.boundingBox();
    expect(unreadBox.x).toBeGreaterThan(quickBox.x);
    await expect(page.locator("#composer-input")).toHaveValue("保留当前会话的未发送草稿");
  } finally {
    await dashboard.stop();
  }
});

test("hidden sidebar actions ignore pointer hits and keyboard Tab reveals each action", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const sidebar = await seed(page, dashboard);
    await moveOutside(page);
    for (const action of [sidebar.settings, sidebar.create]) {
      await expect(action).toHaveCSS("opacity", "0");
      expect(await pointerHits(action)).toBe(false);
    }
    await expect(sidebar.quick).toHaveCSS("opacity", "0");
    expect(await pointerHits(sidebar.pin)).toBe(false);
    await sidebar.heading.hover();
    await expect(sidebar.settings).toHaveCSS("opacity", "1");
    expect(await pointerHits(sidebar.settings)).toBe(true);
    await sidebar.row.hover();
    await expect(sidebar.quick).toHaveCSS("opacity", "1");
    expect(await pointerHits(sidebar.pin)).toBe(true);
    await moveOutside(page);
    await sidebar.project.focus();
    await page.keyboard.press("Tab");
    await expect(sidebar.settings).toBeFocused();
    await expect(sidebar.settings).toHaveCSS("opacity", "1");
    await page.keyboard.press("Tab");
    await expect(sidebar.create).toBeFocused();
    await expect(sidebar.create).toHaveCSS("opacity", "1");
    await sidebar.task.focus();
    await page.keyboard.press("Tab");
    await expect(sidebar.pin).toBeFocused();
    await expect(sidebar.quick).toHaveCSS("opacity", "1");
    await expect(page.locator("#session-menu")).toBeHidden();
    await expect(page.locator(".conversation-item.active")).toHaveAttribute("data-task", "sidebar-current");
  } finally {
    await dashboard.stop();
  }
});

test("project disclosure keeps its folder slot without a chevron arrow when the project collapses", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const sidebar = await seed(page, dashboard);
    const disclosure = sidebar.group.locator(".project-disclosure"),
      folder = disclosure.locator(".project-folder svg use"),
      name = sidebar.group.locator(".project-name");
    await expect(disclosure).toHaveCount(1);
    await expect(disclosure.locator(".project-chevron")).toHaveCount(0);
    await expect(folder).toHaveAttribute("href", "#i-folder-open");
    const disclosureBox = await disclosure.boundingBox(),
      nameBox = await name.boundingBox();
    expect(disclosureBox.x + disclosureBox.width).toBeLessThanOrEqual(nameBox.x);
    await sidebar.project.click();
    await expect(sidebar.project).toHaveAttribute("aria-expanded", "false");
    await expect(sidebar.group.locator(".conversation-list")).toBeHidden();
    await expect(folder).toHaveAttribute("href", "#i-folder");
    await expectStableBox(name, nameBox);
    await sidebar.project.click();
    await expect(sidebar.project).toHaveAttribute("aria-expanded", "true");
    await expect(folder).toHaveAttribute("href", "#i-folder-open");
    await expect(sidebar.task).toBeVisible();
    await expect(sidebar.task).not.toHaveClass(/active/);
  } finally {
    await dashboard.stop();
  }
});

test("an open conversation menu keeps its row highlighted and mouse dismissal clears incidental focus", async ({
  page
}, info) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "system"));
    const sidebar = await seed(page, dashboard);
    const panel = page.locator("#session-menu");
    await sidebar.row.hover();
    const hoverBackground = await sidebar.row.evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(hoverBackground).not.toBe("rgba(0, 0, 0, 0)");
    await sidebar.task.click({ button: "right" });
    await expect(panel).toBeVisible();
    await moveOutside(page);
    await expect(sidebar.row).toHaveCSS("background-color", hoverBackground);
    await expect(sidebar.task).toHaveAttribute("aria-expanded", "true");
    await expect(sidebar.quick).toHaveCSS("opacity", "1");
    for (const theme of ["dark", "light"]) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.screenshot({
        path: info.outputPath(`sidebar-menu-${theme}-1440.png`),
        fullPage: true,
        animations: "disabled"
      });
    }
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(sidebar.task).toBeFocused();
    await expect(sidebar.task).toHaveAttribute("aria-expanded", "false");
    // Shift+F10 opens the same menu from the keyboard.
    await page.keyboard.press("Shift+F10");
    await expect(panel).toBeVisible();
    await expect(panel.locator('[data-session-action="rename"]')).toBeFocused();
    await page.mouse.click(900, 600);
    await expect(panel).toBeHidden();
    await expect(page.locator(".conversation-item.active")).toHaveAttribute("data-task", "sidebar-current");
    await expect(page.locator("#composer-input")).toHaveValue("保留当前会话的未发送草稿");
  } finally {
    await dashboard.stop();
  }
});

test("touch devices keep project and conversation actions visible without hover", async ({ browser }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  const context = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 700, height: 900 }
  });
  try {
    await attachTestRenderer(context);
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "system"));
    const sidebar = await seed(page, dashboard);
    // The rail has no hover to reveal actions with: focusing the project icon
    // opens its floating tree, which carries the project and session commands.
    await sidebar.project.focus();
    const railSettings = sidebar.group.locator("[data-rail-settings]");
    const railCreate = sidebar.group.locator("[data-rail-create]");
    for (const action of [railSettings, railCreate]) {
      await expect(action).toHaveCSS("opacity", "1");
      expect(await pointerHits(action)).toBe(true);
    }
    // Touch keeps the quick actions visible; a long press opens the menu.
    await expect(sidebar.quick).toHaveCSS("opacity", "1");
    expect(await pointerHits(sidebar.pin)).toBe(true);
    await sidebar.task.dispatchEvent("contextmenu", { clientX: 200, clientY: 300 });
    await expect(page.locator("#session-menu")).toBeVisible();
    await expect(page.locator(".conversation-item.active")).toHaveAttribute("data-task", "sidebar-current");
  } finally {
    await context.close();
    await dashboard.stop();
  }
});

test("a menu opened from the last sidebar row stays inside the window", async ({ page }, info) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const sidebar = await seed(page, dashboard, { extraTasks: 18 });
    // Expand all 5-item pages so the sidebar fills the window down to the last row.
    const more = sidebar.group.locator("[data-project-more]");
    while (await more.count()) await more.click();
    await expect(sidebar.group.locator(".conversation-row")).toHaveCount(20);
    const row = sidebar.group.locator(".conversation-row").last(),
      trigger = row.locator(".conversation-item"),
      panel = page.locator("#session-menu");
    for (const width of [1440, 640]) {
      await page.setViewportSize({ width, height: 900 });
      await row.scrollIntoViewIfNeeded();
      const anchorBox = await trigger.boundingBox();
      // A right click near the bottom-right of the window still opens a menu
      // that fits inside it.
      await trigger.click({ button: "right", position: { x: anchorBox.width - 4, y: anchorBox.height / 2 } });
      await expect(panel).toBeVisible();
      const menuBox = await panel.boundingBox();
      expect(menuBox.x).toBeGreaterThanOrEqual(8);
      expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(width - 8);
      expect(menuBox.y).toBeGreaterThanOrEqual(8);
      expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(892);
      await page.screenshot({
        path: info.outputPath(`sidebar-menu-bottom-${width}.png`),
        fullPage: true,
        animations: "disabled"
      });
      await page.keyboard.press("Escape");
      await expect(panel).toBeHidden();
    }
  } finally {
    await dashboard.stop();
  }
});
