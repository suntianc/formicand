import { fixtureRequest, test, expect } from "./renderer-test.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

function turn(index, text) {
  const timestamp = 1700000000000 + index * 2000;
  const user = { role: "user", id: `u${index}`, content: `问题 ${index}`, timestamp };
  const answer = {
    role: "assistant",
    id: `a${index}`,
    content: text,
    timestamp: timestamp + 100,
    stopReason: "stop"
  };
  return [user, answer]
    .flatMap((message) => ["message_start", "message_end"].map((type) => JSON.stringify({ type, message })))
    .join("\n");
}

test("the conversation wraps long tokens in its column and fades at both edges", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId: "edges", goal: "边缘", projectId: dashboard.projectId }
    });
    const root = join(dashboard.workspaceRoot, "edges", "runs", "r000");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "run.json"),
      JSON.stringify({ createdAt: new Date(1700000000000).toISOString() })
    );
    const long = "token".repeat(60);
    const turns = Array.from({ length: 6 }, (_, index) =>
      turn(index, `回答 ${index}\n\n${"一段回答文字。".repeat(60)}\n\n不断开的 ${long} 和 \`${long}\``)
    );
    await writeFile(join(root, "runtime-output.log"), `${turns.join("\n")}\n`);
    await page.goto(`${dashboard.base}/?task=edges`);
    await expect(page.getByText("问题 5")).toBeVisible();
    const scroll = page.locator("#conversation");

    // A word with no break in it wraps at the column's edge: nothing scrolls sideways.
    expect(await scroll.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);

    // The top edge fades only once there is text above it.
    const topFade = () =>
      scroll.evaluate((node) => getComputedStyle(node).getPropertyValue("--chat-top-fade"));
    await scroll.evaluate((node) => (node.scrollTop = 0));
    await expect.poll(topFade).toBe("0px");
    await scroll.evaluate((node) => (node.scrollTop = 200));
    await expect.poll(topFade).toBe("28px");
  } finally {
    await dashboard.stop();
  }
});
