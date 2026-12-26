import { randomUUID } from "node:crypto";
import { PNG } from "pngjs";
import { test, expect, fixtureRequest } from "./renderer-test.js";
import { OFFICE, pairComputers } from "./computers-fixture.js";
import { chooseAppearance, closeSettings } from "./settings-helper.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

const pageOne = { url: "https://docs.example.test/login", title: "单点登录接入指南", tabId: 30 };
const pageTwo = { url: "https://git.example.test/example", title: "登录回调示例", tabId: 31 };
const quote = "回调地址必须与控制台登记的地址完全一致，包括协议、端口、路径和末尾的斜杠。";
const example = "生产环境必须配置 HTTPS 回调地址。";

function sidebarClient(page, dashboard, profile) {
  return async (data) => {
    const result = await fixtureRequest(page, "post", dashboard.base + "/api/browser-sidebar", {
      data: { operationId: randomUUID(), profile, ...data }
    });
    expect(result.ok()).toBeTruthy();
    return result.json();
  };
}

// A transparent cutout, or a second ink when the icon carries its own background.
function favicon(ink, center = 0) {
  const png = new PNG({ width: 16, height: 16 });
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++)
      png.data.writeUInt32BE(x >= 5 && x < 11 && y >= 5 && y < 11 ? center : ink, (y * 16 + x) * 4);
  return "data:image/png;base64," + PNG.sync.write(png).toString("base64");
}

async function pixels(mark) {
  const { width, data } = PNG.sync.read(await mark.screenshot({ scale: "css", animations: "disabled" }));
  return [3, 8].map((x) => data.readUInt32BE((8 * width + x) * 4));
}

async function expectContrast(mark) {
  const [ink, background] = await pixels(mark);
  expect(Math.abs((ink >>> 24) - (background >>> 24))).toBeGreaterThan(100);
}

test("browser favicons keep their contrast and brand colors across themes", async ({ page }, info) => {
  const dashboard = await startConfiguredDashboard();
  let queen;
  try {
    // With computer tabs the list has a light background in Ecosia and Yuna.
    queen = await pairComputers(page, { others: [{ id: OFFICE, name: "公司电脑", online: false }] });
    const post = sidebarClient(page, dashboard, randomUUID());
    const group = page.locator("#browser-section");
    const mark = async (question, icon) => {
      const { taskId } = await post({ action: "create", question, page: { ...pageOne, icon } });
      return group.locator(`.conversation-row:has([data-task="${taskId}"]) .browser-site-mark`);
    };
    const white = await mark("白色图标", favicon(0xffffffff));
    const black = await mark("深色图标", favicon(0x1f2328ff));
    const green = await mark("彩色图标", favicon(0x68ac25ff));
    const tile = await mark("自带底色", favicon(0xffffffff, 0x111111ff));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(dashboard.base);
    await expect(page.locator("#computer-tabs")).toBeVisible();
    for (const appearance of ["light", "dark", "ecosia", "yuna"]) {
      await chooseAppearance(page, appearance);
      await closeSettings(page);
      await expect(page.locator("html")).not.toHaveAttribute("data-theme-sweep");
      await group.screenshot({ path: info.outputPath(`favicons-${appearance}.png`) });
      await expectContrast(white);
      await expectContrast(black);
      expect((await pixels(green))[0]).toBe(0x68ac25ff);
      expect(await pixels(tile)).toEqual([0xffffffff, 0x111111ff]);
    }
  } finally {
    queen?.close();
    await dashboard.stop();
  }
});

test("browser threads stay on this computer, carry page references and move into projects", async ({
  page
}, info) => {
  test.setTimeout(90000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const provider = await modelProtocolFixture("openai-completions", (body) => {
    const user = body.messages.filter((m) => m.role === "user").at(-1);
    const ids = JSON.stringify(user).match(/[a-f0-9]{12}-\d+/g);
    if (!ids?.length) return { text: "已继续。" };
    return {
      text:
        "## 最容易漏掉的是回调地址末尾的斜杠。\n\n哪怕只差这一个字符，校验也会失败。[[web:" +
        ids[0] +
        "]]\n\n### 接入前检查\n- [ ] 申请应用，记录 Client ID\n- [ ] 分别登记测试和生产环境的回调地址 [[web:" +
        ids[1] +
        "]]\n- [ ] 准备有权限和无权限的联调账号"
    };
  });
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl, model: "protocol-fixture" });
  try {
    const profile = randomUUID();
    const post = sidebarClient(page, dashboard, profile);
    for (const question of ["调试授权流程", "登录页的重定向问题", "把发布说明整理成表格", "梳理 API 变更点"])
      await post({ action: "create", page: pageTwo, question });
    const { taskId } = await post({
      action: "create",
      page: { ...pageOne, icon: favicon(0xffffffff) },
      question: pageOne.title
    });
    await post({
      action: "send",
      taskId,
      question: "接入前有哪些待办？哪些细节容易漏？",
      pages: [
        { ...pageOne, text: quote },
        { ...pageTwo, text: example }
      ]
    });
    await page.addInitScript(() => {
      window.sidebarActions = [];
      window.formicandDesktop = {
        async browserNavigate(input) {
          window.sidebarActions.push(input);
          return input.action === "locate" ? "changed" : "panelClosed";
        }
      };
      localStorage.setItem("formicand.appearance", "system");
    });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(dashboard.base);
    const group = page.locator("#browser-section");
    const item = page.locator('[data-task="' + taskId + '"].conversation-item');
    await expect(group.locator(".conversation-item")).toHaveCount(4);
    await expect(page.locator(".temporary-conversations")).toHaveCount(0);
    await group.locator("[data-browser-more]").click();
    await expect(group.locator(".conversation-item")).toHaveCount(5);
    const toggle = group.getByRole("button", { name: "浏览器", exact: true });
    const chevron = toggle.locator(".browser-chevron");
    await page.mouse.move(800, 300);
    const create = group.locator(".project-create");
    await expect(chevron).toHaveCSS("opacity", "0");
    await expect(create).toHaveCSS("opacity", "0");
    await toggle.hover();
    await expect(chevron).toHaveCSS("opacity", "1");
    await expect(create).toHaveCSS("opacity", "1");
    // Every row of the sidebar ends on one line, and every title starts on one.
    const edges = await page.locator("#conversation-sidebar").evaluate((sidebar) => {
      const boxes = (selector) =>
        [...sidebar.querySelectorAll(selector)]
          .map((node) => node.getBoundingClientRect())
          .filter((box) => box.width);
      return {
        ends: boxes(".session-date, .project-create .ui-icon, #new-project .ui-icon, .shortcut").map(
          (box) => box.right
        ),
        starts: boxes("#browser-section :is(.project-name, .conversation-title-text)").map((box) => box.left)
      };
    });
    expect(edges.ends.length).toBeGreaterThan(4);
    for (const line of Object.values(edges)) expect(Math.max(...line) - Math.min(...line)).toBeLessThan(0.75);
    await toggle.click();
    await expect(item).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await page.mouse.move(800, 300);
    await expect(chevron).toHaveCSS("opacity", "0");
    await group.getByRole("button", { name: "新建浏览器会话" }).focus();
    await page.keyboard.press("Shift+Tab");
    await expect(toggle).toBeFocused();
    await expect(chevron).toHaveCSS("opacity", "1");
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await item.click();
    await expect(page.locator("#topbar-browser")).toBeVisible();
    await expect(page.locator("#browser-context")).toContainText(pageOne.title);
    const answer = page.locator(".chat-message.main").last();
    await expect(answer.locator(".browser-excerpt:visible blockquote")).toHaveText(quote, { timeout: 35000 });
    // The message preserves whitespace. Template indentation must not create
    // extra lines above, between or below the two rows of a citation.
    const extraHeight = await answer
      .locator(".browser-excerpt:visible")
      .evaluate(
        (card) =>
          card.offsetHeight -
          card.querySelector("div").offsetHeight -
          card.querySelector("blockquote").offsetHeight
      );
    expect(extraHeight).toBeLessThan(16);
    await expect(answer.locator(".browser-read")).toHaveCount(2);
    await expect(answer.locator("[data-browser-citation]")).toHaveCount(2);
    await expectContrast(page.locator("#browser-context .browser-site-mark"));
    await answer.locator("[data-reply-sources]").click();
    await expectContrast(answer.locator(`.reply-source[href="${pageOne.url}"] .browser-site-mark`));
    await page.keyboard.press("Escape");
    await expect(page.locator("#conversation")).not.toContainText("formicand_references");
    await expect(page.locator("#conversation")).not.toContainText("[[web:");
    await page.screenshot({ path: info.outputPath("browser-conversation.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.setViewportSize({ width: 900, height: 860 });
    await expect(group).toBeHidden();
    await expect(page.locator("#project-list .browser-group")).toHaveCount(1);
    await expect(page.locator("#project-list .browser-chevron")).toBeHidden();
    await expect(page.locator("#browser-continue")).toBeVisible();
    await expect(item).toHaveCount(1);
    await page.screenshot({ path: info.outputPath("browser-dark.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await expect(group).toBeVisible();
    const checklist = answer.locator(".browser-checklist");
    await expect(checklist.locator(".browser-checklist-head")).toContainText("0 / 3");
    await checklist.getByRole("checkbox").first().check();
    await expect(checklist.locator(".browser-checklist-head")).toContainText("1 / 3");
    await answer.locator('[data-browser-citation="2"]').click();
    await expect(answer.locator(".browser-excerpt:visible blockquote")).toHaveText(example);
    await answer.locator("[data-browser-locate]:visible").click();
    await expect(answer.locator(".browser-fallback:visible")).toHaveAttribute("href", pageTwo.url);
    expect(await page.evaluate(() => window.sidebarActions[0])).toEqual({
      action: "locate",
      taskId,
      profile,
      source: { url: pageTwo.url, tabId: pageTwo.tabId, quote: example }
    });
    await page.locator("#browser-context select").selectOption("1");
    await page.locator("#browser-continue").click();
    expect(await page.evaluate(() => window.sidebarActions[1].source.url)).toBe(pageTwo.url);
    await page.locator("#composer-input").fill("保留草稿");
    await item.hover();
    await page.locator('[data-quick-task="' + taskId + '"][data-quick-action="menu"]').click();
    await page.locator('[data-session-action="pin"]').click();
    await expect(page.locator("#pinned-section .conversation-item")).toHaveCount(1);
    await expect(item).toHaveCount(1);
    await item.click({ button: "right" });
    const move = page.locator('[data-session-action="move"]');
    await move.focus();
    await page.keyboard.press("ArrowRight");
    const destination = page.locator('[data-destination="' + dashboard.projectId + '"]');
    await expect(destination).toBeFocused();
    const menu = page.getByRole("menu", { name: "会话操作" });
    const projects = page.getByRole("menu", { name: "移动到项目" });
    for (const colorScheme of ["dark", "light"]) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      const fill = await menu.evaluate((node) => getComputedStyle(node).backgroundColor);
      expect(fill, "The menu must cover the conversation behind it").toMatch(/^rgb\(/);
      await expect(projects).toHaveCSS("background-color", fill);
    }
    await page.screenshot({ path: info.outputPath("browser-move.png") });
    await destination.click();
    await expect(page.locator("#project-list").locator(item)).toBeVisible();
    await expect(page.locator("#topbar-project")).toContainText("测试项目");
    await expect(page.locator("#topbar-browser")).toBeHidden();
    await expect(item).toHaveCount(1);
    await expect(page.locator("#composer-input")).toHaveValue("保留草稿");
    await expect(answer.locator("[data-browser-locate]:visible")).toBeVisible();
    await page.locator("#browser-context button").click();
    await expect(page.locator("#browser-context")).toBeHidden();
    await page.locator("#browser-restore").click();
    await expect(page.locator("#browser-context select")).toHaveValue("1");
    await expect(page.locator("#browser-restore")).toBeHidden();
    const submitted = page.waitForRequest((request) =>
      request.url().endsWith("/api/tasks/" + taskId + "/run")
    );
    await page.locator("#send-button").click();
    const ref = (await submitted).postDataJSON().browserReference;
    expect(ref).toMatch(/^[a-f0-9]{12}-2$/);
    await expect.poll(() => provider.requests.length).toBe(2);
    const followUp = JSON.stringify(
      provider.requests
        .at(-1)
        .body.messages.filter((m) => m.role === "user")
        .at(-1)
    );
    expect(followUp).toContain(ref);
    expect(followUp).toContain("保留草稿");
    expect(followUp).not.toContain("browserPages");
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});
