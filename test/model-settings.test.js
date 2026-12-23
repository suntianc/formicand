import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { assertPrivateFile } from "./fixtures/private-file.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { createModelSettings } from "../dist/src/dashboard/model-settings.js";
import { readFormicandConfig } from "../dist/src/runtime/config.js";
import { resolveModelRole } from "../dist/src/runtime/role-models.js";

const ENV = [
  "FORMICAND_CONFIG",
  "FORMICAND_API_BASE",
  "FORMICAND_API_KEY",
  "FORMICAND_MODEL",
  "FORMICAND_SUPPORTS_IMAGES",
  "FORMICAND_MODEL_API",
  "FORMICAND_CREDENTIALS"
];

async function fixture(t, initial = { workspaceRoot: "/preserve" }) {
  const root = await mkdtemp(join(tmpdir(), "formicand-model-providers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  for (const key of ENV) delete process.env[key];
  const path = join(root, "config.json");
  await writeFile(path, JSON.stringify(initial));
  const config = {};
  const settings = createModelSettings(root, config);
  const reopen = () => createModelSettings(root, readFormicandConfig(root, { FORMICAND_CONFIG: path }));
  return { root, path, config, settings, reopen, credentials: join(root, "credentials.json") };
}

const providerNamed = (status, name) => status.providers.find((entry) => entry.name === name);

test("providers keep keys on the host, validate input and refuse changes during a run", async (t) => {
  const f = await fixture(t);
  const key = "private-provider-key";
  const created = await f.settings.saveProvider({
    name: "服务 A",
    preset: "deepseek",
    baseUrl: "https://a.example.test",
    api: "openai-completions",
    apiKey: key
  });
  const provider = providerNamed(created, "服务 A");
  assert.equal(provider.configured, true);
  assert.equal(provider.preset, "deepseek");
  assert.equal(provider.enabled, true);
  assert.deepEqual(provider.models, []);
  assert.equal(JSON.stringify(created).includes(key), false, "the status never carries a key");
  const file = await readFile(f.path, "utf8");
  assert.equal(file.includes(key), false);
  assert.equal(JSON.parse(file).workspaceRoot, "/preserve", "other settings survive");
  await assertPrivateFile(f.path);
  assert.equal(JSON.parse(await readFile(f.credentials, "utf8")).modelProviders[provider.id], key);

  // An empty key keeps the saved one; other fields change.
  await f.settings.saveProvider({ id: provider.id, apiKey: "", name: "服务 A2" });
  assert.equal(JSON.parse(await readFile(f.credentials, "utf8")).modelProviders[provider.id], key);
  assert.equal(f.settings.status().providers[0].name, "服务 A2");

  const before = await readFile(f.path, "utf8");
  await assert.rejects(
    f.settings.saveProvider({ name: "无 Key", baseUrl: "https://b.example.test" }),
    /API Key/
  );
  await assert.rejects(f.settings.saveProvider({ id: provider.id, api: "invalid" }), /接口格式/);
  await assert.rejects(f.settings.saveProvider({ id: provider.id, baseUrl: "file:///private" }), /HTTP/);
  await assert.rejects(
    f.settings.saveProvider({ id: provider.id, baseUrl: "https://user:pass@a.example.test" }),
    /凭据/
  );
  await assert.rejects(f.settings.saveProvider({ id: "missing", apiKey: key }), /不存在/);
  assert.equal(await readFile(f.path, "utf8"), before, "a rejected change writes nothing");

  // Anthropic has no prompt cache key; the flag never sticks.
  const anthropic = providerNamed(
    await f.settings.saveProvider({
      name: "Claude",
      baseUrl: "https://api.anthropic.com",
      api: "anthropic-messages",
      supportsPromptCacheKey: true,
      apiKey: "anthropic-key"
    }),
    "Claude"
  );
  assert.equal(anthropic.api, "anthropic-messages");
  assert.equal(anthropic.supportsPromptCacheKey, false);

  // A restart reads the same providers with their keys applied in memory only.
  const restarted = f.reopen();
  assert.deepEqual(
    restarted.status().providers.map((entry) => [entry.name, entry.configured]),
    [
      ["服务 A2", true],
      ["Claude", true]
    ]
  );

  process.env.FORMICAND_API_KEY = "environment-key";
  assert.equal(f.settings.status().managedByEnvironment, true);
  await assert.rejects(f.settings.saveProvider({ id: provider.id, name: "环境" }), /启动环境/);
});

test("a new model sends reasoning settings unless models.dev says it does not reason", async (t) => {
  const f = await fixture(t);
  const created = await f.settings.saveProvider({
    name: "百炼",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKey: "bailian-key"
  });
  const id = created.providers[0].id;
  // The shipped models.dev copy: qwen3.8-flash takes levels, qwen-max does not reason,
  // and a model it has never heard of is left to the person.
  const status = await f.settings.saveModels({
    providerId: id,
    models: [
      { id: "qwen3.8-flash" },
      { id: "qwen-max" },
      { id: "private-finetune" },
      { id: "qwen3.6-27b", supportsReasoningEffort: false }
    ]
  });
  const byId = Object.fromEntries(status.providers[0].models.map((model) => [model.id, model]));
  assert.equal(byId["qwen3.8-flash"].supportsReasoningEffort, true);
  assert.ok(byId["qwen3.8-flash"].levels.length > 1, "the catalog's levels, past off");
  assert.equal(byId["qwen-max"].supportsReasoningEffort, false);
  assert.deepEqual(byId["qwen-max"].levels, ["off"]);
  assert.equal(byId["private-finetune"].supportsReasoningEffort, true);
  assert.deepEqual(byId["private-finetune"].levels, ["off", "low", "medium", "high", "xhigh", "max"]);
  assert.equal(byId["qwen3.6-27b"].supportsReasoningEffort, false, "an explicit choice wins");

  // A narrowed choice wins over the catalog; a saved model keeps its switch.
  const narrowed = await f.settings.saveModels({
    providerId: id,
    models: [
      { id: "qwen3.8-flash", reasoningLevels: ["off", "low"] },
      { id: "qwen-max", reasoningEffort: "off" }
    ]
  });
  const after = Object.fromEntries(narrowed.providers[0].models.map((model) => [model.id, model]));
  assert.deepEqual(after["qwen3.8-flash"].levels, ["off", "low"]);
  // The dialog still learns the catalog's levels, to tell a narrowed choice from the automatic one.
  const levels = await f.settings.levels({ id, model: "qwen3.8-flash" });
  assert.equal(levels.source, "manual");
  assert.deepEqual(levels.catalogLevels, byId["qwen3.8-flash"].levels);
  assert.equal(after["qwen-max"].supportsReasoningEffort, false);
});

test("models keep their own settings, and what a role uses cannot disappear", async (t) => {
  const f = await fixture(t);
  const created = await f.settings.saveProvider({
    name: "服务",
    baseUrl: "https://models.example.test/v1",
    apiKey: "models-key"
  });
  const id = created.providers[0].id;
  const added = await f.settings.saveModels({
    providerId: id,
    models: [
      { id: "fast", name: "Fast", contextWindow: 64000, mainMaxTokens: 4096, supportsImages: true },
      { id: "deep", reasoningEffort: "high", supportsReasoningEffort: true, reasoningLevels: ["off", "high"] }
    ]
  });
  const [fast, deep] = added.providers[0].models;
  assert.equal(fast.profileId, `${id}#fast`);
  assert.equal(fast.name, "Fast");
  assert.equal(fast.contextWindow, 64000);
  assert.equal(fast.mainMaxTokens, 4096);
  assert.equal(fast.supportsImages, true);
  assert.equal(deep.reasoningEffort, "high");
  assert.deepEqual(deep.reasoningLevels, ["off", "high"]);

  // Updating one field keeps the others.
  await f.settings.saveModels({ providerId: id, models: [{ id: "fast", reasoningEffort: "low" }] });
  const updated = f.settings.status().providers[0].models.find((model) => model.id === "fast");
  assert.equal(updated.contextWindow, 64000);
  assert.equal(updated.supportsImages, true);
  assert.equal(updated.reasoningEffort, "low");

  const before = await readFile(f.path, "utf8");
  for (const contextWindow of [0, -1, 1.5, 2 ** 53, "32000", null])
    await assert.rejects(
      f.settings.saveModels({ providerId: id, models: [{ id: "fast", contextWindow }] }),
      /上下文窗口/
    );
  await assert.rejects(
    f.settings.saveModels({ providerId: id, models: [{ id: "fast", mainMaxTokens: 0 }] }),
    /输出上限/
  );
  await assert.rejects(f.settings.saveModels({ providerId: id, models: [{ id: "bad model" }] }), /模型 ID/);
  await assert.rejects(
    f.settings.saveModels({ providerId: id, models: [{ id: "deep", reasoningEffort: "low" }] }),
    /推理强度/
  );
  assert.equal(await readFile(f.path, "utf8"), before);

  // Without a binding Main uses the first model; the single-connection fields follow.
  assert.equal(f.config.model, "fast");
  assert.equal(f.config.baseUrl, "https://models.example.test/v1");
  assert.equal(f.settings.status().activeProfileId, `${id}#fast`);
  const bound = await f.settings.saveRole({ role: "main", settings: { profileId: `${id}#deep` } });
  assert.equal(bound.activeProfileId, `${id}#deep`);
  assert.equal(f.config.model, "deep");
  assert.equal(resolveModelRole(f.config).thinkingLevel, "high");

  await assert.rejects(f.settings.saveModels({ providerId: id, remove: ["deep"] }), /正被使用/);
  await assert.rejects(f.settings.deleteProvider({ id }), /正被使用/);
  await assert.rejects(f.settings.saveProvider({ id, enabled: false }), /正被使用/);
  await f.settings.saveModels({ providerId: id, remove: ["fast"] });
  assert.deepEqual(
    f.settings.status().providers[0].models.map((model) => model.id),
    ["deep"]
  );

  await f.settings.saveRole({ role: "main", settings: {} });
  await f.settings.deleteProvider({ id });
  assert.deepEqual(f.settings.status().providers, []);
  assert.equal(f.config.baseUrl, undefined, "no provider leaves no default connection");
  assert.deepEqual(
    JSON.parse(await readFile(f.credentials, "utf8")).modelProviders,
    {},
    "a deleted provider's key leaves the store"
  );
});

test("a probe uses the provider's wire format and the saved model's image setting", async (t) => {
  const f = await fixture(t);
  const created = await f.settings.saveProvider({
    name: "探测",
    baseUrl: "https://probe.example.test/v1",
    apiKey: "probe-key"
  });
  const id = created.providers[0].id;
  await f.settings.saveModels({ providerId: id, models: [{ id: "vision", supportsImages: true }] });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({
      url: String(url),
      headers: new Headers(options.headers),
      body: JSON.parse(options.body)
    });
    return new Response("{}", { status: 401 });
  });
  await assert.rejects(f.settings.test({ id, model: "vision" }), /认证/);
  assert.equal(requests[0].url, "https://probe.example.test/v1/chat/completions");
  assert.equal(
    requests[0].body.messages.find((message) => message.role === "user").content[1].type,
    "image_url"
  );
  await assert.rejects(f.settings.test({ id, model: "vision", api: "openai-responses" }), /认证/);
  assert.equal(requests[1].url, "https://probe.example.test/v1/responses");
  await assert.rejects(
    f.settings.test({
      id,
      model: "claude",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.test",
      apiKey: "anthropic-key"
    }),
    /认证/
  );
  assert.equal(new URL(requests[2].url).pathname, "/v1/messages");
  assert.equal(new URL(requests[2].url).host, "api.anthropic.test");
  assert.equal(requests[2].headers.get("x-api-key"), "anthropic-key");
  for (const { headers } of requests) assert.equal(headers.get("user-agent"), `Formicand/${pkg.version}`);
});

test("a saved key is never sent to another server: a changed address needs its own", async (t) => {
  const f = await fixture(t);
  const created = await f.settings.saveProvider({
    name: "原服务",
    baseUrl: "https://first.example.test/v1",
    apiKey: "first-key"
  });
  const id = created.providers[0].id;
  await f.settings.saveModels({ providerId: id, models: [{ id: "m" }] });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    sent.push([String(url), new Headers(options?.headers).get("authorization")]);
    return options?.method === "POST" ? new Response("{}", { status: 401 }) : Response.json({ data: [] });
  });
  const before = [await readFile(f.path, "utf8"), await readFile(f.credentials, "utf8")];
  const elsewhere = [
    "https://second.example.test/v1",
    "http://first.example.test/v1",
    "https://first.example.test:8443/v1",
    // The name before the @ is not the host, and an address may not carry credentials at all.
    "https://first.example.test@second.example.test/v1"
  ];
  for (const baseUrl of elsewhere) {
    const refused = baseUrl.includes("@") ? /不能包含凭据/ : /换到了别的服务器，请重新填写 API Key/;
    // An empty key, as the form sends it untouched, is no key.
    for (const draft of [
      { id, baseUrl },
      { id, baseUrl, apiKey: " " }
    ]) {
      await assert.rejects(f.settings.saveProvider(draft), refused);
      await assert.rejects(f.settings.listModels(draft), refused);
      await assert.rejects(f.settings.test({ ...draft, model: "m" }), refused);
      await assert.rejects(f.settings.levels({ ...draft, model: "m" }), refused);
    }
  }
  assert.deepEqual(sent, [], "nothing is sent before the refusal");
  assert.deepEqual(
    [await readFile(f.path, "utf8"), await readFile(f.credentials, "utf8")],
    before,
    "nor is anything written"
  );

  // Another path on the same server keeps the key, however the default port is written.
  await f.settings.listModels({ id, baseUrl: "https://FIRST.example.test:443/v2" });
  assert.deepEqual(sent, [["https://first.example.test/v2/models", "Bearer first-key"]]);
  await f.settings.saveProvider({ id, baseUrl: "https://first.example.test/v2" });
  assert.equal(f.settings.status().providers[0].baseUrl, "https://first.example.test/v2");
  assert.equal(JSON.parse(await readFile(f.credentials, "utf8")).modelProviders[id], "first-key");

  // With its own key the new address is tried and saved.
  const moved = { id, baseUrl: elsewhere[0], apiKey: "second-key" };
  await f.settings.listModels(moved);
  assert.deepEqual(sent.at(-1), ["https://second.example.test/v1/models", "Bearer second-key"]);
  await f.settings.saveProvider(moved);
  assert.equal(f.config.apiKey, "second-key");
  assert.equal(JSON.parse(await readFile(f.credentials, "utf8")).modelProviders[id], "second-key");
});

test("a new server that cannot be saved leaves the old one with its own key", async (t) => {
  const f = await fixture(t);
  const created = await f.settings.saveProvider({
    name: "原服务",
    baseUrl: "https://first.example.test/v1",
    apiKey: "first-key"
  });
  const id = created.providers[0].id;
  const { rename } = fs;
  const full = t.mock.method(fs, "rename", (from, to) =>
    to === f.path
      ? Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" }))
      : rename(from, to)
  );
  syncBuiltinESMExports();
  const moved = { id, baseUrl: "https://second.example.test/v1", apiKey: "second-key" };
  try {
    await assert.rejects(f.settings.saveProvider(moved), { code: "ENOSPC" });
  } finally {
    full.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(JSON.parse(await readFile(f.credentials, "utf8")).modelProviders[id], "first-key");
  // After a restart the old address still goes with the old key.
  const [provider] = f.reopen().status().providers;
  assert.equal(provider.baseUrl, "https://first.example.test/v1");
  await f.settings.saveProvider(moved);
  assert.equal(JSON.parse(await readFile(f.credentials, "utf8")).modelProviders[id], "second-key");
});

test("listing models asks each format's endpoint and marks what is already added", async (t) => {
  const f = await fixture(t);
  const openai = (
    await f.settings.saveProvider({
      name: "列表",
      baseUrl: "https://list.example.test/v1",
      apiKey: "list-key"
    })
  ).providers[0].id;
  await f.settings.saveModels({ providerId: openai, models: [{ id: "kept" }] });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const headers = new Headers(options?.headers);
    requests.push({ url: String(url), headers });
    return Response.json({
      data: String(url).includes("anthropic")
        ? [{ id: "claude-x", display_name: "Claude X" }]
        : [{ id: "kept" }, { id: "fresh", context_length: 32000 }]
    });
  });
  const listed = await f.settings.listModels({ id: openai });
  assert.equal(requests[0].url, "https://list.example.test/v1/models");
  assert.equal(requests[0].headers.get("authorization"), "Bearer list-key");
  assert.deepEqual(
    listed.models.map((model) => [model.id, model.added]),
    [
      ["kept", true],
      ["fresh", false]
    ]
  );
  const anthropic = await f.settings.listModels({
    baseUrl: "https://api.anthropic.test",
    api: "anthropic-messages",
    apiKey: "draft-key"
  });
  assert.equal(requests[1].url, "https://api.anthropic.test/v1/models");
  assert.equal(requests[1].headers.get("x-api-key"), "draft-key");
  for (const { headers } of requests) assert.equal(headers.get("user-agent"), `Formicand/${pkg.version}`);
  assert.deepEqual(anthropic.models, [{ id: "claude-x", name: "Claude X", added: false }]);
  await assert.rejects(f.settings.listModels({ baseUrl: "https://no-key.example.test/v1" }), /API Key/);
});

test("model settings ignore the retired trim switch and no longer accept updates to it", async (t) => {
  const dashboard = await startDashboard({ defaultProject: false, config: { contextTrim: false } });
  t.after(() => dashboard.stop());
  const url = dashboard.base + "/api/model-settings";
  const current = await fixtureFetch(url);
  assert.equal(current.status, 200);
  assert.equal("contextTrim" in (await current.json()), false);
  const gone = await fixtureFetch(url + "/context-trim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false })
  });
  assert.equal(gone.status, 404);
});
