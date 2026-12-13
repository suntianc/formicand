import { fixtureRequest, test, expect } from "./renderer-test.js";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { sidebarDrawerToggle } from "./p45-work-helpers.js";

async function contained(dialog, page) {
  const box = await dialog.boundingBox();
  const viewport = page.viewportSize();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
}

test("adding a project keeps a quiet two-mode dialog in both themes and sizes", async ({ page }, info) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const directory = join(dashboard.root, "new-project");
    await mkdir(directory);
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "system"));
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("创建项目之前的草稿");
    await page.evaluate((directory) => {
      window.formicandDesktop = { chooseProject: async () => directory };
    }, directory);
    for (const theme of ["light", "dark"]) {
      for (const width of [1440, 320]) {
        // The narrow work sidebar is off-canvas; open from the desktop width
        // and shrink the open dialog, which is the surface this test owns.
        await page.setViewportSize({ width: 1440, height: 720 });
        await page.emulateMedia({ colorScheme: theme });
        await page.locator("#new-project").click();
        if (width !== 1440) await page.setViewportSize({ width, height: 720 });
        const dialog = page.getByRole("dialog", { name: "添加项目", exact: true });
        const name = dialog.getByRole("textbox", { name: "项目名称", exact: true });
        const folder = dialog.getByRole("textbox", { name: "工作文件夹", exact: true });
        const choose = dialog.getByRole("button", { name: "选择文件夹", exact: true });
        const cancel = dialog.getByRole("button", { name: "取消", exact: true });
        await contained(dialog, page);
        await expect(name).toBeFocused();
        await expect(dialog).toHaveCSS("border-top-width", "1px");
        await expect(dialog).toHaveCSS("border-radius", "22px");
        await name.fill("新的研究项目");
        await name.press("Tab");
        await expect(folder).toBeFocused();
        await folder.press("Tab");
        await expect(choose).toBeFocused();
        await choose.click();
        await expect(folder).toHaveValue(directory);
        await dialog.getByRole("tab", { name: "Git 地址" }).click();
        await expect(dialog.getByRole("textbox", { name: "仓库地址" })).toBeVisible();
        const branch = dialog.getByRole("textbox", { name: "分支", exact: true });
        await expect(branch).toBeHidden();
        await dialog.locator(".add-project-branch summary").click();
        await expect(branch).toBeVisible();
        await expect(dialog.getByRole("button", { name: "克隆并添加", exact: true })).toBeInViewport();
        await dialog.getByRole("tab", { name: "本地目录" }).click();
        await expect(name).toHaveValue("新的研究项目");
        await expect(dialog.getByRole("button", { name: "添加项目", exact: true })).toBeInViewport();
        await dialog.locator("h2").click();
        await page.screenshot({ path: info.outputPath(`add-project-${theme}-${width}.png`) });
        await cancel.click();
        await expect(dialog).toBeHidden();
        await expect(page.locator("#composer-input")).toHaveValue("创建项目之前的草稿");
      }
    }
    expect(
      (await (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks`)).json()).projects
    ).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("project rename, archive and delete use shared dialogs without native prompts, and an archived project comes back with its folder", async ({
  page
}, info) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  let nativeDialogs = 0;
  page.on("dialog", async (dialog) => {
    nativeDialogs++;
    await dialog.dismiss();
  });
  try {
    const projectDirectory = join(dashboard.root, "project");
    await mkdir(projectDirectory);
    const created = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
      data: { projectName: "视觉检查项目", projectDirectory }
    });
    const { project } = await created.json();
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId: "kept-history", goal: "移除后保留的会话", projectId: project.projectId }
    });
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "system"));
    await page.goto(dashboard.base);
    const group = page.locator(`[data-project="${project.projectId}"]`);
    await expect(group).toBeVisible();
    const trigger = page.locator(`[data-project-settings="${project.projectId}"]`);
    const open = async (name) => {
      await trigger.locator("..").hover();
      await trigger.click();
      await page.getByRole("menuitem", { name, exact: true }).click();
      return page.getByRole("dialog", { name, exact: true });
    };
    for (const [width, theme] of [
      [1440, "light"],
      [320, "light"],
      [1440, "dark"],
      [320, "dark"]
    ]) {
      await page.setViewportSize({ width, height: 720 });
      await page.emulateMedia({ colorScheme: theme });
      // A web phone-sized window holds the sidebar in a drawer, so open it first.
      const drawer = await sidebarDrawerToggle(page);
      if (drawer) await drawer.click();
      const dialog = await open("重命名项目");
      await contained(dialog, page);
      await expect(dialog.getByRole("textbox", { name: "项目名称" })).toHaveCSS("font-size", "14px");
      await expect(dialog.getByRole("button", { name: "保存", exact: true })).toHaveCSS("font-size", "14px");
      await expect(dialog.getByRole("button", { name: "保存", exact: true })).toHaveCSS(
        "background-color",
        theme === "dark" ? "rgb(243, 243, 241)" : "rgb(27, 27, 28)"
      );
      await page.screenshot({ path: info.outputPath(`project-${theme}-${width}.png`) });
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });

    // Archiving says what stays, then takes the project and its conversations off the list.
    const archival = await open("归档项目");
    await expect(archival).toContainText("文件和会话记录都保留");
    await page.screenshot({ path: info.outputPath("project-archive-1440.png") });
    await archival.getByRole("button", { name: "归档", exact: true }).click();
    await expect(archival).toBeHidden();
    await expect(group).toHaveCount(0);
    await expect(page.locator('.conversation-item[data-task="kept-history"]')).toHaveCount(0);
    const listed = await (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks`)).json();
    expect(listed.projects.map((entry) => entry.projectId)).not.toContain(project.projectId);
    expect(listed.tasks.map((task) => task.taskId)).not.toContain("kept-history");

    // Adding the same folder again restores the project with its identity and conversations.
    const again = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
      data: { projectName: "回来的项目", projectDirectory }
    });
    expect(again.status()).toBe(201);
    const restored = (await again.json()).project;
    expect(restored.projectId).toBe(project.projectId);
    expect(restored.tasks.map((task) => task.taskId)).toEqual(["kept-history"]);
    await page.reload();
    await expect(group).toContainText("回来的项目");
    await expect(page.locator('.conversation-item[data-task="kept-history"]')).toBeVisible();

    // Deleting names what goes and what stays, and waits for the project's name.
    const deletion = await open("删除项目");
    await expect(deletion).toContainText("无法恢复");
    await expect(deletion).toContainText("工作文件夹里的文件不会被删除");
    const confirm = deletion.getByRole("button", { name: "删除项目", exact: true });
    await expect(confirm).toBeDisabled();
    await deletion.getByRole("textbox").fill("回来");
    await expect(confirm).toBeDisabled();
    await deletion.getByRole("textbox").fill("回来的项目");
    await page.screenshot({ path: info.outputPath("project-delete-1440.png") });
    await confirm.click();
    await expect(deletion).toBeHidden();
    await expect(group).toHaveCount(0);
    const remaining = await (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks`)).json();
    expect(remaining.tasks.map((task) => task.taskId)).not.toContain("kept-history");
    expect(existsSync(projectDirectory)).toBe(true);

    expect(nativeDialogs).toBe(0);
  } finally {
    await dashboard.stop();
  }
});

test("attachment previews retain file content and styled page controls at desktop and narrow widths", async ({
  page
}, info) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "system"));
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("预览结束后保留的草稿");
    await page.locator("#file-input").setInputFiles({
      name: "一份标题比较长的预览资料.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("预览正文\n保留原文件内容。")
    });
    await expect(page.locator("#attachment-strip").locator("[data-upload-preview]").first()).toBeVisible();
    let preview;
    await page.route("**/api/uploads/*/preview?*", async (route) => {
      const current = Number(new URL(route.request().url()).searchParams.get("page"));
      if (current === 3) return route.fulfill({ status: 503, json: { error: "预览暂时不可用" } });
      preview ??= await (await route.fetch()).json();
      return route.fulfill({ json: { ...preview, pages: 3, content: `第 ${current} 页：预览正文` } });
    });
    for (const [width, theme] of [
      [1440, "light"],
      [320, "dark"]
    ]) {
      await page.setViewportSize({ width, height: 720 });
      await page.emulateMedia({ colorScheme: theme });
      const trigger = page.locator("[data-upload-preview]");
      await trigger.click();
      const dialog = page.getByRole("dialog", { name: "一份标题比较长的预览资料.txt", exact: true });
      await contained(dialog, page);
      await expect(dialog.locator("[data-preview-content]")).toContainText("第 1 页：预览正文");
      await expect(dialog.locator("[data-previous-page]")).toBeDisabled();
      await expect(dialog.locator("[data-next-page]")).toHaveCSS("font-size", "14px");
      await expect(dialog.locator("[data-preview-close]")).toHaveCSS("width", "32px");
      await expect(page.locator(".attachment-preview")).toHaveCSS("backdrop-filter", "none");
      await expect(dialog.locator("[data-preview-download]")).toBeInViewport();
      await page.screenshot({ path: info.outputPath(`attachment-${theme}-${width}.png`) });
      await dialog.locator("[data-next-page]").click();
      await expect(dialog.locator("[data-preview-content]")).toContainText("第 2 页：预览正文");
      await expect(dialog.locator("[data-previous-page]")).toBeEnabled();
      await dialog.locator("[data-next-page]").click();
      await expect(dialog.getByRole("alert")).toContainText("可下载原文件查看");
      await expect(dialog.locator("[data-preview-download]")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
      await expect(page.locator("#composer-input")).toHaveValue("预览结束后保留的草稿");
    }
  } finally {
    await dashboard.stop();
  }
});
