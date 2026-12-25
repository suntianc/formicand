import { test, expect } from "@playwright/test";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { desktopSmokeEnvironment } from "../scripts/desktop-smoke-env.mjs";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import {
  dashboardWindow,
  desktopExit,
  developmentExecutable,
  launchDesktop,
  quitDesktop
} from "./desktop-runtime-helper.js";
import { openSettings } from "./settings-helper.js";

/** The app on a data folder of its own; `start` again stands for the restart it asks for itself. */
async function desktop() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "formicand-data-move-window-")));
  const [home, user, disk] = ["user/.formicand", "user", "disk"].map((name) => join(root, name));
  for (const folder of [home, disk]) await mkdir(folder, { recursive: true });
  let native;
  return {
    home,
    disk,
    async start() {
      native = await launchDesktop({
        executablePath: await developmentExecutable(),
        args: ["--use-mock-keychain", resolve(".")],
        env: { ...desktopSmokeEnvironment({ data: home }), HOME: user, FORMICAND_DESKTOP_DEV: "1" }
      });
      // Playwright cannot follow the process the app starts in its place.
      await native.evaluate(({ app }) => {
        app.relaunch = () => console.log("relaunch asked");
      });
      return native;
    },
    /** Settles once the running app has left; there is nothing to quit after that. */
    async exit() {
      await desktopExit(native);
      native = undefined;
    },
    async clean() {
      await quitDesktop(native);
      await stopNativeBackend(home);
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  };
}
/** The window shown instead of the app: a page without an address. */
async function dataWindow(native) {
  const shown = () => native.windows().find((page) => page.url().startsWith("data:text/html"));
  await expect.poll(() => Boolean(shown()), { timeout: 30_000 }).toBe(true);
  return shown();
}
/** The window is there before its scripts are, and a click until then is lost. */
const openStorage = (page) => expect(() => openSettings(page, "storage")).toPass({ timeout: 60_000 });
const pick = (native, folder) =>
  native.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, folder);

test("the data moves from the settings page through a restart, and the app opens on it", async () => {
  test.setTimeout(150_000);
  const app = await desktop();
  try {
    await writeFile(join(app.home, "notes.txt"), "kept");
    let native = await app.start();
    let page = await dashboardWindow(native);
    await openStorage(page);
    const place = page.locator("[data-space-place]");
    await expect(place).toContainText(app.home);
    // Connected, so nothing on the page starts over any more.
    await expect(page.locator("[data-space-total]")).toContainText("已用", { timeout: 30_000 });

    await pick(native, app.home);
    await place.getByRole("button", { name: "更改数据位置" }).click();
    await expect(page.getByText("数据已经在这个位置了")).toBeVisible();

    await writeFile(join(app.disk, "other.txt"), "someone else's");
    await pick(native, app.disk);
    await place.getByRole("button", { name: "更改数据位置" }).click();
    const target = join(app.disk, "Formicand");
    const question = page.getByRole("dialog", { name: `把数据移到「${target}」？` });
    await expect(question).toContainText("中途断电或出错，数据仍在原来的位置");
    await question.getByRole("button", { name: "取消" }).click();
    expect(existsSync(`${app.home}.move`)).toBe(false);

    await place.getByRole("button", { name: "更改数据位置" }).click();
    const exit = app.exit();
    await question.getByRole("button", { name: "移动并重新打开" }).click();
    // Quitting while the backend is still being stopped does not cancel what was agreed to.
    await native.evaluate(({ app }) => app.quit());
    await exit;
    expect(JSON.parse(await readFile(join(`${app.home}.move`, "journal.json"), "utf8")).target).toBe(target);
    expect(existsSync(target)).toBe(false);

    // The move itself, which ends in another restart.
    native = await app.start();
    await app.exit();
    expect(await realpath(app.home)).toBe(target);
    expect(await readFile(join(app.home, "notes.txt"), "utf8")).toBe("kept");

    native = await app.start();
    page = await dashboardWindow(native);
    await openStorage(page);
    await expect(page.locator("[data-space-place]")).toContainText(target);
    await expect.poll(() => existsSync(`${app.home}.move`), { timeout: 20_000 }).toBe(false);
  } finally {
    await app.clean();
  }
});

test("the app waits for the disk its data is on instead of starting over", async () => {
  test.setTimeout(120_000);
  const app = await desktop();
  try {
    const target = join(app.disk, "Formicand");
    await rename(app.home, target);
    await symlink(target, app.home, "junction");
    await rename(app.disk, `${app.disk}-away`);
    const native = await app.start();
    const page = await dataWindow(native);
    await expect(page.getByRole("alert")).toContainText(/找不到数据所在的磁盘|not connected/);
    await expect(page.locator(".detail")).toContainText(target);
    await page.locator('a[href$="/retry"]').click();
    await expect(page.locator(".detail")).toContainText(target);
    expect(lstatSync(app.home).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);

    await rename(`${app.disk}-away`, app.disk);
    const exit = app.exit();
    await page.locator('a[href$="/retry"]').click();
    await exit;
  } finally {
    await app.clean();
  }
});
