import { expect, test } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { renderMarkdown } from "../web/assets/markdown.js";
import { OFFICE, pairComputers } from "./computers-fixture.js";
import { openModelSettings } from "./model-provider-ui.js";
import { createProject } from "./p45-work-helpers.js";

/**
 * Lists that open over the page stay whole in the smallest window the desktop
 * allows (752 × 700), and one too long for its place scrolls inside itself.
 */

const long = (name, count = 24) => Array.from({ length: count }, (_, index) => `${name} ${index}`);

/** The whole menu is inside `bounds`, and its last entry can be scrolled into it. */
async function expectWhole(menu, bounds, last) {
  await expect(menu).toBeVisible();
  await expect
    .poll(() =>
      menu.evaluate((node, selector) => {
        const area = selector
          ? document.querySelector(selector).getBoundingClientRect()
          : { top: 0, left: 0, right: innerWidth, bottom: innerHeight };
        const box = node.getBoundingClientRect();
        return (
          box.top >= area.top &&
          box.left >= area.left &&
          box.right <= area.right + 0.5 &&
          box.bottom <= area.bottom + 0.5
        );
      }, bounds)
    )
    .toBe(true);
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 0.95 });
}

test("the default-model menus and the provider directory show whole in the smallest window", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  const providers = ["甲", "乙", "丙", "丁", "戊", "己"].map((name, at) => ({
    id: `p${at}`,
    name,
    preset: "custom",
    configured: true,
    enabled: true,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1",
    models: long(`${name} 模型`, 8).map((label, index) => ({
      id: `m-${at}-${index}`,
      name: label,
      profileId: `profile-${at}-${index}`
    }))
  }));
  const roles = ["main", "executor", "reviewer"].map((role, at) => ({
    role,
    host: at ? { profileId: `profile-3-${at}` } : {}
  }));
  try {
    await page.route("**/api/model-settings", (route) =>
      route.fulfill({ json: { providers, modelRoles: { roles } } })
    );
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto(dashboard.base);
    await openModelSettings(page);
    const menu = page.locator("#default-model-menu");
    const options = menu.locator(".model-results").getByRole("option");
    for (const { role, host } of roles) {
      const trigger = page.locator(`[data-role-model="${role}"]`);
      await trigger.click();
      // It opens on the model in use, wherever the list was left before.
      await expect(menu.locator('.model-sources [aria-selected="true"]')).toBeInViewport({ ratio: 0.95 });
      if (host.profileId)
        await expect(menu.locator('.model-results [aria-selected="true"]')).toBeInViewport({ ratio: 0.95 });
      else await expect(menu.locator(".model-inherit")).toBeInViewport({ ratio: 0.95 });
      await expectWhole(menu, "", options.last());
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
    }
    await page.setViewportSize({ width: 752, height: 700 });
    for (const at of [0, 3])
      await expect(page.locator(`[data-provider-id="p${at}"]`)).toBeInViewport({ ratio: 0.95 });
    await page.locator('[data-provider-id="p5"]').click();
    await expect(page.locator('[data-field="name"]')).toHaveValue("己");
  } finally {
    await dashboard.stop();
  }
});

test("a dropdown at the end of a reply opens upwards", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  const block = {
    state: { pick: "选项 0" },
    body: [
      {
        type: "select",
        label: "选择",
        bind: "pick",
        options: long("选项").map((label) => ({ label, value: label }))
      }
    ]
  };
  const reply = renderMarkdown("```ui\n" + JSON.stringify(block) + "\n```\n", {
    streaming: true,
    genui: true
  });
  try {
    await page.setViewportSize({ width: 752, height: 700 });
    await page.goto(dashboard.base);
    await expect(page.locator("#composer-input")).toBeVisible();
    await page.evaluate(async (html) => {
      const { reconcileMarkup } = await import("/assets/ui/reconcile.js");
      const list = document.createElement("div");
      list.id = "examples";
      list.style.cssText =
        "position:fixed;inset:0 0 160px;z-index:9999;overflow:auto;padding:24px;background:var(--color-bg)";
      document.body.append(list);
      reconcileMarkup(
        list,
        `<div data-view-key="before" style="height:900px"></div><article class="markdown-body" data-genui-turn="turn" data-view-key="reply">${html}</article>`
      );
    }, reply);
    const trigger = page.locator(".gu-dropdown-trigger");
    await expect(trigger).toBeVisible();
    const options = page.locator(".gu-menu").getByRole("option", { includeHidden: true });
    const list = page.locator("#examples");
    await list.evaluate((node) => (node.scrollTop = node.scrollHeight));
    await trigger.click();
    await expect(page.locator(".gu-menu")).toHaveClass(/is-above/);
    await expectWhole(page.locator(".gu-menu"), "#examples", options.last());
    await page.keyboard.press("Escape");
    // With the room below, it opens there again.
    await trigger.evaluate((node) => {
      node.closest("article").style.marginBottom = "600px";
      node.scrollIntoView({ block: "start" });
    });
    await trigger.click();
    await expect(page.locator(".gu-menu")).not.toHaveClass(/is-above/);
    await expectWhole(page.locator(".gu-menu"), "#examples", options.last());
  } finally {
    await dashboard.stop();
  }
});

test("more computers and more applications scroll inside their menus", async ({ page }) => {
  const boards = await Promise.all([0, 1].map(() => startConfiguredDashboard({ defaultProject: false })));
  const [here, office] = boards;
  let queen;
  try {
    await createProject(page, here, "notes", `${here.root}/notes`);
    queen = await pairComputers(page, {
      others: long("电脑").map((name, index) => ({
        id: index ? `eeee-0000-0000-${1000 + index}` : OFFICE,
        name,
        dashboard: office,
        system: "windows"
      }))
    });
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto(here.base);
    await page.locator(".computer-more").click();
    const computers = page.locator(".computer-menu");
    await expectWhole(computers, "", computers.getByRole("menuitem").last());
    await page.keyboard.press("Escape");

    await page.evaluate(async (names) => {
      const { createOpenWith } = await import("/assets/controllers/open-with.js");
      const apps = [
        { id: "default", kind: "default", name: "默认应用" },
        ...names.map((name) => ({ id: name, kind: "app", name }))
      ];
      const openWith = createOpenWith({ bridge: { apps: async () => ({ apps }) }, showToast() {} });
      const target = { source: "artifact", path: "notes.md" };
      const bar = document.createElement("div");
      bar.style.cssText = "position:fixed;top:120px;right:60px;z-index:20";
      bar.innerHTML = openWith.markup("task", target);
      document.body.append(bar);
      openWith.bind(bar, "task", target);
    }, long("应用"));
    await page.locator("[data-open-more]").click();
    await page.locator("[data-open-others]").click();
    const apps = page.locator(".open-with-menu");
    await expectWhole(apps, "", apps.getByRole("menuitem").last());
  } finally {
    queen?.close();
    await Promise.all(boards.map((board) => board.stop()));
  }
});
