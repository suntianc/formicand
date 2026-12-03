import { fixtureRequest } from "./renderer-test.js";
import { expect } from "@playwright/test";

/** Publish one external need, as another channel would. */
export async function publishNeed(page, dashboard, projectId, { requestId, title }) {
  const response = await fixtureRequest(
    page,
    "post",
    `${dashboard.base}/api/projects/${encodeURIComponent(projectId)}/board`,
    {
      data: {
        action: "publish",
        requestId,
        title,
        content: `${title}的内容。`,
        source: { kind: "external" }
      }
    }
  );
  expect(response.status(), await response.text()).toBeLessThan(300);
}

/** Open observation, which is where every view lives. */
export async function openObservation(page) {
  await page.getByRole("tab", { name: "观测", exact: true }).click();
  await expect(page.locator("#observe-entry")).toBeVisible();
}
