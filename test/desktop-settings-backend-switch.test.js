import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { installWebSearchSettings } from "../web/assets/controllers/web-search-settings.js";
import { installDesktopSettings } from "../web/assets/controllers/desktop-settings.js";
import { createSettingsBackend } from "../web/assets/controllers/settings-backend.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a delayed request remains stale after switching A to B and back to A", async () => {
  let current = "a";
  let complete;
  const pending = new Promise((resolve) => {
    complete = resolve;
  });
  const settings = createSettingsBackend({ identity: () => current, api: () => pending });
  settings.bind();
  const result = settings.request("/api/model-settings", { method: "GET" });
  current = "b";
  settings.bind();
  current = "a";
  settings.bind();
  complete({ model: "late-from-a" });
  await assert.rejects(result, /后端已切换/);
});

const searchStatus = (enabled) => ({
  enabled,
  managedByEnvironment: false,
  services: ["exa", "tavily", "firecrawl", "anysearch", "deepseek"].map((id) => ({
    id,
    label: id,
    keyless: id !== "deepseek",
    keyUrl: `https://${id}.invalid/keys`,
    enabled: id !== "deepseek",
    hasKey: false,
    active: enabled && id !== "deepseek",
    ...(id === "deepseek" ? { reuseModelKey: false, modelKeyAvailable: false } : {})
  }))
});

function searchFixture(t, intercept) {
  const { window, document } = parseHTML('<html><body><div id="profile-settings-tools"></div></body></html>');
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window, document });
  t.after(() => Object.assign(globalThis, previous));
  window.HTMLElement.prototype.getClientRects = function () {
    return this.closest("[hidden]") ? [] : [{ width: 1, height: 1 }];
  };
  let backend = "a";
  const requests = [];
  const saved = { a: searchStatus(true), b: searchStatus(false) };
  installWebSearchSettings({
    showToast() {},
    host: { close: () => true, open() {}, onSection: () => () => {} },
    identity: () => backend,
    async api(path, options) {
      const target = backend;
      const body = options.body ? JSON.parse(options.body) : undefined;
      requests.push({ target, path, method: options.method, body });
      if (body?.enabled !== undefined) saved[target] = searchStatus(body.enabled);
      if (body?.services?.exa?.apiKey)
        saved[target] = {
          ...saved[target],
          services: saved[target].services.map((service) =>
            service.id === "exa" ? { ...service, hasKey: true } : service
          )
        };
      const value = structuredClone(saved[target]);
      return intercept ? intercept({ target, method: options.method, value }) : value;
    }
  });
  const panel = document.querySelector(".settings-backdrop");
  const form = panel.querySelector("form");
  // The rows are drawn from the status each backend returns, so fields are looked up when used.
  const elements = new Proxy({}, { get: (_, name) => form.querySelector(`[name="${String(name)}"]`) });
  const master = panel.querySelector("[data-search-enabled]");
  return {
    panel,
    form,
    elements,
    requests,
    saved,
    /** "on" or "off", as the page's switch for all of search shows it. */
    searchState: () => (master.getAttribute("aria-checked") === "true" ? "on" : "off"),
    master,
    switchBackend(value) {
      backend = value;
    },
    async open() {
      document.querySelector("[data-search-open]").click();
      await tick();
    },
    close() {
      panel.querySelector("[data-search-close]").click();
    },
    async save() {
      panel.querySelector('[data-service="exa"] [data-service-save]').click();
      await tick();
    },
    async toggle() {
      master.click();
      await tick();
    },
    edit() {
      form.dispatchEvent(new window.Event("input"));
    }
  };
}

test("search settings retain A's draft while reopening, reading and saving B", async (t) => {
  const f = searchFixture(t);
  await f.open();
  f.elements.exaApiKey.value = "unsaved-key-a";
  f.edit();
  f.close();
  f.switchBackend("b");
  await f.open();
  assert.equal(f.searchState(), "off");
  assert.equal(f.elements.exaApiKey.value, "");
  f.close();
  await f.open();
  await f.toggle();
  assert.equal(f.saved.b.enabled, true);
  assert.equal(f.searchState(), "on");
  f.elements.exaApiKey.value = "saved-key-b";
  f.edit();
  await f.save();
  const bSaves = f.requests.filter((request) => request.target === "b" && request.method === "POST");
  assert.deepEqual(
    bSaves.map((request) => request.body),
    [{ enabled: true }, { services: { exa: { apiKey: "saved-key-b" } } }]
  );
  assert.equal(f.elements.exaApiKey.value, "", "a saved key leaves the field");
  assert.equal(f.panel.querySelector('[data-service="exa"] [data-service-state]').textContent, "已填密钥");
  assert.equal(
    f.requests.some((request) => request.target === "a" && request.method === "POST"),
    false
  );
  f.switchBackend("a");
  await f.open();
  assert.equal(f.elements.exaApiKey.value, "unsaved-key-a");
});

test("a key-only service waits for its key, and a failed switch returns to the saved state", async (t) => {
  const f = searchFixture(t, ({ method, value }) => {
    if (method === "POST") throw new Error("请先停止运行中的任务，再修改联网搜索设置");
    return value;
  });
  await f.open();
  const deepseek = f.panel.querySelector('[data-service="deepseek"]');
  assert.equal(deepseek.querySelector("[data-service-state]").textContent, "需要密钥");
  assert.equal(deepseek.querySelector("[data-service-enabled]").disabled, true);
  assert.equal(deepseek.querySelector(".search-service-key").hidden, true, "its key field stays folded");
  assert.equal(f.panel.querySelector('[data-service="exa"] .search-service-key').hidden, true);
  assert.equal(f.panel.querySelector("[data-search-count]").textContent, "搜索服务 · 开启 4 家");
  await f.toggle();
  assert.match(f.panel.querySelector("[data-search-error]").textContent, /停止运行/);
  assert.equal(f.searchState(), "on");
});

function modelFixture(t, intercept) {
  const { window, document } = parseHTML(
    '<html><body><section data-settings-panel="models"></section><div id="profile-settings-tools"></div></body></html>'
  );
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window, document });
  t.after(() => Object.assign(globalThis, previous));
  window.HTMLElement.prototype.getClientRects = function () {
    return this.closest("[hidden]") ? [] : [{ width: 1, height: 1 }];
  };
  let backend = "a";
  const requests = [];
  const provider = (id) => ({
    id: `provider-${id}`,
    name: `Provider ${id}`,
    baseUrl: `https://${id}.invalid/v1`,
    api: "openai-completions",
    supportsPromptCacheKey: false,
    enabled: true,
    configured: true,
    models: [{ id: `model-${id}`, profileId: `provider-${id}#model-${id}`, supportsImages: false }]
  });
  const saved = { a: provider("a"), b: provider("b") };
  const status = (value) => ({
    providers: [value],
    activeProfileId: value.models[0].profileId,
    managedByEnvironment: false,
    modelRoles: { projectId: null, roles: [] }
  });
  const modelSettings = installDesktopSettings({
    programs: { list: () => [], current: () => [], watch: () => () => {} },
    showToast() {},
    host: { close: () => true, open() {}, onSection: () => () => {} },
    identity: () => backend,
    async api(path, options) {
      if (path === "/api/agents?scope=global") return { agents: [] };
      const target = backend;
      const body = options.body ? JSON.parse(options.body) : undefined;
      requests.push({ target, path, method: options.method, body });
      if (body) {
        const { apiKey: _key, ...fields } = body;
        saved[target] = { ...saved[target], ...fields };
      }
      const value = status(saved[target]);
      return intercept ? intercept({ target, method: options.method, value }) : value;
    }
  });
  const panel = document.querySelector('[data-settings-panel="models"]');
  const field = (name) => panel.querySelector(`[data-field="${name}"]`);
  return {
    panel,
    requests,
    saved,
    field,
    shown: () => panel.querySelector("[data-provider-id] .provider-item-name")?.textContent,
    switchBackend(value) {
      backend = value;
    },
    async open() {
      modelSettings.open();
      await tick();
      await tick();
    },
    type(name, value) {
      const input = field(name);
      input.value = value;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    },
    async save() {
      panel.querySelector("[data-provider-save]").click();
      await tick();
      await tick();
    }
  };
}

test("model provider drafts stay with the backend they were typed for", async (t) => {
  const f = modelFixture(t);
  await f.open();
  assert.equal(f.shown(), "Provider a");
  f.type("apiKey", "unsaved-key-a");
  f.switchBackend("b");
  await f.open();
  assert.equal(f.shown(), "Provider b");
  assert.equal(f.field("apiKey").value, "");
  f.type("apiKey", "saved-key-b");
  f.type("baseUrl", "https://saved-b.invalid/v1");
  await f.save();
  const bSave = f.requests.find((entry) => entry.target === "b" && entry.method === "POST");
  assert.equal(bSave.path, "/api/model-settings/providers");
  assert.equal(bSave.body.id, "provider-b");
  assert.equal(bSave.body.apiKey, "saved-key-b");
  assert.equal(f.saved.b.baseUrl, "https://saved-b.invalid/v1");
  assert.equal(
    f.requests.some((entry) => entry.target === "a" && entry.method === "POST"),
    false
  );
  f.switchBackend("a");
  await f.open();
  assert.equal(f.shown(), "Provider a");
  assert.equal(f.field("apiKey").value, "unsaved-key-a");
});

test("model settings report a failed backend read and recover on reopen", async (t) => {
  let first = true;
  const f = modelFixture(t, ({ method, value }) => {
    if (first && method === "GET") {
      first = false;
      throw new Error("temporary read failure");
    }
    return value;
  });
  await f.open();
  assert.match(f.panel.textContent, /temporary read failure/);
  await f.open();
  assert.equal(f.shown(), "Provider a");
  assert.equal(f.panel.querySelector("[data-model-notice]").hidden, true);
});

test("model settings ignore a delayed A read after opening B", async (t) => {
  let finish;
  const delayed = new Promise((resolve) => {
    finish = resolve;
  });
  const f = modelFixture(t, ({ target, method, value }) =>
    target === "a" && method === "GET" ? delayed.then(() => value) : value
  );
  void f.open();
  f.switchBackend("b");
  await f.open();
  assert.equal(f.shown(), "Provider b");
  finish();
  await tick();
  await tick();
  assert.equal(f.shown(), "Provider b");
  assert.equal(f.panel.querySelector("[data-model-notice]").hidden, true);
});

for (const [kind, fixture] of [["search", searchFixture]]) {
  test(`${kind} settings retry a failed backend read on reopen`, async (t) => {
    let first = true;
    const f = fixture(t, ({ method, value }) => {
      if (first && method === "GET") {
        first = false;
        throw new Error("temporary read failure");
      }
      return value;
    });
    await f.open();
    assert.match(f.panel.textContent, /temporary read failure/);
    f.close();
    await f.open();
    assert.equal(
      kind === "search" ? f.searchState() : f.elements.model.value,
      kind === "search" ? "on" : "model-a"
    );
    assert.equal(kind === "search" ? f.master.disabled : f.elements.model.disabled, false);
  });

  test(`${kind} settings can follow the reopen instruction after a backend switch`, async (t) => {
    const f = fixture(t);
    await f.open();
    if (kind === "search") f.elements.exaApiKey.value = "retained-key-a";
    else f.elements.apiKey.value = "retained-key-a";
    f.edit();
    f.switchBackend("b");
    await f.save();
    assert.match(f.panel.textContent, /后端已切换，请重新打开设置后重试/);
    assert.equal(
      f.requests.some((request) => request.method === "POST"),
      false
    );
    f.close();
    await f.open();
    assert.equal(
      kind === "search" ? f.searchState() : f.elements.model.value,
      kind === "search" ? "off" : "model-b"
    );
    assert.equal(kind === "search" ? f.elements.exaApiKey.value : f.elements.apiKey.value, "");
    f.close();
    f.switchBackend("a");
    await f.open();
    assert.equal(kind === "search" ? f.elements.exaApiKey.value : f.elements.apiKey.value, "retained-key-a");
  });

  test(`${kind} settings ignore a delayed A read after opening B`, async (t) => {
    let finish;
    const delayed = new Promise((resolve) => {
      finish = resolve;
    });
    const f = fixture(t, ({ target, method, value }) =>
      target === "a" && method === "GET" ? delayed.then(() => value) : value
    );
    await f.open();
    f.close();
    f.switchBackend("b");
    await f.open();
    const value = () => (kind === "search" ? f.searchState() : f.elements.model.value);
    assert.equal(value(), kind === "search" ? "off" : "model-b");
    finish();
    await tick();
    assert.equal(value(), kind === "search" ? "off" : "model-b");
    assert.equal(f.panel.hidden, false);
  });

  test(`${kind} settings retain a pending A save when its failure arrives on B`, async (t) => {
    let fail;
    const delayed = new Promise((_, reject) => {
      fail = reject;
    });
    const f = fixture(t, ({ target, method, value }) =>
      target === "a" && method === "POST" ? delayed : value
    );
    await f.open();
    if (kind === "search") f.elements.exaApiKey.value = "pending-key-a";
    else {
      f.elements.model.value = "pending-model-a";
      f.elements.apiKey.value = "pending-key-a";
    }
    f.edit();
    await f.save();
    f.close();
    f.switchBackend("b");
    await f.open();
    if (kind === "model") assert.equal(f.form.querySelector('button[type="submit"]').textContent, "保存连接");
    fail(new Error("A save failed"));
    await tick();
    assert.equal(f.panel.hidden, false);
    assert.equal(
      kind === "search" ? f.searchState() : f.elements.model.value,
      kind === "search" ? "off" : "model-b"
    );
    assert.equal(f.panel.textContent.includes("A save failed"), false);
    f.close();
    f.switchBackend("a");
    await f.open();
    assert.equal(kind === "search" ? f.elements.exaApiKey.value : f.elements.apiKey.value, "pending-key-a");
  });

  test(`${kind} settings keep B open after a delayed successful A save`, async (t) => {
    let finish;
    const delayed = new Promise((resolve) => {
      finish = resolve;
    });
    const f = fixture(t, ({ target, method, value }) =>
      target === "a" && method === "POST" ? delayed.then(() => value) : value
    );
    await f.open();
    if (kind === "search") f.elements.exaApiKey.value = "pending-key-a";
    else f.elements.apiKey.value = "pending-key-a";
    f.edit();
    await f.save();
    f.close();
    f.switchBackend("b");
    await f.open();
    finish();
    await tick();
    assert.equal(f.panel.hidden, false);
    assert.equal(
      kind === "search" ? f.searchState() : f.elements.model.value,
      kind === "search" ? "off" : "model-b"
    );
    f.close();
    f.switchBackend("a");
    await f.open();
    assert.equal(kind === "search" ? f.elements.exaApiKey.value : f.elements.apiKey.value, "pending-key-a");
  });
}
