import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { expect, fixtureRequest, test } from "./renderer-test.js";
import { openSettings } from "./settings-helper.js";

/**
 * Settings → Storage shows what the data takes and clears one conversation's
 * work files after a question that names what would be lost with them.
 */
const MB = 1024 * 1024;

async function put(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.alloc(bytes, 1));
}

test("work files of a conversation are cleared from settings and nothing else goes", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const folder = (taskId) => join(dashboard.workspaceRoot, taskId);
    const work = (taskId) => join(folder(taskId), "agents", "main", "work");
    for (const [index, taskId] of ["one", "two", "three", "four", "five", "six", "seven", "big"].entries()) {
      await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
        data: { taskId, goal: `会话 ${taskId}` }
      });
      await put(join(work(taskId), "download.bin"), taskId === "big" ? 20 * MB : (index + 1) * 64 * 1024);
    }
    await fixtureRequest(page, "patch", `${dashboard.base}/api/tasks/big`, { data: { archived: true } });
    await put(join(folder("big"), "artifacts", "report.pdf"), 1024);
    const repository = join(work("big"), "repo");
    await put(join(repository, "code.js"), 10);
    execFileSync("git", ["init", "-q"], { cwd: repository });

    await page.goto(dashboard.base);
    const settings = await openSettings(page, "storage");
    const rows = settings.locator("[data-space-task]");
    const big = settings.locator('[data-space-task="big"]');
    // The largest first; the small ones fold into one row.
    await expect(rows.first()).toHaveAttribute("data-space-task", "big");
    await expect(rows).toHaveCount(6);
    await expect(big).toContainText("已归档");
    await expect(big).toContainText("20 MB");
    await expect(settings.locator("[data-space-total]")).toContainText("磁盘剩余");
    await settings.locator("[data-space-expand]").click();
    await expect(rows).toHaveCount(8);

    const clear = big.getByRole("button", { name: "清理 会话 big" });
    const dialog = page.getByRole("dialog", { name: "清理「会话 big」？" });
    await clear.click();
    await expect(dialog).toContainText("20 MB");
    await expect(dialog.locator(".confirm-warning")).toHaveText(
      "里面有 1 份代码副本带着没保存的改动，删掉后找不回来。"
    );
    await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
    // One question at a time.
    await expect(settings.locator("[data-space-clear]:enabled")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(clear).toBeEnabled();
    await expect(clear).toBeFocused();
    expect(existsSync(join(repository, "code.js"))).toBe(true);

    await clear.click();
    await dialog.getByRole("button", { name: "清理 20 MB" }).click();
    await expect(page.locator("#toast")).toContainText("已清理 20 MB");
    await expect(big).toHaveCount(0);
    await expect(rows).toHaveCount(7);
    expect(existsSync(work("big"))).toBe(true);
    expect(existsSync(join(work("big"), "download.bin"))).toBe(false);
    expect(existsSync(join(folder("big"), "artifacts", "report.pdf"))).toBe(true);
    expect(existsSync(join(work("one"), "download.bin"))).toBe(true);
    const kept = await fixtureRequest(page, "get", `${dashboard.base}/api/tasks/big`);
    expect(kept.ok()).toBe(true);
  } finally {
    await dashboard.stop();
  }
});

test("storage says what is under way, what failed and when there is nothing to clear", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const session = (taskId, rest) => ({
      taskId,
      title: taskId,
      updatedAt: "2026-12-21T00:00:00.000Z",
      archived: false,
      state: "idle",
      ...rest
    });
    const usage = { work: 3 * MB, conversations: MB, cache: 0, other: MB };
    let overview = { freeBytes: 300 * 1024 * MB, measuring: true, sessions: [session("甲")] };
    let counts = 0;
    let requests = 0;
    let offline = false;
    await page.route("**/api/storage-space*", (route) => {
      requests++;
      if (offline) return route.fulfill({ status: 500, json: { error: "后台没有响应" } });
      if (route.request().url().endsWith("?count=1")) counts++;
      return route.fulfill({ json: overview });
    });
    const refusal = "请先停止项目中的会话及后台工作，再清理工作文件";
    await page.route("**/api/storage-space/*", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 409, json: { error: refusal } })
        : route.fulfill({ json: { bytes: 2 * MB, unsaved: 0, unchecked: 0 } })
    );
    await page.goto(dashboard.base);
    const settings = await openSettings(page, "storage");
    const total = settings.locator("[data-space-total]");
    await expect(total).toContainText("正在统计…");
    await expect(settings.locator("[data-space-work]")).toBeHidden();

    // The page looks again by itself, without starting another count.
    overview = {
      ...overview,
      measuring: false,
      usage,
      sessions: [
        session("甲", { bytes: 2 * MB }),
        session("乙", { bytes: MB / 2, state: "working" }),
        session("丙", { bytes: MB / 4, left: { held: 1 } })
      ]
    };
    await expect(total).toContainText("5 MB");
    expect(counts).toBe(1);
    await expect(settings.locator('[data-space-task="乙"]')).toContainText("进行中");
    await expect(settings.locator('[data-space-task="乙"] button')).toHaveCount(0);
    await expect(settings.locator('[data-space-task="丙"]')).toContainText("正被别的程序占用");

    const button = settings.locator('[data-space-task="甲"] button');
    await button.click();
    const dialog = page.getByRole("dialog", { name: "清理「甲」？" });
    await expect(dialog.locator(".confirm-warning")).toHaveCount(0);
    await dialog.getByRole("button", { name: "清理 2 MB" }).click();
    await expect(page.locator("#toast")).toContainText(refusal);
    await expect(button).toHaveText("清理");
    await expect(button).toBeEnabled();

    // A look that fails while something is under way stops the looking and says why.
    overview = { ...overview, measuring: true };
    await openSettings(page, "general");
    await openSettings(page, "storage");
    offline = true;
    await expect(total).toContainText("后台没有响应");
    await expect(total).toContainText("5 MB");
    const asked = requests;
    await page.waitForTimeout(1500);
    expect(requests).toBe(asked);
    offline = false;
    overview = { ...overview, measuring: false };
    await total.getByRole("button", { name: "重试" }).click();
    await expect(total).not.toContainText("后台没有响应");

    overview = { ...overview, usage: { ...usage, work: 0 }, sessions: [session("甲", { bytes: 0 })] };
    await openSettings(page, "general");
    await openSettings(page, "storage");
    await expect(settings.locator("[data-space-empty]")).toBeVisible();

    overview = { freeBytes: 1, measuring: false, error: "EIO: i/o error", sessions: [] };
    await openSettings(page, "general");
    await openSettings(page, "storage");
    await expect(total).toContainText("没能统计大小");
    await expect(total).toContainText("EIO");
    const before = counts;
    await total.getByRole("button", { name: "重试" }).click();
    await expect.poll(() => counts).toBe(before + 1);
  } finally {
    await dashboard.stop();
  }
});

test("the data location is shown for this computer only, and a move is asked for before it starts", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.addInitScript(() => {
      window.dataPlaceCalls = [];
      window.formicandDesktop = {
        ...window.formicandDesktop,
        dataPlace: {
          current: async () => "/data/.formicand",
          choose: async () => window.dataPlaceChoice,
          move: async (target) => {
            window.dataPlaceCalls.push(target);
            return window.dataPlaceCalls.length === 1 ? { refused: "working" } : {};
          }
        }
      };
    });
    // The first answer about the size is held back.
    let answer;
    const held = new Promise((resolve) => {
      answer = resolve;
    });
    await page.route("**/api/storage-space**", async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(dashboard.base);
    const settings = await openSettings(page, "storage");
    const row = settings.locator("[data-space-place]");
    const change = row.getByRole("button", { name: "更改数据位置" });
    await expect(row).toContainText("/data/.formicand");
    await expect(change).toBeDisabled();
    answer();
    await expect(change).toBeEnabled();
    const pick = async (choice) => {
      await page.evaluate((value) => {
        window.dataPlaceChoice = value;
      }, choice);
      await change.click();
    };
    await expect(row).toContainText("/data/.formicand");
    await expect(settings.locator("[data-space-total]")).toContainText("磁盘剩余");

    for (const [choice, reason] of [
      [{ refused: "network" }, "不能放到网络磁盘"],
      [{ refused: "removable" }, "不能放到 U 盘"],
      [{ refused: "synchronized" }, "会自动同步的文件夹"],
      [{ refused: "space", detail: 3 * MB }, "这个磁盘只剩 3 MB，放不下"],
      [{ refused: "format", detail: "exfat" }, "这个磁盘的格式（exfat）存不了"]
    ]) {
      await pick(choice);
      await expect(page.locator("#toast")).toContainText(reason);
      await expect(change).toBeEnabled();
    }
    // Nothing picked, nothing asked.
    await pick({});
    await expect(change).toBeEnabled();
    await expect(page.getByRole("dialog", { name: /把数据移到/ })).toHaveCount(0);

    await pick({ target: "/Volumes/Work/Formicand" });
    const question = page.getByRole("dialog", { name: "把数据移到「/Volumes/Work/Formicand」？" });
    await expect(question).toContainText("数据仍在原来的位置");
    await expect(question.locator("[data-confirm-ok]")).toHaveClass(/is-primary/);
    await question.getByRole("button", { name: "取消" }).click();
    expect(await page.evaluate(() => window.dataPlaceCalls)).toEqual([]);
    await pick({ target: "/Volumes/Work/Formicand" });
    await question.getByRole("button", { name: "移动并重新打开" }).click();
    await expect(page.locator("#toast")).toContainText("还有任务在进行");
    expect(await page.evaluate(() => window.dataPlaceCalls)).toEqual(["/Volumes/Work/Formicand"]);

    // Agreed to: the app is about to close, and nothing more can be asked of it.
    await pick({ target: "/Volumes/Work/Formicand" });
    await question.getByRole("button", { name: "移动并重新打开" }).click();
    await expect.poll(() => page.evaluate(() => window.dataPlaceCalls.length)).toBe(2);
    await expect(change).toBeDisabled();
  } finally {
    await dashboard.stop();
  }
});

test("a browser, which cannot move the data, does not offer to", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    const settings = await openSettings(page, "storage");
    await expect(settings.locator("[data-space-total]")).toContainText("磁盘剩余");
    await expect(settings.locator("[data-space-place]")).toBeHidden();
  } finally {
    await dashboard.stop();
  }
});
