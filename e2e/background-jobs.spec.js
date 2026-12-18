import { glob } from "node:fs/promises";
import { dirname } from "node:path";
import { test, expect } from "./renderer-test.js";
import { killJob, listJobs } from "../dist/src/tools/jobs.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

// Each job ends on its own well after the test, so a failed run leaves nothing running.
const hold = 'node -e "setTimeout(()=>{},120000)"';
const short = hold;
const long = `${hold} # the second job carries a note long enough to scroll`;

test("the line under the composer names running background jobs in turn and drops them once stopped", async ({
  page
}) => {
  test.setTimeout(120_000);
  let step = 0;
  const provider = await modelProtocolFixture("openai-completions", async () => {
    switch (step++) {
      case 0:
        return { name: "grant_capabilities", arguments: { longRunning: true, reason: "后台任务验收" } };
      case 1:
        return { name: "enable_tools", arguments: { groups: ["jobs"] } };
      case 2:
        return { name: "start_job", arguments: { command: short } };
      case 3:
        return { name: "start_job", arguments: { command: long } };
      case 4:
        return { text: "两个命令都在后台运行。" };
      case 5:
        return { name: "kill_job", arguments: { jobId: "job-1" } };
      case 6:
        return { name: "kill_job", arguments: { jobId: "job-2" } };
      default:
        // The exit of a stopped job can wake Main once more; it needs no work.
        return { text: "后台任务都已停止。" };
    }
  });
  let dashboard;
  try {
    dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
    await page.goto(dashboard.base);
    await page.locator("#new-conversation").click();
    const jobs = page.locator("#composer-jobs");
    const command = jobs.locator("[data-jobs-command]");
    const slot = jobs.locator(".composer-jobs-window");
    await expect(jobs).toBeHidden();
    await page.locator("#composer-input").fill("在后台跑两个命令。");
    await page.locator("#send-button").click();
    // The Task waits on its jobs, so the reply is not a final answer.
    await expect(page.locator("#conversation").getByText("两个命令都在后台运行。")).toBeVisible({
      timeout: 30_000
    });

    // One command at a time beside its label; hover and screen readers get both.
    await expect(jobs).toBeVisible();
    await expect(jobs.locator(".composer-jobs-label")).toHaveText("后台任务");
    await expect(jobs).toHaveAttribute("title", `${short}\n${long}`);
    await expect(jobs.locator("[data-jobs-all]")).toHaveText(`${short}; ${long}`);
    await expect(command).toHaveText(short);
    const width = (await slot.boundingBox()).width;
    // The context usage moved from the title bar to the same line.
    await expect(page.locator(".composer-hint #context-usage")).toHaveText(/^上下文 \d+%$/);
    await expect(page.locator(".titlebar-actions #context-usage")).toHaveCount(0);

    // The short one fits, so it stays still until the long one takes its turn,
    // which rests, travels to its end and rests again inside the same slot.
    await expect(slot).not.toHaveAttribute("data-scroll");
    await expect(command).toHaveText(long, { timeout: 8_000 });
    await expect(slot).toHaveAttribute("data-scroll", "start");
    await expect(slot).toHaveAttribute("data-scroll", "moving", { timeout: 4_000 });
    expect((await slot.boundingBox()).width).toBe(width);
    await expect(slot).toHaveAttribute("data-scroll", "end", { timeout: 15_000 });
    const travelled = await command.evaluate((node) => new DOMMatrix(getComputedStyle(node).transform).m41);
    const overflow = await command.evaluate((node) => node.scrollWidth - node.parentElement.clientWidth);
    expect(Math.abs(travelled + overflow)).toBeLessThanOrEqual(1);
    await expect(command).toHaveText(short, { timeout: 4_000 });

    // With reduced motion nothing moves: the long command ends in an ellipsis.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(command).toHaveText(long, { timeout: 8_000 });
    await expect(slot).not.toHaveAttribute("data-scroll");
    expect(await command.evaluate((node) => getComputedStyle(node).textOverflow)).toBe("ellipsis");
    expect(await command.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    expect(await command.evaluate((node) => getComputedStyle(node).transform)).toBe("none");

    await page.locator("#composer-input").fill("停掉它们。");
    await page.locator("#send-button").click();
    await expect(jobs).toBeHidden({ timeout: 30_000 });
    await expect(page.locator(".composer-hint #context-usage")).toBeVisible();
  } finally {
    // A run that failed before stopping its jobs ends them here.
    if (dashboard)
      for await (const record of glob(`${dashboard.workspaceRoot}/*/runs/*/agents/main/jobs/*.json`)) {
        const directory = dirname(record);
        for (const job of await listJobs({ directory }))
          if (job.state === "running") await killJob({ directory, jobId: job.jobId });
      }
    await dashboard?.stop();
    await provider.close();
  }
});
