import { fixtureRequest, test, expect } from "./renderer-test.js";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

const evidenceRoot = process.env.P45_EVIDENCE_DIR;
const run = promisify(execFile);
const git = (cwd, args) =>
  run("git", ["-C", cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }).then((result) => result.stdout.trim());

async function seedRepository(root) {
  const work = join(root, "seed");
  await mkdir(work, { recursive: true });
  await git(work, ["init", "-b", "main"]);
  await git(work, ["config", "user.email", "fixture@example.test"]);
  await git(work, ["config", "user.name", "Fixture"]);
  await writeFile(join(work, "README.md"), "克隆夹具\n");
  await git(work, ["add", "."]);
  await git(work, ["commit", "-m", "initial"]);
  await git(work, ["checkout", "-b", "release"]);
  await writeFile(join(work, "release.txt"), "release branch\n");
  await git(work, ["add", "."]);
  await git(work, ["commit", "-m", "release"]);
  await git(work, ["checkout", "main"]);
  const bare = join(root, "remote.git");
  await run("git", ["clone", "--bare", work, bare], { maxBuffer: 8 * 1024 * 1024 });
  return bare;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function screenshot(page, name) {
  if (!evidenceRoot) return;
  await page.screenshot({ path: join(evidenceRoot, `${name}.png`) });
}

test("adding a local folder uses its name even after clearing the suggested name", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const directory = join(dashboard.root, "设计草稿");
    await mkdir(directory);
    await page.goto(dashboard.base);
    await page.locator("#new-project").click();
    const dialog = page.getByRole("dialog", { name: "添加项目", exact: true });
    const name = dialog.getByRole("textbox", { name: "项目名称" });
    await expect(name).toHaveJSProperty("required", true);
    await dialog.getByRole("textbox", { name: "工作文件夹" }).fill(directory);
    await expect(name).toHaveValue("设计草稿");
    await name.fill("   ");
    await dialog.getByRole("button", { name: "添加项目", exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.reload();
    await expect(page.locator(".project-group .project-name")).toHaveText("设计草稿");
  } finally {
    await dashboard.stop();
  }
});

test("the sidebar plus adds a project from a local folder and from a Git clone", async ({ page }, info) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const bare = await seedRepository(dashboard.root);
    const localDirectory = join(dashboard.root, "local-project");
    await mkdir(localDirectory);
    await page.goto(dashboard.base);

    await page.locator("#new-project").click();
    let dialog = page.getByRole("dialog", { name: "添加项目", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "本地目录" })).toHaveAttribute("aria-selected", "true");
    await expect(dialog.locator("#add-project-panel-git")).toBeHidden();
    await dialog.getByRole("textbox", { name: "项目名称" }).fill("本地项目");
    await page.evaluate((directory) => {
      window.formicandDesktop = { chooseProject: async () => directory };
    }, localDirectory);
    await dialog.getByRole("button", { name: "选择文件夹" }).click();
    await expect(dialog.locator("#add-project-directory")).toHaveValue(localDirectory);
    await screenshot(page, "add-project-local");
    await dialog.getByRole("button", { name: "添加项目", exact: true }).click();
    await expect(dialog).toBeHidden();
    const localGroup = page.locator(".project-group", { hasText: "本地项目" });
    await expect(localGroup).toHaveCount(1);
    await expect(localGroup.locator(".project-name")).toHaveText("本地项目");
    await expect(localGroup).toHaveClass(/is-selected/);

    await page.locator("#new-project").click();
    dialog = page.getByRole("dialog", { name: "添加项目", exact: true });
    await dialog.getByRole("tab", { name: "Git 地址" }).click();
    await expect(dialog.locator("#add-project-panel-git")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "克隆并添加" })).toBeVisible();
    const remote = dialog.locator("#add-project-remote");
    const destination = dialog.locator("#add-project-destination");
    await remote.fill("git@github.com:acme/website.git");
    await destination.fill("~/Projects/website");
    await expect(dialog.locator("#add-project-branch")).toHaveAttribute("placeholder", "默认分支");
    if (evidenceRoot) {
      await screenshot(page, "add-project-git-dark");
      await page.locator(".add-project-dialog").screenshot({
        path: join(evidenceRoot, "add-project-dialog-dark.png")
      });
    }

    const cloneDirectory = join(dashboard.root, "website");
    await remote.fill(`file://${bare}`);
    await destination.fill(cloneDirectory);
    await dialog.locator(".add-project-branch summary").click();
    await dialog.locator("#add-project-branch").fill("release");
    await dialog.getByRole("button", { name: "克隆并添加" }).click();
    // The dialog closes once git starts; the clone finishes in the list.
    await expect(dialog).toBeHidden();
    const cloneGroup = page.locator(".project-group:not(.project-clone)", { hasText: "website" });
    await expect(cloneGroup).toHaveCount(1, { timeout: 30_000 });
    await expect(cloneGroup.locator(".project-name")).toHaveText("website");
    await expect(page.locator(".project-clone")).toHaveCount(0);
    await expect(page.locator(".toast-card", { hasText: "website 已克隆完成" })).toBeVisible();
    // A finished clone is announced, not opened: the person stays where they were.
    await expect(localGroup).toHaveClass(/is-selected/);
    expect(await readFile(join(cloneDirectory, "release.txt"), "utf8")).toBe("release branch\n");
    const catalog = await (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks`)).json();
    expect(catalog.projects.map((project) => project.projectDirectory)).toHaveLength(2);
    expect(catalog.projects.map((project) => project.projectDirectory)).toEqual(
      expect.arrayContaining([localDirectory, cloneDirectory])
    );
    await page.screenshot({ path: info.outputPath("added-projects.png") });

    if (evidenceRoot) {
      await page.evaluate(() => localStorage.setItem("formicand.appearance", "light"));
      await page.reload();
      await page.locator("#new-project").click();
      const light = page.getByRole("dialog", { name: "添加项目", exact: true });
      await light.getByRole("tab", { name: "Git 地址" }).click();
      await light.locator("#add-project-remote").fill("git@github.com:acme/website.git");
      await light.locator("#add-project-destination").fill("~/Projects/website");
      await screenshot(page, "add-project-git-light");
      await page.locator(".add-project-dialog").screenshot({
        path: join(evidenceRoot, "add-project-dialog-light.png")
      });
      await light.getByRole("button", { name: "取消", exact: true }).click();
      await expect(light).toBeHidden();
    }
  } finally {
    await dashboard.stop();
  }
});

test("a clone runs in the project list, cancels from its row, and a failure stays for retry or removal", async ({
  page
}, info) => {
  const root = await mkdtemp(join(tmpdir(), "add-project-clone-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "git"),
    `#!/bin/sh\nfor arg in "$@"; do\n  case "$arg" in\n    *denied*)\n      echo "git@example.test: Permission denied (publickey)." >&2\n      exit 128;;\n    *slow*)\n      echo "Cloning into 'website'..." >&2\n      sleep 0.3\n      echo "Receiving objects:  42% (42/100)" >&2\n      sleep 60\n      exit 0;;\n  esac\ndone\nexit 1\n`,
    { mode: 0o755 }
  );
  const dashboard = await startConfiguredDashboard({
    defaultProject: false,
    env: { PATH: `${bin}:${process.env.PATH}` }
  });
  try {
    const destination = join(dashboard.root, "slow-website");
    await page.goto(dashboard.base);
    await page.locator("#new-project").click();
    const dialog = page.getByRole("dialog", { name: "添加项目", exact: true });
    await dialog.getByRole("tab", { name: "Git 地址" }).click();
    await dialog.locator("#add-project-remote").fill("https://example.test/slow.git");
    await dialog.locator("#add-project-destination").fill(destination);
    await dialog.getByRole("button", { name: "克隆并添加" }).click();
    await expect(dialog).toBeHidden();
    const row = page.locator(".project-clone");
    await expect(row).toHaveCount(1);
    await expect(row.locator(".project-name")).toHaveText("slow-website");
    // Receiving objects at 42% is 35% of the whole clone.
    await expect(row.locator(".project-clone-status")).toHaveText("35%");
    await screenshot(page, "add-project-cloning");
    await row.locator(".project-heading").hover();
    await row.getByRole("button", { name: "取消克隆 slow-website" }).click();
    await expect(row).toHaveCount(0);
    await expect.poll(() => exists(destination)).toBe(false);
    await expect(page.locator(".project-group")).toHaveCount(0);

    await page.locator("#new-project").click();
    await dialog.getByRole("tab", { name: "Git 地址" }).click();
    await dialog.locator("#add-project-remote").fill("https://example.test/denied.git");
    await dialog.locator("#add-project-destination").fill(destination);
    await dialog.getByRole("button", { name: "克隆并添加" }).click();
    await expect(dialog).toBeHidden();
    await expect(row).toHaveAttribute("data-clone-state", "failed");
    await expect(row.locator(".project-clone-status")).toHaveText("克隆失败");
    const notice = page.locator(".toast-card", { hasText: "slow-website 克隆失败" });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Permission denied (publickey)");
    await screenshot(page, "add-project-failed");
    await page.screenshot({ path: info.outputPath("clone-failure.png") });
    // A window opened after the attempt must still show a way to retry or remove it.
    await page.reload();
    await expect(row.locator(".project-clone-status")).toHaveText("克隆失败");
    await expect(page.locator(".toast-card", { hasText: "克隆失败" })).toHaveCount(0);

    await row.locator(".project-heading").hover();
    const retried = page.waitForResponse((response) => response.url().endsWith("/retry"));
    await row.getByRole("button", { name: "重试克隆 slow-website" }).click();
    expect((await retried).status()).toBe(200);
    await expect(row).toHaveAttribute("data-clone-state", "failed");
    // The retried clone fails again in a moment; its menu then offers the same two actions.
    const menu = page.getByRole("menu", { name: "克隆操作：slow-website" });
    await expect(async () => {
      await page.keyboard.press("Escape");
      await row.locator(".project-heading").click({ button: "right" });
      await expect(menu.getByRole("menuitem")).toHaveText(["重试", "移除"], { timeout: 500 });
    }).toPass();
    await menu.getByRole("menuitem", { name: "移除" }).click();
    await expect(row).toHaveCount(0);
    await expect(page.locator(".project-group")).toHaveCount(0);
    const listed = await (await fixtureRequest(page, "get", `${dashboard.base}/api/project-clones`)).json();
    expect(listed.clones).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("switching projects while the new one is being listed keeps the person where they went", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const first = join(dashboard.root, "first-project");
    const second = join(dashboard.root, "second-project");
    const third = join(dashboard.root, "third-project");
    await mkdir(first);
    await mkdir(second);
    await mkdir(third);
    await page.goto(dashboard.base);
    const add = async (name, directory) => {
      await page.locator("#new-project").click();
      const dialog = page.getByRole("dialog", { name: "添加项目", exact: true });
      await dialog.getByRole("textbox", { name: "项目名称" }).fill(name);
      await dialog.locator("#add-project-directory").fill(directory);
      await dialog.getByRole("button", { name: "添加项目", exact: true }).click();
      return dialog;
    };
    await expect(await add("甲项目", first)).toBeHidden();
    const firstGroup = page.locator(".project-group", { hasText: "甲项目" });
    await expect(firstGroup).toHaveClass(/is-selected/);
    await expect(await add("丙项目", third)).toBeHidden();
    await expect(page.locator(".project-group", { hasText: "丙项目" })).toHaveClass(/is-selected/);

    // The catalog refresh after the second project is created waits until the person has moved.
    let hold;
    const held = new Promise((resolve) => {
      hold = resolve;
    });
    let created = false;
    await page.route("**/api/projects", async (route) => {
      const response = await route.fetch();
      created = true;
      await route.fulfill({ response });
    });
    await page.route("**/api/tasks*", async (route) => {
      if (created) await held;
      await route.continue();
    });
    await add("乙项目", second);
    await expect.poll(() => created).toBe(true);
    await firstGroup.locator(".project-row").click();
    hold();
    const secondGroup = page.locator(".project-group", { hasText: "乙项目" });
    await expect(secondGroup).toHaveCount(1);
    await page.waitForTimeout(300);
    await expect(firstGroup).toHaveClass(/is-selected/);
    await expect(secondGroup).not.toHaveClass(/is-selected/);
  } finally {
    await dashboard.stop();
  }
});
