import { configureMerge, servingBackendId } from "./p45-requirement-fixture.js";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test, expect, fixtureRequest } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { withoutMainState } from "../test/fixtures/main-state.mjs";

test("a saved change to the completion criteria stays with the reply after refresh", async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-criteria-ui-"));
  const git = (...args) => promisify(execFile)("git", args, { cwd: root });
  const criteria = [
    "10 万行导出峰值不超过 128 MiB",
    "取消后清理临时文件并关闭句柄",
    "通过回归测试并生成导出报告"
  ];
  let step = 0;
  let reply;
  const provider = await modelProtocolFixture("openai-completions", (body) => {
    const last = body.messages.findLast((message) => message.role === "tool");
    const text =
      typeof last?.content === "string"
        ? last.content
        : (last?.content ?? []).map((part) => part.text).join("");

    const result = text ? JSON.parse(withoutMainState(text)) : {};
    switch (step++) {
      case 0:
        return {
          callId: "criteria-" + step,
          name: "project_ledger",
          arguments: {
            action: "create",
            title: "CSV 批量流式导出",
            description: "按行导出并在取消后清理临时文件"
          }
        };
      case 1:
        return {
          callId: "criteria-" + step,
          name: "project_development",
          arguments: {
            action: "create",
            requirementId: result.requirement.requirementId,
            goal: "CSV 批量流式导出",
            completionCriteria: criteria.slice(0, 2)
          }
        };
      case 2: {
        const development = result.development;
        return {
          callId: "criteria-" + step,
          name: "project_development",
          arguments: {
            action: "update",
            developmentId: development.developmentId,
            expectedRevision: development.revision,
            completionCriteria: criteria
          }
        };
      }
      default:
        reply = result;
        return { text: "需求记录已更新，导出报告会随代码一同交付。" };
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
    const { project } = await post("/api/projects", {
      projectDirectory: root,
      projectName: "formicand-core"
    });
    await configureMerge(page, dashboard, project, root, {
      executionBackendId: await servingBackendId(dashboard)
    });
    const { taskId } = await post("/api/tasks", { projectId: project.projectId, goal: "CSV 批量流式导出" });
    await post("/api/tasks/" + taskId + "/run", { prompt: "顺带也要附带验收的导出报告。" });
    await page.goto(dashboard.base + "?task=" + taskId);
    await expect(page.getByText("需求记录已更新，导出报告会随代码一同交付。").last()).toBeVisible({
      timeout: 20000
    });

    expect(reply.development.revision).toBe(2);
    const row = page.locator(".conversation-item.active");
    await expect(row).toBeVisible();
    const receipt = page.locator(".chat-message.main .criteria-receipt");
    await expect(receipt.locator("header")).toContainText("CSV 批量流式导出");
    await expect(receipt.locator("header")).toContainText("v2");
    await expect(receipt.locator("li")).toHaveCount(3);
    await expect(receipt.locator("li.is-added")).toHaveText(criteria[2] + "新增");
    await page.reload();
    await expect(receipt.locator("li.is-added")).toHaveText(criteria[2] + "新增");
  } finally {
    await dashboard?.stop();
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
});
