import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, fixtureRequest, test } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { providerConfig } from "../test/model-provider-fixture.mjs";
import { fakePrograms } from "../test/fixtures/local-programs.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

const definition = {
  name: "db-migrator",
  description: "涉及表结构变更时派给它",
  permission: "write",
  tools: ["read", "bash"],
  prompt: "先在临时库演练。"
};

async function withProposal(page, action, check) {
  const proposed =
    action === "create"
      ? definition
      : {
          ...definition,
          profile: "local:claude#sonnet[1m]",
          thinking: "high",
          runPermission: "full"
        };
  let cleanup;
  const fake = await fakePrograms({
    after: (close) => {
      cleanup = close;
    }
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const catalog = [];
  let step = 0;
  const model = await modelProtocolFixture("openai-completions", (body) => {
    step++;
    if (step === 1) return { name: "enable_tools", arguments: { groups: ["agents"] } };
    if (step === 2) return { name: "manage_agent", arguments: { action: "list" } };
    if (step === 3) {
      catalog.push(JSON.stringify(body.messages.findLast((row) => row.role === "tool")?.content));
      const args =
        action === "disable" || action === "enable"
          ? { action, name: definition.name }
          : { action, definition: proposed };
      return { name: "manage_agent", arguments: args };
    }
    const context = JSON.stringify(body.messages);
    return { text: context.includes("proposalOutcome") ? "AGENT_UPDATED" : "已检查迁移规范，等你确认。" };
  });
  fake.cleanup(() => model.close());
  try {
    await fake.set("claude", "no-usage");
    await fake.set("codex", "available-delayed");
    const home = join(fake.home, ".formicand");
    const file = join(home, "agents", "db-migrator.md");
    const dashboard = await startDashboard({
      config: {
        baseUrl: model.baseUrl,
        apiKey: "local-fixture",
        model: "claude-opus-5.6",
        ...providerConfig([
          {
            id: "anthropic",
            name: "Anthropic",
            model: "claude-opus-5.6",
            baseUrl: model.baseUrl,
            apiKey: "local-fixture",
            supportsReasoningEffort: true,
            reasoningEffort: "high"
          }
        ]),
        localPrograms: { ...fake.settings, antigravity: { enabled: false } },
        roleModels: {
          version: 1,
          host: {
            main: { profileId: "anthropic#claude-opus-5.6" },
            executor: { profileId: "local:codex#model", thinkingLevel: "medium" }
          }
        }
      },
      env: { HOME: fake.home, USERPROFILE: fake.home, FORMICAND_HOME: home }
    });
    fake.cleanup(dashboard.stop);
    if (action !== "create") {
      const response = await fixtureRequest(page, "post", dashboard.base + "/api/agents/save", {
        data: {
          target: { scope: "global" },
          definition: {
            ...definition,
            description: "Migration",
            ...(action === "enable" ? { enabled: false } : {})
          }
        }
      });
      expect(response.ok()).toBe(true);
      await page.setViewportSize({ width: 752, height: 700 });
    }
    await page.addInitScript((english) => {
      localStorage.setItem("formicand.appearance", english ? "dark" : "light");
      localStorage.setItem("formicand.language", english ? "en" : "zh-CN");
    }, action === "update");
    await page.route("**/api/local-programs", async (route) => {
      // Give the real fixture's CLI model the example display name and levels used in the design.
      const response = await route.fetch();
      const data = await response.json();
      const item = data.programs
        .find((row) => row.program === "codex")
        ?.models.find((row) => row.id === "model");
      if (item) Object.assign(item, { name: "GPT-6.3-Astra", levels: ["low", "medium", "high"] });
      await route.fulfill({ response, json: data });
    });
    await page.goto(dashboard.base);
    await expect(page.locator("#composer-input")).toBeVisible();
    await page.locator("#composer-input").fill("帮我建一个专门做数据库迁移的 Agent");
    await page.locator("#send-button").click();
    await page.locator("[data-human-expand]").click({ timeout: 35_000 });
    const card = page.locator("#human-questions .agent-proposal");
    const trigger = card.locator("[data-agent-model]");
    const menu = page.locator("#proposal-model-menu");
    await expect(card).toBeVisible();
    await expect(page.locator("#conversation")).toContainText("已检查迁移规范");
    expect(catalog[0]).toContain("local:claude#sonnet[1m]");
    expect(catalog[0]).toContain("local:codex#model");
    expect(catalog[0]).not.toMatch(/executablePath|secret@example|fake bin/);
    await check({ card, trigger, menu, file, dashboard, programSettings: fake.settings });
    expect(errors).toEqual([]);
  } finally {
    await cleanup();
  }
}

test("reopening a disable card refreshes the inherited model and tool summary even with cached roles", async ({
  page
}) => {
  await withProposal(page, "disable", async ({ card, trigger, dashboard }) => {
    await expect(trigger).toBeDisabled();
    await expect(trigger).toContainText("GPT-6.3-Astra");
    await expect(card.locator("[data-agent-tools-summary]")).toHaveText("Codex 自带");
    await card.locator("[data-human-collapse]").click();
    const response = await fixtureRequest(page, "post", dashboard.base + "/api/agents/builtin", {
      data: {
        target: { scope: "global" },
        name: "executor",
        settings: { profileId: "local:claude#sonnet[1m]" }
      }
    });
    expect(response.ok()).toBe(true);
    await page.locator("[data-human-expand]").click();
    await expect(trigger).toBeDisabled();
    await expect(trigger).toContainText("Sonnet");
    await expect(card.locator("[data-agent-tools-summary]")).toHaveText("Claude 自带");
  });
});

test("a reopened enable card follows program permission changes while the model stays locked", async ({
  page
}) => {
  await withProposal(page, "enable", async ({ card, trigger, dashboard, programSettings }) => {
    await expect(trigger).toContainText("GPT-6.3-Astra");
    const permission = card.locator("[data-agent-run-summary]");
    await expect(permission).toHaveText("自动处理");
    await card.locator("[data-human-collapse]").click();
    await page.locator("[data-human-expand]").click();
    await expect(trigger).toBeDisabled();
    // A second change must arrive through the open card's subscription, even if the first raced its initial read.
    for (const [runPermission, label] of [
      ["full", "完全访问"],
      ["auto", "自动处理"]
    ]) {
      const response = await fixtureRequest(page, "post", dashboard.base + "/api/local-programs/settings", {
        data: { program: "codex", settings: { ...programSettings.codex, runPermission } }
      });
      expect(response.ok()).toBe(true);
      await expect(permission).toHaveText(label);
      await expect(trigger).toBeDisabled();
    }
  });
});

test("a creation card keeps the chosen local profile and effort across collapse and failed confirmation", async ({
  page
}) => {
  await withProposal(page, "create", async ({ card, trigger, menu, file }) => {
    await expect(trigger).toContainText("沿用 Executor");
    await expect(trigger).toContainText("GPT-6.3-Astra");
    await expect(card.locator("[data-agent-tools-summary]")).toHaveText("Codex 自带");
    await expect(card.locator("[data-agent-run-summary]")).toHaveText("自动处理");
    const shots = process.env.FORMICAND_AGENT_SHOTS;
    if (shots) {
      await page.mouse.move(8, 60);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(shots, "12-会话-确认新建Agent-浅.png"), animations: "disabled" });
    }
    await trigger.press("Enter");
    await menu.locator('[data-source="local:claude"]').click();
    await menu.locator('[data-model="sonnet[1m]"]').click();
    await menu.locator('[data-thinking-level="high"]').click();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(trigger).toContainText("Sonnet");
    await expect(card.locator("[data-agent-tools-summary]")).toHaveText("Claude 自带");
    await card.locator("textarea").fill("先做演练");
    await card.locator("[data-human-collapse]").click();
    await page.locator("[data-human-expand]").click();
    await expect(trigger).toContainText("Sonnet");
    await expect(card.locator("textarea")).toHaveValue("先做演练");
    await card.locator("textarea").clear();
    await page.route(
      "**/human/*/answer",
      async (route) => {
        const body = route.request().postDataJSON();
        const conflict = await route.fetch({
          postData: { ...body, agentModel: { ...body.agentModel, model: "opus" } }
        });
        expect(conflict.status()).toBe(400);
        expect((await conflict.json()).error).toContain("本机程序和模型");
        const refusal = await route.fetch({ postData: { ...body, answer: "拒绝" } });
        expect(refusal.status()).toBe(400);
        expect((await refusal.json()).error).toContain("只能在确认");
        body.agentModel.runPermission = "full";
        const response = await route.fetch({ postData: body });
        expect(response.status()).toBe(400);
        await route.fulfill({ response });
      },
      { times: 1 }
    );
    const confirm = card.locator(".human-submit");
    await confirm.click();
    await expect(card.locator(".human-error")).toContainText("模型选择不合法");
    await expect(trigger).toContainText("Sonnet");
    expect(existsSync(file)).toBe(false);
    const answer = page.waitForResponse("**/human/*/answer");
    await confirm.click();
    const { request } = await (await answer).json();
    expect(request.proposalOutcome).toEqual({
      applied: true,
      agentModel: { profile: "local:claude#sonnet[1m]", thinking: "high" }
    });
    const written = await readFile(file, "utf8");
    expect(written).toContain("local:claude#sonnet[1m]");
    expect(written).toContain("thinking: high");
    expect(written).not.toMatch(/runPermission:|^model:/m);
    await expect(card).toBeHidden();
    await expect(page.locator("#conversation")).toContainText("AGENT_UPDATED");
  });
});

test("an English edit card at minimum size can restore inheritance with the keyboard", async ({ page }) => {
  await withProposal(page, "update", async ({ card, trigger, menu, file }) => {
    await expect(card.locator(".human-confirm-title")).toHaveText("Edit agent");
    await expect(trigger).toContainText("Sonnet");
    await expect(card.locator("[data-agent-run-summary]")).toHaveText("Full access");
    await trigger.press("Space");
    await expect(menu.getByRole("searchbox")).toBeFocused();
    await menu.locator('[data-source="api:anthropic"]').click();
    await menu.locator('[data-model="claude-opus-5.6"]').click();
    await expect(card.locator("[data-agent-run-summary]")).toHaveText("Local programs · Full access");
    await expect(card.locator("[data-agent-tools-summary]")).toHaveText("read, bash");
    await page.keyboard.press("Escape");
    await trigger.press("Space");
    await menu.getByRole("searchbox").press("Tab");
    const inherit = menu.locator(".model-inherit");
    await expect(inherit).toBeFocused();
    await inherit.press("Enter");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(trigger).toContainText("GPT-6.3-Astra");
    await expect(card.locator("[data-agent-tools-summary]")).toHaveText("Codex built-in tools");
    expect(await card.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    const answer = page.waitForResponse("**/human/*/answer");
    await card.locator(".human-submit").press("Enter");
    expect((await (await answer).json()).request.proposalOutcome).toEqual({ applied: true, agentModel: {} });
    const written = await readFile(file, "utf8");
    expect(written).not.toMatch(/^(?:model|profile|thinking):/m);
    expect(written).toContain("runPermission: full");
    expect(written).toContain(definition.description);
  });
});
test("a failed role read never presents Maestro as the inherited choice and a confirmed API replacement is saved", async ({
  page
}) => {
  await page.route("**/api/agents?*", (route) => route.fulfill({ status: 503, json: { error: "读取失败" } }));
  await withProposal(page, "create", async ({ card, trigger, menu, file }) => {
    await expect(trigger).toContainText("角色读取失败");
    await expect(trigger).not.toContainText("claude-opus");
    await trigger.click();
    await menu.locator('[data-source="api:anthropic"]').click();
    await menu.locator('[data-model="claude-opus-5.6"]').click();
    await page.keyboard.press("Escape");
    await expect(trigger).toContainText("claude-opus-5.6");
    await expect(card.locator("[data-agent-run-summary]")).toBeHidden();
    await expect(card.locator("[data-agent-tools-summary]")).toHaveText("read, bash");
    const result = page.waitForResponse("**/human/*/answer");
    await card.locator(".human-submit").click();
    expect((await (await result).json()).request.proposalOutcome.agentModel).toMatchObject({
      profile: "anthropic#claude-opus-5.6",
      model: "claude-opus-5.6"
    });
    const saved = await readFile(file, "utf8");
    expect(saved).toContain("anthropic#claude-opus-5.6");
    expect(saved).not.toContain("local:");
  });
});
