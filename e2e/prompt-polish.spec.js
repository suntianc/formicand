import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { profileId, providerConfig } from "../test/model-provider-fixture.mjs";
import { createTask } from "./p45-work-helpers.js";

test.use({ deviceScaleFactor: 2 });

async function capture(page, name) {
  const box = await page.locator("#conversation-pane .composer").boundingBox();
  await page.screenshot({
    path: test.info().outputPath(name + ".png"),
    clip: { x: box.x - 10, y: box.y - 60, width: box.width + 20, height: box.height + 70 }
  });
}

test("the polish ant peeks out, works only while pending, celebrates once and ducks back", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  const gate = Promise.withResolvers();
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.route("**/api/composer/polish", async (route) => {
      await gate.promise;
      await route.fulfill({ json: { text: "请检查登录回调。" } });
    });
    await page.goto(dashboard.base);
    const button = page.locator("#composer-polish");
    const head = button.locator(".polish-head");
    const input = page.locator("#composer-input");
    await expect(button).toHaveAttribute("data-mode", "rest");
    await page.addStyleTag({
      content: ":root { --motion-ant-enter: 3s; --motion-ant-return: 3s; --motion-ant-step: 3s; }"
    });
    const finish = () =>
      button.evaluate((n) => n.getAnimations({ subtree: true }).forEach((a) => a.finish()));
    const moving = () =>
      head.evaluate((n) => n.getAnimations().some((a) => a.transitionProperty === "transform"));
    const resting = await head.boundingBox();
    await input.fill("检查登录");
    expect(await moving()).toBe(true);
    await finish();
    expect((await head.boundingBox()).y).toBeLessThan(resting.y - 5);
    await button.click();
    await expect(button).toHaveAttribute("data-mode", "busy");
    const loops = () =>
      head.evaluate(
        (n) => n.getAnimations().filter((a) => a.effect.getTiming().iterations === Infinity).length
      );
    expect(await loops()).toBe(1);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(loops).toBe(0);
    await expect(button).toHaveAccessibleName("润色中");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(loops).toBe(1);
    gate.resolve();
    await expect(button).toHaveAttribute("data-mode", "undo");
    expect(await loops()).toBe(0);
    expect(
      await head.evaluate((n) => n.getAnimations().some((a) => a.effect.getTiming().iterations === 1))
    ).toBe(true);
    await finish();
    await button.click();
    await expect(input).toHaveValue("检查登录");
    await input.fill("");
    expect(await moving()).toBe(true);
    await finish();
    expect((await head.boundingBox()).y).toBeCloseTo(resting.y, 0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await input.fill("再试一次");
    expect(await moving()).toBe(false);
  } finally {
    gate.resolve();
    await dashboard.stop();
  }
});

test("polish uses the summary model, the last unfolded exchange and explicit files without sending", async ({
  page
}) => {
  const gate = Promise.withResolvers();
  const main = await modelProtocolFixture("openai-completions", (_body, calls) => ({
    text: calls.length === 1 ? "老回复不能带入" : "问题出在**登录回调**，已定位到超时分支。"
  }));
  const draft = "看看 @src/app.ts 为啥有时候不行";
  const polished = "请检查 @src/app.ts 中的登录回调为何偶尔超时。";
  const utility = await modelProtocolFixture("openai-completions", async () => {
    await gate.promise;
    return { text: polished };
  });
  const entry = { id: "utility", baseUrl: utility.baseUrl, model: "utility-model", apiKey: "utility-key" };
  const dashboard = await startDashboard({
    modelEndpoint: main.baseUrl,
    config: { ...providerConfig([entry]), utilityModel: { profileId: profileId(entry) } }
  });
  try {
    await mkdir(join(dashboard.workspaceRoot, "src"));
    await writeFile(join(dashboard.workspaceRoot, "src/app.ts"), "PRIVATE_FILE_BODY");
    await writeFile(join(dashboard.workspaceRoot, "open-only.md"), "# PRIVATE_PREVIEW");
    await writeFile(
      join(dashboard.workspaceRoot, "package.json"),
      JSON.stringify({
        devDependencies: { electron: "PRIVATE_VERSION", typescript: "^5" },
        scripts: { postinstall: "PRIVATE_SCRIPT" }
      })
    );
    await page.emulateMedia({ colorScheme: "light" });
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "system"));
    await page.goto(dashboard.base);
    const project = page.locator(`.project-group[data-project="${dashboard.projectId}"]`);
    await project.locator(".project-heading").hover();
    await project.locator("[data-project-create]").click();
    await expect(page.locator("#composer-project")).toContainText("测试项目");
    const input = page.locator("#composer-input");
    const button = page.locator("#composer-polish");
    await expect(button).toBeDisabled();
    const send = async (text, count) => {
      await input.fill(text);
      await page.locator("#send-button").click();
      await expect(page.locator('#conversation [data-answer-kind="final"]')).toHaveCount(count);
      await expect(page.locator("#run-control")).toBeHidden();
    };
    await send("很早的问题不要带入", 1);
    const visible = "登录后\n偶尔超时\n第三行\n第四行\n第五行";
    await send(visible + "\n第六行不能传\n第七行也不能传", 2);
    await page.locator("#conversation").getByRole("button", { name: "展开全文" }).click();
    await page.locator("#files-pane-toggle").click();
    const drawer = page.locator("#artifact-drawer");
    await drawer.getByRole("button", { name: "项目", exact: true }).click();
    await drawer.locator('[data-project="open-only.md"]').click();
    await expect(drawer.locator("h1")).toHaveText("PRIVATE_PREVIEW");
    await capture(page, "rest");
    await input.fill(draft);
    await page.locator("#file-input").setInputFiles({
      name: "登录日志.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("PRIVATE_UPLOAD_BODY")
    });
    await expect(button).toBeEnabled();
    await button.hover();
    await expect(button).toHaveAccessibleName("润色提示词");
    await expect(button.locator(".polish-caption")).toHaveCSS("opacity", "1");
    await capture(page, "hover");
    await button.click();
    await expect(button).toHaveAccessibleName("润色中");
    await expect(button).toBeDisabled();
    await expect(input).toHaveValue(draft);
    await expect.poll(() => utility.requests.length).toBe(1);
    await capture(page, "busy");
    const { body } = utility.requests[0];
    expect(body.model).toBe("utility-model");
    expect(body.tools ?? []).toHaveLength(0);
    expect(body.messages).toHaveLength(2);
    const content = body.messages.at(-1).content;
    const payload = JSON.parse(typeof content === "string" ? content : content[0].text);
    expect(payload.draft).toBe(draft);
    expect(payload.context.previousTurn).toEqual({
      user: visible,
      assistant: "问题出在登录回调，已定位到超时分支。"
    });
    expect(payload.context.attachments).toEqual(["登录日志.txt"]);
    expect(payload.context.files).toEqual(["src/app.ts"]);
    expect(payload.context.project.name).toBe("测试项目");
    expect(payload.context.project.stack).toEqual(expect.arrayContaining(["TypeScript", "Electron"]));
    expect(payload.context.project.structure).toContain("src");
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE_|open-only|第六行|老回复|很早的问题|第七行/);
    await page.locator("#model-select").focus();
    gate.resolve();
    await expect(input).toHaveValue(polished);
    await expect(page.locator("#model-select")).toBeFocused({ timeout: 1000 });
    await expect(button).toHaveAccessibleName("撤销润色");
    await expect(page.locator("#attachment-strip")).toContainText("登录日志.txt");
    await expect(page.locator(".composer-rich .reference-chip")).toHaveCount(1);
    await page.mouse.move(0, 0);
    await capture(page, "undo");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("html")).not.toHaveAttribute("data-theme-sweep");
    await capture(page, "undo-dark");
    await button.locator(".polish-label").click();
    await expect(input).toHaveValue(draft);
    await expect(page.locator(".composer-rich .reference-chip")).toHaveCount(1);
    await expect(page.locator("#attachment-strip")).toContainText("登录日志.txt");
    expect(main.requests).toHaveLength(2);
    await expect(page.locator("#conversation .chat-message.user")).toHaveCount(2);
  } finally {
    gate.resolve();
    await dashboard.stop();
    await main.close();
    await utility.close();
  }
});

test("a temporary draft retries in place, keeps references and supports keyboard undo", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const payloads = [];
    const draft = "这两个地方请看 @demo.ts 。";
    await page.route("**/api/composer/polish", async (route) => {
      payloads.push(route.request().postDataJSON());
      if (payloads.length === 1) return route.fulfill({ status: 502, json: { error: "failed" } });
      if (payloads.length === 2) return route.fulfill({ json: { text: "丢失引用的结果" } });
      return route.fulfill({ json: { text: "请检查 @demo.ts 中的两处问题。" } });
    });
    await page.goto(dashboard.base);
    const input = page.locator("#composer-input");
    const button = page.locator("#composer-polish");
    await expect(button).toBeDisabled();
    await input.fill(draft);
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(button).toHaveAccessibleName("润色失败，重试");
    await expect(input).toHaveValue(draft);
    expect(payloads[0]).not.toHaveProperty("projectId");
    expect(payloads[0]).not.toHaveProperty("previousTurn");
    await button.click();
    await expect.poll(() => payloads.length).toBe(2);
    await expect(button).toHaveAccessibleName("润色失败，重试");
    await expect(input).toHaveValue(draft);
    await button.click();
    await expect(button).toHaveAccessibleName("撤销润色");
    await expect(input).toHaveValue("请检查 @demo.ts 中的两处问题。");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(input).toHaveValue(draft);
    await expect(button).toHaveAccessibleName("润色提示词");
    await expect(page.locator(".conversation-item")).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});

test("editing and switching away invalidate a slow polish even after returning to identical text", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  try {
    for (const taskId of ["alpha", "beta"])
      await createTask(page, dashboard, { taskId, goal: taskId, projectId: dashboard.projectId });
    await page.route("**/api/composer/polish", async (route) => {
      const wait = gates[calls++];
      if (wait) await wait.promise;
      await route.fulfill({ json: { text: wait ? "迟到的结果" : "新结果" } });
    });
    await page.goto(dashboard.base + "/?task=alpha");
    const input = page.locator("#composer-input");
    const button = page.locator("#composer-polish");
    const draft = "再看看这里";
    await input.fill(draft);
    await button.click();
    await expect.poll(() => calls).toBe(1);
    await input.fill("用户修改过");
    await input.fill(draft);
    await expect(button).toBeEnabled();
    gates[0].resolve();
    await button.click();
    await expect.poll(() => calls).toBe(2);
    await page.locator('.conversation-item[data-task="beta"]').click();
    await expect(input).toHaveValue("");
    await input.fill(draft);
    await page.locator('.conversation-item[data-task="alpha"]').click();
    await expect(input).toHaveValue(draft);
    await expect(button).toHaveAccessibleName("润色提示词");
    gates[1].resolve();
    await button.click();
    await expect(input).toHaveValue("新结果");
    await input.fill("继续编辑");
    await expect(button).toHaveAccessibleName("润色提示词");
    await page.locator('.conversation-item[data-task="beta"]').click();
    await expect(input).toHaveValue(draft);
    await page.locator('.conversation-item[data-task="alpha"]').click();
    await expect(input).toHaveValue("继续编辑");
  } finally {
    for (const gate of gates) gate.resolve();
    await dashboard.stop();
  }
});

test("a narrow pane uses the default five wrapped lines, excluding manually opened execution history", async ({
  page
}) => {
  const gate = Promise.withResolvers();
  const provider = await modelProtocolFixture("openai-completions", async (_body, calls) => {
    if (calls.length === 1) {
      await gate.promise;
      return { name: "bash", arguments: { command: "printf PRIVATE_EXECUTION_STEP" } };
    }
    const lines = Array.from({ length: 12 }, (_, i) => "日志 " + (i + 1));
    return {
      text: [
        "工作已经完成。",
        "",
        "```terminal",
        ...lines,
        "PRIVATE_LOG",
        "```",
        "",
        "```js",
        ...Array.from({ length: 15 }, (_, i) => `const row${i + 1} = ${i + 1};`),
        "// PRIVATE_CODE",
        "```",
        "",
        "```mermaid",
        "graph TD",
        "A --> B",
        "%% PRIVATE_DIAGRAM",
        "```"
      ].join("\n")
    };
  });
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    const requests = [];
    await page.route("**/api/composer/polish", (route) => {
      const payload = route.request().postDataJSON();
      requests.push(payload);
      return route.fulfill({ json: { text: payload.draft } });
    });
    await page.setViewportSize({ width: 390, height: 760 });
    await page.goto(dashboard.base);
    const input = page.locator("#composer-input");
    const button = page.locator("#composer-polish");
    const prompt = "检查登录回调在不同网络条件下的表现。".repeat(13) + "PRIVATE_TAIL";
    await input.fill(prompt);
    await page.locator("#send-button").click();
    await expect.poll(() => provider.requests.length).toBe(1);
    await expect(page.locator("#run-control")).toBeVisible();
    await input.fill("上面的情况呢");
    await button.hover();
    const run = await page.locator("#run-control").boundingBox();
    const ant = await button.boundingBox();
    expect(run.y + run.height).toBeLessThanOrEqual(ant.y + 4);
    await capture(page, "narrow-running");
    gate.resolve();
    await expect(page.locator('#conversation [data-answer-kind="final"]')).toHaveCount(1);
    await expect(page.locator("#run-control")).toBeHidden();
    const expand = page.locator("#conversation .chat-message.user").getByRole("button", { name: "展开全文" });
    await expect(expand).toBeVisible();
    await button.click();
    await expect(button).toHaveAttribute("data-mode", "same");
    const { user, assistant } = requests[0].previousTurn;
    expect(prompt.startsWith(user)).toBe(true);
    expect(user.length).toBeGreaterThan(20);
    expect(user.length).toBeLessThan(prompt.length);
    expect(assistant).toContain("工作已经完成。");
    expect(assistant).toContain("日志 12");
    await expand.click();
    await page.locator(".execution-history > summary").click();
    await expect(page.locator(".execution-history")).toHaveAttribute("open", "");
    await page.locator("[data-terminal-more]").click();
    await expect(page.locator("[data-terminal-rest]")).toBeVisible();
    await page.locator("[data-code-toggle]").click();
    await expect(page.locator("[data-code-toggle]")).toHaveAttribute("aria-expanded", "true");
    await page.locator("[data-diagram-source]").click();
    await button.click();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1].previousTurn).toEqual(requests[0].previousTurn);
    expect(assistant).toContain("const row15 = 15;");
    expect(JSON.stringify(requests)).not.toContain("PRIVATE_");
    await expect(input).toHaveValue("上面的情况呢");
  } finally {
    gate.resolve();
    await dashboard.stop();
    await provider.close();
  }
});

test("sending a polished message retires undo before a slow run acknowledges it", async ({ page }) => {
  const gate = Promise.withResolvers();
  const provider = await modelProtocolFixture("openai-completions", () => ({ text: "已收到。" }));
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    await createTask(page, dashboard, {
      taskId: "sending",
      goal: "本次消息",
      projectId: dashboard.projectId
    });
    await page.route("**/api/composer/polish", (route) =>
      route.fulfill({ json: { text: "请检查登录回调。" } })
    );
    await page.route("**/api/tasks/sending/run", async (route) => {
      await gate.promise;
      await route.continue();
    });
    await page.goto(dashboard.base + "/?task=sending");
    const input = page.locator("#composer-input");
    const button = page.locator("#composer-polish");
    await input.fill("看看回调");
    await button.click();
    await expect(input).toHaveValue("请检查登录回调。");
    const sending = page.waitForRequest("**/api/tasks/sending/run");
    await input.press("Enter");
    await sending;
    await expect(input).toHaveClass(/is-sent/);
    await expect(button).toBeDisabled({ timeout: 1000 });
    await expect(button).not.toHaveAccessibleName("撤销润色");
    await input.press("ControlOrMeta+z");
    await expect(input).not.toHaveValue("看看回调");
    gate.resolve();
    await expect(page.locator("#conversation")).toContainText("已收到。");
    await expect(input).toHaveValue("");
    await expect(page.locator(".chat-message.user .user-text")).toHaveText("请检查登录回调。");
  } finally {
    gate.resolve();
    await dashboard.stop();
    await provider.close();
  }
});
