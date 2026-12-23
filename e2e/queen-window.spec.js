import { test, expect } from "./renderer-test.js";
import { join } from "node:path";
import { renderedFonts } from "./font-helper.js";

test("Queen shows the request fingerprint and names the exact device before removal", async ({ page }) => {
  await page.setViewportSize({ width: 365, height: 625 });
  await page.emulateMedia({ colorScheme: "dark" });
  const now = new Date().toISOString();
  let devices = [
    { id: "phone", name: "iPhone 16 Pro", pairedAt: now, lastSeenAt: now },
    { id: "tablet", name: "iPad Air", pairedAt: now, lastSeenAt: now }
  ];
  let pending = { id: "new", name: "MacBook Pro ①㉑", fingerprint: "C0D5 F486 40A7 4D16" };
  const actions = [];
  await page.route("https://queen.test/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/status") return route.fulfill({ json: { version: "1.2.0" } });
    if (path === "/api/devices") return route.fulfill({ json: { devices, request: pending } });
    if (path === "/api/devices/phone" && req.method() === "DELETE") {
      actions.push("delete phone");
      devices = devices.filter((device) => device.id !== "phone");
      return route.fulfill({ json: {} });
    }
    if (path === "/api/pairing/answer") {
      actions.push(req.postDataJSON());
      pending = null;
      return route.fulfill({ json: {} });
    }
    if (path === "/api/pairing")
      return route.fulfill({
        json: {
          code: "formicand-agent://pair?t=fake",
          qrSvg: "",
          fingerprint: "C0D5 F486 40A7 4D16",
          host: { name: "Home Mac" },
          expiresAt: new Date(Date.now() + 300000)
        }
      });
    if (path === "/api/model") return route.fulfill({ json: { hasKey: false, keyStore: "keychain" } });
    if (path === "/api/model/test") {
      const input = req.postDataJSON();
      if (!input.baseUrl.startsWith("https://"))
        return route.fulfill({
          status: 400,
          json: { field: "baseUrl", error: "地址需以 https:// 或 http:// 开头" }
        });
      actions.push(input.api);
      return route.fulfill({ json: { durationMs: 812 } });
    }
    return route.fulfill({ path: join("dist/agent/window", path) });
  });
  await page.goto("https://queen.test/index.html");
  const request = page.getByRole("dialog", { name: "配对请求" });
  await expect(request).toContainText("MacBook Pro ①㉑");
  await expect(request).toContainText("C0D5 F486 40A7 4D16");
  expect(await renderedFonts(page, "#request-title")).toContainEqual(
    expect.stringMatching(/^FormicandUISC-/)
  );
  expect(await renderedFonts(page, "#request-device")).toEqual(
    expect.arrayContaining(["FormicandSans-SemiBold", "FormicandUISC-SemiBold"])
  );
  expect(await renderedFonts(page, "#request-fingerprint")).toContainEqual(
    expect.stringMatching(/^FormicandMono-/)
  );
  await expect(request.getByRole("button", { name: "拒绝", exact: true })).toBeFocused();
  await expect
    .poll(() => page.locator(".brand img").evaluate((node) => node.naturalWidth))
    .toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(request).toBeHidden();
  expect(actions).toEqual([{ id: "new", allow: false }]);
  await page.emulateMedia({ colorScheme: "light" });
  const remove = page.getByRole("button", { name: "移除 iPhone 16 Pro" });
  const modal = page.getByRole("dialog", { name: "移除设备？" });
  await remove.click();
  await expect(modal).toContainText("iPhone 16 Pro");
  // The confirmation takes the theme's danger fill, its label the window colour.
  const confirm = modal.getByRole("button", { name: "移除设备" });
  await expect(confirm).toHaveCSS("background-color", "rgb(192, 54, 54)");
  await expect(confirm).toHaveCSS("color", "rgb(247, 246, 242)");
  await expect(modal.getByRole("button", { name: "取消" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(remove).toBeFocused();
  expect(actions).toHaveLength(1);
  await remove.click();
  await modal.getByRole("button", { name: "移除设备" }).click();
  await expect(remove).toHaveCount(0);
  await expect(page.getByRole("button", { name: "移除 iPad Air" })).toBeVisible();
  expect(actions).toEqual([{ id: "new", allow: false }, "delete phone"]);
  await page.getByRole("tab", { name: /模型/ }).click();
  await page.getByLabel("接口格式").selectOption("openai-responses");
  await page.getByLabel("模型地址").fill("invalid.example");
  await page.locator("#api-key").fill("test-placeholder");
  await page.getByLabel("模型名称").fill("fixture");
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect(page.locator('[data-field="baseUrl"] .field-error')).toContainText("地址需以");
  await page.getByLabel("模型地址").fill("https://fixture.test");
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect(page.locator("#model-banner")).toContainText("812 ms");
  expect(actions.at(-1)).toBe("openai-responses");
  expect(await page.locator("#model").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("Queen's window asks for a key once the address names another server", async ({ page }) => {
  const model = { api: "openai-completions", baseUrl: "https://first.test/v1", model: "fixture" };
  await page.route("https://queen.test/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/status") return route.fulfill({ json: { version: "1.2.0" } });
    if (path === "/api/devices") return route.fulfill({ json: { devices: [], request: null } });
    if (path === "/api/model") return route.fulfill({ json: { model, hasKey: true, keyStore: "keychain" } });
    if (path.startsWith("/api/")) return route.fulfill({ status: 404, json: { error: "没有这个接口" } });
    return route.fulfill({ path: join("dist/agent/window", path) });
  });
  await page.goto("https://queen.test/index.html");
  await page.getByRole("tab", { name: /模型/ }).click();
  const address = page.getByLabel("模型地址");
  const key = page.locator("#api-key");
  const test = page.getByRole("button", { name: "测试连接" });
  await expect(address).toHaveValue(model.baseUrl);
  await address.fill("https://first.test/v2");
  await expect(key).toHaveAttribute("placeholder", "已保存，输入新 Key 替换");
  await expect(test).toBeEnabled();
  await address.fill("https://second.test/v1");
  await expect(key).toHaveAttribute("placeholder", "sk-...");
  await expect(test).toBeDisabled();
  await key.fill("test-placeholder");
  await expect(test).toBeEnabled();
});
