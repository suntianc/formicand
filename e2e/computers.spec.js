import { join } from "node:path";
import { PNG } from "pngjs";
import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { fixtureFetch } from "../test/fixtures/backend-credentials.mjs";
import { readTaskRecord, writeTaskRecord } from "../test/task-record-fixture.mjs";
import { HOME, OFFICE, STUDIO, pairComputers } from "./computers-fixture.js";
import { chooseAppearance, closeSettings, openSettings } from "./settings-helper.js";
import { seedRequirement } from "./p45-requirement-fixture.js";
import { createProject, createTask, markTaskRunning, writeHumanQuestion } from "./p45-work-helpers.js";

async function finish(dashboard, taskId) {
  const task = await readTaskRecord(dashboard.workspaceRoot, taskId);
  const now = new Date().toISOString();
  await writeTaskRecord(dashboard.workspaceRoot, taskId, {
    ...task,
    status: "completed",
    completedAt: now,
    updatedAt: now
  });
}

/** This computer with one project, and the office's with another, both real backends. */
async function twoComputers(page, { more = [], ...options } = {}) {
  const [here, office] = await Promise.all([
    startConfiguredDashboard({ defaultProject: false }),
    startConfiguredDashboard({ defaultProject: false })
  ]);
  const fill = async (dashboard, name, tasks) => {
    const { projectId } = await createProject(page, dashboard, name, join(dashboard.root, name));
    for (const [taskId, goal] of tasks) await createTask(page, dashboard, { taskId, goal, projectId });
  };
  await fill(here, "notes", [["here-one", "本机的会话"]]);
  await fill(office, "website", [
    ["office-one", "改官网首页"],
    ["office-two", "查加载变慢"]
  ]);
  const queen = await pairComputers(page, {
    others: [{ id: OFFICE, name: "公司电脑", dashboard: office, system: "windows" }, ...more],
    ...options
  });
  return {
    here,
    office,
    queen,
    async stop() {
      queen.close();
      await Promise.all([here.stop(), office.stop()]);
    }
  };
}

const tab = (page, name) => page.getByRole("tab", { name: new RegExp(`^${name}`) });
const row = (page, taskId) => page.locator(`.conversation-item[data-task="${taskId}"]`);
const box = (locator) => locator.evaluate((node) => node.getBoundingClientRect().toJSON());

test("the selected tab and incoming projects move together and settle on the last computer", async ({
  page
}) => {
  const computers = await twoComputers(page);
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(computers.here.base);
    await expect(row(page, "here-one")).toBeVisible();
    // Stretch the two short transitions so a reversal can land inside both.
    await page.addStyleTag({ content: ":root { --motion-glide: 5s; --motion-layout: 5s; }" });
    const home = tab(page, "MacBook Pro");
    const office = tab(page, "公司电脑");
    const surface = page.locator("#computer-tabs .computer-tab-surface");
    const projects = page.locator("#project-list");
    const start = await box(surface);
    await office.click();
    await expect(row(page, "office-one")).toBeVisible();
    const midway = await surface.evaluate((node) => {
      const [slide] = node.getAnimations();
      slide.pause();
      slide.currentTime = slide.effect.getTiming().duration / 5;
      return node.getBoundingClientRect().x;
    });
    expect(midway).toBeGreaterThan(start.x);
    expect(midway).toBeLessThan((await box(office)).x);
    await expect(projects).not.toHaveCSS("transform", "none");
    await home.click();
    await expect(row(page, "here-one")).toBeVisible();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(home).toHaveAttribute("aria-selected", "true");
    await expect(surface).toHaveCSS("transform", "none");
    await expect(projects).toHaveCSS("transform", "none");
    expect((await box(surface)).x).toBeCloseTo(start.x, 0);
    await office.click();
    await expect(row(page, "office-two")).toBeVisible();
    expect(await surface.evaluate((node) => node.getAnimations().length)).toBe(0);
    expect(await projects.evaluate((node) => node.getAnimations().length)).toBe(0);
  } finally {
    await computers.stop();
  }
});

test("a prompt being polished as the page leaves for another computer changes neither draft", async ({
  page
}) => {
  const computers = await twoComputers(page);
  try {
    await page.goto(computers.here.base);
    const input = page.locator("#composer-input");
    await input.fill("写在本机的草稿");
    let answer;
    const held = new Promise((resolve) => (answer = resolve));
    await page.route("**/api/composer/polish", async (route) => {
      await held;
      // The page has given this one up; a late answer has nowhere to go.
      await route.fulfill({ json: { text: "润色过的草稿" } }).catch(() => {});
    });
    const asked = page.waitForRequest("**/api/composer/polish");
    await page.locator("#composer-polish").click();
    await asked;
    await tab(page, "公司电脑").click();
    await expect(row(page, "office-one")).toBeVisible();
    await expect(input).toHaveValue("");
    answer();
    await expect(page.locator("#composer-polish")).toHaveAttribute("data-mode", "rest");
    await expect(input).toHaveValue("");
    await tab(page, "MacBook Pro").click();
    await expect(input).toHaveValue("写在本机的草稿");
    await expect(page.locator("#composer-polish")).toHaveAttribute("data-mode", "ready");
  } finally {
    await computers.stop();
  }
});

test("the page works in another computer and comes back, each with its own sessions and drafts", async ({
  page
}) => {
  const computers = await twoComputers(page);
  const asked = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "POST") asked.push(url.pathname);
  });
  try {
    await page.goto(computers.here.base);
    await expect(tab(page, "MacBook Pro")).toHaveAttribute("aria-selected", "true");
    await expect(row(page, "here-one")).toHaveClass(/active/);
    const input = page.locator("#composer-input");
    await input.fill("写在本机的草稿");

    await tab(page, "公司电脑").click();
    await expect(tab(page, "公司电脑")).toHaveAttribute("aria-selected", "true");
    await expect(row(page, "office-one")).toBeVisible();
    await expect(row(page, "here-one")).toHaveCount(0);
    await expect(input).toHaveValue("");
    await expect(input).toHaveAttribute("placeholder", "在公司电脑上继续…");
    await row(page, "office-one").click();
    await input.fill("写在公司电脑的草稿");
    // A file goes there as a copy: that computer cannot read this one's disk.
    await page.locator(".attach-button").first().click();
    await expect(page.locator(".att-picker").first()).toBeHidden();
    await page
      .locator("#file-input")
      .setInputFiles({ name: "数据.txt", mimeType: "text/plain", buffer: Buffer.from("1,2,3") });
    await expect
      .poll(() => asked.filter((path) => path.endsWith("/api/uploads")))
      .toEqual([`/personal-agent/computers/${OFFICE}/api/uploads`]);
    await expect(page.locator("#attachment-strip")).toContainText("数据");

    // What is changed now is changed there.
    await page.locator("#new-project").click();
    const dialog = page.getByRole("dialog", { name: "添加项目" });
    await expect(dialog.locator("#add-project-directory-choose")).toBeHidden();
    await dialog.locator("#add-project-name").fill("billing");
    await dialog.locator("#add-project-directory").fill(join(computers.office.root, "website"));
    await dialog.locator("#add-project-submit").click();
    await expect
      .poll(() => asked.filter((path) => path.endsWith("/api/projects")))
      .toEqual([`/personal-agent/computers/${OFFICE}/api/projects`]);
    if (await dialog.isVisible()) await page.keyboard.press("Escape");

    // Settings say whose they are, and only where they are that computer's.
    await page.locator("#user-menu-button").click();
    await expect(page.locator("#settings-computer")).toBeHidden();
    await page.locator('[data-settings-section="skills"]').click();
    await expect(page.locator("#settings-computer")).toHaveText("公司电脑");
    await page.locator("#settings-back").click();

    await tab(page, "MacBook Pro").click();
    await expect(row(page, "here-one")).toHaveClass(/active/);
    await expect(input).toHaveValue("写在本机的草稿");
    await expect(input).toHaveAttribute("placeholder", "描述任务，或添加后续要求…");
    await tab(page, "公司电脑").click();
    await row(page, "office-one").click();
    await expect(input).toHaveValue("写在公司电脑的草稿");
  } finally {
    await computers.stop();
  }
});

// At 1.5, a Windows display at 150%, the panel's edge falls between two of its pixels.
for (const scale of [1.5, 2])
  test.describe(`on a display at ${scale}`, () => {
    test.use({ deviceScaleFactor: scale });
    test("no hairline shows where the list meets the conversation", async ({ page }) => {
      const computers = await twoComputers(page);
      try {
        // A dragged width, kept as a share of the window: 280.5 pixels of this one.
        const share = 280.5 / page.viewportSize().width;
        await page.addInitScript((value) => localStorage.setItem("formicand.sidebar-share", value), share);
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(computers.here.base);
        await expect(row(page, "here-one")).toBeVisible();
        for (const theme of ["light", "dark", "ecosia", "yuna"]) {
          await chooseAppearance(page, theme);
          await closeSettings(page);
          const paper = await page
            .locator("#work-entry")
            .evaluate((node) => getComputedStyle(node).backgroundColor);
          await expect(page.locator(".computer-tab-surface")).toHaveCSS("background-color", paper);
          await expect(page.locator(".sidebar-scroll")).toHaveCSS("background-color", paper);
          const pane = await box(page.locator("#work-entry"));
          expect(Number.isInteger(pane.left)).toBe(true);
          const seam = { x: pane.left - 6, y: pane.top + pane.height / 2, width: 14, height: 1 };
          await expect(async () => {
            const { data } = PNG.sync.read(await page.screenshot({ clip: seam }));
            // One step is rounding where the sheet ends between two pixels.
            for (const channel of [0, 1, 2]) {
              const values = data.filter((_, index) => index % 4 === channel);
              expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
            }
          }).toPass({ timeout: 3_000 });
        }
      } finally {
        await computers.stop();
      }
    });
  });

test("only the exposed edge above the joined computer list resizes the sidebar", async ({ page }) => {
  const computers = await twoComputers(page);
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(computers.here.base);
    await expect(row(page, "here-one")).toBeVisible();
    await chooseAppearance(page, "yuna");
    await closeSettings(page);
    const sidebar = page.locator("#conversation-sidebar");
    const divider = page.locator("#sidebar-divider");
    await expect(divider).toHaveCSS("-webkit-app-region", "no-drag");
    const pane = await box(page.locator("#work-entry"));
    const list = await box(page.locator(".sidebar-scroll"));
    const width = (await box(sidebar)).width;
    const drag = async (y) => {
      await page.mouse.move(pane.left, y);
      await page.mouse.down();
      await page.mouse.move(pane.left + 48, y, { steps: 4 });
      await page.mouse.up();
    };
    await drag(list.top + 60);
    expect((await box(sidebar)).width).toBe(width);
    expect((await box(divider)).bottom).toBeLessThanOrEqual(list.top);
    await drag((pane.top + list.top) / 2);
    await expect.poll(async () => (await box(sidebar)).width).toBe(width + 48);
    await divider.dblclick();
    await expect.poll(async () => (await box(sidebar)).width).toBe(width);
    await page.locator("#entry-observe").click();
    await expect.poll(async () => (await box(divider)).bottom).toBeGreaterThan(list.top + 60);
  } finally {
    await computers.stop();
  }
});

test("观测 shows every computer at once and opens a session on the one it runs on", async ({ page }) => {
  const computers = await twoComputers(page, {
    more: [{ id: HOME, name: "家里的服务器", online: false, system: "linux" }]
  });
  const { here, office } = computers;
  try {
    // The same name on both computers is two projects.
    const [mine, theirs] = await Promise.all(
      [here, office].map((dashboard) =>
        createProject(page, dashboard, "平台", join(dashboard.root, "platform"))
      )
    );
    await seedRequirement(page, here, mine, { phase: "review", title: "本机的需求" });
    const asked = await seedRequirement(page, office, theirs, { phase: "development", title: "公司的需求" });
    const { taskId } = asked.session;
    await markTaskRunning(office, { taskId, runId: "run-office" });
    await writeHumanQuestion(office, { taskId, runId: "run-office", question: "导出用哪种格式？" });

    await page.goto(here.base);
    await expect(row(page, "here-one")).toBeVisible();
    await page.locator("#entry-observe").click();
    const scope = page.locator("[data-observe-scope-list] .observe-item-name");
    await expect(scope).toHaveText([
      "全部项目",
      "MacBook Pro",
      "notes",
      "平台",
      "公司电脑",
      "website",
      "平台",
      "家里的服务器"
    ]);
    const overview = page.locator('[data-observe-panel="overview"]');
    await expect(overview.locator(".oo-card-name")).toHaveText(["MacBook Pro", "公司电脑", "家里的服务器"]);
    await expect(overview.locator('[data-status="offline"]')).toContainText("离线");
    const progress = (project) => overview.locator(`[data-observe-matrix-project="${project.projectId}"]`);
    await expect(progress(mine)).toContainText("平台MacBook Pro");
    await expect(progress(theirs)).toContainText("平台公司电脑");
    // A computer that is off asks nothing of the owner.
    await expect(overview.locator("[data-observe-attention-item]")).toHaveCount(1);

    await page.locator('[data-observe-view="requirements"]').click();
    const requirement = (title) => page.locator("[data-observe-requirement]", { hasText: title });
    await expect(requirement("本机的需求").locator(".or-col-node")).toHaveText("MacBook Pro");
    await expect(requirement("公司的需求").locator(".or-col-node")).toHaveText("公司电脑");
    await expect(requirement("公司的需求").locator(".or-col-stage")).toHaveText("等待回复");
    // One published from here goes to the board of the computer it was meant for.
    await page.locator("[data-observe-publish]").click();
    const form = page.locator(".or-publish");
    await form.locator("select").selectOption({ label: "平台 · 公司电脑" });
    await form.locator('[name="title"]').fill("公司的新需求");
    await form.locator('[name="content"]').fill("支持导出 CSV");
    await form.getByRole("button", { name: "发布", exact: true }).click();
    await expect(requirement("公司的新需求").locator(".or-col-node")).toHaveText("公司电脑");

    await page.locator('[data-observe-view="overview"]').click();
    await overview.getByRole("button", { name: "去回答" }).click();
    await expect(tab(page, "公司电脑")).toHaveAttribute("aria-selected", "true");
    await expect(row(page, taskId)).toHaveAttribute("aria-current", /.+/);
    // Working there now changes nothing in what is observed.
    await page.locator("#entry-observe").click();
    await expect(scope).toHaveCount(8);
    await expect(overview.locator('[data-status="online"]')).toHaveCount(2);

    computers.queen.set(OFFICE, { online: false });
    await expect(overview.locator('[data-status="online"]')).toHaveCount(1);
    await expect(scope).toHaveText(["全部项目", "MacBook Pro", "notes", "平台", "公司电脑", "家里的服务器"]);
  } finally {
    await computers.stop();
  }
});

test("a requirement is published where it was meant to go or not at all", async ({ page }) => {
  const computers = await twoComputers(page);
  const { here, office, queen } = computers;
  const read = async (url) => (await fixtureFetch(url)).json();
  /** What the board of a computer's one project holds. */
  const board = async ({ base }) => {
    const [{ projectId }] = (await read(`${base}/api/tasks`)).tasks;
    const { entries } = await read(`${base}/api/projects/${projectId}/board`);
    return entries.map(({ title }) => title);
  };
  try {
    await page.goto(here.base);
    await expect(row(page, "here-one")).toBeVisible();
    await page.locator("#entry-observe").click();
    await page.locator('[data-observe-view="requirements"]').click();
    const state = page.locator(`[data-observe-node$="${OFFICE}"] .observe-item-state`);
    await expect(state).toBeHidden();
    await page.locator("[data-observe-publish]").click();
    const form = page.locator(".or-publish");
    await form.locator("select").selectOption({ label: "website · 公司电脑" });
    await form.locator('[name="title"]').fill("公司的新需求");
    await form.locator('[name="content"]').fill("支持导出 CSV");
    queen.set(OFFICE, { online: false });
    await expect(state).toHaveText("离线");
    const publish = form.getByRole("button", { name: "发布", exact: true });
    await publish.click();
    await expect(form.locator("[data-error]")).toBeVisible();
    await expect(publish).toBeEnabled();
    expect(await board(here)).toEqual([]);

    queen.set(OFFICE, { online: true });
    await expect(state).toBeHidden();
    await publish.click();
    await expect(form).toBeHidden();
    expect(await board(here)).toEqual([]);
    expect(await board(office)).toEqual(["公司的新需求"]);
  } finally {
    await computers.stop();
  }
});

test("a computer that answers late neither holds back the opened requirement nor brings it back", async ({
  page
}) => {
  const computers = await twoComputers(page);
  const { here, office } = computers;
  const views = [];
  // Asked again while it is still being read, the same answer is waited for.
  page.on("requestfinished", (request) => {
    if (request.url().startsWith(here.base) && request.postData()?.includes('"action":"view"'))
      views.push(request.url());
  });
  try {
    for (const [dashboard, title] of [
      [here, "本机的需求"],
      [office, "公司的需求"]
    ]) {
      const project = await createProject(page, dashboard, "平台", join(dashboard.root, "platform"));
      await seedRequirement(page, dashboard, project, { phase: "development", title });
    }
    await page.goto(here.base);
    await expect(row(page, "here-one")).toBeVisible();
    await page.locator("#entry-observe").click();
    await page.locator('[data-observe-view="requirements"]').click();
    await expect(page.locator("[data-observe-requirement]", { hasText: "公司的需求" })).toBeVisible();
    await page.locator("[data-observe-requirement]", { hasText: "本机的需求" }).click();
    await page.locator("[data-observe-refresh]").click();
    await expect.poll(() => views.length).toBeGreaterThan(0);

    const answer = Promise.withResolvers();
    const waiting = [];
    await page.route(`**/computers/${OFFICE}/api/projects/**`, async (route) => {
      waiting.push(route.request());
      await answer.promise;
      await route.fallback();
    });
    for (let round = 0; round < 2; round += 1) {
      const before = views.length;
      await page.locator("[data-observe-refresh]").click();
      await expect.poll(() => views.length).toBeGreaterThan(before);
    }

    // The list was left before the other computer answered.
    const layout = page.locator("#app-layout");
    await expect(layout).toHaveAttribute("data-observe-detail", "open");
    await page.locator('[data-observe-view="overview"]').click();
    await expect(layout).toHaveAttribute("data-observe-detail", "closed");
    answer.resolve();
    await Promise.all(waiting.map(async (request) => (await request.response()).finished()));
    await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
    await expect(layout).toHaveAttribute("data-observe-detail", "closed");
  } finally {
    await computers.stop();
  }
});

test("a computer is renamed in settings, and the dots in the pulse line up whatever the names", async ({
  page
}) => {
  const computers = await twoComputers(page, {
    more: [{ id: HOME, name: "instance-20260724-1617.lan.example", online: false, system: "linux" }]
  });
  try {
    await page.goto(computers.here.base);
    await expect(tab(page, "公司电脑")).toBeVisible();
    const settings = await openSettings(page, "personal-agent");
    await settings.getByRole("navigation").getByRole("button", { name: /^设备/ }).click();
    await settings.getByRole("button", { name: "重命名 公司电脑" }).click();
    const dialog = page.getByRole("dialog", { name: "重命名设备" });
    await expect(dialog.getByLabel("设备名称")).toHaveValue("公司电脑");
    await dialog.getByLabel("设备名称").fill("工作站");
    await page.screenshot({ path: test.info().outputPath("rename.png") });
    await dialog.getByRole("button", { name: "保存" }).click();
    await expect(dialog).toBeHidden();
    await expect(settings.locator(".pa-device", { hasText: "工作站" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("devices.png") });
    await closeSettings(page);
    await expect(tab(page, "工作站")).toBeVisible();

    await page.locator("#entry-observe").click();
    await page.locator('[data-observe-view="runs"]').click();
    const heads = page.locator("[data-runs-node] .runs-node-head");
    await expect(heads).toHaveCount(3);
    await expect(heads.nth(1)).toContainText("工作站");
    for (const width of [1440, 900]) {
      await page.setViewportSize({ width, height: 900 });
      const dots = await page
        .locator(".runs-node-dot")
        .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().right));
      expect(new Set(dots).size).toBe(1);
      // They stay in the column of names, clear of the chart.
      const chart = await page
        .locator(".runs-nodes")
        .evaluate(
          (node) => node.getBoundingClientRect().x + parseFloat(getComputedStyle(node, "::before").left)
        );
      expect(dots[0]).toBeLessThan(chart);
      await page.screenshot({ path: test.info().outputPath(`pulse-${width}.png`) });
    }
  } finally {
    await computers.stop();
  }
});

test("a session both computers hold opens on the one it was chosen on", async ({ page }) => {
  const computers = await twoComputers(page);
  const { here, office } = computers;
  try {
    // One computer's data was copied to the other.
    for (const dashboard of [here, office]) {
      const { projectId } = await createProject(page, dashboard, "copied", join(dashboard.root, "copied"));
      await createTask(page, dashboard, { taskId: "copied-one", goal: "搬过来的会话", projectId });
      await markTaskRunning(dashboard, { taskId: "copied-one", runId: "run-copied" });
    }
    await page.goto(here.base);
    await expect(row(page, "here-one")).toBeVisible();
    const open = async (name) => {
      await page.locator("#entry-observe").click();
      await page.locator('[data-observe-view="runs"]').click();
      await page
        .locator("[data-runs-node]", { hasText: name })
        .locator('.runs-visit[data-observe-conversation="copied-one"]')
        .click();
      await expect(page.locator("#work-entry")).toBeVisible();
      await expect(tab(page, name)).toHaveAttribute("aria-selected", "true");
      await expect(row(page, "copied-one")).toHaveAttribute("aria-current", /.+/);
    };
    await open("MacBook Pro");
    await open("公司电脑");
    await open("MacBook Pro");
  } finally {
    await computers.stop();
  }
});

test("tab, list and conversation are one sheet, with Queen open as well", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const computers = await twoComputers(page);
  try {
    await page.goto(computers.here.base);
    await expect(tab(page, "公司电脑")).toBeVisible();
    const sheet = page.locator(".sidebar-scroll");
    const panel = await box(page.locator("#work-entry"));
    // The sheet covers the panel's left border, two pixels past it, and both end at the same bottom.
    expect((await box(sheet)).right).toBe(panel.left + 3);
    expect((await box(sheet)).bottom).toBe(panel.bottom);
    expect((await box(tab(page, "MacBook Pro"))).left).toBe((await box(sheet)).left);
    await expect(page.locator("#topbar-computer")).toBeHidden();

    await page.locator("[data-pa-open]").click();
    await expect(page.locator("#personal-agent-pane")).toBeVisible();
    expect((await box(sheet)).right).toBe((await box(page.locator("#work-entry"))).left + 3);
    // Another computer's list, with Queen's conversation where it was.
    await tab(page, "公司电脑").click();
    await expect(row(page, "office-one")).toBeVisible();
    await expect(page.locator("#personal-agent-pane")).toBeVisible();
    await row(page, "office-two").click();
    await expect(page.locator("#personal-agent-pane")).toBeHidden();
    await expect(row(page, "office-two")).toHaveClass(/active/);
  } finally {
    await computers.stop();
  }
});

test("a computer with no model and no project keeps the sidebar as it is", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await startDashboard({ defaultProject: false });
  const computers = await twoComputers(page, {
    more: [{ id: HOME, name: "服务器", dashboard: server, system: "linux" }]
  });
  const places = async () =>
    Promise.all(
      ["#entry-observe", "#sidebar-search", "#computer-tabs", ".sidebar-scroll", "#new-project"].map(
        async (selector) => {
          await expect(page.locator(selector)).toBeVisible();
          return (await box(page.locator(selector))).top;
        }
      )
    );
  try {
    await page.goto(computers.here.base);
    await expect(row(page, "here-one")).toBeVisible();
    const before = await places();
    await page.locator("[data-pa-open]").click();
    await tab(page, "服务器").click();
    await expect(page.locator(".sidebar-empty-state")).toBeVisible();
    await expect(page.locator("#app-layout")).toHaveClass(/is-onboarding/);
    expect(await places()).toEqual(before);
    await expect(page.locator(".welcome-brand")).toBeHidden();

    // Its first project is added from here.
    await page.locator("#new-project").click();
    await expect(page.getByRole("dialog", { name: "添加项目" })).toBeVisible();
  } finally {
    await Promise.all([computers.stop(), server.stop()]);
  }
});

test("until a computer has answered, its page claims nothing and shows nothing of the one left", async ({
  page
}) => {
  const server = await startDashboard({ defaultProject: false });
  const computers = await twoComputers(page, {
    more: [{ id: HOME, name: "服务器", dashboard: server, system: "linux" }]
  });
  const hold = async (path) => {
    let release;
    const held = new Promise((done) => (release = done));
    await page.route(`**/personal-agent/computers/${HOME}/api/${path}`, async (route) => {
      await held;
      await route.fallback();
    });
    return release;
  };
  const composer = page.locator("#conversation-pane .composer-wrap");
  const undecided = async () => {
    const art = page.locator("#conversation .welcome-loading .welcome-art");
    await expect(art).toBeVisible();
    // The sidebar can still be opening. Compare both centers in the same frame.
    const offset = await art.evaluate((node) => {
      const drawn = node.getBoundingClientRect();
      const pane = node.closest("#conversation-pane").getBoundingClientRect();
      return Math.abs(drawn.left + drawn.width / 2 - pane.left - pane.width / 2);
    });
    expect(offset).toBeLessThan(12);
    await expect(page.locator(".first-use")).toHaveCount(0);
    await expect(page.locator("#model-select .model-name")).not.toHaveText("browser-fixture");
    await expect(composer).toBeHidden();
  };
  try {
    await page.goto(computers.here.base);
    await expect(row(page, "here-one")).toHaveClass(/active/);
    await expect(page.locator("#model-select .model-name")).toHaveText("browser-fixture");
    // Seen in the background, as a computer has been by the time its tab is clicked.
    await page.locator("#sidebar-toggle").click();
    await page.locator("#rail-projects").click();
    const dock = page.getByRole("group", { name: "电脑" });
    await dock.getByRole("button", { name: /^服务器/ }).click();
    await expect(page.locator(".rail-computer-list")).toContainText("还没有对话");
    await page.keyboard.press("Escape");
    await page.locator("#sidebar-toggle").click();

    const [backend, models] = [await hold("backend"), await hold("models")];
    await tab(page, "服务器").click();
    await undecided();
    await expect(page.locator("#project-list .sidebar-empty-state")).toHaveCount(0);
    backend();
    await expect(page.locator("#project-list .sidebar-empty-state")).toBeVisible();
    await undecided();
    models();
    await expect(page.locator('.first-use-step[data-step="model"]')).toHaveAttribute("data-state", "current");
    await expect(composer).toBeHidden();
  } finally {
    await Promise.all([computers.stop(), server.stop()]);
  }
});

test("what waits on a computer out of view marks it, and this computer's results still notify", async ({
  page
}) => {
  const computers = await twoComputers(page);
  try {
    await markTaskRunning(computers.office, { taskId: "office-one", runId: "run-office" });
    await markTaskRunning(computers.here, { taskId: "here-one", runId: "run-here" });
    await page.goto(computers.here.base);
    await expect(tab(page, "公司电脑")).toBeVisible();
    await writeHumanQuestion(computers.office, {
      taskId: "office-one",
      runId: "run-office",
      question: "用哪张图？"
    });
    await expect(tab(page, "公司电脑").locator(".computer-dot")).toHaveAttribute("data-kind", "question", {
      timeout: 15_000
    });
    await expect(tab(page, "公司电脑")).toHaveAccessibleName(/有待回答的问题/);

    await tab(page, "公司电脑").click();
    await expect(row(page, "office-one")).toBeVisible();
    await expect(tab(page, "公司电脑").locator(".computer-dot")).toHaveCount(0);
    await finish(computers.here, "here-one");
    await expect(tab(page, "MacBook Pro").locator(".computer-dot")).toHaveAttribute("data-kind", "unseen", {
      timeout: 15_000
    });
    const notices = await page.evaluate(() => window.notices);
    expect(notices.map(({ taskId, title, computer }) => ({ taskId, title, computer }))).toEqual([
      { taskId: "here-one", title: "任务已完成", computer: undefined }
    ]);

    // Clicking that notice comes back to it.
    await page.evaluate(() => window.openNotice("here-one"));
    await expect(tab(page, "MacBook Pro")).toHaveAttribute("aria-selected", "true");
    await expect(row(page, "here-one")).toHaveClass(/active/);
    await expect(row(page, "here-one").locator(".conversation-unread")).toHaveCount(0);
  } finally {
    await computers.stop();
  }
});

test("a computer that goes away says so, comes back on its own, and is left when it is unpaired", async ({
  page
}) => {
  const computers = await twoComputers(page, {
    more: [
      { id: HOME, name: "家里的 Mac mini", online: false },
      { id: STUDIO, name: "工作室服务器", online: true, controllable: false }
    ]
  });
  try {
    await page.goto(computers.here.base);
    const toast = page.locator("#toast");
    await tab(page, "家里的 Mac mini").click();
    await expect(toast).toContainText("家里的 Mac mini 不在线");
    await tab(page, "工作室服务器").click();
    await expect(toast).toContainText("版本太旧");
    computers.queen.set(STUDIO, { problem: "unreachable" });
    await expect(async () => {
      await tab(page, "工作室服务器").click();
      await expect(toast).toContainText("防火墙", { timeout: 500 });
    }).toPass();
    await expect(tab(page, "MacBook Pro")).toHaveAttribute("aria-selected", "true");

    await tab(page, "公司电脑").click();
    await expect(row(page, "office-one")).toBeVisible();
    computers.queen.set(OFFICE, { online: false });
    await expect(tab(page, "公司电脑")).toHaveClass(/is-offline/);
    // Leaving and trying to return says why it cannot.
    await tab(page, "MacBook Pro").click();
    await expect(row(page, "here-one")).toBeVisible();
    await tab(page, "公司电脑").click();
    await expect(toast).toContainText("公司电脑 不在线");
    computers.queen.set(OFFICE, { online: true });
    await expect(tab(page, "公司电脑")).not.toHaveClass(/is-offline/);
    await tab(page, "公司电脑").click();
    await expect(row(page, "office-one")).toBeVisible();

    // Queen being away takes nothing from it: the two are linked to each other.
    computers.queen.reach(false);
    await tab(page, "MacBook Pro").click();
    await expect(row(page, "here-one")).toBeVisible();
    await tab(page, "公司电脑").click();
    await expect(row(page, "office-one")).toBeVisible();
    computers.queen.reach(true);

    computers.queen.remove(OFFICE);
    await expect(toast).toContainText("公司电脑 已不在 Queen 的设备里");
    await expect(tab(page, "MacBook Pro")).toHaveAttribute("aria-selected", "true");
    await expect(row(page, "here-one")).toBeVisible();
    await expect(tab(page, "公司电脑")).toHaveCount(0);

    // Known computers are there from the first paint, with Queen or without her.
    computers.queen.reach(false);
    await page.reload();
    await expect(tab(page, "家里的 Mac mini")).toHaveClass(/is-offline/);
    await expect(row(page, "here-one")).toBeVisible();
  } finally {
    await computers.stop();
  }
});

test("a computer that comes back with other data is shown with that", async ({ page }) => {
  const [before, after] = await Promise.all([
    startConfiguredDashboard({ defaultProject: false }),
    startConfiguredDashboard({ defaultProject: false })
  ]);
  const computers = await twoComputers(page, {
    more: [{ id: HOME, name: "家里的 Mac mini", dashboard: before }]
  });
  let running = [before, after];
  try {
    for (const [dashboard, taskId] of [
      [before, "home-before"],
      [after, "home-after"]
    ]) {
      const { projectId } = await createProject(page, dashboard, taskId, join(dashboard.root, taskId));
      await createTask(page, dashboard, { taskId, goal: taskId, projectId });
    }
    await page.goto(computers.here.base);
    await tab(page, "家里的 Mac mini").click();
    await expect(row(page, "home-before")).toBeVisible();
    // Its data home was moved: another backend answers at the same address.
    computers.queen.set(HOME, { dashboard: after });
    await before.stop();
    running = [after];
    await expect(row(page, "home-after")).toBeVisible({ timeout: 20_000 });
    await expect(row(page, "home-before")).toHaveCount(0);
    await expect(tab(page, "家里的 Mac mini")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#connection-state")).toBeHidden();
  } finally {
    await computers.stop();
    await Promise.all(running.map((dashboard) => dashboard.stop()));
  }
});

test("a move that could not be made leaves nothing behind, and a silent computer can be tried again", async ({
  page
}) => {
  const computers = await twoComputers(page);
  try {
    await createTask(page, computers.here, { taskId: "here-two", goal: "本机的第二个会话" });
    await page.goto(computers.here.base);
    await expect(tab(page, "公司电脑")).toBeVisible();
    // Not the one that would open by itself.
    const usual = await page.locator(".conversation-item.active").getAttribute("data-task");
    const chosen = usual === "here-one" ? "here-two" : "here-one";
    await row(page, chosen).click();
    await expect(row(page, chosen)).toHaveClass(/active/);
    // The page's own other lists were read; from here on that computer cannot be reached.
    await page.locator("#sidebar-toggle").click();
    await page.locator("#rail-projects").click();
    const dock = page.getByRole("group", { name: "电脑" });
    await dock.getByRole("button", { name: /^公司电脑/ }).click();
    const wanted = page.getByRole("region", { name: "公司电脑" }).getByRole("button", { name: "查加载变慢" });
    await expect(wanted).toBeVisible();
    computers.queen.set(OFFICE, { trouble: "lost" });
    await wanted.click();
    await expect(page.locator("[data-backend-banner-action]")).toBeVisible();
    // Home again: its own session, and no word of the one that belongs to the other computer.
    await page.locator("#sidebar-toggle").click();
    await tab(page, "MacBook Pro").click();
    await expect(row(page, chosen)).toHaveClass(/active/);
    await expect(page.locator("#toast")).not.toContainText("找不到链接中的会话");

    // It takes the request and never answers: the page gives up and offers to try again.
    computers.queen.set(OFFICE, { trouble: "silent" });
    await tab(page, "公司电脑").click();
    const retry = page.locator("[data-backend-banner-action]");
    await expect(retry).toBeVisible({ timeout: 15_000 });
    computers.queen.set(OFFICE, { trouble: undefined });
    await retry.click();
    await expect(row(page, "office-one")).toBeVisible();
  } finally {
    await computers.stop();
  }
});

test("a message still on its way keeps the page where it is, also from another conversation", async ({
  page
}) => {
  const computers = await twoComputers(page);
  try {
    await createTask(page, computers.here, { taskId: "here-two", goal: "本机的第二个会话" });
    let release;
    const held = new Promise((done) => (release = done));
    await page.route("**/api/tasks/here-one/run", async (route) => {
      await held;
      await route.abort();
    });
    await page.goto(computers.here.base);
    await row(page, "here-one").click();
    await page.locator("#composer-input").fill("继续");
    await page.locator("#send-button").click();
    await row(page, "here-two").click();
    await expect(row(page, "here-two")).toHaveClass(/active/);
    await tab(page, "公司电脑").click();
    await expect(page.locator("#toast")).toContainText("消息仍在发送");
    await expect(tab(page, "MacBook Pro")).toHaveAttribute("aria-selected", "true");
    release();
    await expect(async () => {
      await tab(page, "公司电脑").click();
      await expect(tab(page, "公司电脑")).toHaveAttribute("aria-selected", "true", { timeout: 500 });
    }).toPass({ timeout: 10_000 });
  } finally {
    await computers.stop();
  }
});

test("settings name the computer they change, and keep nothing of the one left", async ({ page }) => {
  const computers = await twoComputers(page);
  const marked = page.locator("#settings-computer");
  const section = (name) => page.locator(`[data-settings-section="${name}"]`).click();
  try {
    await page.goto(computers.here.base);
    await expect(tab(page, "公司电脑")).toBeVisible();
    await page.locator("#user-menu-button").click();
    await expect(marked).toBeHidden();
    await section("models");
    await expect(marked).toBeVisible();
    await expect(marked).toHaveText("MacBook Pro");
    await section("skills");
    const skills = page.locator('[data-settings-panel="skills"]');
    await skills.locator('[data-skill-scope-value="project"]').click();
    await expect(skills.locator("[data-skill-project-name]")).toHaveText("notes");
    await section("agents");
    const agents = page.locator('[data-settings-panel="agents"]');
    await agents.locator("[data-agent-directory]").click();
    await agents.locator("[data-agent-new]").click();
    await agents.getByLabel("名称").first().fill("half-written");
    await page.locator("#settings-back").click();

    await tab(page, "公司电脑").click();
    await expect(row(page, "office-one")).toBeVisible();
    await page.locator("#user-menu-button").click();
    await expect(agents.locator('input[value="half-written"]')).toHaveCount(0);
    await expect(agents.locator("[data-agent-detail] h2")).toHaveText("Maestro");
    await expect(agents.locator("#agent-name")).toHaveCount(0);
    await section("general");
    await expect(marked).toBeHidden();
    await section("models");
    await expect(marked).toBeVisible();
    await expect(marked).toHaveText("公司电脑");
    await section("skills");
    await expect(skills.locator('[data-skill-scope-value="global"]')).toHaveAttribute("aria-checked", "true");
    await skills.locator('[data-skill-scope-value="project"]').click();
    await expect(skills.locator("[data-skill-project-name]")).toHaveText("website");
    // This window's own permissions are not that computer's.
    await section("tools");
    await expect(page.locator(".computer-setting")).toBeHidden();

    // Left while they are open: they turn to this computer's by themselves.
    await section("skills");
    computers.queen.remove(OFFICE);
    await expect(page.locator("#toast")).toContainText("已回到这台电脑");
    await expect(skills.locator('[data-skill-scope-value="global"]')).toHaveAttribute("aria-checked", "true");
  } finally {
    await computers.stop();
  }
});

test("the app's badge counts this computer's sessions wherever the page is", async ({ page }) => {
  const computers = await twoComputers(page);
  const badge = () => page.evaluate(() => window.badge ?? 0);
  try {
    await markTaskRunning(computers.office, { taskId: "office-one", runId: "run-office" });
    await markTaskRunning(computers.office, { taskId: "office-two", runId: "run-office-two" });
    await page.goto(computers.here.base);
    await expect(tab(page, "公司电脑")).toBeVisible();
    // Seen running first, so that its end is news.
    await page.locator("#sidebar-toggle").click();
    await page.locator("#rail-projects").click();
    await page
      .getByRole("group", { name: "电脑" })
      .getByRole("button", { name: /^公司电脑/ })
      .click();
    await expect(page.getByRole("region", { name: "公司电脑" }).getByText("改官网首页")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.locator("#sidebar-toggle").click();
    await finish(computers.office, "office-one");
    await finish(computers.office, "office-two");
    await expect(tab(page, "公司电脑")).toHaveAccessibleName(/2/, { timeout: 15_000 });
    expect(await badge()).toBe(0);
    // One of them opens and is seen; the other still waits there.
    await tab(page, "公司电脑").click();
    await expect(page.locator(".conversation-unread")).toHaveCount(1);
    expect(await badge()).toBe(0);
  } finally {
    await computers.stop();
  }
});

test("with one computer nothing changes: no tabs, and the rail keeps its project list", async ({ page }) => {
  const here = await startConfiguredDashboard();
  const queen = await pairComputers(page, { others: [] });
  try {
    await page.goto(here.base);
    await expect(page.locator("[data-pa-open]")).toBeVisible();
    await expect(page.locator("#computer-tabs")).toBeHidden();
    await page.locator("#sidebar-toggle").click();
    const key = page.locator("#rail-projects");
    await expect(key).toHaveAttribute("title", "项目");
    await expect(key.locator("use")).toHaveAttribute("href", "#i-folder");
    await expect(page.locator(".rail-liquid")).toBeHidden();
    await key.hover();
    await expect(page.locator(".sidebar-projects")).toBeVisible();
  } finally {
    queen.close();
    await here.stop();
  }
});

test("collapsed, the computers part from the rail, list their sessions and open one there", async ({
  page
}) => {
  const computers = await twoComputers(page);
  try {
    await page.goto(computers.here.base);
    await expect(tab(page, "公司电脑")).toBeVisible();
    await page.locator("#sidebar-toggle").click();
    const key = page.getByRole("button", { name: "电脑", exact: true });
    const dock = page.getByRole("group", { name: "电脑" });
    await expect(key).toHaveAttribute("aria-expanded", "false");
    await key.hover();
    await expect(page.locator(".sidebar-projects")).toBeHidden();
    await key.click();
    const office = dock.getByRole("button", { name: /^公司电脑/ });
    const here = dock.getByRole("button", { name: /^MacBook Pro/ });
    await expect(key).toHaveAttribute("aria-expanded", "true");
    await expect(here).toHaveAttribute("aria-current", "true");
    await expect.poll(() => office.evaluate((node) => node.style.opacity)).toBe("1");
    // At rest the two stand either side of the button they came from.
    const middle = async (locator) => {
      const { top, height } = await box(locator);
      return top + height / 2;
    };
    await expect
      .poll(async () => Math.round((await middle(here)) + (await middle(office)) - 2 * (await middle(key))))
      .toBe(0);
    await office.hover();
    await expect(page.locator(".rail-dock-tip")).toHaveText("公司电脑");
    await expect(page.locator(".rail-dock-tip")).toHaveClass(/is-shown/);

    // Looking at a list goes nowhere; choosing a session does.
    await office.click();
    const list = page.getByRole("region", { name: "公司电脑" });
    await expect(list.getByText("website")).toBeVisible();
    await expect(page.locator("#topbar-computer")).toHaveText("MacBook Pro");
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(key).toHaveAttribute("aria-expanded", "true");
    await office.click();
    await list.getByRole("button", { name: "查加载变慢" }).click();
    await expect(page.locator("#topbar-computer")).toHaveText("公司电脑");
    await expect(page.locator("#topbar-task, .session-title").first()).toContainText("查加载变慢");
    await expect(list).toBeHidden();
    await expect(office).toHaveAttribute("aria-current", "true");
    // The computer on screen lists its whole project tree.
    await office.click();
    await expect(row(page, "office-two")).toBeVisible();
    await expect(page.locator(".rail-tree-title")).toHaveText("公司电脑");

    await key.click();
    await expect(key).toHaveAttribute("aria-expanded", "false");
    await expect(dock).toBeHidden();
  } finally {
    await computers.stop();
  }
});

test("dragging the rail pulls the computers after it, and letting go brings both home", async ({ page }) => {
  const computers = await twoComputers(page);
  try {
    await page.goto(computers.here.base);
    await expect(tab(page, "公司电脑")).toBeVisible();
    await page.locator("#sidebar-toggle").click();
    const rail = page.locator("#conversation-sidebar");
    const key = page.locator("#rail-projects");
    await key.click();
    const second = page.locator("#rail-dock > button").nth(1);
    await expect.poll(() => second.evaluate((node) => node.style.opacity)).toBe("1");
    await page.waitForTimeout(900);
    const home = { rail: await box(rail), second: await box(second) };

    const { x, y } = await page.locator("#sidebar-search").evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { x: rect.left + 18, y: rect.top + 18 };
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 90, { steps: 3 });
    const pulled = await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const at = (node) => node.getBoundingClientRect().toJSON();
              done({
                rail: at(document.querySelector("#conversation-sidebar")),
                second: at(document.querySelectorAll("#rail-dock > button")[1])
              });
            })
          )
        )
    );
    // The rail gives way less than the pointer went, and the second bar is behind it.
    const down = pulled.rail.top - home.rail.top;
    expect(down).toBe(90);
    expect(pulled.rail.left - home.rail.left).toBeGreaterThan(20);
    expect(pulled.rail.left - home.rail.left).toBeLessThan(60);
    expect(pulled.second.top - home.second.top).toBeLessThan(down - 5);
    await page.mouse.up();

    // Sideways it springs back, down it stays, and the search under the pointer was not pressed.
    await expect.poll(async () => Math.round((await box(rail)).left)).toBe(Math.round(home.rail.left));
    await expect
      .poll(async () => Math.round((await box(second)).top - home.second.top), { timeout: 5000 })
      .toBe(90);
    await expect(page.locator(".rail-liquid path")).toHaveAttribute("d", /^M[^M]+$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.locator("#sidebar-search").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");

    // The rail goes while it is held: the next click is not taken for the end of that drag.
    const again = await box(page.locator("#sidebar-search"));
    await page.mouse.move(again.left + 18, again.top + 18);
    await page.mouse.down();
    await page.mouse.move(again.left + 30, again.top + 40, { steps: 3 });
    const size = page.viewportSize();
    await page.setViewportSize({ width: 600, height: size.height });
    await expect(rail).not.toHaveAttribute("data-liquid", /.*/);
    await page.setViewportSize(size);
    await page.evaluate(() => new Promise((done) => setTimeout(done, 50)));
    await page.locator("#composer-input").evaluate((node) => {
      window.clicked = 0;
      document.addEventListener("click", () => (window.clicked += 1), { once: true });
      node.click();
    });
    expect(await page.evaluate(() => window.clicked)).toBe(1);
    await page.mouse.up();
  } finally {
    await computers.stop();
  }
});

test("with reduced motion the computers are simply there, and the narrow window makes room", async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 760, height: 700 });
  const computers = await twoComputers(page);
  try {
    await page.goto(computers.here.base);
    await expect(tab(page, "公司电脑")).toBeVisible();
    await page.locator("#sidebar-toggle").click();
    const composer = page.locator("#composer-input");
    const before = (await box(composer)).left;
    await page.locator("#rail-projects").click();
    const button = page.locator("#rail-dock > button").first();
    expect(await button.evaluate((node) => node.style.opacity)).toBe("1");
    expect((await box(composer)).left).toBeGreaterThan(before + 40);
    expect((await box(composer)).left).toBeGreaterThan((await box(button)).right);
    await page.locator("#rail-projects").click();
    await expect(page.locator("#rail-dock")).toBeHidden();
  } finally {
    await computers.stop();
  }
});
