import { expect, test } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { createProject } from "./p45-work-helpers.js";

test("Observe ignores old saved nodes and follows the selected desktop backend", async ({ page }) => {
  const first = await startConfiguredDashboard({ defaultProject: false });
  try {
    const second = await startConfiguredDashboard({ defaultProject: false });
    try {
      const projects = [];
      for (const [backend, name] of [
        [first, "项目甲"],
        [second, "项目乙"]
      ])
        projects.push(await createProject(page, backend, name, backend.root + "/project"));
      await page.addInitScript(
        ([a, b]) => {
          const origin = location.origin === a ? b : a;
          localStorage.setItem(
            "formicand.nodes.v1",
            JSON.stringify([{ origin, name: "旧节点", role: "external" }])
          );
        },
        [first.base, second.base]
      );
      const crossRequests = [];
      page.on("request", (request) => {
        if (request.isNavigationRequest()) return;
        const origin = new URL(page.url()).origin;
        if (
          [first.base, second.base].includes(origin) &&
          [first.base, second.base].includes(new URL(request.url()).origin) &&
          new URL(request.url()).origin !== origin
        )
          crossRequests.push(request.url());
      });
      for (const [i, backend] of [first, second].entries()) {
        const document = await page.goto(backend.base);
        expect(document.headers()["content-security-policy"]).toContain("connect-src 'self';");
        await page.locator('[data-entry-mode="observe"]').click();
        await expect(page.locator("button[data-observe-node]")).toHaveCount(1);
        await expect(page.locator("button[data-observe-node]")).toHaveAttribute(
          "data-observe-node",
          backend.base
        );
        await expect(page.locator(`button[data-observe-project="${projects[i].projectId}"]`)).toBeVisible();
        await expect(page.locator(`button[data-observe-project="${projects[1 - i].projectId}"]`)).toHaveCount(
          0
        );
        await expect(page.locator("[data-observe-add-node]")).toHaveCount(0);
      }
      expect(crossRequests).toEqual([]);
    } finally {
      await second.stop();
    }
  } finally {
    await first.stop();
  }
});
