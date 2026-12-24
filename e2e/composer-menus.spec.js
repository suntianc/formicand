import { test, expect } from "./renderer-test.js";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

const bundledSkills = (await readdir(".pi/skills", { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

async function seed(dashboard) {
  const home = dashboard.env.FORMICAND_HOME;
  const skill = join(home, "skills", "pg-migration");
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: pg-migration\ndescription: PostgreSQL migrations and rollbacks\nmetadata:\n  summary-zh: PostgreSQL 迁移脚本与回滚\n---\n先写回滚。\n"
  );
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(
    join(home, "prompts", "pg-review.md"),
    "---\ndescription: 按团队规范审查迁移 PR\n---\n请按团队规范审查这次迁移。\n"
  );
  await writeFile(
    join(home, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        postgres: {
          command: process.execPath,
          args: [resolve("test/fixtures/mcp-echo-server.mjs")],
          env: { ECHO_RESOURCES: "1" }
        }
      }
    })
  );
  const migrations = join(dashboard.workspaceRoot, "src", "storage", "migrations");
  await mkdir(migrations, { recursive: true });
  await writeFile(join(migrations, "0007_add_task_index.sql"), "create index;\n");
  await writeFile(join(migrations, "0007_add_task_index.down.sql"), "drop index;\n");
  for (let i = 1; i <= 14; i += 1) {
    await writeFile(join(migrations, `file_${String(i).padStart(2, "0")}.js`), "export {};\n");
  }
}

test("/ and @ leave words in the draft and send what they name to Main", async ({ page }) => {
  const provider = await modelProtocolFixture("openai-completions");
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await seed(dashboard);
    await page.goto(dashboard.base);
    const input = page.locator("#composer-input");
    const rich = page.locator(".composer-rich");
    const menu = page.locator("#composer-menu");
    await expect(input).toBeEditable();
    // The draft's project, whose files `@` searches, is known once the project list is drawn.
    await expect(page.locator(".project-group").first()).toBeVisible();

    // A bare `/` lists every skill, past what fits on screen.
    await input.pressSequentially("/");
    for (const name of ["pg-migration", ...bundledSkills])
      await expect(menu.locator(".composer-menu-label", { hasText: new RegExp(`^${name}$`) })).toHaveCount(1);
    // Inspect the menu during the input event, before even a cached Promise resumes.
    await input.evaluate((field) =>
      field.addEventListener(
        "input",
        () => {
          window.slashRowsWhileTyping = document.querySelectorAll("#composer-menu [role=option]").length;
        },
        { once: true }
      )
    );
    await input.pressSequentially("p");
    expect(await page.evaluate(() => window.slashRowsWhileTyping)).toBeGreaterThan(0);
    await input.fill("");

    // `/` offers the skill, the prompt template and commands; a template becomes the draft's words.
    await input.pressSequentially("/pg");
    await expect(menu).toBeVisible();
    await expect(menu.locator(".composer-menu-group")).toHaveText(["技能", "指令模板"]);
    await expect(menu.locator(".composer-menu-item.is-active")).toContainText("pg-migration");
    // The Chinese UI shows the skill's Chinese summary, not the description written for the model.
    await expect(menu.locator(".composer-menu-item.is-active .composer-menu-detail")).toHaveText(
      "PostgreSQL 迁移脚本与回滚"
    );
    await expect(menu.locator(".composer-menu-badge", { hasText: "全局" })).toHaveCount(0);
    await expect(menu).toContainText("~/.formicand/prompts");
    await input.press("ArrowDown");
    await expect(menu.locator(".composer-menu-item.is-active")).not.toContainText("pg-migration");
    await input.press("ArrowUp");
    await expect(menu.locator(".composer-menu-item.is-active")).toContainText("pg-migration");
    // Skills in the user's own ~/.agents/skills may also match, so the template is picked by name.
    await menu.locator(".composer-menu-item", { hasText: "pg-review" }).click();
    await expect(menu).toBeHidden();
    await expect(input).toHaveValue("请按团队规范审查这次迁移。");
    await input.fill("");

    // A skill leaves `/name`; Enter picks it instead of sending.
    await input.pressSequentially("/pg");
    await input.press("Enter");
    await expect(input).toHaveValue("/pg-migration ");

    // `@` searches project files and MCP resources; ArrowDown keeps the active row above the shortcut footer.
    await input.pressSequentially("处理 @");
    await expect(menu).toBeVisible();
    await expect(menu.locator(".composer-menu-item").nth(13)).toBeAttached();
    for (let step = 0; step < 12; step += 1) await rich.press("ArrowDown");
    const activeBox = await menu.locator(".composer-menu-item.is-active").boundingBox();
    const keysBox = await menu.locator(".composer-menu-keys").boundingBox();
    expect(activeBox.y + activeBox.height).toBeLessThanOrEqual(keysBox.y + 1);
    const oldRows = await menu.getByRole("option").allTextContents();
    const fileQuery = Promise.withResolvers();
    await page.route("**/api/composer/files?*q=0007", async (route) => {
      await fileQuery.promise;
      await route.continue();
    });
    try {
      await rich.pressSequentially("0007");
      expect(await menu.getByRole("option").allTextContents()).toEqual(oldRows);
      await rich.press("Enter");
      await rich.press("Tab");
      await menu.getByRole("option").first().click();
      await expect(input).toHaveValue("/pg-migration 处理 @0007");
    } finally {
      fileQuery.resolve();
    }
    await expect(menu.locator(".composer-menu-group")).toHaveText(["文件"]);
    await expect(menu.locator(".composer-menu-item").first()).toContainText("0007_add_task_index.sql");
    await expect(menu.locator(".composer-menu-item").first()).toContainText("src/storage/migrations/");
    await input.press("Tab");
    await expect(input).toHaveValue("/pg-migration 处理 @src/storage/migrations/0007_add_task_index.sql ");
    await input.pressSequentially("对照 @public");
    await expect(menu.locator(".composer-menu-group")).toHaveText(["MCP 资源"]);
    await expect(menu).toContainText("postgres · public.tasks");
    await expect(menu).not.toContainText("ui://panel");
    await input.press("Enter");
    const full =
      "/pg-migration 处理 @src/storage/migrations/0007_add_task_index.sql 对照 @postgres:schema://public/tasks ";
    await expect(input).toHaveValue(full);
    // In the draft the referenced words render as inline atomic icon + name chips.
    await expect(rich).toBeVisible();
    const tags = rich.locator(".reference-chip");
    await expect(tags).toHaveCount(3);
    await expect(tags.locator(".reference-chip-label")).toHaveText([
      "pg-migration",
      "0007_add_task_index.sql",
      "public.tasks"
    ]);
    await expect(tags.nth(0)).toHaveAttribute("data-ref-token", "/pg-migration");
    await expect(tags.nth(1)).toHaveAttribute("title", "src/storage/migrations/0007_add_task_index.sql");
    await expect(tags.nth(1).locator('svg.ref-icon use[href$="#i-type-sql-small"]')).toBeVisible();
    await expect(tags.nth(2)).toHaveAttribute("title", "postgres:schema://public/tasks");
    await expect(input).toHaveClass(/has-references/);

    // Backspace after a chip takes the whole chip; Esc closes a menu and keeps the words.
    await rich.press("Backspace");
    await expect(input).toHaveValue(
      "/pg-migration 处理 @src/storage/migrations/0007_add_task_index.sql 对照 "
    );
    await expect(tags).toHaveCount(2);
    await rich.pressSequentially("@public");
    await expect(menu).toBeVisible();
    await rich.press("Escape");
    await expect(menu).toBeHidden();
    await expect(input).toHaveValue(
      "/pg-migration 处理 @src/storage/migrations/0007_add_task_index.sql 对照 @public"
    );
    await rich.fill(full + "上的索引");

    // At phone width the menu stays inside the screen.
    await page.setViewportSize({ width: 390, height: 800 });
    await rich.focus();
    await rich.press("End");
    await rich.pressSequentially(" /pg");
    await expect(menu).toBeVisible();
    const box = await menu.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y).toBeGreaterThanOrEqual(0);
    await rich.press("Escape");
    await rich.fill(full + "上的索引");
    await page.setViewportSize({ width: 1280, height: 900 });

    await rich.focus();
    await rich.press("Enter");
    // Main starts a real Pi process; on a busy machine that takes longer than the default wait.
    await expect.poll(() => provider.requests.length, { timeout: 30_000 }).toBeGreaterThan(0);
    const sent = JSON.stringify(provider.requests[0].body.messages);
    const manifest = JSON.parse(
      JSON.parse(`"${/<formicand_references>\\n(.*?)\\n<\/formicand_references>/.exec(sent)[1]}"`)
    );
    expect(manifest.references).toEqual([
      { kind: "skill", name: "pg-migration" },
      { kind: "file", path: "src/storage/migrations/0007_add_task_index.sql" },
      { kind: "mcp_resource", server: "postgres", uri: "schema://public/tasks" }
    ]);
    expect(manifest.note).toMatch(/read_mcp_resource/);

    // The sent message shows each reference as an inline icon + concise name chip; the manifest stays hidden.
    const message = page.locator(".chat-message.user").first();
    await expect(message.locator(".reference-chip .reference-chip-label")).toHaveText([
      "pg-migration",
      "0007_add_task_index.sql",
      "public/tasks"
    ]);
    await expect(message.locator(".reference-chip svg.ref-icon")).toHaveCount(3);
    await expect(message).not.toContainText("formicand_references");
    // The conversation title uses the person's words rather than the hidden manifest.
    await expect(page.locator("#topbar-task")).toContainText("/pg-migration");
    await expect(page.locator("#topbar-task")).not.toContainText("formicand_references");
    await expect(page.locator(".conversation-item.active")).toContainText("/pg-migration");
    await expect(page.locator(".conversation-item.active")).not.toContainText("formicand_references");

    // Editing the first message with references keeps the title free of the manifest too.
    await expect(page.locator(".chat-message.main").first()).toBeVisible({ timeout: 30_000 });
    const editButton = page.getByRole("button", { name: "编辑消息" });
    await expect(editButton).toBeVisible({ timeout: 30_000 });
    await page.locator(".chat-message.user").last().hover();
    await editButton.click();
    const editor = page.locator("[data-inline-message-edit]");
    await editor.fill("/pg-migration 复核 @src/storage/migrations/0007_add_task_index.sql");
    await page.getByRole("button", { name: "发送编辑后的消息", exact: true }).click();
    await expect.poll(() => provider.requests.length, { timeout: 30_000 }).toBeGreaterThan(1);
    await expect(page.locator("#topbar-task")).toContainText("/pg-migration 复核");
    await expect(page.locator("#topbar-task")).not.toContainText("formicand_references");
    await expect(page.locator(".conversation-item.active")).toContainText("/pg-migration 复核");
    await expect(page.locator(".conversation-item.active")).not.toContainText("formicand_references");

    // A command runs at once and leaves nothing in the draft.
    await expect(input).toHaveValue("");
    await expect(rich).toBeHidden();
    // The menu offers the commands that act on the conversation, not new or model.
    await input.pressSequentially("/");
    const commands = menu.locator(".composer-menu-label").filter({ hasText: /^(compact|reload|new|model)$/ });
    await expect(commands).toHaveCount(2);
    await input.pressSequentially("rel");
    // Skills in the user's own ~/.agents/skills may also match, so the command is picked by name.
    await expect(menu.locator(".composer-menu-group").last()).toHaveText("命令");
    await input.press("ArrowUp");
    await expect(menu.locator(".composer-menu-item.is-active")).toHaveText(/^reload/);
    await input.press("Enter");
    await expect(page.locator(".toast-card", { hasText: "已重新加载，下一轮起生效。" })).toBeVisible();
    await expect(input).toHaveValue("");
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

test("skill and file suggestion menus show a visible active highlight for ArrowDown/ArrowUp in light and dark themes", async ({
  page
}) => {
  const provider = await modelProtocolFixture("openai-completions");
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await seed(dashboard);
    await page.goto(dashboard.base);
    const input = page.locator("#composer-input");
    const rich = page.locator(".composer-rich");
    const menu = page.locator("#composer-menu");
    await expect(input).toBeEditable();
    await expect(page.locator(".project-group").first()).toBeVisible();

    const activeHighlightState = async () =>
      menu.evaluate((panel) => {
        const active = panel.querySelector(".composer-menu-item.is-active");
        // While the highlight slides, the moving surface paints the fill.
        const highlight = panel.querySelector(".selection-glide") ?? active;
        const inactive = [...panel.querySelectorAll(".composer-menu-item")].find((row) => row !== active);
        return {
          menuBg: getComputedStyle(panel).backgroundColor,
          activeBg: highlight ? getComputedStyle(highlight).backgroundColor : null,
          inactiveBg: inactive ? getComputedStyle(inactive).backgroundColor : null,
          activeLabel: active?.querySelector(".composer-menu-label")?.textContent ?? null
        };
      });

    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        localStorage.clear();
        localStorage.setItem("formicand.appearance", value);
      }, theme);
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(input).toBeEditable();
      await expect(page.locator(".project-group").first()).toBeVisible();

      await input.fill("");
      await input.pressSequentially("/pg");
      await expect(menu).toBeVisible();
      await expect(menu.locator(".composer-menu-item").nth(1)).toBeVisible();

      const initialSlash = await activeHighlightState();
      expect(initialSlash.activeBg, `${theme} slash active fill must differ from popover`).not.toBe(
        initialSlash.menuBg
      );
      expect(initialSlash.activeBg, `${theme} slash active fill must not be transparent`).not.toBe(
        "rgba(0, 0, 0, 0)"
      );
      expect(initialSlash.activeBg, `${theme} slash active fill must differ from inactive rows`).not.toBe(
        initialSlash.inactiveBg
      );

      await input.press("ArrowDown");
      const movedSlash = await activeHighlightState();
      expect(movedSlash.activeLabel).not.toBe(initialSlash.activeLabel);
      expect(movedSlash.activeBg).toBe(initialSlash.activeBg);
      await expect(menu.locator(".composer-menu-item.is-active")).toHaveCSS(
        "background-color",
        initialSlash.activeBg
      );

      await input.press("ArrowUp");
      const backSlash = await activeHighlightState();
      expect(backSlash.activeLabel).toBe(initialSlash.activeLabel);
      await input.press("Enter");
      await expect(input).toHaveValue(`/${initialSlash.activeLabel} `);

      // Now inside the rich editor (a skill chip is present), `@` file suggestions must also highlight and respond to ArrowDown/ArrowUp.
      await rich.pressSequentially("@0007");
      await expect(menu).toBeVisible();
      await expect(menu.locator(".composer-menu-item")).toHaveCount(2);

      const initialFile = await activeHighlightState();
      expect(initialFile.activeBg, `${theme} file active fill must differ from popover`).not.toBe(
        initialFile.menuBg
      );
      expect(initialFile.activeBg, `${theme} file active fill must differ from inactive rows`).not.toBe(
        initialFile.inactiveBg
      );

      await rich.press("ArrowDown");
      const movedFile = await activeHighlightState();
      expect(movedFile.activeLabel).not.toBe(initialFile.activeLabel);
      expect(movedFile.activeBg).toBe(initialFile.activeBg);
      await expect(menu.locator(".composer-menu-item.is-active")).toHaveCSS(
        "background-color",
        initialFile.activeBg
      );

      await rich.press("Enter");
      await expect(input).toHaveValue(
        `/${initialSlash.activeLabel} @src/storage/migrations/${movedFile.activeLabel} `
      );
      await input.evaluate((el) => {
        el.value = "";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await expect(input).toHaveValue("");
    }
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});
