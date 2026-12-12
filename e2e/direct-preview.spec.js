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
        return { name: "project_development", arguments: { action: "direct" } };
      case 1: {
        directory = JSON.parse(withoutMainState(text)).direct.directory;
        return {
          name: "write",
          arguments: { path: join(directory, "preview.txt"), content: "green preview\n" }
        };
      }
      case 2:
        return {
          name: "project_development",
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
  } finally {
    await dashboard?.stop();
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
});
