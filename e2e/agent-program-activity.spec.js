import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { waitForMarkedDelegations } from "../test/fixtures/delegation-wait.mjs";
import { installClaudeFixture } from "../test/fixtures/local-agent.mjs";

async function withDelegation(page, mode, check) {
  const home = await mkdtemp(join(tmpdir(), "formicand-agent-activity-"));
  const executablePath = join(home, process.platform === "win32" ? "claude.cmd" : "claude");
  let step = 0;
  const model = await modelProtocolFixture(
    "openai-completions",
    waitForMarkedDelegations(
      () =>
        ++step === 1
          ? { name: "call_subagent", arguments: { task: "hold", wait: true } }
          : { text: "REPLY_FINISHED" },
      () => true
    )
  );
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let dashboard;
  try {
    await installClaudeFixture(executablePath);
    if (mode !== "hold") await writeFile(join(home, mode), "");
    dashboard = await startDashboard({
      modelEndpoint: model.baseUrl,
      config: {
        localPrograms: {
          claude: { executablePath },
          codex: { enabled: false },
          antigravity: { enabled: false }
        },
        roleModels: {
          version: 1,
          host: {
            executor: { profileId: "local:claude#sonnet", thinkingLevel: "high" }
          }
        }
      },
      env: { HOME: home, USERPROFILE: home, FORMICAND_HOME: join(home, ".formicand") }
    });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("派一位子助手核对结果");
    await page.locator("#send-button").click();
    await check({ home });
    expect(errors).toEqual([]);
  } finally {
    await writeFile(join(home, "finish"), "");
    await dashboard?.stop();
    await model.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("the running program and launch model appear in the sidebar, activity, observation and saved detail", async ({
  page
}) => {
  await withDelegation(page, "hold", async ({ home }) => {
    const sidebar = page.locator(".subagent-row .subagent-model");
    await expect(sidebar).toContainText("Sonnet", { timeout: 20000 });
    await expect(sidebar.locator('[data-logo="claude"]')).toBeVisible();
    const details = page.locator("#conversation .subagent-details");
    const label = details.locator("summary .subagent-model");
    await expect(label).toContainText("Sonnet");
    await expect(label.locator('[data-logo="claude"]')).toBeVisible();
    await details.locator("summary").press("Enter");
    await expect(details.locator("div .subagent-model")).toContainText("Claude · Sonnet");
    await expect(details.locator("p")).toHaveText("hold");
    await page.getByRole("tab", { name: "观测", exact: true }).click();
    await page.locator('[data-observe-view="runs"]').click();
    const lane = page.locator("[data-runs-agent] .subagent-model");
    await expect(lane).toContainText("Sonnet");
    await expect(lane.locator('[data-logo="claude"]')).toBeVisible();
    await page.getByRole("tab", { name: "工作", exact: true }).click();
    await writeFile(join(home, "finish"), "");
    await expect(page.locator("#conversation")).toContainText("REPLY_FINISHED", { timeout: 20000 });
    await expect(sidebar).toHaveCount(0);
    await page.reload();
    await expect(page.locator("#conversation")).toContainText("REPLY_FINISHED");
    const closed = page.locator("#conversation .execution-history:not([open]) > summary");
    if (await closed.count()) await closed.first().click();
    await expect(label).toContainText("Sonnet");
  });
});

for (const [mode, language, explanation] of [
  ["logged-out", "zh-CN", /Claude 尚未登录，请先登录/],
  ["exhausted", "zh-CN", /Claude.*额度已用完/],
  ["logged-out", "en", /Sign in to Claude/],
  ["exhausted", "en", /Claude has reached its limit/]
]) {
  test(`a refused ${mode} dispatch remains readable when the history is collapsed (${language})`, async ({
    page
  }) => {
    await page.addInitScript((value) => localStorage.setItem("formicand.language", value), language);
    await withDelegation(page, mode, async () => {
      const conversation = page.locator("#conversation");
      await expect(conversation).toContainText("REPLY_FINISHED", { timeout: 20000 });
      const notice = conversation.locator(".subagent-refusal:visible");
      await expect(notice).toContainText(explanation);
      if (mode === "logged-out") await expect(notice).not.toContainText(/额度|limit/);
      if (language === "en") await expect(notice).not.toContainText(/[一-龥]/);
      await expect(page.locator(".subagent-row")).toHaveCount(0);
      await conversation.locator(".execution-history > summary").first().click();
      await expect(notice).toContainText(explanation);
    });
  });
}
