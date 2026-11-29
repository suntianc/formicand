import { expect, test } from "@playwright/test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserHandoff, handoffFrame, handoffPipe } from "../dist/src/gui/browser-handoff.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

test("conversation takeover controls reach only the handed page in the selected task", async ({ page }) => {
  test.skip(process.platform !== "win32", "The handoff receiver uses a Windows named pipe.");
  const local = await mkdtemp(join(tmpdir(), "formicand-handoff-ui-"));
  const dashboard = await startConfiguredDashboard({ env: { LOCALAPPDATA: local } });
  const task = "handoff-owner";
  const directory = join(local, "Formicand", "BrowserHandoff", "sessions");
  const receiver = new BrowserHandoff(directory, task, join(dashboard.workspaceRoot, task));
  let socket;
  try {
    for (const taskId of [task, "other-task"]) {
      const created = await page.request.post(dashboard.base + "/api/tasks", {
        data: { taskId, goal: taskId }
      });
      expect(created.ok()).toBe(true);
    }
    await receiver.start();
    const [file] = await readdir(directory);
    const { key } = JSON.parse(await readFile(join(directory, file), "utf8"));
    socket = createConnection(handoffPipe(file.split(".")[0]));
    socket.write(handoffFrame({ key }));
    socket.write(
      handoffFrame({ type: "state", title: "Container list", origin: "https://console.test", paused: false })
    );
    await page.addInitScript(() => {
      window.formicandDesktop = { capabilities: { browserTabHandoff: true }, onPrepareClose() {} };
    });
    await page.goto(dashboard.base);
    await page.locator('[data-task="handoff-owner"]').click();
    const strip = page.locator(".browser-handoff-bar");
    const bar = page.locator(".browser-handoff-controls");
    await expect(bar).toHaveText(/Container list/);
    await expect(strip).toHaveAttribute("data-state", "idle");
    const stripStyle = await strip.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { boxShadow: cs.boxShadow, borderRadius: cs.borderRadius };
    });
    expect(stripStyle).toEqual({ boxShadow: "none", borderRadius: "0px" });
    await page.locator('[data-task="other-task"]').click();
    await expect(bar).toHaveCount(0);
    await page.locator('[data-task="handoff-owner"]').click();
    await expect(bar.getByRole("button")).toHaveText(["结束控制"]);
    await expect(bar.getByRole("button", { name: "结束控制" })).toHaveAttribute(
      "title",
      "断开连接并保留浏览器标签页"
    );
    const rejected = await page.request.post(dashboard.base + "/api/tasks/" + task + "/browser-handoff", {
      data: { operation: "pause", pageId: (await receiver.execute({ operation: "list" })).pages[0].pageId }
    });
    expect(rejected.status()).toBe(400);
    await bar.getByRole("button", { name: "结束控制" }).click();
    await expect(bar).toHaveCount(0);
    expect((await receiver.execute({ operation: "list" })).pages).toEqual([]);
  } finally {
    socket?.destroy();
    await receiver.close();
    await dashboard.stop();
    await rm(local, { recursive: true, force: true });
  }
});
