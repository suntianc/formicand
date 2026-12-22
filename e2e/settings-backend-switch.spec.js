import { fixtureFetch } from "../test/fixtures/backend-credentials.mjs";
import { expect, test } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { saveTestConnection } from "../test/model-provider-fixture.mjs";
import { openModelSettings } from "./model-provider-ui.js";
import { openWebSearchSettings } from "./settings-helper.js";

async function post(base, path, body) {
  const response = await fixtureFetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  expect(response.status).toBe(200);
  return response.json();
}

const request = (base) => async (path, body) => {
  const response = await fixtureFetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() };
};

test("desktop navigation drops unsaved settings without sending them to another backend", async ({
  page
}) => {
  const a = await startDashboard({ defaultProject: false });
  let b;
  try {
    b = await startDashboard({ defaultProject: false });
    for (const [backend, name] of [
      [a, "a"],
      [b, "b"]
    ]) {
      await saveTestConnection(request(backend.base), {
        profileName: `profile-${name}`,
        baseUrl: `https://${name}.invalid/v1`,
        model: `model-${name}`,
        api: "openai-completions",
        apiKey: `initial-key-${name}`
      });
    }
    await post(b.base, "/api/web-search-settings", { enabled: false });
    const requests = [];
    page.on("request", (request) => {
      if (/\/api\/(model-settings\/providers|web-search-settings)$/.test(new URL(request.url()).pathname))
        requests.push({ url: request.url(), method: request.method(), body: request.postDataJSON() });
    });
    await page.goto(a.base);
    // A provider's unsaved edits are drafts of the backend they were made on.
    const openModel = async () => {
      const panel = await openModelSettings(page);
      await panel.locator(".provider-item").first().click();
      return panel;
    };
    const openSearch = async () => openWebSearchSettings(page);
    const switchTo = async (base) => {
      // The model and search dialogs leave the settings page open behind them.
      if (!(await page.locator("#settings-entry").isVisible()))
        await page.locator("#user-menu-button").click();
      await page.locator('[data-settings-section="general"]').click();
      await page.locator("[data-backend-open]").click();
      const dialog = page.getByRole("dialog", { name: "后端", exact: true });
      await page.evaluate((target) => {
        window.formicandDesktop.backend.choose = () => location.assign(target);
      }, base);
      await dialog.getByRole("button", { name: "选择本地后端" }).click();
      await expect(dialog).toBeHidden();
      // The switch reloads the page; the backend row is read again from settings.
      if (!(await page.locator("#settings-entry").isVisible()))
        await page.locator("#user-menu-button").click();
      await page.locator('[data-settings-section="general"]').click();
      await expect(page.locator("[data-backend-status]")).toContainText(new URL(base).port);
      await page.locator("#settings-back").click();
    };

    let model = await openModel();
    await expect(model.locator(".provider-name-input")).toHaveValue("profile-a");
    await model.locator(".provider-name-input").fill("draft-name-a");
    await model.locator('[data-field="apiKey"]').fill("draft-key-a");
    await model.locator('[data-field="baseUrl"]').fill("https://draft-a.invalid/v1");
    let search = await openSearch();
    await expect(search.locator("[data-search-enabled]")).toHaveAttribute("aria-checked", "true");
    await search.getByRole("button", { name: "设置 Exa 的密钥", exact: true }).click();
    await search.locator('[name="exaApiKey"]').fill("draft-search-a");
    await search.locator("[data-search-close]").click();

    await switchTo(b.base);
    model = await openModel();
    await expect(model.locator(".provider-name-input")).toHaveValue("profile-b");
    await expect(model.locator('[data-field="apiKey"]')).toHaveValue("");
    await model.locator(".provider-name-input").fill("saved-name-b");
    await model.locator('[data-field="apiKey"]').fill("saved-key-b");
    await model.locator("[data-provider-save]").click();
    await expect(model.locator("[data-provider-save]")).toBeHidden();
    search = await openSearch();
    await expect(search.locator("[data-search-enabled]")).toHaveAttribute("aria-checked", "false");
    await expect(search.locator('[name="exaApiKey"]')).toHaveValue("");
    await search.locator("[data-search-close]").click();
    search = await openSearch();
    await search.locator("[data-search-enabled]").click();
    await expect(search.locator("[data-search-enabled]")).toHaveAttribute("aria-checked", "true");
    await expect(search.locator("[data-search-enabled]")).toBeEnabled();
    if (await search.locator('[name="exaApiKey"]').isHidden())
      await search.getByRole("button", { name: "设置 Exa 的密钥", exact: true }).click();
    await search.locator('[name="exaApiKey"]').fill("saved-search-b");
    await search.locator('[data-service="exa"] [data-service-save]').click();
    await expect(search.locator('[data-service="exa"] [data-service-state]')).toHaveText("已填密钥");
    await search.locator("[data-search-close]").click();
    await expect(search).toBeHidden();

    await switchTo(a.base);
    model = await openModel();
    await expect(model.locator(".provider-name-input")).toHaveValue("profile-a");
    await expect(model.locator('[data-field="apiKey"]')).toHaveValue("");
    await expect(model.locator('[data-field="baseUrl"]')).toHaveValue("https://a.invalid/v1");
    search = await openSearch();
    await expect(search.locator('[name="exaApiKey"]')).toHaveValue("");
    await search.locator("[data-search-close]").click();

    const modelA = await (await fixtureFetch(`${a.base}/api/model-settings`)).json();
    const modelB = await (await fixtureFetch(`${b.base}/api/model-settings`)).json();
    const searchA = await (await fixtureFetch(`${a.base}/api/web-search-settings`)).json();
    const searchB = await (await fixtureFetch(`${b.base}/api/web-search-settings`)).json();
    const backendA = await (await fixtureFetch(`${a.base}/api/backend`)).json();
    const backendB = await (await fixtureFetch(`${b.base}/api/backend`)).json();
    expect(modelA.providers[0].name).toBe("profile-a");
    expect(modelB.providers[0].name).toBe("saved-name-b");
    expect(searchA.enabled).toBe(true);
    expect(searchA.services[0]).toMatchObject({ id: "exa", hasKey: false });
    expect(searchB.enabled).toBe(true);
    expect(searchB.services[0]).toMatchObject({ id: "exa", hasKey: true });
    expect(JSON.stringify(modelB)).not.toContain("saved-key-b");
    expect(JSON.stringify(searchB)).not.toContain("saved-search-b");
    expect(
      requests.filter((request) => request.method === "POST").map((request) => new URL(request.url).origin)
    ).toEqual([b.base, b.base, b.base]);
    expect(
      requests.find(
        (request) => request.url === `${b.base}/api/model-settings/providers` && request.method === "POST"
      ).body.apiKey
    ).toBe("saved-key-b");
    expect(
      requests
        .filter((request) => request.url === `${b.base}/api/web-search-settings` && request.method === "POST")
        .map((request) => request.body)
    ).toEqual([{ enabled: true }, { services: { exa: { apiKey: "saved-search-b" } } }]);
    console.log(
      "Settings switch evidence:",
      JSON.stringify({
        browser: page.context().browser().version(),
        a: {
          backendId: backendA.backendId,
          pid: a.child.pid,
          root: a.root,
          provider: modelA.providers[0].name,
          search: searchA.provider
        },
        b: {
          backendId: backendB.backendId,
          pid: b.child.pid,
          root: b.root,
          provider: modelB.providers[0].name,
          search: searchB.provider,
          searchAuthenticated: searchB.authenticated
        },
        saves: requests
          .filter((request) => request.method === "POST")
          .map((request) => ({ origin: new URL(request.url).origin, path: new URL(request.url).pathname })),
        aSavedValuesRestored: true,
        bResponsesRedacted: true
      })
    );
  } finally {
    await b?.stop();
    await a.stop();
  }
});
