import { join } from "node:path";
import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { OFFICE, pairComputers } from "./computers-fixture.js";
import { seedAssistantMessage } from "./p45-requirement-fixture.js";
import { createProject, createTask } from "./p45-work-helpers.js";

/**
 * The sidebar folding into the rail and back (sidebar-fold.js). Each press is
 * compared with the instant before it, in one task of the page, so nothing here
 * depends on how fast the frames come.
 */

async function openPage(page, { rail, sessions = 3 } = {}) {
  const boards = await Promise.all([0, 1].map(() => startConfiguredDashboard({ defaultProject: false })));
  const [here, office] = boards;
  const { projectId } = await createProject(page, here, "notes", join(here.root, "notes"));
  for (let index = 0; index < sessions; index++)
    await createTask(page, here, { taskId: `fold-${index}`, goal: `会话 ${index}`, projectId });
  const queen = await pairComputers(page, {
    others: [{ id: OFFICE, name: "公司电脑", dashboard: office, system: "windows" }]
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  if (rail)
    await page.addInitScript(
      (saved) => localStorage.setItem("formicand.sidebar-rail", saved),
      JSON.stringify(rail)
    );
  await page.goto(here.base);
  await page.locator(".conversation-item").first().click();
  await expect(page.locator(".composer").first()).toBeVisible();
  // These sessions are empty: the composer rises to meet the welcome once they are read.
  await expect(page.locator("#conversation .welcome-empty")).toBeVisible();
  // Long enough that no step below can run past its end.
  await page.addStyleTag({ content: ":root { --motion-fold: 20000ms !important; }" });
  await page.evaluate(() => {
    const shown = (node) => node.getBoundingClientRect().width > 0;
    const centre = (selector) => {
      const node = [...document.querySelectorAll(selector)].find(shown);
      if (!node) return null;
      const { left, top, width, height } = node.getBoundingClientRect();
      let seen = 1;
      for (let at = node; at; at = at.parentElement) seen *= Number(getComputedStyle(at).opacity);
      return { x: left + width / 2, y: top + height / 2, seen };
    };
    window.__look = () => {
      const column = [...document.querySelectorAll(".composer")].find(shown).getBoundingClientRect();
      return {
        state: document.body.dataset.layoutAnimating ?? "",
        collapsed: document.body.classList.contains("sidebar-collapsed"),
        column: { x: column.left, y: column.top },
        // Laid-out width, whatever it is moved or stretched by.
        laid: [...document.querySelectorAll(".chat-scroll")].find(shown).offsetWidth,
        create: centre("#new-conversation .ui-icon"),
        search: centre("#sidebar-search .ui-icon"),
        queen: centre(".pa-sidebar .agent-avatar"),
        settings: centre(".sidebar-settings"),
        scroll: document.querySelector(".sidebar-scroll").scrollTop
      };
    };
    window.__press = () => {
      const before = window.__look();
      document.querySelector("#sidebar-toggle").click();
      return { before, after: window.__look() };
    };
  });
  return {
    press: () => page.evaluate(() => window.__press()),
    look: () => page.evaluate(() => window.__look()),
    /** Any new layout of the page ends the motion where it was going. */
    settle: async () => {
      await page.evaluate(() => window.dispatchEvent(new Event("resize")));
      return page.evaluate(() => window.__look());
    },
    async stop() {
      queen.close();
      await Promise.all(boards.map((board) => board.stop()));
    }
  };
}

function expectSamePlace(after, before, parts = ["column", "create", "queen", "settings"]) {
  for (const part of parts)
    for (const axis of ["x", "y"])
      expect(Math.abs(after[part][axis] - before[part][axis]), `${part}.${axis}`).toBeLessThan(1.5);
}
const between = (value, a, b) => value > Math.min(a, b) + 1 && value < Math.max(a, b) - 1;

async function openLongReply(page, dashboard, width) {
  const taskId = "fold-reading";
  await createTask(page, dashboard, { taskId, goal: "阅读长回复" });
  const text = "各组逐一核对交付日期和验收标准。".repeat(200);
  await seedAssistantMessage(page, dashboard, taskId, `${text}\n\n正在阅读的段落。\n\n${text}`);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${dashboard.base}/?task=${taskId}`);
  const marker = page.getByText("正在阅读的段落。", { exact: true });
  await expect(marker).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return marker;
}

test("folding the sidebar keeps the reader's place within a long reply, even on reversal", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const marker = await openLongReply(page, dashboard, 1024);
    await marker.evaluate((node) => node.scrollIntoView({ block: "start" }));
    const before = (await marker.boundingBox()).y;
    const toggle = page.locator("#sidebar-toggle");
    const body = page.locator("body");
    const height = () => page.locator("#conversation").evaluate((node) => node.scrollHeight);
    const original = await height();
    const check = async () => expect(Math.abs((await marker.boundingBox()).y - before)).toBeLessThan(2);

    // Reverse the fold before the first animation finishes. Reflow happens on the first frame.
    await page.addStyleTag({ content: ":root { --motion-fold: 20000ms !important; }" });
    await toggle.click();
    await expect(body).toHaveAttribute("data-layout-animating", "fold-in");
    expect(await height()).toBeLessThan(original - 100);
    await check();
    await toggle.click();
    await expect(body).toHaveAttribute("data-layout-animating", "fold-out");
    await check();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(body).not.toHaveAttribute("data-layout-animating");
    // Reflow above the reader can add half a pixel with fractional line heights.
    await page.addStyleTag({
      content: "body.sidebar-collapsed .user-message-bubble .markdown-body { padding-top: .5px; }"
    });
    for (let i = 0; i < 3; i++) {
      await toggle.click();
      await expect(body).toHaveClass(/sidebar-collapsed/);
      await check();
      await toggle.click();
      await check();
    }
  } finally {
    await dashboard.stop();
  }
});

test("a sidebar fold beside the file preview keeps the final width and respects a scroll in flight", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const marker = await openLongReply(page, dashboard, 1440);
    const body = page.locator("body");
    const scroll = page.locator("#conversation");
    await page.locator("#files-pane-toggle").click();
    await expect(page.locator("#artifact-drawer")).toBeVisible();
    await expect(body).not.toHaveAttribute("data-layout-animating");
    await scroll.evaluate((node) => (node.scrollTop = node.scrollHeight));
    await page.addStyleTag({ content: ":root { --motion-fold: 20000ms !important; }" });
    await page.locator("#sidebar-toggle").click();
    await expect(body).toHaveAttribute("data-layout-animating", "fold-in");
    const width = await scroll.evaluate((node) => node.clientWidth);
    await marker.evaluate((node) => node.scrollIntoView({ block: "start" }));
    const before = (await marker.boundingBox()).y;
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    await expect(body).toHaveClass(/sidebar-collapsed/);
    expect(Math.abs((await marker.boundingBox()).y - before)).toBeLessThan(2);
    expect(await scroll.evaluate((node) => node.clientWidth)).toBe(width);
  } finally {
    await dashboard.stop();
  }
});

test("the sidebar folds into the rail and opens again from where everything is", async ({ page }) => {
  const app = await openPage(page);
  try {
    const closing = await app.press();
    expect(closing.after.state).toBe("fold-in");
    expectSamePlace(closing.after, closing.before);
    // Its list is still there to fold, and nothing in it can be pressed by mistake.
    await expect(page.locator(".conversation-item").first()).toBeVisible();
    await expect(page.locator("#conversation-sidebar")).toHaveCSS("pointer-events", "none");
    await expect.poll(async () => (await app.look()).column.x).toBeLessThan(closing.before.column.x - 2);

    const rail = await app.settle();
    expect(rail).toMatchObject({ state: "", collapsed: true });
    // The conversation was laid out for the end from the first frame on.
    expect(closing.after.laid).toBe(rail.laid);
    expect(rail.laid).toBeGreaterThan(closing.before.laid);

    const opening = await app.press();
    expect(opening.after.state).toBe("fold-out");
    expectSamePlace(opening.after, opening.before);
    const open = await app.settle();
    expect(open).toMatchObject({ state: "", collapsed: false, laid: closing.before.laid });
    expect(opening.after.laid).toBe(open.laid);
    expectSamePlace(open, closing.before);

    await expect(page.locator(".sidebar-fold")).toHaveCount(0);
    for (const selector of ["#work-entry", "#app-layout"])
      expect(await page.locator(selector).evaluate((node) => node.style.cssText)).not.toMatch(
        /grid-template|padding|radius/
      );
    expect(await page.locator("#conversation-sidebar").evaluate((node) => node.style.width)).toBe("");
  } finally {
    await app.stop();
  }
});

test("a second press turns the sidebar around on the way", async ({ page }) => {
  const app = await openPage(page);
  try {
    const { before: open } = await app.press();
    await expect.poll(async () => (await app.look()).create.y).toBeLessThan(open.create.y - 4);
    const turned = await app.press();
    expect(turned.after.state).toBe("fold-out");
    expect(turned.after.laid).toBe(open.laid);
    expectSamePlace(turned.after, turned.before);
    // It goes back the way it came, not on to the rail.
    await expect.poll(async () => (await app.look()).create.y).toBeGreaterThan(turned.before.create.y + 1);
    expect(between(turned.before.column.x, 0, open.column.x)).toBe(true);
    const back = await app.settle();
    expect(back).toMatchObject({ state: "", collapsed: false });
    expectSamePlace(back, open);
  } finally {
    await app.stop();
  }
});

test("every icon starts from its own place on a rail its owner arranged", async ({ page }) => {
  const app = await openPage(page, {
    rail: {
      order: ["queen", "projects", "new", "search", "pinned", "observe"],
      hidden: ["search"],
      offset: 180
    }
  });
  try {
    await app.press();
    const rail = await app.settle();
    expect(rail.queen.y).toBeLessThan(rail.create.y);
    expect(rail.search).toBeNull();
    const { after } = await app.press();
    expectSamePlace(after, rail);
    // Off the rail, it only fades in with the words.
    expect(after.search.seen).toBeLessThan(0.1);
    await app.settle();
    await app.press();
    expectSamePlace(await app.settle(), rail);
  } finally {
    await app.stop();
  }
});

test("going elsewhere ends the fold at once and the list keeps its place", async ({ page }) => {
  const app = await openPage(page, { sessions: 5 });
  try {
    await page.setViewportSize({ width: 1440, height: 420 });
    const scroll = await page.locator(".sidebar-scroll").evaluate((node) => (node.scrollTop = 40));
    expect(scroll).toBe(40);
    const { before, after } = await app.press();
    expect(before.scroll).toBeGreaterThan(0);
    expect(after.scroll).toBe(before.scroll);
    await page.evaluate(() => {
      document.querySelector("#app-layout").dataset.entry = "observe";
    });
    await expect(page.locator("body")).toHaveClass(/sidebar-collapsed/);
    await expect(page.locator("body")).not.toHaveAttribute("data-layout-animating");
    await expect(page.locator(".sidebar-fold")).toHaveCount(0);
  } finally {
    await app.stop();
  }
});
