import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { createTask } from "./p45-work-helpers.js";

/**
 * Motion (#12): a selected background glides between options instead of
 * jumping, a sidebar or panel eases between its columns, and both stay still
 * under reduced motion.
 */

// Records, frame by frame, the moving surface and the layout while `act` runs.
async function record(page, act, { ms = 700 } = {}) {
  await page.evaluate(() => {
    const frames = [];
    window.__motion = { frames, on: true };
    const step = () => {
      if (!window.__motion.on) return;
      const ghost = document.querySelector(".selection-glide");
      const rect = ghost?.getBoundingClientRect();
      frames.push({
        ghost: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
        gliding: [...document.querySelectorAll("[data-gliding]")].map((node) => node.dataset.gliding),
        animating: document.body.dataset.layoutAnimating || "",
        sidebar: document.querySelector("#conversation-sidebar").getBoundingClientRect().width,
        panel: document.querySelector("#work-entry").getBoundingClientRect().x
      });
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  await act();
  await page.waitForTimeout(ms);
  return page.evaluate(() => {
    window.__motion.on = false;
    return window.__motion.frames;
  });
}

const box = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox();
  return { x, y, width, height };
};
const between = (value, a, b) => value > Math.min(a, b) + 1 && value < Math.max(a, b) - 1;

test("selected backgrounds glide between options and the sidebar eases open and closed", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await createTask(page, dashboard, {
      taskId: "motion-a",
      goal: "第一个会话",
      projectId: dashboard.projectId
    });
    await createTask(page, dashboard, {
      taskId: "motion-b",
      goal: "第二个会话",
      projectId: dashboard.projectId
    });
    await page.goto(dashboard.base);
    const first = page.locator('.conversation-item[data-task="motion-a"]');
    const second = page.locator('.conversation-item[data-task="motion-b"]');
    await first.click();
    await expect(first).toHaveClass(/active/);

    // Conversations: the surface leaves one row and settles on the other.
    const from = await box(first.locator("xpath=.."));
    const to = await box(second.locator("xpath=.."));
    let frames = await record(page, () => second.click());
    let moving = frames.filter((frame) => frame.ghost);
    expect(moving.length).toBeGreaterThan(4);
    expect(moving.some((frame) => between(frame.ghost.y, from.y, to.y))).toBe(true);
    expect(moving.every((frame) => frame.gliding.includes("conversations"))).toBe(true);
    await expect(page.locator(".selection-glide")).toHaveCount(0);
    await expect(page.locator("[data-gliding]")).toHaveCount(0);
    const row = page.locator(".conversation-row:has(> .conversation-item.active)");
    await expect(row.locator(".conversation-item")).toHaveAttribute("data-task", "motion-b");
    expect(await row.evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");

    // The entry switch, Work to Observe and back.
    const work = page.locator("#entry-work");
    const observe = page.locator("#entry-observe");
    const left = await box(work);
    const right = await box(observe);
    frames = await record(page, () => observe.click());
    moving = frames.filter((frame) => frame.ghost);
    expect(moving.some((frame) => between(frame.ghost.x, left.x, right.x))).toBe(true);
    // The leading edge runs ahead, so the surface is wider on its way.
    expect(Math.max(...moving.map((frame) => frame.ghost.width))).toBeGreaterThan(right.width + 4);
    await expect(page.locator(".selection-glide")).toHaveCount(0);
    await expect(observe).toHaveAttribute("aria-selected", "true");

    // Observe's scope list: the surface moves from 全部 to the node below it.
    const scope = page.locator("[data-observe-scope-list] .observe-item");
    const all = await box(scope.first());
    const node = await box(scope.nth(1));
    frames = await record(page, () => scope.nth(1).click());
    moving = frames.filter((frame) => frame.ghost);
    expect(moving.some((frame) => between(frame.ghost.y, all.y, node.y))).toBe(true);
    expect(moving.every((frame) => frame.gliding.includes("observe-filter"))).toBe(true);
    await expect(scope.nth(1)).toHaveAttribute("aria-current", "true");
    await expect(page.locator(".selection-glide")).toHaveCount(0);
    await scope.first().click();
    await work.click();

    // Settings: the section list and a segmented choice.
    await page.getByRole("button", { name: "设置", exact: true }).first().click();
    const general = page.locator('.settings-nav-item[data-settings-section="general"]');
    const models = page.locator('.settings-nav-item[data-settings-section="models"]');
    const top = await box(general);
    const bottom = await box(models);
    frames = await record(page, () => models.click());
    moving = frames.filter((frame) => frame.ghost);
    expect(moving.some((frame) => between(frame.ghost.y, top.y, bottom.y))).toBe(true);
    await general.click();
    await expect(general).toHaveAttribute("aria-current", "page");
    // The glide starts on the frame after the selection changes.
    await page.waitForTimeout(400);
    await expect(page.locator(".selection-glide")).toHaveCount(0);
    const chosen = page.locator('#appearance-choices > [aria-checked="true"]');
    const light = page.locator('[data-appearance-value="light"]');
    await expect(light).toHaveAttribute("aria-checked", "false");
    const start = await box(chosen);
    const end = await box(light);
    frames = await record(page, () => light.click());
    moving = frames.filter((frame) => frame.ghost);
    expect(moving.some((frame) => between(frame.ghost.x, start.x, end.x))).toBe(true);
    await page.locator("#settings-back").click();

    // The open sidebar folds into the rail over several frames, on a main panel that is
    // as wide as it gets from the first one; opening goes the same way back.
    const open = (await box(page.locator("#conversation-sidebar"))).width;
    frames = await record(page, () => page.locator("#sidebar-toggle").click(), { ms: 700 });
    const collapsing = frames.filter((frame) => frame.animating);
    expect(collapsing.length).toBeGreaterThan(1);
    expect(collapsing.every((frame) => frame.animating === "fold-in" && frame.sidebar === open)).toBe(true);
    expect(collapsing.every((frame) => Math.round(frame.panel) === 10)).toBe(true);
    await expect(page.locator("body")).toHaveClass(/sidebar-collapsed/);
    await expect(page.locator("body")).not.toHaveAttribute("data-layout-animating");
    expect(Math.round((await box(page.locator("#conversation-sidebar"))).width)).toBe(46);

    // In Observe the rail's views glide too, though they have no box of their own.
    await work.click();
    const views = page.locator(".observe-views > .nav-item");
    await expect(views.first()).toBeVisible();
    const at = await views.evaluateAll((nodes) =>
      nodes.findIndex((node) => node.getAttribute("aria-current") === "page")
    );
    const next = at === 2 ? 0 : 2;
    const was = await box(views.nth(at));
    const goes = await box(views.nth(next));
    frames = await record(page, () => views.nth(next).click());
    moving = frames.filter((frame) => frame.ghost);
    expect(moving.some((frame) => between(frame.ghost.y, was.y, goes.y))).toBe(true);
    await expect(views.nth(next)).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".selection-glide")).toHaveCount(0);
    await observe.click();
    await expect(work).toBeVisible();
    frames = await record(page, () => page.locator("#sidebar-toggle").click(), { ms: 700 });
    expect(frames.filter((frame) => frame.animating === "fold-out").length).toBeGreaterThan(1);
    await expect(page.locator("body")).not.toHaveAttribute("data-layout-animating");
    expect(Math.round((await box(page.locator("#conversation-sidebar"))).width)).toBe(Math.round(open));
  } finally {
    await dashboard.stop();
  }
});

for (const source of ["system", "setting"])
  test(`reduced motion (${source}) moves selections and the sidebar at once`, async ({ page }) => {
    if (source === "system") await page.emulateMedia({ reducedMotion: "reduce" });
    else await page.addInitScript(() => localStorage.setItem("formicand.reduced-motion", "on"));
    const dashboard = await startConfiguredDashboard();
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await createTask(page, dashboard, {
        taskId: "still-a",
        goal: "第一个会话",
        projectId: dashboard.projectId
      });
      await createTask(page, dashboard, {
        taskId: "still-b",
        goal: "第二个会话",
        projectId: dashboard.projectId
      });
      await page.goto(dashboard.base);
      await page.locator('.conversation-item[data-task="still-a"]').click();
      let frames = await record(page, () => page.locator('.conversation-item[data-task="still-b"]').click());
      frames.push(...(await record(page, () => page.locator("#entry-observe").click())));
      expect(frames.filter((frame) => frame.ghost || frame.gliding.length)).toEqual([]);
      await page.locator("#entry-work").click();
      frames = await record(page, () => page.locator("#sidebar-toggle").click(), { ms: 400 });
      expect(frames.filter((frame) => frame.animating)).toEqual([]);
      expect(Math.round((await box(page.locator("#conversation-sidebar"))).width)).toBe(46);
      const files = page.locator("#files-pane-toggle");
      await expect(files).toBeEnabled();
      const instant = await files.evaluate((toggle) => {
        const drawer = document.querySelector("#artifact-drawer");
        toggle.click();
        const opened = drawer.clientWidth > 0 && !drawer.getAnimations().length;
        toggle.click();
        return opened && drawer.hidden && !document.body.dataset.layoutAnimating;
      });
      expect(instant).toBe(true);
    } finally {
      await dashboard.stop();
    }
  });

test("a folding project keeps its rows in view until they fade, and opening one from search shows them at once", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { projectId } = dashboard;
    await createTask(page, dashboard, { taskId: "fold-a", goal: "第一个会话", projectId });
    await createTask(page, dashboard, { taskId: "fold-b", goal: "第二个会话", projectId });
    await page.goto(dashboard.base);
    const project = page.locator(`[data-project="${projectId}"]`);
    const rows = project.locator(".conversation-row");
    await expect(rows).toHaveCount(2);

    // The folded project is only as tall as its heading, so its rows leave from
    // outside it. Hold the first frame and hit-test them: a clipped row is not there.
    const drawn = await project.evaluate((node) => {
      node.querySelector("[data-project-id]").click();
      const list = node.querySelector(".conversation-list");
      const motions = node.getAnimations({ subtree: true });
      for (const motion of motions) motion.pause();
      list.inert = false;
      const seen = [...list.querySelectorAll(".conversation-row")].map((row) => {
        const { x, y, width, height } = row.getBoundingClientRect();
        return row.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      });
      list.inert = true;
      for (const motion of motions) motion.play();
      return seen;
    });
    expect(drawn).toEqual([true, true]);
    await expect(rows).toHaveCount(0);

    // Its rows were there all along, so they do not grow in like new sessions.
    await page.keyboard.press("ControlOrMeta+p");
    const found = page.locator('.search-result[data-task="fold-a"]');
    await expect(found).toBeVisible();
    const heights = await found.evaluate(async (result) => {
      result.click();
      const seen = new Set();
      for (let frame = 0; frame < 30; frame += 1) {
        await new Promise(requestAnimationFrame);
        const row = document
          .querySelector('.conversation-item[data-task="fold-a"]')
          ?.closest(".conversation-row");
        if (row) seen.add(Math.round(row.getBoundingClientRect().height));
      }
      return [...seen];
    });
    expect(heights).toHaveLength(1);
    expect(heights[0]).toBeGreaterThan(20);
  } finally {
    await dashboard.stop();
  }
});

test("the side panel opens in one motion and does not replay its entrance", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await createTask(page, dashboard, { taskId: "pane-a", goal: "面板会话", projectId: dashboard.projectId });
    await page.goto(dashboard.base);
    await page.locator('.conversation-item[data-task="pane-a"]').click();
    const body = page.locator("body");
    const toggle = page.locator("#output-pane-toggle");
    if (!(await body.evaluate((node) => node.classList.contains("output-collapsed")))) await toggle.click();
    await expect(body).toHaveClass(/output-collapsed/);
    await expect(body).not.toHaveAttribute("data-layout-animating");
    await page.evaluate(() => {
      const frames = [];
      window.__pane = frames;
      const pane = document.querySelector(".agent-pane");
      const step = () => {
        const look = getComputedStyle(pane);
        frames.push({
          animating: document.body.dataset.layoutAnimating || "",
          opacity: Number(look.opacity),
          transform: look.transform,
          y: pane.getBoundingClientRect().y
        });
        if (frames.length < 60) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    await toggle.click();
    await page.waitForTimeout(900);
    const frames = await page.evaluate(() => window.__pane);
    const opened = frames.findIndex((frame) => frame.animating === "pane");
    expect(opened).toBeGreaterThanOrEqual(0);
    const settled = frames.slice(opened).findIndex((frame) => !frame.animating) + opened;
    expect(settled).toBeGreaterThan(opened);
    // Once the columns have settled the panel stays put and fully shown.
    for (const frame of frames.slice(settled)) {
      expect(frame.opacity).toBe(1);
      expect(frame.transform).toBe("none");
      expect(frame.y).toBe(frames.at(-1).y);
    }
    // While opening it only fades: it never moves vertically.
    expect(new Set(frames.slice(opened).map((frame) => frame.y)).size).toBe(1);
  } finally {
    await dashboard.stop();
  }
});

test("the conversation is laid out once and glides while the side panel opens and closes", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await createTask(page, dashboard, { taskId: "slide", goal: "面板会话", projectId: dashboard.projectId });
    await page.goto(dashboard.base);
    await page.locator('.conversation-item[data-task="slide"]').click();
    const body = page.locator("body");
    const chat = page.locator("#work-entry .chat-body");
    const toggle = page.locator("#output-pane-toggle");
    await expect(body).toHaveClass(/output-collapsed/);
    await page.evaluate(() => {
      const at = (selector) => document.querySelector(selector).getBoundingClientRect();
      window.lookAtPane = () => ({
        animating: document.body.dataset.layoutAnimating || "",
        laidOut: document.querySelector("#work-entry .conversation-pane").offsetWidth,
        panel: document.querySelector(".requirement-panel").offsetWidth,
        card: at("#work-entry").right,
        composer: at("#work-entry .composer").left,
        opacity: Number(getComputedStyle(document.querySelector(".agent-pane")).opacity),
        toggle: at("#output-pane-toggle").right
      });
    });
    const look = () => page.evaluate(() => window.lookAtPane());
    const play = (clicks) =>
      toggle.evaluate(async (button, times) => {
        const frames = [];
        for (let click = 0; click < times; click++) {
          button.click();
          // A press halfway turns it back.
          for (let frame = 0; frame < 5; frame++) {
            await new Promise(requestAnimationFrame);
            if (click === times - 1) frames.push(window.lookAtPane());
          }
        }
        while (document.body.dataset.layoutAnimating) {
          await new Promise(requestAnimationFrame);
          frames.push(window.lookAtPane());
        }
        return frames;
      }, clicks);
    const closed = await look();
    const opening = await play(1);
    const open = await look();
    const closing = await play(1);
    expect(open.card).toBeLessThan(closed.card - 300);
    expect(open.composer).toBeLessThan(closed.composer);
    for (const [frames, end] of [
      [opening, open],
      [closing, closed]
    ]) {
      const moving = frames.filter((frame) => frame.animating === "pane");
      expect(new Set(moving.map((frame) => frame.laidOut))).toEqual(new Set([end.laidOut]));
      expect(new Set(moving.map((frame) => frame.panel))).toEqual(new Set([open.panel]));
      expect(moving.some((frame) => between(frame.card, open.card, closed.card))).toBe(true);
      expect(moving.some((frame) => between(frame.composer, open.composer, closed.composer))).toBe(true);
      expect(moving.every((frame) => Math.abs(frame.toggle - closed.toggle) < 1)).toBe(true);
    }
    // Turned back halfway it goes on from there, and leaves nothing behind.
    const turned = (await play(2)).filter((frame) => frame.animating === "pane");
    expect(turned[0].card).toBeGreaterThan(open.card);
    expect(turned[0].opacity).toBeGreaterThan(0);
    expect(turned[0].opacity).toBeLessThan(1);
    await play(2);
    expect(await look()).toEqual(closed);
    await expect(chat).not.toHaveAttribute("style", /width/);

    // The sidebar folding halfway through ends it, and the other way round.
    const sidebar = page.locator("#sidebar-toggle");
    const both = (first, second) =>
      page.evaluate(
        async ([one, two]) => {
          document.querySelector(one).click();
          for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
          document.querySelector(two).click();
          while (document.body.dataset.layoutAnimating) await new Promise(requestAnimationFrame);
        },
        [first, second]
      );
    await both("#output-pane-toggle", "#sidebar-toggle");
    await expect(body).toHaveClass(/sidebar-collapsed/);
    await expect(chat).not.toHaveAttribute("style", /width/);
    await both("#sidebar-toggle", "#output-pane-toggle");
    await expect(sidebar).toHaveAttribute("aria-expanded", "true");
    await expect(chat).not.toHaveAttribute("style", /width/);
    expect(await look()).toEqual(closed);
  } finally {
    await dashboard.stop();
  }
});

test("文件面板与对话区一起展开和收起，快速重开保留最新状态", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await createTask(page, dashboard, {
      taskId: "files-motion",
      goal: "查看文件",
      projectId: dashboard.projectId
    });
    await page.goto(dashboard.base);
    await page.locator('.conversation-item[data-task="files-motion"]').click();
    const toggle = page.locator("#files-pane-toggle");
    const drawer = page.locator("#artifact-drawer");
    const chat = page.locator("#work-entry .chat-body");
    await expect(toggle).toBeEnabled();
    const closed = (await box(chat)).width;
    await toggle.focus();
    const sample = (trigger = toggle) =>
      trigger.evaluate(async (button) => {
        const panel = document.querySelector("#artifact-drawer");
        const conversation = document.querySelector("#work-entry .chat-body");
        button.click();
        const frames = [];
        do {
          await new Promise(requestAnimationFrame);
          frames.push({
            opacity: Number(getComputedStyle(panel).opacity),
            width: conversation.getBoundingClientRect().width,
            fileWidth: panel.getBoundingClientRect().width,
            content: !!panel.querySelector(".catalog-search")
          });
        } while (document.body.dataset.layoutAnimating);
        return frames;
      });
    const opening = await sample();
    const open = (await box(chat)).width;
    const width = (await box(drawer)).width;
    await expect(drawer.locator("input")).toBeFocused();
    const closing = await sample();
    await expect(drawer).toBeHidden();
    await expect(toggle).toBeFocused();
    for (const frames of [opening, closing]) {
      const moving = frames.filter((frame) => frame.opacity > 0 && frame.opacity < 1);
      expect(moving.some((frame) => between(frame.width, open, closed))).toBe(true);
      expect(moving.every((frame) => frame.content && Math.abs(frame.fileWidth - width) < 1)).toBe(true);
    }

    await toggle.evaluate(async (button) => {
      button.click();
      await new Promise(requestAnimationFrame);
      button.click();
      await new Promise(requestAnimationFrame);
      button.click();
    });
    await expect(page.locator("body")).not.toHaveAttribute("data-layout-animating");
    await expect(drawer.locator("input")).toBeFocused();
    await expect(drawer).toHaveCSS("opacity", "1");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    // Hand over the same space directly, without first expanding the chat to full width.
    const switching = await sample(page.locator("#output-pane-toggle"));
    await expect(drawer).toBeHidden();
    await expect(page.locator("#agent-pane")).toBeVisible();
    const progress = (await box(chat)).width;
    expect(switching.some((frame) => between(frame.width, open, progress))).toBe(true);
    expect(switching.every((frame) => frame.width <= progress + 2)).toBe(true);
  } finally {
    await dashboard.stop();
  }
});
