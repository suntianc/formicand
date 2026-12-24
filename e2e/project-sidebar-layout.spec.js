import { fixtureRequest, test, expect } from "./renderer-test.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

test("project rows keep disclosure, titles and actions aligned across widths and themes", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    for (const [index, projectName] of [
      "短项目",
      "Orbital Observatory",
      "Courtyard House · Full Project"
    ].entries()) {
      const projectDirectory = join(dashboard.root, `project-${index}`);
      await mkdir(projectDirectory);
      const response = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
        data: { projectName, projectDirectory }
      });
      expect(response.status()).toBe(201);
      const { project } = await response.json();
      const task = await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
        data: {
          taskId: `sidebar-${index}`,
          goal: `${projectName} — build with an agent team`,
          projectId: project.projectId
        }
      });
      expect(task.ok()).toBeTruthy();
    }
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "system"));
    await page.goto(dashboard.base);
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector(".project-list")).transform === "none"
    );
    const headings = page.locator(".project-heading");
    await expect(headings).toHaveCount(3);
    for (const width of [1440, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme });
        await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
        const first = headings.first();
        for (const heading of await headings.all()) {
          await page.mouse.move(width - 10, 10);
          const before = await heading.locator(".project-name").boundingBox();
          await heading.hover();
          const after = await heading.locator(".project-name").boundingBox();
          expect(after).toEqual(before);
          const disclosure = await heading.locator(".project-disclosure").boundingBox();
          expect(disclosure.x + disclosure.width).toBeLessThanOrEqual(after.x);
          const settings = await heading.locator(".project-settings").boundingBox();
          const create = await heading.locator(".project-create").boundingBox();
          expect(settings.width).toBe(24);
          expect(settings.height).toBe(24);
          expect(create.width).toBe(24);
          expect(create.height).toBe(24);
          expect(settings.y).toBe(create.y);
          expect(settings.x + settings.width).toBeLessThanOrEqual(create.x);
          expect(create.x).toBe((await first.locator(".project-create").boundingBox()).x);
        }
        await first.hover();
        const following = headings.nth(1);
        const initialY = (await following.boundingBox()).y;
        await expect(first.locator(".project-chevron")).toHaveCount(0);
        await expect(first.locator(".project-folder svg use")).toHaveAttribute("href", "#i-folder-open");
        await first.locator(".project-row").click();
        await expect(first.locator(".project-row")).toHaveAttribute("aria-expanded", "false");
        await expect(first.locator(".project-folder svg use")).toHaveAttribute("href", "#i-folder");
        await first.locator(".project-row").press("Enter");
        await expect(first.locator(".project-row")).toHaveAttribute("aria-expanded", "true");
        await first.locator(".project-row").press("Tab");
        await expect(first.locator(".project-settings")).toBeFocused();
        // A fast keyboard reversal must restore both the list's hit area and the next heading.
        const list = page.locator(".project-group > .conversation-list").first();
        await expect(list).not.toHaveAttribute("inert");
        await expect(list).toHaveCSS("transform", "none");
        expect((await following.boundingBox()).y).toBeCloseTo(initialY, 0);
        await page.screenshot({ path: test.info().outputPath(`sidebar-${width}-${colorScheme}.png`) });
      }
    }
    await headings.first().hover();
    await headings.first().locator(".project-create").click();
    await expect(page.locator(".project-group.is-selected")).toHaveCount(1);
    await headings.first().hover();
    await headings.first().locator(".project-settings").click();
    // The ⋯ menu holds renaming, archiving and deleting (#33).
    const menu = page.getByRole("menu", { name: /^项目操作：/ });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem")).toHaveText(["重命名项目", "归档项目", "删除项目"]);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(headings.first().locator(".project-settings")).toBeFocused();
  } finally {
    await dashboard.stop();
  }
});
