import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test, expect, fixtureRequest } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { withoutMainState } from "../test/fixtures/main-state.mjs";

test("Direct keeps its inline preview and self-check after refresh without starting formal delivery", async ({
  page
}) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-preview-ui-"));
  const git = (...args) => promisify(execFile)("git", args, { cwd: root });
  let directory;
  let step = 0;
  let reply = "";
  const provider = await modelProtocolFixture("openai-completions", (body) => {
    const last = body.messages.findLast((message) => message.role === "tool");
    const text =
      typeof last?.content === "string"
        ? last.content
        : (last?.content ?? []).map((part) => part.text).join("");
    switch (step++) {
      case 0:
        return { name: "load_skill", arguments: { name: "requirement-delivery", mode: "preview" } };
      case 1:
        return { name: "project_preview", arguments: { action: "direct" } };
      case 2: {
        directory = JSON.parse(withoutMainState(text)).direct.directory;
        return {
          name: "write",
          arguments: { path: join(directory, "preview.txt"), content: "green preview\n" }
        };
      }
      case 3:
        return {
          name: "project_preview",
          arguments: {
            action: "preview_direct",
            checks: [{ name: "preview", exitCode: 0, output: "green ".repeat(250) }]
          }
        };
      default:
        reply = text;
        return { text: "已调整颜色，保留预览。" };
    }
  });
  let dashboard;
  try {
    await git("init", "-b", "main");
    await writeFile(join(root, "preview.txt"), "original\n");
    await git("add", ".");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "base");
    dashboard = await startDashboard({
      defaultProject: false,
      modelEndpoint: provider.baseUrl,
      model: "protocol-fixture"
    });
    const post = async (path, data) => {
      const response = await fixtureRequest(page, "post", dashboard.base + path, { data });
      expect(response.ok()).toBeTruthy();
      return response.json();
    };
    const { project } = await post("/api/projects", { projectDirectory: root, projectName: "Preview" });
    const { taskId } = await post("/api/tasks", { projectId: project.projectId, goal: "预览颜色" });
    await post("/api/tasks/" + taskId + "/run", { prompt: "调成绿色，先别提交" });
    await page.goto(dashboard.base + "?task=" + taskId);
    await expect(page.getByText("已调整颜色，保留预览。").last()).toBeVisible({ timeout: 20000 });
    expect(reply).not.toContain("diff --git");
    expect(await readFile(join(root, "preview.txt"), "utf8")).toBe("original\n");
    expect(await readFile(join(directory, "preview.txt"), "utf8")).toBe("green preview\n");
    await page.reload();
    const preview = page.locator(".direct-preview");
    await expect(preview).toContainText("preview.txt");
    await expect(preview).toContainText(/自查通过|Self-check passed/i);
    await preview.locator(".tool-details > summary").click();
    await expect(preview.locator(".diff-row.is-add").first()).toContainText("green preview");
    expect(
      (await post("/api/tasks/" + taskId + "/developments", { action: "query" })).developments
    ).toHaveLength(0);
    const row = page.locator(`.conversation-item[data-task="${taskId}"]`);
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: /^(删除|Delete)$/ }).click();
    await page
      .getByRole("dialog", { name: /删除会话|Delete conversation/ })
      .getByRole("button", { name: /^(删除|Delete)$/ })
      .click();
    const choice = page.getByRole("dialog", { name: /保留未交付|Keep undelivered/ });
    await expect(choice).toBeVisible();
    await choice.getByRole("button", { name: /保留修改并删除|Keep edits/ }).click();
    await expect(page.getByRole("dialog", { name: /已保留工作树|Saved worktrees/ })).toContainText(directory);
    await expect(row).toHaveCount(0);
    expect(await readFile(join(directory, "preview.txt"), "utf8")).toBe("green preview\n");
    await page
      .getByRole("dialog", { name: /已保留工作树|Saved worktrees/ })
      .getByRole("button")
      .click();

    // A second draft belongs to the remaining project. Cancellation keeps the
    // confirmation usable, then explicit discard leaves the first saved copy alone.
    const other = await post("/api/tasks", { projectId: project.projectId, goal: "另一次试改" });
    const { direct } = await post("/api/tasks/" + other.taskId + "/developments", { action: "direct" });
    await writeFile(join(direct.directory, "preview.txt"), "discard me\n");
    await page.reload();
    const trigger = page.locator(`[data-project-settings="${project.projectId}"]`);
    await trigger.locator("..").hover();
    await trigger.click();
    const name = /^(删除项目|Delete project)$/;
    await page.getByRole("menuitem", { name }).click();
    const confirmation = page.getByRole("dialog", { name });
    await confirmation.getByRole("textbox").fill(project.projectName);
    const confirm = confirmation.getByRole("button", { name });
    await confirm.click();
    await choice.getByRole("button", { name: /^(取消|Cancel)$/ }).click();
    await expect(confirm).toBeEnabled();
    expect(await readFile(join(direct.directory, "preview.txt"), "utf8")).toBe("discard me\n");
    await confirm.click();
    await choice.getByRole("button", { name: /放弃修改并删除|Discard edits/ }).click();
    await expect(trigger).toHaveCount(0);
    await expect(readFile(join(direct.directory, "preview.txt"))).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(join(directory, "preview.txt"), "utf8")).toBe("green preview\n");
    expect(await readFile(join(root, "preview.txt"), "utf8")).toBe("original\n");

    await page.reload();
    await page.locator("#user-menu-button").click();
    await page.locator('[data-settings-section="general"]').click();
    await page.locator("#manage-direct-drafts").click();
    const drafts = page.getByRole("dialog", { name: /已保留的 Direct 草稿|Saved Direct drafts/ });
    await drafts.locator("summary").click();
    await expect(drafts.locator("code")).toHaveText(directory);
    await expect(drafts.locator("pre")).toContainText("+green preview");
    await page.setViewportSize({ width: 360, height: 740 });
    expect(await drafts.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBeTruthy();
    await drafts.getByRole("button", { name: /删除草稿|Delete draft/ }).click();
    await drafts.getByRole("button", { name: /取消|Cancel/ }).click();
    expect(await readFile(join(directory, "preview.txt"), "utf8")).toBe("green preview\n");
    await drafts.getByRole("button", { name: /删除草稿|Delete draft/ }).click();
    await drafts.getByRole("button", { name: /永久删除|Delete permanently/ }).click();
    await expect(drafts).toContainText(/没有已保留的草稿|No saved drafts/);
    await expect(readFile(join(directory, "preview.txt"))).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(join(root, "preview.txt"), "utf8")).toBe("original\n");
  } finally {
    await dashboard?.stop();
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
});
