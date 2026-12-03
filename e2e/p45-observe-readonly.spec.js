import { fixtureRequest, expect, test } from "./renderer-test.js";
import { setTimeout as delay } from "node:timers/promises";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { configureMerge, seedRequirement, servingBackendId } from "./p45-requirement-fixture.js";
import { createProject } from "./p45-work-helpers.js";
import { openObservation } from "./p45-observe-fixture.js";

/**
 * Observation watches a node without working on it.
 *
 * The selected node published a merge whose shared delivery has not been accepted
 * yet. Watching its records from the observation entry must leave that pending
 * fact where it is: the port marks every node request read-only, so the total,
 * requirement and run views can switch, dwell and refresh without the observed
 * node replaying its outbox for the viewer. The same read without the marker is
 * the work entry's and still completes the delivery, which is what the last
 * step proves the pending fact was real.
 */
test.setTimeout(240_000);

/** Whether the ledger recorded the delivery: recording it adds the merged commit to the requirement. */
async function deliveryRecorded(page, dashboard, projectId, requirementId) {
  const response = await fixtureRequest(
    page,
    "get",
    `${dashboard.base}/api/projects/${encodeURIComponent(projectId)}/ledger/${encodeURIComponent(requirementId)}`
  );
  expect(response.ok(), await response.text()).toBe(true);
  const { requirement } = await response.json();
  return requirement.references.some((reference) => reference.kind === "delivery");
}

test("the three observation views read a node read-only and never replay its pending delivery", async ({
  page
}) => {
  const local = await startConfiguredDashboard({ defaultProject: false });
  const reads = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== local.base || !/\/(developments|reviews|merges|deliveries)$/.test(url.pathname))
      return;
    reads.push({
      method: request.method(),
      path: url.pathname,
      readOnly: request.headers()["x-formicand-read-only"]
    });
  });
  try {
    const project = await createProject(page, local, "交付项目", `${local.root}/project`);
    const owner = await servingBackendId(local);
    // This host owns the merge entry, so the merged row is one it would
    // complete on its next read; nothing else on the node will do it.
    await configureMerge(page, local, project, `${local.root}/project`, {
      executionBackendId: owner
    });
    const pending = await seedRequirement(page, local, project, {
      phase: "merged",
      title: "待补投的合入",
      executionBackendId: owner
    });
    const requirementId = pending.requirement.requirementId;
    const projectPath = `/api/projects/${encodeURIComponent(project.projectId)}`;
    expect(await deliveryRecorded(page, local, project.projectId, requirementId)).toBe(false);

    const workRead = Promise.withResolvers();
    const releaseWorkRead = Promise.withResolvers();
    await page.route("**/api/projects/*/main-sessions", async (route) => {
      if (route.request().headers()["x-formicand-read-only"] === "1") return route.fallback();
      const response = await route.fetch();
      workRead.resolve();
      await releaseWorkRead.promise;
      await route.fulfill({ response });
    });
    try {
      await page.goto(local.base + "/?task=" + encodeURIComponent(pending.session.taskId));
      await workRead.promise;
      await openObservation(page);
    } finally {
      releaseWorkRead.resolve();
    }

    // The overview reads the node's lists as soon as it is shown, and the
    // merged row stays where its recorded facts put it.
    await expect(page.locator(`[data-observe-node-card="${local.base}"]`)).toHaveAttribute(
      "data-status",
      "online"
    );
    const mergeCell = page.locator(
      `[data-observe-matrix-project="${project.projectId}"] [data-matrix-stage="merge"]`
    );
    await expect(mergeCell).toHaveText("1");

    // Switch through every view and dwell past the run view's refresh cycle.
    await page.locator('[data-observe-view="requirements"]').click();
    await expect(page.locator("[data-observe-requirement]").first()).toBeVisible();
    await page.locator('[data-observe-view="runs"]').click();
    await delay(11_000);
    await page.locator('[data-observe-view="overview"]').click();
    await expect(mergeCell).toHaveText("1");

    // Every request this page sent the node carried the port's marker, and the
    // three lists the views read were among them.
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads)
      expect(read.readOnly, `${read.method} ${read.path} was not marked read-only`).toBe("1");
    const paths = new Set(reads.map((read) => read.path));
    for (const suffix of ["/developments", "/merges", "/deliveries"])
      expect(paths.has(`${projectPath}${suffix}`), `${suffix} was never read`).toBe(true);

    // Nothing on the observed node wrote: the delivery is still missing and the
    // requirement is still waiting for it.
    expect(await deliveryRecorded(page, local, project.projectId, requirementId)).toBe(false);

    // Returning to Work fetches its delivery view and resumes reconciliation.
    await page.locator('[data-entry-mode="work"]').click();
    await expect.poll(() => deliveryRecorded(page, local, project.projectId, requirementId)).toBe(true);
    expect(reads.some((read) => read.path === projectPath + "/deliveries" && !read.readOnly)).toBe(true);
  } finally {
    await local.stop();
  }
});
