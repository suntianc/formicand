import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

const NODES = [
  { origin: "https://cloud.example.test", name: "云端", role: "external", state: "online" },
  { origin: "https://lab.example.test", name: "测试机", role: "internal", state: "offline" }
];

test("node cards carry the quotas of remote external nodes only and save both", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.addInitScript((nodes) => {
      localStorage.setItem("formicand.nodes.v1", JSON.stringify(nodes));
    }, NODES);
    await page.goto(dashboard.base);
    await expect(page.locator("#composer-input")).toBeVisible();

    await page.locator("#user-menu-button").click();
    await page.locator('[data-settings-section="nodes"]').click();
    const cards = page.locator("#settings-node-cards");
    await expect(cards.locator("[data-local-node]")).toContainText("本机");
    await expect(cards).toContainText("云端");
    await expect(cards).toContainText("对外");
    await expect(cards).toContainText("测试机");
    await expect(cards).toContainText("离线");

    // Only the external remote node carries the two quotas, inside its own card.
    const groups = cards.locator("[data-capacity-node]:not([hidden])");
    await expect(groups).toHaveCount(1);
    await expect(
      cards.locator('[data-node="https://cloud.example.test"] [data-capacity-node]')
    ).toBeVisible();
    // 还原 / 保存 appear only once a number changed.
    await expect(cards.locator("[data-capacity-actions]")).toBeHidden();

    const resident = page.locator('[data-capacity-kind="regular"]');
    const continuation = page.locator('[data-capacity-kind="continuation"]');
    await expect(resident.locator("[data-capacity-value]")).toHaveText("1");
    await expect(continuation.locator("[data-capacity-value]")).toHaveText("0");

    await resident.getByRole("button", { name: "增加常驻 Main" }).click();
    await resident.getByRole("button", { name: "增加常驻 Main" }).click();
    await resident.getByRole("button", { name: "增加常驻 Main" }).click();
    await continuation.getByRole("button", { name: "增加接续 Main" }).click();
    await expect(resident.locator("[data-capacity-value]")).toHaveText("4");
    await expect(continuation.locator("[data-capacity-value]")).toHaveText("1");

    // Hold the acknowledgement after the backend commits. Editing the next draft
    // while the first save is pending must preserve both the new value and focus.
    const acknowledgement = Promise.withResolvers();
    await page.route("**/api/main-capacity", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      await acknowledgement.promise;
      await route.fulfill({ response });
    });
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect
      .poll(async () => {
        const view = await (await fixtureRequest(page, "get", `${dashboard.base}/api/main-capacity`)).json();
        return view.settings;
      })
      .toEqual({ resident: 4, continuation: 1 });

    // 还原 returns the edited numbers to the saved ones without another write.
    await resident.getByRole("button", { name: "增加常驻 Main" }).click();
    acknowledgement.resolve();
    await expect(page.getByRole("button", { name: "保存", exact: true })).toBeEnabled();
    await expect(resident.locator("[data-capacity-value]")).toHaveText("5");
    await expect(resident.getByRole("button", { name: "增加常驻 Main" })).toBeFocused();
    await page.getByRole("button", { name: "还原", exact: true }).click();
    await expect(page.locator('[data-capacity-kind="regular"] [data-capacity-value]')).toHaveText("4");
    await expect(page.locator('[data-capacity-kind="continuation"] [data-capacity-value]')).toHaveText("1");
  } finally {
    await dashboard.stop();
  }
});

test("members show the owner and the notification channels and callbacks stay placeholders", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    await expect(page.locator("#composer-input")).toBeVisible();
    await page.locator("#user-menu-button").click();
    await page.locator('[data-settings-section="members"]').click();
    const members = page.locator("#settings-member-rows");
    await expect(members).toContainText("我");
    await expect(members.locator(".settings-chip.is-accent")).toHaveText("负责人");
    await expect(page.locator("#settings-member-add")).toHaveCount(0);

    const placeholder = page.locator('[data-settings-panel="members"] .is-placeholder');
    await expect(placeholder).toHaveCount(2);
    await expect(placeholder.first()).toContainText("P5 开放");
    await expect(placeholder.last()).toContainText("P5 开放");

    // Channels and callbacks are visible for orientation but cannot be operated.
    for (const button of await page.locator('[data-settings-panel="members"] .settings-outline-button').all())
      await expect(button).toBeDisabled();
    await expect(page.locator('[aria-label="回访间隔"]')).toBeDisabled();
    await expect(page.locator('[data-settings-panel="members"]')).toContainText("项目负责人");
    expect(
      await page.locator('[data-settings-panel="members"] :is(button, select, input):not([disabled])').count()
    ).toBe(0);
  } finally {
    await dashboard.stop();
  }
});
